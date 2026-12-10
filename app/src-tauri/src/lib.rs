//! Keel's desktop app: the apps installed on this PC and their devices (Keel's `manager`), changed
//! only while an app is closed.

use std::collections::HashMap;
use std::sync::Mutex;

use keel::desktop::lock::AppState;
use keel::manager::{self, InstalledApp, PhoneServer};
use keel::sync::endpoint::EndpointEvent;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

/// Keel's names: literal, as on users' devices and on the wire once released (never change them)
pub const KEEL: keel::Config = keel::Config {
    desktop: keel::desktop::Config { portable_dir: "Keel-data" },
    sync: keel::sync::Config {
        default_port: 47600,
        code_prefix: "KL1",
        channel_label: "keel",
        service_type: "_keel._tcp.local.",
        mdns_host_prefix: "keel-",
        tls_name: "keel",
        pair_hash_prefix: "keel-pair-v2",
        thread_name: "keel-sync",
    },
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    id: String,
    name: String,
    /// ms since 1970
    paired_at: u64,
    /// A PC's certificate fingerprint (the key it's recognized by); phones: null
    fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    name: &'static str,
    identifier: &'static str,
    /// "closed", "running" or "unknown" (never ran with a version that tells)
    state: &'static str,
    /// Why its sync settings can't be shown
    error: Option<String>,
    /// This PC's name in that app (null: it never synced)
    device_name: Option<String>,
    /// This PC's identity in that app, for other PCs' Keel (null: it never synced)
    device_id: Option<String>,
    fingerprint: Option<String>,
    tcp_port: Option<u16>,
    /// What a phone needs to reach that app here (as in its QR code)
    udp_port: Option<u16>,
    ice_ufrag: Option<String>,
    ice_pass: Option<String>,
    phones: Vec<Device>,
    pcs: Vec<Device>,
}

fn view(app: InstalledApp) -> AppView {
    let state = match app.state {
        AppState::Closed => "closed",
        AppState::Running => "running",
        AppState::Unknown => "unknown",
    };
    let (error, sync) = match app.sync {
        Ok(sync) => (None, sync),
        Err(e) => (Some(e), None),
    };
    let device = |id: &str, name: &str, at: u64, fingerprint: Option<&str>| Device {
        id: id.into(),
        name: name.into(),
        paired_at: at.saturating_mul(1000),
        fingerprint: fingerprint.map(str::to_string),
    };
    AppView {
        name: app.app.name,
        identifier: app.app.identifier,
        state,
        error,
        device_name: sync.as_ref().map(|s| s.name.clone()),
        device_id: sync.as_ref().map(|s| s.device_id.clone()),
        fingerprint: sync.as_ref().and_then(|s| s.certificate_der()).map(|der| keel::sync::state::fingerprint(&der)),
        tcp_port: sync.as_ref().map(|s| s.tcp_port),
        udp_port: sync.as_ref().map(|s| s.port),
        ice_ufrag: sync.as_ref().map(|s| s.ice_ufrag.clone()),
        ice_pass: sync.as_ref().map(|s| s.ice_pass.clone()),
        phones: sync.as_ref().map(|s| s.phones.iter().map(|p| device(&p.id, &p.name, p.paired_at, None)).collect()).unwrap_or_default(),
        pcs: sync.as_ref().map(|s| s.pcs.iter().map(|p| device(&p.id, &p.name, p.paired_at, Some(&p.fingerprint))).collect()).unwrap_or_default(),
    }
}

fn data_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().data_dir().map_err(|e| format!("Can't find the apps' data folder: {e}"))
}

/// The apps installed on this PC (portable copies aren't found), with their devices
#[tauri::command(async)]
fn keel_apps(app: AppHandle) -> Result<Vec<AppView>, String> {
    Ok(manager::installed(&data_root(&app)?).into_iter().map(view).collect())
}

/// Removes a paired phone or PC from a closed app
#[tauri::command(async)]
fn keel_forget(app: AppHandle, identifier: String, kind: String, id: String) -> Result<(), String> {
    let root = data_root(&app)?;
    let known = keel::known::APPS.iter().find(|a| a.identifier == identifier).ok_or("Unknown app.")?;
    manager::change(known, &root.join(known.identifier), |s| match kind.as_str() {
        "phone" => s.forget_phone(&id),
        _ => s.forget_pc(&id),
    })
    .map_err(|e| e.to_string())
}

/// Another PC's app, as its Keel described it, to pair with this PC's copy of the app
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherPc {
    id: String,
    name: String,
    fingerprint: String,
    /// "ip:port" (its app's TCP port)
    last_address: Option<String>,
}

/// Pairs a closed app with another PC's copy of it (as the 6-digit pairing would): it accepts that
/// PC's key from now on and dials it. The other PC's Keel does the same on its side.
#[tauri::command(async)]
fn keel_link_pc(app: AppHandle, identifier: String, pc: OtherPc) -> Result<(), String> {
    // (from another PC's Keel: checked as the apps check what another PC sends when pairing)
    let hex = |text: &str, len: usize| text.len() == len && text.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    if !hex(&pc.id, 16) || !hex(&pc.fingerprint, 64) {
        return Err("That PC's identity isn't valid.".into());
    }
    let name: String = pc.name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
    let name = if name.is_empty() { "PC".to_string() } else { name };
    let root = data_root(&app)?;
    let known = keel::known::APPS.iter().find(|a| a.identifier == identifier).ok_or("Unknown app.")?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    manager::change(known, &root.join(known.identifier), |s| {
        if let Some(known) = s.pcs.iter_mut().find(|p| p.id == pc.id && p.fingerprint == pc.fingerprint) {
            // (paired already: only a newer address)
            if pc.last_address.is_none() || known.last_address == pc.last_address {
                return false;
            }
            known.last_address = pc.last_address;
            return true;
        }
        s.pair_pc(keel::sync::state::PairedPc { id: pc.id, name, fingerprint: pc.fingerprint, paired_at: now, last_address: pc.last_address });
        true
    })
    .map_err(|e| e.to_string())
}

fn known(identifier: &str) -> Result<&'static keel::known::KnownApp, String> {
    keel::known::APPS.iter().find(|a| a.identifier == identifier).ok_or_else(|| "Unknown app.".into())
}

fn is_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// A phone another PC's Keel gives this PC's copy of an app (its id, name and token's hash)
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherPhone {
    id: String,
    name: String,
    token_hash: String,
}

/// Adds a phone to a closed app: it's accepted by its token from now on
#[tauri::command(async)]
fn keel_link_phone(app: AppHandle, identifier: String, phone: OtherPhone) -> Result<(), String> {
    if !is_hex(&phone.id, 16) || !is_hex(&phone.token_hash, 64) {
        return Err("That phone's identity isn't valid.".into());
    }
    let name: String = phone.name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
    let known = known(&identifier)?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    manager::link_phone(known, &data_root(&app)?.join(known.identifier), &phone.id, if name.is_empty() { "Phone" } else { &name }, &phone.token_hash, now).map_err(|e| e.to_string())
}

/// The apps Keel answers phones for right now, by identifier
#[derive(Default)]
struct Serving(Mutex<HashMap<String, PhoneServer>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ServingInfo {
    address: String,
    device_id: String,
    name: String,
    fingerprint: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PhoneEvent {
    identifier: String,
    /// "connected", "message" or "closed"
    event: &'static str,
    conn: u64,
    phone_id: Option<String>,
    phone_name: Option<String>,
    text: Option<String>,
}

/// Answers phones in a closed app's place (until `keel_phones_stop`): events `keel-phone`
#[tauri::command(async)]
fn keel_phones_serve(app: AppHandle, serving: State<'_, Serving>, identifier: String) -> Result<ServingInfo, String> {
    let known = known(&identifier)?;
    let dir = data_root(&app)?.join(known.identifier);
    let emitter = app.clone();
    let id = identifier.clone();
    let events = Box::new(move |event: EndpointEvent| {
        let e = |event, conn, phone_id: Option<String>, phone_name: Option<String>, text: Option<String>| PhoneEvent { identifier: id.clone(), event, conn, phone_id, phone_name, text };
        let payload = match event {
            EndpointEvent::Connected { conn, phone_id, phone_name } => e("connected", conn, Some(phone_id), Some(phone_name), None),
            EndpointEvent::Message { conn, text } => e("message", conn, None, None, Some(text)),
            EndpointEvent::Closed { conn } => e("closed", conn, None, None, None),
            EndpointEvent::Paired { .. } => return,
        };
        let _ = emitter.emit("keel-phone", payload);
    });
    let mut servers = serving.0.lock().unwrap();
    servers.remove(&identifier);
    let server = manager::serve_phones(known, &dir, events).map_err(|e| e.to_string())?;
    let info = ServingInfo { address: server.address.to_string(), device_id: server.device_id.clone(), name: server.name.clone(), fingerprint: server.fingerprint.clone() };
    servers.insert(identifier, server);
    Ok(info)
}

#[tauri::command(async)]
fn keel_phones_stop(serving: State<'_, Serving>, identifier: String) {
    // (dropping it stops it and releases the app's lock)
    let server = serving.0.lock().unwrap().remove(&identifier);
    drop(server);
}

#[tauri::command(async)]
fn keel_phone_send(serving: State<'_, Serving>, identifier: String, conn: u64, text: String) -> Result<(), String> {
    serving.0.lock().unwrap().get(&identifier).ok_or("Not answering phones for that app.")?.send(conn, text);
    Ok(())
}

#[tauri::command(async)]
fn keel_phone_close(serving: State<'_, Serving>, identifier: String, conn: u64) {
    if let Some(server) = serving.0.lock().unwrap().get(&identifier) {
        server.close(conn);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    keel::desktop::builder(&KEEL)
        .manage(Serving::default())
        .invoke_handler(keel::generate_handler![keel_apps, keel_forget, keel_link_pc, keel_link_phone, keel_phones_serve, keel_phones_stop, keel_phone_send, keel_phone_close])
        .run(tauri::generate_context!())
        .expect("error while running Keel");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keel_config_is_unchanged() {
        assert_eq!(KEEL, keel::known::KEEL);
    }
}
