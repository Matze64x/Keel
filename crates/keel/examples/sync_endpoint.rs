//! The phones' endpoint with the demo app's names (`demo/src/sync.svelte.ts`), as an app's own
//! `examples/sync_endpoint.rs` runs it with its names: see `keel::sync::test_endpoint`.
//!
//! Usage: sync_endpoint <state folder>

fn main() {
    keel::sync::test_endpoint::run(keel::sync::Config {
        default_port: 47790,
        code_prefix: "KD1",
        channel_label: "keel-demo",
        service_type: "_keel-demo._tcp.local.",
        mdns_host_prefix: "keel-demo-",
        tls_name: "keel-demo",
        pair_hash_prefix: "keel-demo-pair-v2",
        thread_name: "keel-demo-sync",
    });
}
