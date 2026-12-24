use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

macro_rules! dto {
 ($name:ident {$($k:ident:$t:ty),*}) => {
 #[derive(Debug,Clone,Serialize,Deserialize,PartialEq,Eq)]
 #[serde(deny_unknown_fields)]
 pub struct $name {$(pub $k:$t),*}
 }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Local,
    Managed,
}
dto!(FileEntry {
    path: String,
    content: String
});
dto!(Key {
    source: Source,
    name: String,
    revision: String
});
dto!(Summary {
    source: Source,
    name: String,
    revision: String,
    description: String
});
dto!(Reference {
    source: Source,
    name: String,
    revision: String,
    path: String
});
dto!(Manifest{source:Source,name:String,revision:String,content:String,references:Vec<String>});
dto!(Text {
    source: Source,
    name: String,
    revision: String,
    path: String,
    content: String
});
dto!(List{skills:Vec<Summary>});
dto!(Report{sequence:u64,local:bool,managed:bool,skills:Vec<Summary>,applied:u64,errors:Vec<String>});
dto!(Download {
    generation: u64,
    name: String,
    revision: String
});
dto!(Target{name:String,revision:Option<String>});
dto!(Plan{sequence:u64,generation:u64,targets:Vec<Target>});
pub fn valid_name(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
pub fn valid_revision(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
pub fn valid_reference(s: &str) -> bool {
    s.starts_with("references/")
        && s.len() <= 256
        && s.split('/').count() <= 8
        && s.split('/').all(|p| {
            !p.is_empty()
                && !p.starts_with('.')
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
}
impl Plan {
    pub fn parse(data: &[u8]) -> Option<Self> {
        let v: serde_json::Value = serde_json::from_slice(data).ok()?;
        if v["targets"]
            .as_array()?
            .iter()
            .any(|t| t.get("revision").is_none())
        {
            return None;
        }
        let plan: Self = serde_json::from_value(v).ok()?;
        let mut names = BTreeSet::new();
        (plan.targets.len() <= 32
            && plan.targets.iter().all(|t| {
                valid_name(&t.name)
                    && names.insert(t.name.clone())
                    && t.revision.as_deref().is_none_or(valid_revision)
            }))
        .then_some(plan)
    }
}
pub fn package(source: Source, files: &mut [FileEntry]) -> Option<Summary> {
    if !(1..=16).contains(&files.len()) {
        return None;
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let mut hash = Sha256::new();
    let mut seen = BTreeSet::new();
    let mut size = 0;
    for f in files.iter() {
        size += f.content.len();
        if size > 32768
            || f.content.contains('\0')
            || (f.path != "SKILL.md" && !valid_reference(&f.path))
            || !seen.insert(f.path.to_ascii_lowercase())
        {
            return None;
        }
        for part in [&f.path, &f.content] {
            hash.update((part.len() as u32).to_be_bytes());
            hash.update(part.as_bytes());
        }
    }
    let mut lines = files[0].content.lines();
    if files[0].path != "SKILL.md" || lines.next()? != "---" {
        return None;
    }
    let mut meta = BTreeMap::new();
    loop {
        let line = lines.next()?;
        if line == "---" {
            break;
        }
        let (k, v) = line.split_once(':')?;
        let v = v.trim();
        if k.is_empty()
            || !k
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            || v.is_empty()
            || v.starts_with(['[', ']', '{', '}', '|', '>', '&', '*', '!'])
            || meta.insert(k, v).is_some()
        {
            return None;
        }
    }
    let name = *meta.get("name")?;
    let description = *meta.get("description")?;
    if !valid_name(name)
        || description.len() > 256
        || description.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    Some(Summary {
        source,
        name: name.into(),
        description: description.into(),
        revision: format!("{:x}", hash.finalize()),
    })
}
pub fn params(method: &str, v: serde_json::Value) -> Option<Option<Reference>> {
    let p = match method {
        "skill.list" if v.as_object()?.is_empty() => return Some(None),
        "skill.get" => {
            let k: Key = serde_json::from_value(v).ok()?;
            Reference {
                source: k.source,
                name: k.name,
                revision: k.revision,
                path: String::new(),
            }
        }
        "skill.read_file" => {
            let p: Reference = serde_json::from_value(v).ok()?;
            if !valid_reference(&p.path) {
                return None;
            }
            p
        }
        _ => return None,
    };
    (valid_name(&p.name) && valid_revision(&p.revision)).then_some(Some(p))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, Value};
    #[test]
    fn contract() {
        let f: Value = serde_json::from_str(include_str!("../../../fixtures/skills.json")).unwrap();
        let mut files: Vec<FileEntry> = from_value(f["files"].clone()).unwrap();
        files.reverse();
        let entry = package(Source::Local, &mut files).unwrap();
        assert_eq!(entry.revision, f["key"]["revision"]);
        files[1].content.push('!');
        assert_ne!(package(Source::Local, &mut files).unwrap(), entry);
        for p in f["invalid"].as_array().unwrap() {
            assert!(!valid_reference(p.as_str().unwrap()));
        }
        let k = &f["key"];
        let mut r = k.clone();
        r["path"] = json!("references/a.md");
        assert!(params("skill.list", json!({})).is_some());
        assert!(params("skill.get", k.clone()).is_some());
        assert!(params("skill.read_file", r.clone()).is_some());
        for mut bad in [json!({}), r, json!(null)] {
            assert!(params("skill.get", bad.clone()).is_none());
            bad["revision"] = Value::Null;
            assert!(params("skill.get", bad).is_none());
        }
        let report: Report = from_value(f["report"].clone()).unwrap();
        assert_eq!(serde_json::to_value(&report).unwrap(), f["report"]);
        let plan = Plan::parse(f["plan"].to_string().as_bytes()).unwrap();
        assert_eq!(serde_json::to_value(plan).unwrap(), f["plan"]);
        let mut missing = f["plan"].clone();
        missing["targets"][0]
            .as_object_mut()
            .unwrap()
            .remove("revision");
        assert!(Plan::parse(missing.to_string().as_bytes()).is_none());
        let mut big = report;
        big.skills = vec![
            Summary {
                name: "a".repeat(64),
                description: "\"".repeat(256),
                ..entry
            };
            64
        ];
        assert!(serde_json::to_vec(&big).unwrap().len() < 65536);
    }
}

#[cfg(unix)]
pub mod device;

use std::path::PathBuf;
#[derive(Default)]
pub struct Roots {
    pub local: Option<PathBuf>,
    pub managed: Option<PathBuf>,
}
impl Roots {
    pub fn configured() -> Self {
        Self {
            local: std::env::var_os("REACH_LOCAL_SKILLS_DIR").map(Into::into),
            managed: std::env::var_os("REACH_MANAGED_SKILLS_DIR").map(Into::into),
        }
    }
    pub fn validate(
        &self,
        workspaces: &crate::workspace_config::WorkspaceSet,
    ) -> Result<(), String> {
        let mut protected = Vec::<PathBuf>::new();
        for path in self.local.iter().chain(&self.managed) {
            let error = "invalid or overlapping skill directories";
            if !cfg!(unix)
                || !path.is_absolute()
                || !path.is_dir()
                || path.canonicalize().as_ref().ok() != Some(path)
            {
                return Err(error.into());
            }
            for root in workspaces
                .entries
                .values()
                .map(|w| &w.root)
                .chain(&protected)
            {
                let root = root.canonicalize().map_err(|_| error)?;
                if path.starts_with(&root) || root.starts_with(path) {
                    return Err(error.into());
                }
            }
            protected.push(path.clone());
        }
        Ok(())
    }
}
