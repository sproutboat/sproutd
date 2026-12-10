//! What a binary built on this crate shares: the configuration read from the environment and the subcommands every build
//! answers. `main.rs` is the open binary; a control plane's own binary calls the same functions, so the two cannot drift.

use crate::util::{js_len, js_trim, parse_int_octal};
use crate::{Config, DEFAULT_RECONCILE_MS, DEFAULT_TAIL_HANDSHAKE};

pub fn env(name: &str, default: &str) -> String {
    std::env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
}

pub fn fail(message: String) -> ! {
    eprintln!("adapter: {message}");
    std::process::exit(1);
}

/// `SPROUTD_AGENT_HOST_ID`, when set.
pub fn host_id_from_env() -> Option<String> {
    std::env::var("SPROUTD_AGENT_HOST_ID").ok().filter(|v| !v.is_empty())
}

/// The subcommands every build answers; returns only when `args[1]` is none of them.
pub fn common_subcommands(args: &[String]) {
    if args.get(1).map(String::as_str) == Some("install-secrets-kek") {
        crate::kek::main(&args[2..]);
    }
    // Started by sproutd's fork server as an app's own uid, never by the agent (helper.rs).
    if args.get(1).map(String::as_str) == Some("data-helper") {
        crate::helper::main(&args[2..]);
    }
}

/// The configuration from the environment (the token from `SPROUTD_ADAPTER_TOKEN_FILE`), with `host_id` as given; exits on a bad
/// token file. Creates the state directory when it does not exist.
pub fn config_from_env(host_id: Option<String>) -> Config {
    let token_file = std::env::var("SPROUTD_ADAPTER_TOKEN_FILE").unwrap_or_else(|_| "/etc/sproutd/adapter.token".into());
    let raw = std::fs::read(&token_file).unwrap_or_else(|e| fail(format!("{token_file}: {e}")));
    let token = js_trim(&String::from_utf8_lossy(&raw)).to_string();
    if js_len(&token) < 32 {
        fail(format!("{token_file}: token must be at least 32 characters"));
    }
    let socket_mode = match std::env::var("SPROUTD_ADAPTER_SOCKET_MODE") {
        Ok(v) if !v.is_empty() => parse_int_octal(&v),
        _ => Some(0o660),
    };
    let config = Config {
        admin_socket: env("SPROUTD_ADMIN_SOCKET", "/run/sproutd/admin.sock"),
        listen: env("SPROUTD_ADAPTER_SOCKET", "/run/sproutd/adapter.sock"),
        token,
        state_dir: env("SPROUTD_ADAPTER_STATE", "/var/lib/sproutd-adapter"),
        sproutd_state: env("SPROUTD_STATE", "/var/lib/sproutd"),
        socket_mode,
        tail_handshake: std::env::var("SPROUTD_ADAPTER_TAIL_HANDSHAKE_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
            .map_or(DEFAULT_TAIL_HANDSHAKE, std::time::Duration::from_millis),
        host_id,
        reconcile_ms: std::env::var("SPROUTD_AGENT_RECONCILE_MS").ok().and_then(|v| v.trim().parse().ok()).unwrap_or(DEFAULT_RECONCILE_MS),
        assets_dir: std::env::var("SPROUTD_AGENT_ASSETS_DIR").ok().filter(|v| !v.is_empty()),
        edge_routes: std::env::var("SPROUTD_AGENT_EDGE_ROUTES").ok().filter(|v| !v.is_empty()),
        data: Default::default(),
    };
    if std::fs::metadata(&config.state_dir).is_err() {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o750)
            .create(&config.state_dir)
            .unwrap_or_else(|e| fail(format!("{}: {e}", config.state_dir)));
    }
    config
}
