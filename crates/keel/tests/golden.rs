//! What is on users' devices and on the wire, pinned against the apps' own builds from before Keel:
//! - `fixtures/sync-new-<app>.json`: the `sync.json` each app's own code (its `sync_endpoint`
//!   example) created, with the computer's name replaced by "Test PC" (a throwaway key, never paired);
//! - `fixtures/qr-<app>.txt`: the pairing code that same program printed for that file (the address
//!   replaced by 192.168.1.10:47680);
//! - `fixtures/sync-paired-discipline.json`: a file with paired phones and PCs, and
//!   `fixtures/sync-before-pcs-discipline.json`: one from before PCs synced (no `tcpPort`, no `pcs`).
#![cfg(feature = "sync")]

use std::net::SocketAddr;
use std::time::Instant;

use keel::sync::pcs::pairing_code;
use keel::sync::state::{fingerprint, hex, state_path, SyncState};
use keel::sync::{pairing_payload, Config};
use str0m::config::DtlsCert;
use str0m::RtcConfig;

/// Each app's names, exactly as the app passes them (and as its code had them before Keel)
const APPS: [(&str, Config); 4] = [
    (
        "discipline",
        Config {
            default_port: 47680,
            code_prefix: "DS1",
            channel_label: "discipline",
            service_type: "_discipline._tcp.local.",
            mdns_host_prefix: "discipline-",
            tls_name: "discipline",
            pair_hash_prefix: "discipline-pair-v2",
            thread_name: "discipline-sync",
        },
    ),
    (
        "cashguard",
        Config {
            default_port: 47652,
            code_prefix: "CG1",
            channel_label: "cashguard",
            service_type: "_cashguard._tcp.local.",
            mdns_host_prefix: "cashguard-",
            tls_name: "cashguard",
            pair_hash_prefix: "cashguard-pair-v2",
            thread_name: "cashguard-sync",
        },
    ),
    (
        "cogito",
        Config {
            default_port: 47720,
            code_prefix: "CO1",
            channel_label: "cogito",
            service_type: "_cogito._tcp.local.",
            mdns_host_prefix: "cogito-",
            tls_name: "cogito",
            pair_hash_prefix: "cogito-pair-v2",
            thread_name: "cogito-sync",
        },
    ),
    (
        "clavile",
        Config {
            default_port: 47750,
            code_prefix: "CL1",
            channel_label: "clavile",
            service_type: "_clavile._tcp.local.",
            mdns_host_prefix: "clavile-",
            tls_name: "clavile",
            pair_hash_prefix: "clavile-pair-v2",
            thread_name: "clavile-sync",
        },
    ),
];

fn fixture(name: &str) -> String {
    std::fs::read_to_string(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

/// Saves the state as the app does and returns the file's text.
fn saved(state: &SyncState) -> String {
    let dir = tempfile::tempdir().unwrap();
    let path = state_path(dir.path());
    state.save(&path).unwrap();
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn the_state_file_is_sync_json_in_the_data_folder() {
    assert_eq!(state_path("/data/Discipline-data".as_ref()), std::path::PathBuf::from("/data/Discipline-data/sync.json"));
}

#[test]
fn each_apps_sync_json_loads_and_is_written_back_byte_for_byte() {
    for (app, config) in APPS {
        let text = fixture(&format!("sync-new-{app}.json"));
        let dir = tempfile::tempdir().unwrap();
        let path = state_path(dir.path());
        std::fs::write(&path, &text).unwrap();
        let state = SyncState::load_or_create(&path, config.default_port, || panic!("{app}: must load, not create")).unwrap();
        assert_eq!((state.port, state.tcp_port), (config.default_port, config.default_port), "{app}");
        assert_eq!(state.name, "Test PC");
        assert_eq!(saved(&state), text, "{app}");
    }
}

#[test]
fn paired_phones_and_pcs_load_and_a_pcs_last_address_becomes_its_first_address() {
    let text = fixture("sync-paired-discipline.json");
    let state = SyncState::parse(&text, 47680).unwrap();
    assert_eq!((state.port, state.tcp_port), (47681, 47682));
    assert_eq!(state.phones[0].name, "Grüße phone");
    let addresses = |i: usize| state.pcs[i].addresses.0.iter().map(|a| a.address.clone()).collect::<Vec<_>>();
    assert_eq!(addresses(0), ["192.168.1.20:47680"]);
    assert!(addresses(1).is_empty());
    // written back as it was, plus `addresses` (2026-12-13); `lastAddress` stays for older versions
    let mut expected: serde_json::Value = serde_json::from_str(&text).unwrap();
    for pc in expected["pcs"].as_array_mut().unwrap() {
        let pc = pc.as_object_mut().unwrap();
        match pc.get("lastAddress").and_then(|a| a.as_str()).map(str::to_string) {
            Some(address) => {
                pc.insert("addresses".into(), serde_json::json!([{ "address": address, "lastUsed": 0, "lastSeen": 0 }]));
            }
            None => {
                pc.remove("lastAddress");
            }
        }
    }
    assert_eq!(serde_json::from_str::<serde_json::Value>(&saved(&state)).unwrap(), expected);
    // and loads again as saved
    assert_eq!(saved(&SyncState::parse(&saved(&state), 47680).unwrap()), saved(&state));
}

#[test]
fn a_file_from_before_pcs_synced_gets_the_apps_default_tcp_port() {
    let text = fixture("sync-before-pcs-discipline.json");
    for (app, config) in APPS {
        let state = SyncState::parse(&text, config.default_port).unwrap();
        assert_eq!(state.tcp_port, config.default_port, "{app}");
        assert!(state.pcs.is_empty());
        assert_eq!(state.phones.len(), 1);
    }
    // written back with every field (as the apps' strict and lenient versions both read it)
    let written = saved(&SyncState::parse(&text, 47680).unwrap());
    let mut expected: serde_json::Value = serde_json::from_str(&text).unwrap();
    expected["tcpPort"] = 47680.into();
    expected["pcs"] = serde_json::json!([]);
    assert_eq!(serde_json::from_str::<serde_json::Value>(&written).unwrap(), expected);
    let position = |key: &str| written.find(&format!("\"{key}\"")).unwrap();
    assert!(position("port") < position("tcpPort") && position("tcpPort") < position("phones") && position("phones") < position("pcs"));
}

#[test]
fn a_damaged_or_incomplete_file_is_refused() {
    let text = fixture("sync-new-discipline.json");
    assert!(SyncState::parse(&text.replace("\"iceUfrag\"", "\"ufrag\""), 47680).is_err());
    assert!(SyncState::parse("[]", 47680).is_err());
    assert!(SyncState::parse("{", 47680).is_err());
}

#[test]
fn the_pairing_qr_code_is_what_each_app_showed_for_its_identity() {
    str0m::crypto::from_feature_flags().install_process_default();
    for (app, config) in APPS {
        let state = SyncState::parse(&fixture(&format!("sync-new-{app}.json")), config.default_port).unwrap();
        let der = state.certificate_der().unwrap();
        // the DTLS fingerprint phones pin, and the TLS one PCs pin: one value
        let cert = DtlsCert { certificate: der.clone(), private_key: state.private_key_der().unwrap() };
        let dtls = hex(&RtcConfig::new().set_dtls_cert(cert).build(Instant::now()).direct_api().local_dtls_fingerprint().bytes);
        assert_eq!(dtls, fingerprint(&der), "{app}");
        let address: SocketAddr = "192.168.1.10:47680".parse().unwrap();
        let payload = pairing_payload(config.code_prefix, address, &state.ice_ufrag, &state.ice_pass, &dtls, keel::sync::test_endpoint::SECRET, &state.device_id);
        assert_eq!(format!("{payload}\n"), fixture(&format!("qr-{app}.txt")), "{app}");
    }
}

#[test]
fn the_pc_pairing_code_is_each_apps() {
    // sha256("<app>-pair-v2|dialerId|dialerFp|serverId|serverFp|dialerNonce|serverNonce"), first 8 hex % 10^6
    // (expected values computed outside Rust)
    let expected = [("discipline", "784 248"), ("cashguard", "742 510"), ("cogito", "146 864"), ("clavile", "804 724")];
    for ((app, config), (expected_app, code)) in APPS.into_iter().zip(expected) {
        assert_eq!(app, expected_app);
        let (a, b) = ("aa".repeat(32), "bb".repeat(32));
        let got = pairing_code(config.pair_hash_prefix, ("000000000000000a", &a), ("000000000000000b", &b), &"11".repeat(32), &"22".repeat(32));
        assert_eq!(got, code, "{app}");
    }
}

#[test]
fn the_names_follow_one_pattern_per_app() {
    // (a check against typos: the values stay literal in each app)
    for (app, c) in APPS {
        assert_eq!(c.channel_label, app);
        assert_eq!(c.tls_name, app);
        assert_eq!(c.service_type, format!("_{app}._tcp.local."));
        assert_eq!(c.mdns_host_prefix, format!("{app}-"));
        assert_eq!(c.pair_hash_prefix, format!("{app}-pair-v2"));
        assert_eq!(c.thread_name, format!("{app}-sync"));
    }
}

/// `keel::known` (what the apps assert their `KEEL` against) is exactly the pinned table, with each
/// app's portable folder; and every TLS name is one rustls accepts (an invalid one fails each dial).
#[test]
fn the_known_configs_are_the_pinned_ones() {
    let known = [("discipline", keel::known::DISCIPLINE, "Discipline-data"), ("cashguard", keel::known::CASHGUARD, "CashGuard-data"), ("cogito", keel::known::COGITO, "Cogito-data"), ("clavile", keel::known::CLAVILE, "Clavile-data")];
    for ((app, config), (known_app, known_config, portable)) in APPS.iter().zip(known) {
        assert_eq!(*app, known_app);
        assert_eq!(*config, known_config.sync, "{app}");
        assert_eq!(known_config.desktop.portable_dir, portable, "{app}");
        assert!(rustls::pki_types::ServerName::try_from(config.tls_name).is_ok(), "{app}");
    }
}

/// Cartula, begun on Keel (no build from before it to pin against): its literal values, its names in
/// the same pattern, and nothing it shares with the other apps (port, QR prefix or any name).
#[test]
fn cartula_is_pinned_and_apart_from_the_other_apps() {
    let c = keel::known::CARTULA;
    assert_eq!(c.desktop.portable_dir, "Cartula-data");
    assert_eq!(
        c.sync,
        Config {
            default_port: 47780,
            code_prefix: "CA1",
            channel_label: "cartula",
            service_type: "_cartula._tcp.local.",
            mdns_host_prefix: "cartula-",
            tls_name: "cartula",
            pair_hash_prefix: "cartula-pair-v2",
            thread_name: "cartula-sync",
        }
    );
    assert!(rustls::pki_types::ServerName::try_from(c.sync.tls_name).is_ok());
    let names = |c: &Config| [c.code_prefix, c.channel_label, c.service_type, c.mdns_host_prefix, c.tls_name, c.pair_hash_prefix, c.thread_name];
    for (app, other) in APPS {
        assert_ne!(c.sync.default_port, other.default_port, "{app}");
        for (mine, theirs) in names(&c.sync).into_iter().zip(names(&other)) {
            assert_ne!(mine, theirs, "{app}");
        }
    }
}
