//! Descriptor-relative access. Only the managed root accepts atomic writes.
use super::*;
use crate::{dispatch::InvocationContext, Tool, ToolDescriptor, ToolError, ToolRegistry};
use rustix::{
    fd::OwnedFd,
    fs::{open, openat, statat, AtFlags, Dir, FileType, Mode, OFlags},
};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Read,
    os::unix::fs::MetadataExt,
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);
fn directory(parent: &OwnedFd, name: &str) -> Option<OwnedFd> {
    openat(parent, name, READ | OFlags::DIRECTORY, Mode::empty()).ok()
}
fn read(parent: &OwnedFd, name: &str, limit: usize) -> Option<String> {
    let f = File::from(openat(parent, name, READ, Mode::empty()).ok()?);
    let meta = f.metadata().ok()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > limit as u64 {
        return None;
    }
    let mut text = String::new();
    f.take(limit as u64 + 1).read_to_string(&mut text).ok()?;
    (text.len() <= limit).then_some(text)
}
fn names(fd: &OwnedFd, limit: usize) -> Option<Vec<String>> {
    let mut entries = Vec::new();
    for e in Dir::read_from(fd).ok()? {
        let e = e.ok()?;
        let name = e.file_name().to_str().ok()?;
        if name == "." || name == ".." {
            continue;
        }
        if entries.len() >= limit {
            return None;
        }
        entries.push(name.to_owned());
    }
    entries.sort();
    Some(entries)
}
fn refs(dir: &OwnedFd, prefix: &str, files: &mut Vec<FileEntry>, budget: &mut usize) -> Option<()> {
    for name in names(dir, 64)? {
        *budget = budget.checked_sub(1)?;
        let path = format!("{prefix}/{name}");
        if !valid_reference(&path) || files.len() >= 16 {
            return None;
        }
        match FileType::from_raw_mode(
            statat(dir, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)
                .ok()?
                .st_mode,
        ) {
            FileType::Directory => refs(&directory(dir, &name)?, &path, files, budget)?,
            FileType::RegularFile => files.push(FileEntry {
                path,
                content: read(dir, &name, 32768)?,
            }),
            _ => return None,
        }
    }
    Some(())
}
#[derive(Default, Clone)]
struct Index {
    skills: Vec<Summary>,
    errors: Vec<String>,
}
pub struct Device {
    local: Option<OwnedFd>,
    managed: Option<OwnedFd>,
    index: RwLock<Index>,
}
impl Device {
    pub fn new(roots: Roots) -> std::io::Result<Arc<Self>> {
        let root = |p: PathBuf| {
            open(p, READ | OFlags::DIRECTORY, Mode::empty()).map_err(std::io::Error::from)
        };
        let device = Arc::new(Self {
            local: roots.local.map(root).transpose()?,
            managed: roots.managed.map(root).transpose()?,
            index: Default::default(),
        });
        device.refresh();
        Ok(device)
    }
    fn load(&self, source: Source, name: &str) -> Option<(Summary, Vec<FileEntry>)> {
        if !valid_name(name) {
            return None;
        }
        let mut files = match source {
            Source::Local => {
                let dir = directory(self.local.as_ref()?, name)?;
                let mut files = vec![FileEntry {
                    path: "SKILL.md".into(),
                    content: read(&dir, "SKILL.md", 32768)?,
                }];
                match statat(&dir, "references", AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(_) => refs(
                        &directory(&dir, "references")?,
                        "references",
                        &mut files,
                        &mut 64,
                    )?,
                    Err(rustix::io::Errno::NOENT) => {}
                    Err(_) => return None,
                }
                files
            }
            Source::Managed => serde_json::from_str(&read(
                self.managed.as_ref()?,
                &format!("{name}.json"),
                65536,
            )?)
            .ok()?,
        };
        let entry = package(source, &mut files)?;
        (entry.name == name).then_some((entry, files))
    }
    fn scan(&self, source: Source, dir: &OwnedFd) -> Option<(Vec<Summary>, bool)> {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut entries = vec![];
        let mut invalid = false;
        for filename in names(dir, 128)? {
            let name = match source {
                Source::Local => filename.as_str(),
                Source::Managed => match filename.strip_suffix(".json") {
                    Some(n) => n,
                    None => continue,
                },
            };
            if name.starts_with('.') {
                continue;
            }
            if Instant::now() > deadline {
                return None;
            }
            if let Some((entry, _)) = self.load(source, name) {
                entries.push(entry);
                if entries.len() > 32 {
                    return None;
                }
            } else {
                invalid = true
            }
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Some((entries, invalid))
    }
    fn refresh(&self) {
        let mut next = Index::default();
        for (source, root, code) in [
            (Source::Local, &self.local, "LOCAL_INVALID"),
            (Source::Managed, &self.managed, "MANAGED_INVALID"),
        ] {
            if let Some(root) = root {
                let (entries, bad) = self.scan(source, root).unwrap_or((vec![], true));
                next.skills.extend(entries);
                if bad {
                    next.errors.push(code.into())
                }
            }
        }
        *self.index.write().unwrap() = next;
    }
    pub fn register(self: &Arc<Self>, registry: &mut ToolRegistry) {
        if self.local.is_none() && self.managed.is_none() {
            return;
        }
        for method in ["skill.list", "skill.get", "skill.read_file"] {
            registry.register(Arc::new(Handler {
                descriptor: ToolDescriptor::read(method),
                device: self.clone(),
            }));
        }
    }
    fn invoke(&self, method: &str, value: Value) -> Result<Value, ToolError> {
        let input = params(method, value).ok_or_else(ToolError::invalid_params)?;
        let index = self.index.read().unwrap();
        let Some(p) = input else {
            return Ok(json!({"skills":index.skills}));
        };
        let missing = || ToolError::new("SKILL_NOT_FOUND");
        if !index
            .skills
            .iter()
            .any(|s| s.source == p.source && s.name == p.name)
        {
            return Err(missing());
        }
        drop(index);
        let (entry, files) = self.load(p.source, &p.name).ok_or_else(missing)?;
        if entry.revision != p.revision {
            return Err(ToolError::new("REVISION_CONFLICT"));
        }
        if p.path.is_empty() {
            return Ok(json!(Manifest {
                source: p.source,
                name: p.name,
                revision: p.revision,
                content: files[0].content.clone(),
                references: files.into_iter().skip(1).map(|f| f.path).collect()
            }));
        }
        let file = files
            .into_iter()
            .find(|f| f.path == p.path)
            .ok_or_else(missing)?;
        Ok(json!(Text {
            source: p.source,
            name: p.name,
            revision: p.revision,
            path: p.path,
            content: file.content
        }))
    }
}
struct Handler {
    descriptor: ToolDescriptor,
    device: Arc<Device>,
}
impl Tool for Handler {
    fn descriptor(&self) -> &ToolDescriptor {
        &self.descriptor
    }
    fn execute(&self, context: &mut InvocationContext<'_>) -> Result<Value, ToolError> {
        crate::tools::check_deadline(context)?;
        let result = self
            .device
            .invoke(self.descriptor.method, context.params.clone())?;
        crate::tools::check_deadline(context)?;
        Ok(result)
    }
}

mod sync;
pub struct Worker(
    Option<std::sync::mpsc::Sender<()>>,
    Option<std::thread::JoinHandle<()>>,
);
impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.0.take());
        if let Some(handle) = self.1.take() {
            let _ = handle.join();
        }
    }
}
impl Device {
    fn report(&self, sequence: u64, applied: u64) -> Report {
        let index = self.index.read().unwrap();
        Report {
            sequence,
            applied,
            local: self.local.is_some(),
            managed: self.managed.is_some(),
            skills: index.skills.clone(),
            errors: index.errors.clone(),
        }
    }
    pub fn start(self: &Arc<Self>, gateway: crate::GatewayConfig) -> Option<Worker> {
        if self.local.is_none() && self.managed.is_none() {
            return None;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let device = self.clone();
        let handle = std::thread::spawn(move || {
            sync::run(device, gateway, rx);
        });
        Some(Worker(Some(tx), Some(handle)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    fn local() -> (tempfile::TempDir, Arc<Device>) {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("report");
        fs::create_dir_all(p.join("references")).unwrap();
        fs::write(
            p.join("SKILL.md"),
            "---\nname: report\ndescription: hello\n---\nprivate body",
        )
        .unwrap();
        fs::write(p.join("references/a"), "ref").unwrap();
        fs::write(p.join("script.js"), "ignored").unwrap();
        let device = Device::new(Roots {
            local: Some(d.path().to_owned()),
            managed: None,
        })
        .unwrap();
        (d, device)
    }
    #[test]
    fn isolation() {
        let (d, device) = local();
        let mut roots = Roots {
            local: Some(d.path().canonicalize().unwrap()),
            managed: None,
        };
        let mut set = crate::workspace_config::WorkspaceSet::default();
        roots.validate(&set).unwrap();
        roots.managed = roots.local.clone();
        assert!(roots.validate(&set).is_err());
        roots.managed = None;
        set.entries.insert(
            "a".into(),
            crate::workspace_config::WorkspaceEntry {
                root: d.path().join("report"),
                generation: "1".into(),
                process: false,
            },
        );
        assert!(roots.validate(&set).is_err());
        assert_eq!(device.report(0, 0).skills.len(), 1);
        let empty = Device::new(Roots::default()).unwrap();
        let mut registry = crate::default_registry();
        empty.register(&mut registry);
        assert!(!registry.methods().iter().any(|m| m.starts_with("skill.")));
    }
    #[test]
    fn bounded_discovery() {
        let (d, device) = local();
        fs::create_dir(d.path().join("bad")).unwrap();
        device.refresh();
        let report = device.report(0, 0);
        assert_eq!(report.skills.len(), 1);
        assert!(!serde_json::to_string(&report)
            .unwrap()
            .contains("private body"));
        fs::remove_file(d.path().join("report/SKILL.md")).unwrap();
        device.refresh();
        assert!(device.report(0, 0).skills.is_empty());
        for i in 0..33 {
            let n = format!("s{i}");
            fs::create_dir(d.path().join(&n)).unwrap();
            fs::write(
                d.path().join(&n).join("SKILL.md"),
                format!("---\nname: {n}\ndescription: d\n---"),
            )
            .unwrap();
        }
        device.refresh();
        assert!(device.report(0, 0).skills.is_empty());
        fs::remove_dir_all(d.path().join("s0")).unwrap();
        device.refresh();
        assert_eq!(device.report(0, 0).skills.len(), 32);
    }
    #[test]
    fn changed_references() {
        let (d, device) = local();
        let s = &device.report(0, 0).skills[0];
        let key = json!({"source":"local","name":"report","revision":s.revision});
        assert_eq!(
            device.invoke("skill.get", key.clone()).unwrap()["references"],
            json!(["references/a"])
        );
        let p = d.path().join("report/references/a");
        fs::write(&p, "other").unwrap();
        assert_eq!(
            device.invoke("skill.get", key.clone()).unwrap_err().code,
            "REVISION_CONFLICT"
        );
        fs::remove_file(&p).unwrap();
        let target = d.path().join("other");
        fs::write(&target, "secret").unwrap();
        symlink(&target, &p).unwrap();
        assert_eq!(
            device.invoke("skill.get", key.clone()).unwrap_err().code,
            "SKILL_NOT_FOUND"
        );
        fs::remove_file(&p).unwrap();
        fs::hard_link(&target, &p).unwrap();
        assert!(device.invoke("skill.get", key).is_err());
    }
}
