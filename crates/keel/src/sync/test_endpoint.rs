//! The desktop app's endpoint for phones without the app around it, for end-to-end tests (the
//! apps' `tests/e2e/phone-sync.spec.ts`): pairing is open from the start, the first stdout line is
//! the pairing code; then one JSON line per event. Commands come as JSON lines on stdin.
//!
//! The app's `examples/sync_endpoint.rs` runs it with the app's names, so the test checks the
//! app's own QR prefix and data channel label against its web app:
//!
//! ```text
//! fn main() {
//!     keel::sync::test_endpoint::run(discipline_lib::KEEL.sync);
//! }
//! ```
//!
//! Usage: sync_endpoint <state folder>

use std::io::{BufRead, Write};
use std::net::{SocketAddr, UdpSocket};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use str0m::config::DtlsCert;
use str0m::{IceCreds, RtcConfig};

use super::endpoint::{Command, Endpoint, EndpointConfig, EndpointEvent};
use super::state::{hex, state_path, SyncState};
use super::{pairing_payload, Config};

/// The pairing secret, the same at every start (the test types it with the code)
pub const SECRET: &str = "E2eTestSecret0123456";

/// Serves phones until stdin closes. The state folder is the first command line argument.
pub fn run(config: Config) {
    let provider = str0m::crypto::from_feature_flags();
    provider.clone().install_process_default();
    let dir = std::env::args().nth(1).expect("a state folder");
    let path = state_path(dir.as_ref());
    let mut state = SyncState::load_or_create(&path, config.default_port, || {
        let c = provider.dtls_provider.generate_certificate().unwrap();
        (c.certificate, c.private_key)
    })
    .unwrap();
    state.name = "Test PC".into();
    let cert = DtlsCert { certificate: state.certificate_der().unwrap(), private_key: state.private_key_der().unwrap() };
    let fingerprint = {
        let mut probe = RtcConfig::new().set_dtls_cert(cert.clone()).build(Instant::now());
        hex(&probe.direct_api().local_dtls_fingerprint().bytes)
    };
    let ip = {
        let s = UdpSocket::bind("0.0.0.0:0").unwrap();
        s.connect("192.0.2.1:9").unwrap();
        s.local_addr().unwrap().ip()
    };
    let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).unwrap();
    let address = socket.local_addr().unwrap();
    let secret = SECRET;
    println!("{}", pairing_payload(config.code_prefix, address, &state.ice_ufrag, &state.ice_pass, &fingerprint, secret, &state.device_id));
    std::io::stdout().flush().unwrap();

    let ice = IceCreds { ufrag: state.ice_ufrag.clone(), pass: state.ice_pass.clone() };
    let device_id = state.device_id.clone();
    let config = EndpointConfig { channel_label: config.channel_label, cert, ice, device_id, state: Arc::new(Mutex::new(state)), save: Box::new(move |s| s.save(&path)), answers_asks: Arc::new(std::sync::atomic::AtomicBool::new(true)) };
    let out = Mutex::new(std::io::stdout());
    let events = Box::new(move |event: EndpointEvent| {
        let line = match event {
            EndpointEvent::Connected { conn, phone_id, phone_name } => json!({ "event": "connected", "conn": conn, "phoneId": phone_id, "phoneName": phone_name }),
            EndpointEvent::Message { conn, text } => json!({ "event": "message", "conn": conn, "text": text }),
            EndpointEvent::Closed { conn } => json!({ "event": "closed", "conn": conn }),
            EndpointEvent::Paired { phone_id, phone_name } => json!({ "event": "paired", "phoneId": phone_id, "phoneName": phone_name }),
            EndpointEvent::Asked { conn, phone_id, phone_name, code, same_name, replaces } => json!({ "event": "asked", "conn": conn, "phoneId": phone_id, "phoneName": phone_name, "code": code, "sameName": same_name, "replaces": replaces }),
            EndpointEvent::AskEnded { conn } => json!({ "event": "ask-ended", "conn": conn }),
        };
        let mut out = out.lock().unwrap();
        writeln!(out, "{line}").unwrap();
        out.flush().unwrap();
    });
    let endpoint = Endpoint::new(vec![socket], config, events).unwrap();
    let (commands, receiver) = mpsc::channel();
    commands.send(Command::Pairing(Some((secret.into(), Instant::now() + Duration::from_secs(600))))).unwrap();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            let conn = v["conn"].as_u64().unwrap_or(0);
            let command = match v["cmd"].as_str() {
                Some("send") => Command::Send { conn, text: v["text"].as_str().unwrap_or_default().to_string() },
                Some("close") => Command::Close { conn },
                Some("pairing") => Command::Pairing(Some((secret.into(), Instant::now() + Duration::from_secs(600)))),
                // (`answer`: "accept", "ignore" or "block"; `accept`: true or false, as before 2026-12-13)
                Some("answer") => {
                    let answer = match (v["answer"].as_str(), v["accept"].as_bool()) {
                        (Some("block"), _) => super::Answer::Block,
                        (Some("accept"), _) | (None, Some(true)) => super::Answer::Accept,
                        _ => super::Answer::Ignore,
                    };
                    Command::Answer { conn, code: v["code"].as_str().unwrap_or_default().to_string(), answer }
                }
                _ => continue,
            };
            if commands.send(command).is_err() {
                break;
            }
        }
        let _ = commands.send(Command::Stop);
    });
    endpoint.run(receiver);
}
