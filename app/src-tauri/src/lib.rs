//! Keel's desktop app: the apps installed on this PC and their devices (Keel's `manager`), changed
//! only while an app is closed.

use keel::desktop::lock::AppState;
use keel::manager::{self, InstalledApp};
use serde::Serialize;
use tauri::{AppHandle, Manager};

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
    let device = |id: &str, name: &str, at: u64| Device { id: id.into(), name: name.into(), paired_at: at.saturating_mul(1000) };
    AppView {
        name: app.app.name,
        identifier: app.app.identifier,
        state,
        error,
        device_name: sync.as_ref().map(|s| s.name.clone()),
        phones: sync.as_ref().map(|s| s.phones.iter().map(|p| device(&p.id, &p.name, p.paired_at)).collect()).unwrap_or_default(),
        pcs: sync.as_ref().map(|s| s.pcs.iter().map(|p| device(&p.id, &p.name, p.paired_at)).collect()).unwrap_or_default(),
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    keel::desktop::builder(&KEEL)
        .invoke_handler(keel::generate_handler![keel_apps, keel_forget])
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
