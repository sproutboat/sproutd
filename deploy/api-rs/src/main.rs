use sproutd_api::cli::{common_subcommands, config_from_env, fail, host_id_from_env};
use sproutd_api::{serve, Adapter};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    common_subcommands(&args);
    // The host id: `SPROUTD_AGENT_HOST_ID`, else the one the records store mints and keeps.
    let config = config_from_env(host_id_from_env());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap_or_else(|e| fail(e.to_string()));
    let line = serde_json::json!({ "adapter": "listening", "socket": config.listen, "admin": config.admin_socket });
    let adapter = Adapter::new(config);
    runtime.block_on(async {
        let listener = adapter.listen().unwrap_or_else(|e| fail(e.to_string()));
        println!("{line}");
        // The agent's start pass runs once the listener is up (so /v1/health answers meanwhile) and says when it is done.
        let agent = adapter.clone();
        tokio::spawn(async move { println!("{}", agent.start_reconciler().await) });
        serve(adapter, listener).await;
    });
}
