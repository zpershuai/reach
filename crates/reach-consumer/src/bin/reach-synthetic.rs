//! Isolated test adapter. Never accepts an arbitrary target or returns input.
#[cfg(target_os = "linux")]
fn run() -> std::io::Result<()> {
    use reach_consumer::client::{generate, Client};
    use std::{path::PathBuf, time::Duration};
    let args: Vec<_> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    if args.len() != 2 {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    if args[0] == std::path::Path::new("--generate") {
        return generate(&args[1]);
    }
    let client = Client::load(&args[0], &args[1])?;
    loop {
        client.poll(|c, bytes| {
            c.scope.operation == "login"
                && c.scope.target == "https://login.example.test/"
                && bytes == b"synthetic"
        })?;
        std::thread::sleep(Duration::from_millis(250));
    }
}
fn main() {
    #[cfg(target_os = "linux")]
    if run().is_ok() {
        return;
    }
    eprintln!("SYNTHETIC_UNAVAILABLE");
    std::process::exit(1)
}
