//! Local-only revocation. No record selector, enumeration or export.
#[cfg(target_os = "linux")]
fn remove() -> std::io::Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let (dir, all) = match args.as_slice() {
        [dir] if dir != "--expired" => (dir, true),
        [flag, dir] if flag == "--expired" => (dir, false),
        _ => return Err(std::io::ErrorKind::InvalidInput.into()),
    };
    let mut store = reach_consumer::store::Store::load_wait(
        std::path::Path::new(&dir),
        std::time::Duration::from_secs(10),
    )?;
    while !store.cleanup(reach_rpc::credential::vault::Now::current().ms, all)? {}
    Ok(())
}
fn main() {
    #[cfg(target_os = "linux")]
    if remove().is_ok() {
        return;
    }
    eprintln!("CREDENTIAL_REMOVAL_UNCONFIRMED");
    std::process::exit(1)
}
