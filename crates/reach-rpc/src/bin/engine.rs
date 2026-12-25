//! Reach Engine service entry point.
//!
//! Parses startup configuration (one Gateway origin, Engine identifier,
//! workspace roots, timeout policy), then runs the single-Gateway Runtime with
//! the concrete loopback HTTP heartbeat and WebSocket session adapters.

use reach_rpc::{
    default_registry, EngineConfig, EngineRuntime, LocalHttpHeartbeatTransport,
    LocalWebSocketSessionTransportFactory, SystemClock, WorkspaceFilesystem, ENGINE_VERSION,
};
use std::time::Duration;

fn main() {
    let gateway_url = std::env::args().nth(1);
    if matches!(gateway_url.as_deref(), Some("--version" | "-V")) {
        println!("{ENGINE_VERSION}");
        return;
    }
    let config = match EngineConfig::parse_from_env(gateway_url.as_deref()) {
        Ok(config) => config,
        Err(_) => {
            eprintln!("CONFIGURATION_INVALID: check private Engine settings");
            std::process::exit(1);
        }
    };

    // Create the default workspace root so the first read/write succeeds out
    // of the box when no explicit root overrides are configured.
    if let Some(root) = config
        .workspaces
        .entries
        .get("default")
        .filter(|_| config.workspace_file.is_none())
        .map(|entry| &entry.root)
    {
        if let Err(_) = std::fs::create_dir_all(root) {
            eprintln!("WORKSPACE_CREATE_FAILED: check directory permissions");
            std::process::exit(1);
        }
    }

    let workspace = WorkspaceFilesystem::new(config.workspaces.roots());
    let hardware = reach_rpc::runtime::hardware::detect_hardware();
    let heartbeat = LocalHttpHeartbeatTransport::new(
        config.gateway.clone(),
        &config.engine_id,
        config.timeouts.connection_timeout,
    )
    .with_hardware(hardware);
    #[allow(unused_mut)]
    let mut registry = default_registry();
    #[cfg(not(target_os = "linux"))]
    if std::env::var_os("REACH_VAULT_REGISTRY").is_some() {
        eprintln!("CREDENTIAL_PLATFORM_UNSUPPORTED");
    }
    #[cfg(target_os = "linux")]
    if let Some(path) = std::env::var_os("REACH_VAULT_REGISTRY") {
        if reach_rpc::credential::engine::register(
            &mut registry,
            std::path::Path::new(&path),
            &config.engine_id,
        )
        .is_err()
        {
            eprintln!("CREDENTIAL_CONFIGURATION_INVALID");
            std::process::exit(1);
        }
    }
    let roots = reach_rpc::skills::Roots::configured();
    if roots.validate(&config.workspaces).is_err() {
        eprintln!("CONFIGURATION_INVALID: check skill directories");
        std::process::exit(1);
    }
    #[cfg(unix)]
    let skills = reach_rpc::skills::device::Device::new(roots).unwrap_or_else(|_| {
        eprintln!("CONFIGURATION_INVALID: cannot open skill directories");
        std::process::exit(1);
    });
    #[cfg(unix)]
    skills.register(&mut registry);
    #[cfg(unix)]
    let _skill_worker = skills.start(config.gateway.clone());
    reach_rpc::process::install_shutdown_handlers();
    let mut runtime = EngineRuntime::new(
        config.clone(),
        workspace,
        registry,
        Box::new(heartbeat),
        Box::new(LocalWebSocketSessionTransportFactory),
        Box::new(SystemClock),
        Box::new(|duration| {
            let deadline = std::time::Instant::now() + duration;
            while std::time::Instant::now() < deadline && !reach_rpc::process::shutdown_requested()
            {
                std::thread::sleep(
                    Duration::from_millis(100)
                        .min(deadline.saturating_duration_since(std::time::Instant::now())),
                );
            }
        }),
    );

    if let Some(update) = config.update.clone() {
        match reach_rpc::runtime::update::EngineUpdater::new(update) {
            Ok(updater) => runtime.set_updater(Box::new(updater)),
            Err(_) => {
                eprintln!("UPDATE_CONFIGURATION_INVALID");
                std::process::exit(1);
            }
        }
    }

    println!(
        "Reach engine v{} heartbeating configured Gateway",
        ENGINE_VERSION
    );
    if let Err(_) = runtime.run() {
        eprintln!("ENGINE_RUNTIME_FAILED");
        std::process::exit(1);
    }
}
