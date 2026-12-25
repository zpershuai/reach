//! Dedicated Linux Chrome Native Messaging host. No generic credential or browser methods.
#[cfg(target_os = "linux")]
mod linux {
    use reach_consumer::client::{generate, Client};
    use reach_rpc::credential::local::check;
    use serde_json::{json, Value};
    use std::{
        fs,
        io::{self, Write},
        os::unix::fs::MetadataExt,
        path::Path,
    };
    use zeroize::Zeroizing;
    const ALLOWED: &str = "chrome-extension://oeoadjeofgkbaagfmmkmabmaimdkccci/";
    const NAME: &str = "org.reach.private_login";
    const ROOT: &str = "/etc/reach/extension";
    const PROFILE: &str = ".config/reach-chrome";
    const HOST: &str = "/opt/reach/reach-browser";
    const TARGET: &str = match option_env!("REACH_LOGIN_ORIGIN") {
        Some(value) => value,
        None => "https://login.example.test/",
    };

    fn denied() -> io::Error {
        io::ErrorKind::PermissionDenied.into()
    }
    fn files() -> [(&'static str, String); 4] {
        [
            (
                "manifest.json",
                include_str!("../../extension/manifest.template.json"),
            ),
            ("form.js", include_str!("../../extension/form.js")),
            ("rules.json", include_str!("../../extension/rules.json")),
            ("worker.js", include_str!("../../extension/worker.js")),
        ]
        .map(|(name, source)| {
            let mut data = source.replace("https://login.example.test/", TARGET);
            if name == "manifest.json" {
                let identity: String = include_str!("../../extension/identity.pem")
                    .lines()
                    .filter(|line| !line.starts_with("-----"))
                    .collect();
                data = data.replace("{{PUBLIC_SPKI}}", &identity);
            }
            (name, data)
        })
    }
    fn manifest() -> Value {
        json!({"name":NAME,"description":"Reach private login","path":HOST,"type":"stdio","allowed_origins":[ALLOWED]})
    }
    fn private(path: &Path) -> io::Result<()> {
        let metadata = fs::symlink_metadata(path)?;
        check(
            path.is_absolute()
                && path.canonicalize()? == path
                && metadata.is_dir()
                && metadata.uid() == rustix::process::getuid().as_raw()
                && metadata.mode() & 0o077 == 0,
        )
    }
    fn profile(home: &Path) -> io::Result<()> {
        private(home)?;
        let profile = home.join(PROFILE);
        private(&profile)?;
        private(&home.join(".config/reach"))?;
        let prefs: Value = serde_json::from_slice(&fs::read(profile.join("Default/Preferences"))?)?;
        check(
            prefs["credentials_enable_service"] == false
                && prefs["profile"]["password_manager_enabled"] == false,
        )?;
        let installed: Value = serde_json::from_slice(&fs::read(
            profile.join(format!("NativeMessagingHosts/{NAME}.json")),
        )?)?;
        check(installed == manifest())?;
        for (name, data) in files() {
            let path = Path::new(ROOT).join(name);
            for item in path.ancestors() {
                let meta = fs::symlink_metadata(item)?;
                check(!meta.is_symlink() && meta.uid() == 0 && meta.mode() & 0o022 == 0)?;
            }
            check(fs::read(&path)? == data.as_bytes())?;
        }
        Ok(())
    }
    fn parent(home: &Path) -> io::Result<()> {
        let pid = rustix::process::getppid().ok_or_else(denied)?;
        let proc = std::path::PathBuf::from(format!("/proc/{}", pid.as_raw_nonzero()));
        check(fs::metadata(&proc)?.uid() == rustix::process::getuid().as_raw())?;
        let binary = fs::read_link(proc.join("exe"))?;
        check(binary.file_name() == Some("chrome".as_ref()))?;
        for path in binary.ancestors() {
            let meta = fs::symlink_metadata(path)?;
            check(!meta.is_symlink() && meta.uid() == 0 && meta.mode() & 0o022 == 0)?;
        }
        let args = fs::read_to_string(proc.join("cmdline"))?;
        validate_args(home, &args)
    }
    fn validate_args(home: &Path, raw: &str) -> io::Result<()> {
        // Preserve real argv boundaries. Chrome may also flatten argv into
        // a single process title, where a switch begins at " --".
        let mut args: Vec<_> = raw
            .split('\0')
            .filter(|a| !a.is_empty())
            .map(str::to_owned)
            .collect();
        if args.len() == 1 {
            args = raw
                .trim_end_matches('\0')
                .split(" --")
                .skip(1)
                .map(|a| format!("--{}", a))
                .collect();
        }
        for expected in [
            format!("--user-data-dir={}", home.join(PROFILE).display()),
            format!("--load-extension={ROOT}"),
            format!("--disable-extensions-except={ROOT}"),
        ] {
            let prefix = expected.split('=').next().ok_or_else(denied)?;
            let mut values = args.iter().filter(|a| a.starts_with(prefix));
            let actual = values.next().ok_or_else(denied)?;
            check(
                values.next().is_none()
                    && (actual == &expected
                        || (raw.trim_end_matches('\0').find('\0').is_none()
                            && actual
                                .strip_prefix(&expected)
                                .is_some_and(|s| s.starts_with(" https://")))),
            )?;
        }
        check(!args.iter().any(|a| {
            [
                "--remote-debugging",
                "--profile-directory",
                "--incognito",
                "--guest",
                "--disable-web-security",
                "--remote-allow-origins",
                "--disable-site-isolation-trials",
            ]
            .iter()
            .any(|flag| a.starts_with(flag))
        }))
    }
    fn receive() -> io::Result<String> {
        read_message(&io::stdin())
    }
    fn read_message(input: &impl std::os::fd::AsFd) -> io::Result<String> {
        use rustix::event::{poll, PollFd, PollFlags};
        use std::time::{Duration, Instant};
        let deadline = Instant::now() + Duration::from_secs(18);
        let exact = |mut buf: &mut [u8]| -> io::Result<()> {
            while !buf.is_empty() {
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .ok_or(io::ErrorKind::TimedOut)?;
                let timeout = remaining.try_into().map_err(|_| denied())?;
                check(poll(&mut [PollFd::new(input, PollFlags::IN)], Some(&timeout))? == 1)?;
                let n = rustix::io::read(input, &mut *buf)?;
                if n == 0 {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                buf = &mut buf[n..];
            }
            Ok(())
        };
        let mut header = [0; 4];
        exact(&mut header)?;
        let len = u32::from_ne_bytes(header) as usize;
        check((2..=28).contains(&len))?;
        let mut body = [0u8; 28];
        exact(&mut body[..len])?;
        Ok(serde_json::from_slice(&body[..len])?)
    }
    #[test]
    fn consecutive_messages_and_oversized_headers() {
        let (a, mut b) = std::os::unix::net::UnixStream::pair().unwrap();
        for message in ["poll", "success"] {
            let bytes = serde_json::to_vec(message).unwrap();
            b.write_all(&(bytes.len() as u32).to_ne_bytes()).unwrap();
            b.write_all(&bytes).unwrap();
        }
        b.write_all(&u32::MAX.to_ne_bytes()).unwrap();
        assert_eq!(read_message(&a).unwrap(), "poll");
        assert_eq!(read_message(&a).unwrap(), "success");
        assert!(read_message(&a).is_err());
    }
    #[test]
    fn check_flags_and_home_spaces() {
        let home = Path::new("/home/example user");
        let title=format!("chrome --user-data-dir={}/{} --load-extension={ROOT} --disable-extensions-except={ROOT}",home.display(),PROFILE);
        for argv in [title.clone(), title.replace(" --", "\0--")] {
            validate_args(home, &argv).unwrap();
            for flag in [
                "--guest",
                "--disable-web-security",
                "--remote-allow-origins=*",
            ] {
                assert!(validate_args(home, &format!("{argv}\0{flag}")).is_err());
            }
        }
    }
    fn send(password: Option<&str>) -> io::Result<()> {
        let data = Zeroizing::new(serde_json::to_vec(&password)?);
        let mut output = io::stdout().lock();
        output.write_all(&(data.len() as u32).to_ne_bytes())?;
        output.write_all(&data)?;
        output.flush()
    }
    pub fn run() -> io::Result<()> {
        let host = TARGET
            .strip_prefix("https://")
            .and_then(|s| s.strip_suffix('/'))
            .ok_or_else(denied)?;
        check(
            host.contains('.')
                && host.split('.').all(|label| {
                    !label.is_empty()
                        && label
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                }),
        )?;
        let args: Vec<_> = std::env::args().skip(1).collect();
        match args.as_slice() {
            [flag, path] if flag == "--generate" => return generate(Path::new(path)),
            [flag, path] if flag == "--package" => {
                let dir = Path::new(path);
                rustix::process::umask(rustix::fs::Mode::from_bits_retain(0o022));
                fs::create_dir(dir)?;
                for (name, data) in files() {
                    fs::write(dir.join(name), data)?;
                }
                fs::write(
                    dir.join(format!("{NAME}.json")),
                    serde_json::to_vec_pretty(&manifest())?,
                )?;
                return Ok(());
            }
            [origin] if origin == ALLOWED || origin == "--check" => {}
            _ => return Err(denied()),
        }
        let home = std::env::var_os("HOME").ok_or_else(denied)?;
        let home = Path::new(&home);
        profile(home)?;
        let client = Client::load(
            Path::new("/etc/reach/browser.json"),
            &home.join(".config/reach/keys"),
        )?;
        check(client.supports("login", TARGET))?;
        if args[0] == "--check" {
            return Ok(());
        }
        parent(home)?;
        loop {
            match receive() {
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
                message => check(message? == "poll")?,
            }
            client.poll(|_, secret| {
                let Ok(value) = std::str::from_utf8(secret) else {
                    return false;
                };
                if value.contains(['\r', '\n', '\0']) || send(Some(value)).is_err() {
                    return false;
                }
                receive().is_ok_and(|reply| reply == "success")
            })?;
            send(None)?;
        }
    }
}
fn main() {
    #[cfg(target_os = "linux")]
    if linux::run().is_ok() {
        return;
    }
    eprintln!("BROWSER_UNAVAILABLE");
    std::process::exit(1)
}
