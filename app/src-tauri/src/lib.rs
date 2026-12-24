//! Keel's desktop app: the apps installed on this PC and their devices (Keel's `manager`), changed
//! only while an app is closed.

use std::collections::HashMap;
use std::sync::Mutex;

use keel::desktop::lock::AppState;
use keel::manager::{self, InstalledApp, PhoneServer};
use keel::sync::endpoint::EndpointEvent;
use keel::sync::state::DatasetMirror;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

/// Keel's names: literal, as on users' devices and on the wire once released (never change them)
pub const KEEL: keel::Config = keel::Config {
    // (never portable: it starts at login, sits in the tray and finds the installed apps)
    desktop: keel::desktop::Config { portable_dir: "" },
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
    /// The app's data set as it mirrors it (null: not yet, or a version from before 2026-12-11)
    dataset: Option<DatasetMirror>,
    /// Every profile's data set as the app mirrors them (null: not known, a version from before 2026-12-15)
    profiles: Option<Vec<DatasetMirror>>,
    /// Keel answers phones in its place right now
    served: bool,
    /// Its keel-settings.json (null: none, the app isn't on a version that has it, or damaged)
    settings: Option<KeelSettingsView>,
    /// Its keel-update.json (null: none, the app isn't on a version that writes it)
    update: Option<AppUpdateView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateView {
    /// The installed version
    version: String,
    /// Why Keel can't update it (null: it can)
    problem: Option<String>,
}

fn update_view(dir: &std::path::Path) -> Option<AppUpdateView> {
    match keel::updater::read_update_info(dir) {
        Ok(Some(info)) => Some(AppUpdateView { problem: keel::updater::app_update_problem(&info), version: info.version }),
        Ok(None) => None,
        Err(e) => Some(AppUpdateView { version: String::new(), problem: Some(e) }),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeelSettingsView {
    /// "auto" or "ask"
    updates: Option<String>,
    backup_path: Option<String>,
    /// When the backup file was last written (ms since 1970; null: it doesn't exist yet)
    backup_written_at: Option<u64>,
    /// Keel syncs for the app ("Let Keel sync")
    keel_syncs: bool,
}

/// When the app's newest backup file was written (ms since 1970): the one at its backup path (a
/// profile without a data set) or a profile's next to it, which carries the start of its data set id
/// (`<name> (<id>).<ext>`, keel/workspace `profileBackupPath`; until 2026-12-15 the profile's name)
fn backup_written(path: &std::path::Path) -> Option<u64> {
    let modified = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let file = path.file_name()?.to_string_lossy().into_owned();
    let (stem, ext) = match file.rfind('.') {
        Some(dot) => (file[..dot].to_string(), file[dot..].to_string()),
        None => (file.clone(), String::new()),
    };
    let prefix = format!("{stem} (");
    let suffix = format!("){ext}");
    let profiles = path
        .parent()
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.len() > prefix.len() + suffix.len() && name.starts_with(&prefix) && name.ends_with(&suffix)
        })
        .filter_map(|e| modified(&e.path()));
    modified(path)
        .into_iter()
        .chain(profiles)
        .max()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn settings_view(dir: &std::path::Path) -> Option<KeelSettingsView> {
    let map = keel::desktop::settings::read(dir).ok()??;
    let backup_path = map.get("backupPath").and_then(|v| v.as_str()).filter(|p| !p.is_empty()).map(str::to_string);
    // (a file that was there before it was chosen, e.g. an old export, isn't the app's backup yet)
    let set_at = map.get("backupSetAt").and_then(|v| v.as_u64()).unwrap_or(0);
    let backup_written_at = backup_path.as_deref().and_then(|p| backup_written(std::path::Path::new(p))).filter(|at| *at >= set_at);
    let keel_syncs = map.get("keelSyncs").and_then(serde_json::Value::as_bool).unwrap_or(false);
    Some(KeelSettingsView { updates: map.get("updates").and_then(|v| v.as_str()).map(str::to_string), backup_path, backup_written_at, keel_syncs })
}

fn view(app: InstalledApp, served: bool) -> AppView {
    let settings = settings_view(&app.dir);
    let update = update_view(&app.dir);
    let state = match app.state {
        // (Keel itself holds its lock while answering phones in its place)
        _ if served => "closed",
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
        dataset: sync.as_ref().and_then(|s| s.dataset.clone()),
        profiles: sync.as_ref().and_then(|s| s.profiles.clone()),
        served,
        settings,
        update,
    }
}

fn data_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().data_dir().map_err(|e| format!("Can't find the apps' data folder: {e}"))
}

/// The apps installed on this PC (portable copies aren't found), with their devices
#[tauri::command(async)]
fn keel_apps(app: AppHandle, serving: State<'_, Serving>) -> Result<Vec<AppView>, String> {
    spread_stored_reach(&app);
    let root = data_root(&app)?;
    // (each app finds Keel through its keel-settings.json: written while it's closed, or Keel stands in for it)
    // (else linking to running apps waits for the next look: keel_link_open says why)
    if let Ok(link) = link_server(&app) {
        let link = serde_json::Value::from(link.to_string_lossy().into_owned());
        // (and Keel's program: an app Keel syncs for starts it when it isn't running)
        let program = keel_program().map(|p| serde_json::Value::from(p.to_string_lossy().into_owned()));
        for installed in manager::installed(&root) {
            let change = |s: &mut serde_json::Map<String, serde_json::Value>| {
                let mut changed = s.get(keel::sync::local::LINK_SETTING) != Some(&link);
                s.insert(keel::sync::local::LINK_SETTING.into(), link.clone());
                if let Some(program) = &program
                    && s.get(keel::sync::local::PROGRAM_SETTING) != Some(program)
                {
                    s.insert(keel::sync::local::PROGRAM_SETTING.into(), program.clone());
                    changed = true;
                }
                changed
            };
            let servers = serving.0.lock().unwrap();
            let _ = match servers.get(installed.app.identifier) {
                Some(server) if server.serving() => server.change_settings(change),
                _ => manager::change_settings(installed.app, &installed.dir, change),
            };
        }
    }
    let served: Vec<String> = serving.0.lock().unwrap().iter().filter(|(_, s)| s.serving()).map(|(id, _)| id.clone()).collect();
    Ok(manager::installed(&root).into_iter().map(|a| { let served = served.iter().any(|id| id == a.app.identifier); view(a, served) }).collect())
}

/// Keel's program. On Linux, a program replaced while it runs (a package upgrade) is
/// "<path> (deleted)": the new one is at the path.
fn keel_program() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let text = exe.to_string_lossy();
    Some(text.strip_suffix(" (deleted)").map(std::path::PathBuf::from).unwrap_or(exe.clone()))
}

/// Every app Keel knows (installed here or not), in Keel's order
#[derive(Serialize)]
pub struct KnownView {
    name: &'static str,
    identifier: &'static str,
}

#[tauri::command]
fn keel_known() -> Vec<KnownView> {
    keel::known::APPS.iter().map(|a| KnownView { name: a.name, identifier: a.identifier }).collect()
}

/// Changes a closed app's sync state: through Keel's own hold on it while Keel answers phones in its
/// place, else under its lock (`manager::change`)
fn change_app(app: &AppHandle, serving: &Serving, nets: &Nets, identifier: &str, change: impl FnOnce(&mut keel::sync::state::SyncState) -> bool) -> Result<(), String> {
    // (Keel syncs for the app: its networking holds the state; written underneath, its next save
    // would undo the change)
    let net = nets.0.lock().unwrap().get(identifier).cloned();
    if let Some(net) = net {
        return net.net.change(change);
    }
    let known = known(identifier)?;
    let servers = serving.0.lock().unwrap();
    match servers.get(identifier) {
        Some(server) if server.serving() => server.change(change),
        _ => manager::change(known, &data_root(app)?.join(known.identifier), change),
    }
    .map_err(|e| e.to_string())
}

/// What this PC's copy of an app knows of the PCs it's paired with (`known`, as it tells the devices
/// it connects to: each PC's addresses, removed ones, order and pins). Only of an app Keel can change
/// now (closed, or synced by Keel); else an error.
#[tauri::command(async)]
fn keel_known_read(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String) -> Result<serde_json::Value, String> {
    let tell = |s: &keel::sync::state::SyncState| serde_json::to_value(s.tell_known("")).unwrap_or_default();
    // (answering phones in its place: the endpoint's copy, which has what it learned since; not
    // through `change`, which reads the file anew)
    if let Some(server) = serving.0.lock().unwrap().get(&identifier).filter(|s| s.serving()) {
        return Ok(server.read(tell));
    }
    let mut told = serde_json::Value::Null;
    change_app(&app, &serving, &nets, &identifier, |s| {
        told = tell(s);
        false
    })?;
    Ok(told)
}

/// Merges what Keel knows of the PCs' addresses (`known`, from the other apps and Keels) into an
/// app's copy here, as a device it connects to would tell it; whether anything changed
#[tauri::command(async)]
fn keel_known_merge(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, known: serde_json::Value) -> Result<bool, String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut changed = false;
    change_app(&app, &serving, &nets, &identifier, |s| {
        changed = s.merge_known(&known, "", now, |_| None);
        changed
    })?;
    Ok(changed)
}

/// Removes a paired phone or PC from a closed app
#[tauri::command(async)]
fn keel_forget(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, kind: String, id: String) -> Result<(), String> {
    // (Keel syncs for the app: its networking unpairs, and drops the connection)
    let net = nets.0.lock().unwrap().get(&identifier).cloned();
    if let Some(net) = net {
        return if kind == "phone" { net.net.forget(id) } else { net.net.forget_pc(id) };
    }
    change_app(&app, &serving, &nets, &identifier, |s| match kind.as_str() {
        "phone" => s.forget_phone(&id),
        _ => s.forget_pc(&id),
    })?;
    if kind == "phone"
        && let Some(server) = serving.0.lock().unwrap().get(&identifier)
    {
        server.forget_phone(&id);
    }
    Ok(())
}

fn clean_name(name: &str) -> String {
    name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string()
}

/// Renames this PC in a closed app
#[tauri::command(async)]
fn keel_rename(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, name: String) -> Result<(), String> {
    let name = clean_name(&name);
    if name.is_empty() {
        return Err("Enter a name.".into());
    }
    // (Keel syncs for the app: its networking renames, and announces the new name)
    let net = nets.0.lock().unwrap().get(&identifier).cloned();
    if let Some(net) = net {
        return net.net.rename(name).map(|_| ());
    }
    change_app(&app, &serving, &nets, &identifier, |s| {
        if s.name == name {
            return false;
        }
        s.name = name;
        true
    })
}

/// Renames a closed app's data set: written to its mirror in sync.json, which the app takes at its
/// next start (the same data set only, the newer name)
#[tauri::command(async)]
fn keel_rename_dataset(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, dataset: DatasetMirror) -> Result<(), String> {
    let dataset = dataset.checked().ok_or("Enter a name.")?;
    let mut known_one = true;
    change_app(&app, &serving, &nets, &identifier, |s| match &s.dataset {
        Some(d) if d.id == dataset.id => {
            if d.renamed_at >= dataset.renamed_at {
                return false;
            }
            rename_in_profiles(s, &dataset);
            s.dataset = Some(dataset);
            true
        }
        _ => {
            known_one = false;
            false
        }
    })?;
    if known_one { Ok(()) } else { Err("Open the app once with this version first: its data set isn't known here yet.".into()) }
}

/// Mirrors the data set of an app whose data Keel syncs in its place (its stand-in: a sync may rename
/// it, or agree on another one) in its sync.json, as the app's window does, so Keel shows it at once.
/// A newer name of the same data set there (Keel renamed it) stays. Returns the mirror there now.
#[tauri::command(async)]
fn keel_mirror_dataset(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, dataset: DatasetMirror) -> Result<Option<DatasetMirror>, String> {
    let dataset = dataset.checked().ok_or("That data set isn't valid.")?;
    let mut now = None;
    change_app(&app, &serving, &nets, &identifier, |s| {
        let newer_there = s.dataset.as_ref().is_some_and(|d| d.id == dataset.id && d.renamed_at > dataset.renamed_at);
        let change = !newer_there && s.dataset.as_ref() != Some(&dataset);
        if change {
            rename_in_profiles(s, &dataset);
            s.dataset = Some(dataset);
        }
        now = s.dataset.clone();
        change
    })?;
    Ok(now)
}

/// The same data set's entry in the profiles' mirror takes a newer name (Keel renamed the shown one)
fn rename_in_profiles(s: &mut keel::sync::state::SyncState, dataset: &DatasetMirror) {
    if let Some(p) = s.profiles.iter_mut().flatten().find(|p| p.id == dataset.id && p.renamed_at < dataset.renamed_at) {
        p.name = dataset.name.clone();
        p.renamed_at = dataset.renamed_at;
    }
}

/// Mirrors every profile's data set of an app whose data Keel syncs in its place in its sync.json,
/// as the app's window does
#[tauri::command(async)]
fn keel_mirror_profiles(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, profiles: Vec<DatasetMirror>) -> Result<(), String> {
    let profiles = keel::sync::state::checked_profiles(profiles);
    change_app(&app, &serving, &nets, &identifier, |s| {
        let change = s.profiles.as_ref() != Some(&profiles);
        if change {
            s.profiles = Some(profiles);
        }
        change
    })
}

/// The updates found for the apps (by identifier), to install; and the apps being updated now
#[derive(Default)]
struct AppUpdates {
    found: Mutex<HashMap<String, keel::updater::Update>>,
    installing: Mutex<std::collections::HashSet<String>>,
}

/// An app's latest release, installed here or not (Keel compares a phone's version with it)
#[tauri::command(async)]
async fn keel_app_latest(app: AppHandle, identifier: String) -> Result<keel::updater::Found, String> {
    let known = known(&identifier)?;
    let updater = keel::updater::new_app_updater(app.config().plugins.0.get("updater"), known.name).ok_or("Keel’s own updates aren’t set up.")?;
    Ok(keel::updater::check_new_app(&app, &updater).await?.0)
}

/// Asks an app's releases whether a version newer than the installed one is out (null: none)
#[tauri::command(async)]
async fn keel_app_update_check(app: AppHandle, identifier: String) -> Result<Option<keel::updater::Found>, String> {
    let known = known(&identifier)?;
    let dir = data_root(&app)?.join(known.identifier);
    let info = keel::updater::read_update_info(&dir)?.ok_or("Open the app once with its latest version: Keel can update it from then on.")?;
    let found = keel::updater::check_app(&app, &info, known.name).await?;
    let updates = app.state::<AppUpdates>();
    let mut stored = updates.found.lock().unwrap();
    Ok(match found {
        Some((found, update)) => {
            stored.insert(identifier, update);
            Some(found)
        }
        None => {
            stored.remove(&identifier);
            None
        }
    })
}

/// Whether the closed app is starting (or runs): linked to Keel, attached to Keel's networking for
/// it, or asking for its lock (`keel.want`)
fn app_starting(app: &AppHandle, identifier: &str, dir: &std::path::Path) -> bool {
    app.state::<Links>().0.lock().unwrap().as_ref().is_some_and(|s| s.link_of(identifier).is_some())
        || app.state::<Nets>().0.lock().unwrap().get(identifier).is_some_and(|n| n.attached.load(std::sync::atomic::Ordering::SeqCst))
        || keel::desktop::lock::wanted(dir)
}

/// Installs the update the last check found for a closed app (its own installer, quietly); the
/// version installed
#[tauri::command(async)]
async fn keel_app_update_install(app: AppHandle, identifier: String) -> Result<String, String> {
    let known = known(&identifier)?;
    let dir = data_root(&app)?.join(known.identifier);
    // (one at a time per app)
    if !app.state::<AppUpdates>().installing.lock().unwrap().insert(identifier.clone()) {
        return Err(format!("{} is being updated.", known.name));
    }
    let result = install_update(&app, &identifier, known, &dir).await;
    if let Err(e) = &result {
        log::warn!("can't update {}: {e}", known.name);
    }
    app.state::<AppUpdates>().installing.lock().unwrap().remove(&identifier);
    result
}

/// Installs a known app that isn't on this PC, from its latest release (the installer it would be
/// installed with, for the current user, quietly), and sets up its data folder as its first start
/// would, for Keel to run its sync at once (once paired, it syncs): its Keel module, keel-update.json (Keel updates it),
/// keel-settings.json ("Let Keel sync" on), its lock file (closed). Its sync identity is made when
/// Keel starts syncing it. The version installed.
#[tauri::command(async)]
async fn keel_app_install(app: AppHandle, identifier: String) -> Result<String, String> {
    let known = known(&identifier)?;
    let dir = data_root(&app)?.join(known.identifier);
    // (never over a copy there is: its data may be somewhere a new folder would hide, e.g. an older
    // version's browser storage)
    let installed = keel::updater::installed_program(keel::updater::Os::CURRENT, known.name, app.path().home_dir().ok().as_deref(), app.path().local_data_dir().ok().as_deref());
    if dir.exists() || installed.is_some() {
        return Err(format!("{} is on this PC already: open it once, and Keel shows it.", known.name));
    }
    if !app.state::<AppUpdates>().installing.lock().unwrap().insert(identifier.clone()) {
        return Err(format!("{} is being installed.", known.name));
    }
    let result = install_new(&app, known, &dir).await;
    if let Err(e) = &result {
        log::warn!("can't install {}: {e}", known.name);
    }
    app.state::<AppUpdates>().installing.lock().unwrap().remove(&identifier);
    result
}

/// Whether Keel can install apps on this PC (see `keel_app_install`)
#[tauri::command]
fn keel_installs_apps(app: AppHandle) -> bool {
    keel::updater::installs_apps(&app)
}

async fn install_new(app: &AppHandle, known: &'static keel::known::KnownApp, dir: &std::path::Path) -> Result<String, String> {
    let updater = keel::updater::new_app_updater(app.config().plugins.0.get("updater"), known.name).ok_or("Keel can’t install apps: its own updates aren’t set up.")?;
    let (found, update) = keel::updater::check_new_app(app, &updater).await?;
    let package = keel::updater::download_app(&update).await?;
    let module = keel::updater::download_module(&update).await?;
    let cache = app.path().app_cache_dir().map_err(|e| format!("Can't find Keel's cache folder: {e}"))?;
    log::info!("installing {} {}", known.name, found.version);
    keel::updater::install_new_app(&update, package, &cache).await?;
    let program = keel::updater::installed_program(keel::updater::Os::CURRENT, known.name, app.path().home_dir().ok().as_deref(), app.path().local_data_dir().ok().as_deref());
    if program.is_none() {
        log::warn!("{} installed, but its program isn't where Keel looked: Keel updates it after its first start", known.name);
    }
    // its data folder, as its first start would make it (the lock file first: Keel sees it closed),
    // written under its lock (it may be opened meanwhile)
    keel::desktop::lock::make_folder(dir).map_err(|e| format!("Can't make {}'s data folder: {e}", known.name))?;
    {
        let _locked = keel::desktop::lock::lock_closed(dir).map_err(|_| format!("{} was opened meanwhile: it sets itself up.", known.name))?;
        if let Some(module) = module {
            keel::desktop::module::write(dir, &module).map_err(|e| format!("Can't write {}'s Keel module: {e}", known.name))?;
        }
        keel::updater::write_new_app_info(dir, &found.version, program, updater)?;
    }
    keel::manager::change_settings(known, dir, |s| {
        s.insert("keelSyncs".into(), true.into());
        s.entry("updates").or_insert_with(|| "auto".into());
        true
    })
    .map_err(|e| format!("Can't set up {}: {e}", known.name))?;
    log::info!("{} {} installed; Keel runs its sync (pair it to sync)", known.name, found.version);
    Ok(found.version)
}

/// Known limit: an app opened during the installer's few seconds starts anyway (its start waits for
/// its lock only 3 s); on Windows the installer then ends it. The checks right before it keep that
/// window short.
async fn install_update(app: &AppHandle, identifier: &str, known: &'static keel::known::KnownApp, dir: &std::path::Path) -> Result<String, String> {
    let running = || format!("Close {} first.", known.name);
    // (kept until it's installed: a failed try can be made again)
    let update = app.state::<AppUpdates>().found.lock().unwrap().get(identifier).cloned().ok_or("No update to install: check first.")?;
    let version = update.version.clone();
    // (uninstalled since the check, its data kept: never installed again by an update)
    let info = || -> Result<keel::updater::UpdateInfo, String> {
        let info = keel::updater::read_update_info(dir)?.ok_or_else(|| format!("{} isn’t installed any more.", known.name))?;
        keel::updater::app_update_problem(&info).map_or(Ok(info), Err)
    };
    // (it may have updated itself meanwhile, when it exited)
    let installed = info()?.version;
    if !keel::updater::is_newer(&version, &installed) {
        app.state::<AppUpdates>().found.lock().unwrap().remove(identifier);
        return Ok(installed);
    }
    // downloaded first, without holding the app: it may start meanwhile
    let package = keel::updater::download_app(&update).await?;
    // (its Keel module too: Keel syncs its data with the new version's code at once; without it the
    // update still goes in, and the app hands Keel its module at its next start, as before)
    let module = keel::updater::download_module(&update).await.unwrap_or_else(|e| {
        log::warn!("{}: {e}", known.name);
        None
    });
    // closed: Keel answering in its place holds its lock itself; else its lock is taken here while
    // the installer runs; and it isn't starting (an installer would end it on Windows)
    if app_starting(app, identifier, dir) {
        return Err(running());
    }
    let served = || app.state::<Serving>().0.lock().unwrap().get(identifier).is_some_and(PhoneServer::serving);
    let _locked = if served() {
        None
    } else {
        match keel::desktop::lock::lock_closed(dir) {
            Ok(locked) => Some(locked),
            Err(AppState::Running) => return Err(running()),
            Err(_) => return Err(format!("Open {} once with its latest version first.", known.name)),
        }
    };
    if app_starting(app, identifier, dir) || (_locked.is_none() && !served()) {
        return Err(running());
    }
    info()?;
    let cache = app.path().app_cache_dir().map_err(|e| format!("Can't find Keel's cache folder: {e}"))?;
    log::info!("updating {} to {version}", known.name);
    keel::updater::install_app(&update, package, dir, &cache).await?;
    log::info!("{} updated to {version}", known.name);
    if let Some(module) = module {
        match keel::desktop::module::write(dir, &module) {
            Ok(_) => log::info!("{}'s Keel module of {version} taken", known.name),
            Err(e) => log::warn!("can't write {}'s Keel module of {version}: {e}", known.name),
        }
    }
    app.state::<AppUpdates>().found.lock().unwrap().remove(identifier);
    Ok(version)
}

/// Changes a closed app's Keel settings (its keel-settings.json): the Updates choice ("auto" or
/// "ask") and/or the backup file (`backup_off`: none). The app takes them at its next start.
#[tauri::command(async)]
fn keel_set_settings(app: AppHandle, serving: State<'_, Serving>, identifier: String, updates: Option<String>, backup_path: Option<String>, backup_off: Option<bool>) -> Result<(), String> {
    if updates.as_deref().is_some_and(|u| u != "auto" && u != "ask") {
        return Err("That Updates choice isn't valid.".into());
    }
    let backup = match (backup_path, backup_off.unwrap_or(false)) {
        (_, true) => Some(serde_json::Value::Null),
        (Some(path), false) if !path.trim().is_empty() && !path.chars().any(char::is_control) => {
            // (the app writes it from wherever it was started: only a full path means one place)
            if !std::path::Path::new(&path).is_absolute() {
                return Err("Enter the backup file's full path.".into());
            }
            Some(serde_json::Value::String(path))
        }
        (Some(_), false) => return Err("Choose a file.".into()),
        (None, false) => None,
    };
    let known = known(&identifier)?;
    let dir = data_root(&app)?.join(known.identifier);
    // (a version without the file wouldn't read it)
    if keel::desktop::settings::read(&dir)?.is_none() {
        return Err(format!("Update {} on this PC and open it once to change this here.", known.name));
    }
    let change = |s: &mut serde_json::Map<String, serde_json::Value>| {
        let mut changed = false;
        if let Some(u) = &updates {
            changed |= s.insert("updates".into(), u.clone().into()).as_ref() != Some(&serde_json::Value::String(u.clone()));
        }
        if let Some(b) = &backup
            && s.get("backupPath") != Some(b)
        {
            s.insert("backupPath".into(), b.clone());
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
            s.insert("backupSetAt".into(), now.into());
            changed = true;
        }
        changed
    };
    let servers = serving.0.lock().unwrap();
    match servers.get(&identifier) {
        Some(server) if server.serving() => server.change_settings(change),
        _ => manager::change_settings(known, &dir, change),
    }
    .map_err(|e| e.to_string())
}

/// Keel's own file: the devices, which app copies are on which, and what it last saw of each
/// (app/src/store.svelte.ts). None: there's none yet.
#[tauri::command(async)]
fn keel_store_read(app: AppHandle) -> Result<Option<String>, String> {
    let path = store_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {}: {e}", path.display())),
    }
}

#[tauri::command(async)]
fn keel_store_write(app: AppHandle, text: String) -> Result<(), String> {
    let path = store_path(&app)?;
    // (whole or not at all)
    keel::desktop::write_atomic(&path, text.as_bytes()).map_err(|e| format!("Can't save {}: {e}", path.display()))
}

fn store_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.try_state::<keel::desktop::DataDir>().ok_or("Keel's data folder isn't known.")?.path.join("devices.json"))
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
fn keel_link_pc(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, pc: OtherPc) -> Result<(), String> {
    // (from another PC's Keel: checked as the apps check what another PC sends when pairing)
    let hex = |text: &str, len: usize| text.len() == len && text.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    if !hex(&pc.id, 16) || !hex(&pc.fingerprint, 64) {
        return Err("That PC's identity isn't valid.".into());
    }
    let name: String = pc.name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
    let name = if name.is_empty() { "PC".to_string() } else { name };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    change_app(&app, &serving, &nets, &identifier, |s| {
        let address = pc.last_address.as_deref().and_then(|a| a.parse::<std::net::SocketAddr>().ok());
        if let Some(known) = s.pcs.iter_mut().find(|p| p.id == pc.id && p.fingerprint == pc.fingerprint) {
            // (paired already: only a new address, and it's asked again if it refused)
            let refused = known.refused_at.take().is_some();
            let learned = address.is_some_and(|a| known.learn(a, now, false));
            return refused || learned;
        }
        let mut paired = keel::sync::state::PairedPc::new(pc.id, name, pc.fingerprint, now);
        if let Some(address) = address {
            paired.learn(address, now, false);
        }
        s.pair_pc(paired);
        true
    })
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
fn keel_link_phone(app: AppHandle, serving: State<'_, Serving>, nets: State<'_, Nets>, identifier: String, phone: OtherPhone) -> Result<(), String> {
    if !is_hex(&phone.id, 16) || !is_hex(&phone.token_hash, 64) {
        return Err("That phone's identity isn't valid.".into());
    }
    let name: String = phone.name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    change_app(&app, &serving, &nets, &identifier, manager::linking_phone(&phone.id, if name.is_empty() { "Phone" } else { &name }, &phone.token_hash, now))
}

/// The apps Keel answers phones for right now, by identifier
#[derive(Default)]
struct Serving(Mutex<HashMap<String, PhoneServer>>);

/// Keel's end of the links to the running apps (keel::sync::local): started with the first look at the apps
#[derive(Default)]
struct Links(Mutex<Option<std::sync::Arc<keel::sync::local::KeelServer>>>);

/// Starts listening for the apps (once): events `keel-link` (identifier, link number, connected /
/// message / closed). The path of the link file, which each app finds in its keel-settings.json.
fn link_server(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let links = app.state::<Links>();
    let mut server = links.0.lock().unwrap();
    if let Some(server) = server.as_ref() {
        return Ok(server.link_file.clone());
    }
    let dir = app.try_state::<keel::desktop::DataDir>().ok_or("Keel has no data folder.")?.path.clone();
    let emitter = app.clone();
    let started = keel::sync::local::KeelServer::start(&dir, std::sync::Arc::new(move |e| route_link(&emitter, e)))?;
    let path = started.link_file.clone();
    *server = Some(std::sync::Arc::new(started));
    Ok(path)
}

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

/// Answers phones in a closed app's place (until `keel_phones_stop`): events `keel-phone`, and
/// `keel-phone-released` (the identifier) once it let go because the app starts
#[tauri::command(async)]
fn keel_phones_serve(app: AppHandle, serving: State<'_, Serving>, identifier: String) -> Result<ServingInfo, String> {
    let known = known(&identifier)?;
    let info = |server: &PhoneServer| ServingInfo { address: server.address.to_string(), device_id: server.device_id.clone(), name: server.name.clone(), fingerprint: server.fingerprint.clone() };
    let mut servers = serving.0.lock().unwrap();
    if let Some(server) = servers.get(&identifier).filter(|s| s.serving()) {
        return Ok(info(server));
    }
    // (one that let go for the app: gone now)
    let old = servers.remove(&identifier);
    drop(servers);
    drop(old);
    let dir = data_root(&app)?.join(known.identifier);
    let emitter = app.clone();
    let id = identifier.clone();
    let events = Box::new(move |event: EndpointEvent| {
        let e = |event, conn, phone_id: Option<String>, phone_name: Option<String>, text: Option<String>| PhoneEvent { identifier: id.clone(), event, conn, phone_id, phone_name, text };
        let payload = match event {
            EndpointEvent::Connected { conn, phone_id, phone_name } => e("connected", conn, Some(phone_id), Some(phone_name), None),
            EndpointEvent::Message { conn, text } => e("message", conn, None, None, Some(text)),
            EndpointEvent::Closed { conn } => e("closed", conn, None, None, None),
            // (Keel answering in the app's place doesn't accept phones that ask: they ask the app itself)
            EndpointEvent::Paired { .. } | EndpointEvent::Asked { .. } | EndpointEvent::AskEnded { .. } => return,
        };
        let _ = emitter.emit("keel-phone", payload);
    });
    // (the app's other PCs, in its place: their sync runs in Keel's window too)
    let pc_emitter = app.clone();
    let pc_id = identifier.clone();
    let pc_events: keel::sync::pcs::Events = std::sync::Arc::new(move |event: keel::sync::pcs::PcEvent| {
        use keel::sync::pcs::PcEvent;
        let e = |event, conn, phone_id: Option<String>, phone_name: Option<String>, text: Option<String>| PhoneEvent { identifier: pc_id.clone(), event, conn, phone_id, phone_name, text };
        let payload = match event {
            PcEvent::Connected { conn, peer_id, peer_name } => e("connected", conn, Some(peer_id), Some(peer_name), None),
            PcEvent::Message { conn, text } => e("message", conn, None, None, Some(text)),
            PcEvent::Closed { conn } => e("closed", conn, None, None, None),
            // (pairing and asking are the app's own)
            _ => return,
        };
        let _ = pc_emitter.emit("keel-pc", payload);
    });
    let released_emitter = app.clone();
    let released_id = identifier.clone();
    let released = Box::new(move || {
        let _ = released_emitter.emit("keel-phone-released", released_id);
    });
    let server = manager::serve_phones(known, &dir, events, Some(pc_events), released).map_err(|e| e.to_string())?;
    let served = info(&server);
    serving.0.lock().unwrap().insert(identifier, server);
    Ok(served)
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
fn keel_pc_send(serving: State<'_, Serving>, identifier: String, conn: u64, text: String) -> Result<(), String> {
    serving.0.lock().unwrap().get(&identifier).ok_or("Not standing in for that app.")?.pc_send(conn, text);
    Ok(())
}

#[tauri::command(async)]
fn keel_pc_close(serving: State<'_, Serving>, identifier: String, conn: u64) {
    if let Some(server) = serving.0.lock().unwrap().get(&identifier) {
        server.pc_close(conn);
    }
}

#[tauri::command(async)]
fn keel_phone_close(serving: State<'_, Serving>, identifier: String, conn: u64) {
    if let Some(server) = serving.0.lock().unwrap().get(&identifier) {
        server.close(conn);
    }
}

/// The app's Keel module (its merge logic, `keel/module`) as the app last wrote it; null: none yet
#[tauri::command(async)]
fn keel_module_read(app: AppHandle, identifier: String) -> Result<Option<String>, String> {
    let known = known(&identifier)?;
    let path = keel::desktop::module::module_path(&data_root(&app)?.join(known.identifier));
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Can't read {}: {e}", path.display())),
    }
}

fn with_server<T>(serving: &Serving, identifier: &str, f: impl FnOnce(&PhoneServer) -> Result<T, String>) -> Result<T, String> {
    let servers = serving.0.lock().unwrap();
    let server = servers.get(identifier).ok_or("Keel doesn't stand in for that app now.")?;
    f(server)
}

/// The app's data files for Keel's stand-in: through Keel's hold on the app while it answers
/// phones in its place, or, while Keel syncs for the app ("Let Keel sync") and the app's window
/// doesn't run the sync, directly (the store's data lock keeps a commit whole against the app's)
fn with_store<T>(app: &AppHandle, serving: &Serving, identifier: &str, served: impl FnOnce(&PhoneServer) -> Result<T, String>, direct: impl FnOnce(&std::path::Path) -> Result<T, String>) -> Result<T, String> {
    if serving.0.lock().unwrap().get(identifier).is_some_and(|s| s.serving()) {
        return with_server(serving, identifier, served);
    }
    let net = net_of(app, identifier).ok_or("Keel doesn't sync for that app now.")?;
    if net.attached.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("The app syncs its data itself now.".into());
    }
    let known = known(identifier)?;
    let dir = data_root(app)?.join(known.identifier);
    if !keel::desktop::store::exists(&dir) {
        return Err(format!("Update {} on this PC and open it once: its version keeps its data where Keel can't sync it.", known.name));
    }
    direct(&dir)
}

/// The app's data files while Keel stands in for it (keel/workspace's file store in the app's folder)
#[tauri::command(async)]
fn keel_workspace_open(app: AppHandle, serving: State<'_, Serving>, identifier: String) -> Result<keel::desktop::store::Opened, String> {
    with_store(&app, &serving, &identifier, |s| s.workspace_open(), keel::desktop::store::open)
}

#[tauri::command(async)]
fn keel_workspace_read(app: AppHandle, serving: State<'_, Serving>, identifier: String, keys: Vec<String>, prefixes: Vec<String>) -> Result<keel::desktop::store::Read, String> {
    with_store(&app, &serving, &identifier, |s| s.workspace_read(&keys, &prefixes), |dir| keel::desktop::store::read(dir, &keys, &prefixes))
}

#[tauri::command(async)]
fn keel_workspace_commit(app: AppHandle, serving: State<'_, Serving>, identifier: String, check: keel::desktop::store::Check, ops: Vec<keel::desktop::store::Op>) -> Result<(), String> {
    let mut direct = false;
    with_store(&app, &serving, &identifier, |s| s.workspace_commit(&check, &ops), |dir| {
        direct = true;
        keel::desktop::store::commit(dir, &check, &ops)
    })?;
    // (the app's window, if it's Keel's client, reloads: Keel synced its data)
    if direct {
        send_to_app(&app, &identifier, serde_json::json!({ "t": "event", "name": WORKSPACE_CHANGED, "payload": null }));
    }
    Ok(())
}

/// The apps whose window is Keel's client now (client-server: it said `keel_client` over its link;
/// until the link closes). Their windows hear the sync's events for the screens (pairing, devices
/// asking, addresses), not the connections: Keel's stand-in syncs.
#[derive(Default)]
struct Clients(Mutex<std::collections::HashSet<String>>);

fn is_client(app: &AppHandle, identifier: &str) -> bool {
    app.state::<Clients>().0.lock().unwrap().contains(identifier)
}

/// The app's window says it's Keel's client (its data through Keel, the sync Keel's): from now on
/// it's told about the sync's events, and a device asking to sync gets a popup there
fn keel_client(app: &AppHandle, identifier: &str) -> Result<serde_json::Value, String> {
    known(identifier)?;
    app.state::<Clients>().0.lock().unwrap().insert(identifier.to_string());
    if let Some(net) = net_of(app, identifier) {
        net.answers.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    log::info!("{identifier}: its window is Keel's client");
    // (the app just wrote its Keel module: the stand-in syncs with that version, or starts now)
    let _ = app.emit("keel-client", identifier.to_string());
    Ok(serde_json::json!({ "v": 1 }))
}

/// The sync's events about connections: the stand-in's alone while the app's window is a client
fn is_connection_event(name: &str) -> bool {
    matches!(name, "sync-connected" | "sync-message" | "sync-closed")
}

/// Told to the other side after a commit to an app's files by the app's window (Keel's window: its
/// stand-in reloads) or by Keel's stand-in (the app's window, over the link: it reloads)
const WORKSPACE_CHANGED: &str = "workspace-changed";

/// The app's window as Keel's client (client-server): its workspace's file store commands
/// (`workspace_open/read/commit`, as keel/workspace's FileBackend invokes them), answered on the
/// app's files, which Keel holds while it syncs for the app. Only while Keel syncs for it and the
/// window doesn't run the sync itself (an older app's handover, `attach`).
fn client_store(app: &AppHandle, identifier: &str, command: &str, args: &serde_json::Value) -> Result<serde_json::Value, String> {
    if net_of(app, identifier).is_some_and(|net| net.attached.load(std::sync::atomic::Ordering::SeqCst)) {
        return Err("The app syncs its data itself now.".into());
    }
    let known = known(identifier)?;
    let dir = data_root(app)?.join(known.identifier);
    // (only for an app Keel syncs for: else the app keeps its files itself; a window that said it's
    // Keel's client is, also while its settings file is being rewritten)
    if !is_client(app, identifier) && !settings_view(&dir).is_some_and(|s| s.keel_syncs) {
        return Err(format!("Keel doesn't sync for {} now.", known.name));
    }
    fn arg<T: serde::de::DeserializeOwned>(args: &serde_json::Value, command: &str, name: &str) -> Result<T, String> {
        serde_json::from_value(args[name].clone()).map_err(|e| format!("{command}: {name}: {e}"))
    }
    let value = match command {
        "workspace_open" => {
            log::info!("{}: its window opens its data through Keel", known.name);
            serde_json::to_value(keel::desktop::store::open(&dir)?)
        }
        "workspace_read" => {
            let (keys, prefixes): (Vec<String>, Vec<String>) = (arg(args, command, "keys")?, arg(args, command, "prefixes")?);
            serde_json::to_value(keel::desktop::store::read(&dir, &keys, &prefixes)?)
        }
        "workspace_commit" => {
            let (check, ops): (keel::desktop::store::Check, Vec<keel::desktop::store::Op>) = (arg(args, command, "check")?, arg(args, command, "ops")?);
            keel::desktop::store::commit(&dir, &check, &ops)?;
            let _ = app.emit("keel-workspace-changed", identifier.to_string());
            Ok(serde_json::Value::Null)
        }
        _ => return Err(format!("unknown command {command}")),
    };
    value.map_err(|e| e.to_string())
}

// ------------------------------------------------------------------------------------- Keel syncs for the apps

/// An app Keel syncs for: its sync networking (its ports and identity, for good), and whether the
/// app's window runs the sync now (attached: it's open and took over) or Keel's does (the stand-in)
struct AppNet {
    net: keel::sync::SyncNet,
    attached: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// A device asking to sync gets a popup (only while the app's window is there to show it)
    answers: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Default)]
struct Nets(Mutex<HashMap<String, std::sync::Arc<AppNet>>>);

/// An event of an app's networking, for Keel's window (the stand-in syncs on it)
#[derive(Serialize, Clone)]
struct NetEvent {
    identifier: String,
    name: String,
    payload: serde_json::Value,
}

fn net_of(app: &AppHandle, identifier: &str) -> Option<std::sync::Arc<AppNet>> {
    app.state::<Nets>().0.lock().unwrap().get(identifier).cloned()
}

fn send_to_app(app: &AppHandle, identifier: &str, message: serde_json::Value) {
    let server = app.state::<Links>().0.lock().unwrap().clone();
    if let Some(server) = server {
        let _ = server.send(identifier, &message.to_string());
    }
}

/// What an app's link says: its window's commands (`call`) and taking over (`attach`) are Keel's
/// to answer here; the rest goes to Keel's window (`keel-link`). The link closing hands the sync
/// back to Keel's window.
fn route_link(app: &AppHandle, e: keel::sync::local::LinkEvent) {
    if e.event == "message"
        && let Some(message) = e.text.as_deref().and_then(|t| serde_json::from_str::<serde_json::Value>(t).ok())
    {
        match message["t"].as_str() {
            Some("call") => {
                let (app, identifier) = (app.clone(), e.identifier.clone());
                std::thread::spawn(move || {
                    let id = message["id"].clone();
                    // (the window starting: Keel's networking for the app runs on, its state as it is)
                    let command = match message["command"].as_str().unwrap_or_default() {
                        "sync_start" => "sync_info",
                        command => command,
                    };
                    let result = match command {
                        // (the window as Keel's client: its data, in the files Keel holds, also while Connect is off)
                        "keel_client" => keel_client(&app, &identifier),
                        c if c.starts_with("workspace_") => client_store(&app, &identifier, c, &message["args"]),
                        _ => match net_of(&app, &identifier) {
                            Some(net) => net.net.call(command, &message["args"]),
                            None => Err("Keel’s Connect is off.".into()),
                        },
                    };
                    let reply = match result {
                        Ok(value) => serde_json::json!({ "t": "reply", "id": id, "ok": true, "value": value }),
                        Err(error) => serde_json::json!({ "t": "reply", "id": id, "ok": false, "error": error }),
                    };
                    send_to_app(&app, &identifier, reply);
                });
                return;
            }
            Some("attach") => {
                // (Keel syncs for it, but Connect is off: nothing runs until it's on again, `resume`)
                let Some(net) = net_of(app, &e.identifier) else {
                    send_to_app(app, &e.identifier, serde_json::json!({ "t": "paused" }));
                    return;
                };
                net.attached.store(true, std::sync::atomic::Ordering::SeqCst);
                net.answers.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = app.emit("keel-net-attached", e.identifier.clone());
                // (the connections there are now are the window's from here on: it starts their sync anew)
                for c in net.net.connections() {
                    send_to_app(app, &e.identifier, serde_json::json!({ "t": "event", "name": "sync-connected", "payload": c }));
                }
                return;
            }
            _ => {}
        }
    }
    // (an older link's end, after the app linked anew, takes nothing from the new one)
    let newer = e.event == "closed" && app.state::<Links>().0.lock().unwrap().as_ref().and_then(|s| s.link_of(&e.identifier)).is_some();
    if e.event == "closed" && !newer && app.state::<Clients>().0.lock().unwrap().remove(&e.identifier) {
        if let Some(net) = net_of(app, &e.identifier)
            && !net.attached.load(std::sync::atomic::Ordering::SeqCst)
        {
            net.answers.store(false, std::sync::atomic::Ordering::SeqCst);
        }
        log::info!("{}: its window closed", e.identifier);
    }
    if e.event == "closed"
        && !newer
        && let Some(net) = net_of(app, &e.identifier)
        && net.attached.swap(false, std::sync::atomic::Ordering::SeqCst)
    {
        net.answers.store(false, std::sync::atomic::Ordering::SeqCst);
        // (Keel's window syncs the connections there are now in the app's place again)
        let _ = app.emit("keel-net-detached", serde_json::json!({ "identifier": e.identifier, "connections": net.net.connections() }));
    }
    // (it closed because it was uninstalled with its data: Keel's networking for it, saving its
    // state, would bring its folder back)
    if e.event == "closed"
        && !newer
        && let Ok(root) = data_root(app)
        && !root.join(&e.identifier).join(keel::desktop::lock::LOCK_FILE).exists()
    {
        // (the map let go of before it stops)
        let net = app.state::<Nets>().0.lock().unwrap().remove(&e.identifier);
        if let Some(net) = net {
            log::info!("{}: its data is gone, no longer syncing for it", e.identifier);
            net.net.stop();
        }
    }
    let _ = app.emit("keel-link", e);
}

/// Starts syncing for an app (Keel holds its ports and identity from now on): its networking is
/// turned on; events go to the app's window while it's attached, else to Keel's (`keel-net`)
#[tauri::command(async)]
fn keel_net_start(app: AppHandle, nets: State<'_, Nets>, identifier: String) -> Result<serde_json::Value, String> {
    let known = known(&identifier)?;
    // (held throughout: two starts at once mustn't make two networkings on one identity)
    let mut map = nets.0.lock().unwrap();
    if let Some(existing) = map.get(&identifier).cloned() {
        drop(map);
        return existing.net.call("sync_set_enabled", &serde_json::json!({ "enabled": true }));
    }
    let dir = data_root(&app)?.join(known.identifier);
    let (tx, rx) = std::sync::mpsc::channel::<(String, serde_json::Value)>();
    let attached = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // (a device asking gets a popup in the app's window: one that's Keel's client already)
    let answers = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(is_client(&app, &identifier)));
    // (queued, never blocking: the networking emits while it holds its lock)
    let tx = Mutex::new(tx);
    let emit: keel::sync::Emit = std::sync::Arc::new(move |name: &str, payload: serde_json::Value| {
        let _ = tx.lock().unwrap().send((name.to_string(), payload));
    });
    let net = keel::sync::SyncNet::default();
    net.load(&dir, known.config.sync, emit, std::sync::Arc::clone(&answers))?;
    net.start()?;
    let info = net.set_enabled(true)?;
    let (router_app, router_id, router_attached) = (app.clone(), identifier.clone(), std::sync::Arc::clone(&attached));
    std::thread::Builder::new()
        .name("keel-net-events".into())
        .spawn(move || {
            // (ends when the networking is gone: its emit, and so the sender, with it)
            for (name, payload) in rx {
                if router_attached.load(std::sync::atomic::Ordering::SeqCst) {
                    send_to_app(&router_app, &router_id, serde_json::json!({ "t": "event", "name": name, "payload": payload }));
                } else {
                    // (a client window shows the screens' events; the stand-in syncs the connections)
                    if !is_connection_event(&name) && is_client(&router_app, &router_id) {
                        send_to_app(&router_app, &router_id, serde_json::json!({ "t": "event", "name": name, "payload": payload }));
                    }
                    let _ = router_app.emit("keel-net", NetEvent { identifier: router_id.clone(), name, payload });
                }
            }
        })
        .map_err(|e| e.to_string())?;
    map.insert(identifier.clone(), std::sync::Arc::new(AppNet { net, attached, answers }));
    drop(map);
    // (an open app waiting for Keel takes over now)
    send_to_app(&app, &identifier, serde_json::json!({ "t": "resume" }));
    serde_json::to_value(info).map_err(|e| e.to_string())
}

/// How the user's devices reach this PC: its addresses now, and what the user set (`Reach`)
#[derive(Serialize)]
struct ReachView {
    /// This PC's addresses now (home network, then others), IPs
    current: Vec<String>,
    reach: Option<keel::sync::net::Reach>,
}

fn keel_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.try_state::<keel::desktop::DataDir>().ok_or("Keel has no data folder.")?.path.clone())
}

#[tauri::command(async)]
fn keel_reach(app: AppHandle) -> Result<ReachView, String> {
    let current = keel::sync::net::local_addresses().iter().map(std::net::IpAddr::to_string).collect();
    Ok(ReachView { current, reach: keel::sync::net::Reach::read(&keel_dir(&app)?) })
}

/// Sets how the user's devices reach this PC, for Keel and every app installed here (each app's
/// keel-settings.json; their networking tells it on every connection). Returns the apps it couldn't
/// be written for, with why.
#[tauri::command(async)]
fn keel_set_reach(app: AppHandle, serving: State<'_, Serving>, mut reach: keel::sync::net::Reach) -> Result<Vec<String>, String> {
    let _one_at_a_time = REACH.lock().unwrap();
    // (an address this PC has can't be forgotten: devices connect over it)
    let current: Vec<String> = keel::sync::net::local_addresses().iter().map(std::net::IpAddr::to_string).collect();
    reach.removed.retain(|ip| !current.contains(ip));
    let dir = keel_dir(&app)?;
    let mut settings = keel::desktop::settings::read(&dir)?.unwrap_or_default();
    settings.insert("reach".into(), serde_json::to_value(&reach).map_err(|e| e.to_string())?);
    keel::desktop::settings::write(&dir, &settings)?;
    let failed = spread_reach(&app, &reach);
    // (the apps whose phones Keel answers now: told from now on)
    for server in serving.0.lock().unwrap().values() {
        server.set_reach(Some(reach.clone()));
    }
    log::info!("how devices reach this PC: {}", reach.addresses.iter().map(|a| if a.pinned { format!("{} (kept)", a.ip) } else { a.ip.clone() }).collect::<Vec<_>>().join(", "));
    Ok(failed)
}

/// One change of how devices reach this PC at a time (each writes every app's keel-settings.json)
static REACH: Mutex<()> = Mutex::new(());

/// Writes how devices reach this PC into each installed app's keel-settings.json that doesn't have
/// it (`at` differs: a new app, or one an older version rewrote); returns the apps it failed for
fn spread_reach(app: &AppHandle, reach: &keel::sync::net::Reach) -> Vec<String> {
    let Ok(root) = data_root(app) else { return Vec::new() };
    let mut failed = Vec::new();
    for known in keel::known::APPS.iter().filter(|k| root.join(k.identifier).is_dir()) {
        let dir = root.join(known.identifier);
        if keel::sync::net::Reach::read(&dir).is_some_and(|r| r.at == reach.at) {
            continue;
        }
        if let Err(e) = manager::set_reach(&dir, Some(reach)) {
            failed.push(format!("{}: {e}", known.name));
        }
    }
    failed
}

/// Keel's window lists the apps now and then: an app that missed how devices reach this PC gets it
fn spread_stored_reach(app: &AppHandle) {
    let Ok(_one_at_a_time) = REACH.try_lock() else { return };
    if let Some(reach) = keel_dir(app).ok().and_then(|dir| keel::sync::net::Reach::read(&dir)) {
        for failure in spread_reach(app, &reach) {
            log::debug!("how devices reach this PC isn't written for {failure}");
        }
    }
}

/// "Let Keel sync" for an app (its keel-settings.json; Keel's window then starts or stops syncing for it)
#[tauri::command(async)]
fn keel_set_keel_syncs(app: AppHandle, identifier: String, on: bool) -> Result<(), String> {
    let known = known(&identifier)?;
    manager::set_keel_syncs(known, &data_root(&app)?.join(known.identifier), on).map_err(|e| e.to_string())
}

/// Stops syncing for an app: its ports are free again (the app syncs itself then)
#[tauri::command(async)]
fn keel_net_stop(app: AppHandle, nets: State<'_, Nets>, identifier: String) {
    let net = nets.0.lock().unwrap().remove(&identifier);
    if let Some(net) = net {
        net.net.stop();
        // (the app's window waits for Keel: Connect is off, or Keel no longer syncs for it, `mode`)
        if net.attached.load(std::sync::atomic::Ordering::SeqCst) || is_client(&app, &identifier) {
            send_to_app(&app, &identifier, serde_json::json!({ "t": "paused" }));
        }
    }
}

/// A command on an app's networking from Keel's window (as the app's window would call it)
#[tauri::command(async)]
fn keel_net_call(nets: State<'_, Nets>, identifier: String, command: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    let net = nets.0.lock().unwrap().get(&identifier).cloned().ok_or("Keel doesn't sync this app.")?;
    net.net.call(&command, &args)
}

/// The apps Keel syncs for now, and whether each one's window runs the sync
#[tauri::command(async)]
fn keel_nets(nets: State<'_, Nets>) -> HashMap<String, bool> {
    nets.0.lock().unwrap().iter().map(|(id, n)| (id.clone(), n.attached.load(std::sync::atomic::Ordering::SeqCst))).collect()
}

/// A running app's link (it links to Keel by itself): its number (an error if it isn't linked)
#[tauri::command(async)]
fn keel_link_open(app: AppHandle, links: State<'_, Links>, identifier: String) -> Result<u64, String> {
    link_server(&app)?;
    links.0.lock().unwrap().as_ref().and_then(|s| s.link_of(&identifier)).ok_or_else(|| "That app isn't linked to Keel.".into())
}

#[tauri::command(async)]
fn keel_link_send(links: State<'_, Links>, identifier: String, text: String) -> Result<(), String> {
    // (not holding the lock while writing: a slow app holds up nothing else)
    let server = links.0.lock().unwrap().clone().ok_or("Keel doesn't listen for the apps.")?;
    server.send(&identifier, &text)
}

/// (the app's link stays: it's the app's to close)
#[tauri::command(async)]
fn keel_link_close(_identifier: String) {}

// ------------------------------------------------------------------------------------- in the background

/// Keel's own choices, in `keel-app.json` in its data folder
#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct Prefs {
    /// Closing the window keeps Keel running (in the tray), so it syncs for the apps
    #[serde(default)]
    background: bool,
    /// Connect is turned on when Keel starts (else it's off at every start)
    #[serde(default)]
    connect: bool,
}

const PREFS_FILE: &str = "keel-app.json";

/// One change of the choices at a time (each reads the file, changes one choice, writes it)
static PREFS_CHANGE: Mutex<()> = Mutex::new(());

fn prefs_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.try_state::<keel::desktop::DataDir>().map(|d| d.path.join(PREFS_FILE))
}

fn read_prefs(app: &AppHandle) -> Prefs {
    prefs_path(app).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn change_prefs(app: &AppHandle, change: impl FnOnce(&mut Prefs)) -> Result<(), String> {
    let _changing = PREFS_CHANGE.lock().unwrap();
    let path = prefs_path(app).ok_or("Keel has no data folder.")?;
    let mut prefs = read_prefs(app);
    change(&mut prefs);
    let text = serde_json::to_string_pretty(&prefs).map_err(|e| e.to_string())?;
    keel::desktop::write_atomic(&path, text.as_bytes()).map_err(|e| format!("Can't save {}: {e}", path.display()))
}

/// Started hidden, in the background (at login, or by an app Keel syncs for)
fn started_in_background() -> bool {
    // (also restarted into an update in the background, whose arguments don't say so)
    keel::desktop::started_hidden()
}

/// The tray icon, while Keel runs in the background
#[derive(Default)]
struct Tray {
    icon: Mutex<Option<tauri::tray::TrayIcon>>,
    /// Held while one is built (not `icon`: building waits for the main thread, which may want `icon`)
    building: Mutex<()>,
}

fn has_tray(app: &AppHandle) -> bool {
    app.state::<Tray>().icon.lock().unwrap().is_some()
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Whether the desktop can show a tray icon. On Linux, Tauri's tray loads libappindicator and
/// aborts Keel without it (not an error it returns), so the library is looked for first.
fn tray_possible() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        // (the libraries Tauri's tray loads, libappindicator-sys)
        // SAFETY: loading these libraries runs no code of ours; the tray loads the same ones
        let found = ["libayatana-appindicator3.so.1", "libappindicator3.so.1"].into_iter().any(|name| unsafe { libloading::Library::new(name) }.is_ok());
        if !found {
            return Err("Keel can't show a tray icon here: install libayatana-appindicator3 (the package's name varies by distribution).".into());
        }
    }
    Ok(())
}

/// Shows the tray icon (Open Keel, Quit), once; an error where the desktop has no tray
fn ensure_tray(app: &AppHandle) -> Result<(), String> {
    let tray = app.state::<Tray>();
    let _building = tray.building.lock().unwrap();
    if has_tray(app) {
        return Ok(());
    }
    tray_possible()?;
    let open = tauri::menu::MenuItem::with_id(app, "open", "Open Keel", true, None::<&str>).map_err(|e| e.to_string())?;
    let quit = tauri::menu::MenuItem::with_id(app, "quit", "Quit Keel", true, None::<&str>).map_err(|e| e.to_string())?;
    let menu = tauri::menu::Menu::with_items(app, &[&open, &quit]).map_err(|e| e.to_string())?;
    let mut builder = tauri::tray::TrayIconBuilder::with_id("keel").tooltip("Keel").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    let icon = builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_window(app),
            "quit" => quit_keel(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, button_state: tauri::tray::MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| format!("This desktop has no tray: {e}"))?;
    *tray.icon.lock().unwrap() = Some(icon);
    Ok(())
}

/// How long Keel's window may take to save before Keel quits anyway
const QUIT_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Why Keel can't quit now: an app whose window is Keel's client keeps its data through Keel, it
/// couldn't save any more
fn depended_on(app: &AppHandle) -> Option<String> {
    let state = app.state::<Clients>();
    let mut clients: Vec<&str> = {
        let set = state.0.lock().unwrap();
        keel::known::APPS.iter().filter(|k| set.contains(k.identifier)).map(|k| k.name).collect()
    };
    clients.sort_unstable();
    (!clients.is_empty()).then(|| format!("Close {} first: Keel keeps its data while it’s open.", clients.join(", ")))
}

/// Keel is being uninstalled: it no longer starts with the PC, the apps it synced for sync themselves
/// again (they'd wait for Keel at their start otherwise), and it quits
fn exit_uninstalled(app: &AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    let _ = app.autolaunch().disable();
    if let Ok(root) = data_root(app) {
        for known in keel::known::APPS {
            let dir = root.join(known.identifier);
            if settings_view(&dir).is_some_and(|s| s.keel_syncs)
                && let Err(e) = manager::set_keel_syncs(known, &dir, false)
            {
                log::warn!("{}: can't hand its sync back: {e}", known.name);
            }
        }
    }
    save_and_quit(app);
}

/// Quit (from the tray)
fn quit_keel(app: &AppHandle) {
    if let Some(why) = depended_on(app) {
        use tauri_plugin_dialog::DialogExt;
        app.dialog().message(why).title("Keel").show(|_| {});
        return;
    }
    save_and_quit(app);
}

/// Keel's window saves what's due first (`keel-quit`, then `keel_quit`)
fn save_and_quit(app: &AppHandle) {
    if app.emit("keel-quit", ()).is_err() {
        app.exit(0);
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_WAIT);
        app.exit(0);
    });
}

/// Keel's window saved what was due: Keel quits
#[tauri::command]
fn keel_quit(app: AppHandle) {
    app.exit(0);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundView {
    background: bool,
    connect: bool,
    /// Keel starts (hidden) when the user logs in
    autostart: bool,
    /// This start was hidden, in the background (Connect is turned on then)
    started_in_background: bool,
}

#[tauri::command(async)]
fn keel_background(app: AppHandle) -> BackgroundView {
    use tauri_plugin_autostart::ManagerExt;
    let prefs = read_prefs(&app);
    BackgroundView { background: prefs.background, connect: prefs.connect, autostart: app.autolaunch().is_enabled().unwrap_or(false), started_in_background: started_in_background() }
}

/// "Keep running in the background": closing the window hides it (Keel stays in the tray)
#[tauri::command(async)]
fn keel_set_background(app: AppHandle, on: bool) -> Result<BackgroundView, String> {
    use tauri_plugin_autostart::ManagerExt;
    if on {
        ensure_tray(&app)?;
    } else {
        // (starting hidden at login without a way back: off too)
        let _ = app.autolaunch().disable();
        let tray = app.state::<Tray>();
        let _building = tray.building.lock().unwrap();
        if tray.icon.lock().unwrap().take().is_some() {
            let _ = app.remove_tray_by_id("keel");
        }
    }
    change_prefs(&app, |p| p.background = on)?;
    Ok(keel_background(app))
}

/// "Connect when Keel starts"
#[tauri::command(async)]
fn keel_set_connect_at_start(app: AppHandle, on: bool) -> Result<BackgroundView, String> {
    change_prefs(&app, |p| p.connect = on)?;
    Ok(keel_background(app))
}

/// "Start with the PC": Keel starts hidden, in the background, when the user logs in
#[tauri::command(async)]
fn keel_set_autostart(app: AppHandle, on: bool) -> Result<BackgroundView, String> {
    use tauri_plugin_autostart::ManagerExt;
    if on {
        // (started at login, it runs in the background and connects: else it would do nothing)
        // (the tray first: without one, there'd be no way to the window)
        ensure_tray(&app)?;
        app.autolaunch().enable().map_err(|e| format!("Can't start Keel with the PC: {e}"))?;
        keel_set_background(app.clone(), true)?;
        keel_set_connect_at_start(app.clone(), true)?;
    } else {
        app.autolaunch().disable().map_err(|e| e.to_string())?;
    }
    Ok(keel_background(app))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    keel::desktop::builder(&KEEL)
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![keel::desktop::BACKGROUND_ARG])))
        .manage(Tray::default())
        .manage(keel::uninstall::UninstallHooks { refuse: depended_on, exit: exit_uninstalled })
        .setup(|app| {
            keel::desktop::setup(app, &KEEL)?;
            let handle = app.handle().clone();
            // (started at login, or by an app Keel syncs for: hidden, in the background, its window
            // never shown, keel::desktop::setup; relaunching Keel shows it, also where the tray can't)
            let hidden = started_in_background();
            if (hidden || read_prefs(&handle).background)
                && let Err(e) = ensure_tray(&handle)
            {
                log::warn!("{e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // (in the background: the window hides, Keel goes on syncing for the apps)
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && read_prefs(window.app_handle()).background
                && has_tray(window.app_handle())
            {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .manage(Serving::default())
        .manage(Links::default())
        .manage(Clients::default())
        .manage(Nets::default())
        .manage(AppUpdates::default())
        .invoke_handler(keel::generate_handler![keel_known, keel_apps, keel_set_settings, keel_forget, keel_known_read, keel_known_merge, keel_rename, keel_rename_dataset, keel_mirror_dataset, keel_mirror_profiles, keel_app_update_check, keel_app_latest, keel_app_update_install, keel_app_install, keel_installs_apps, keel_store_read, keel_store_write, keel_link_pc, keel_link_phone, keel_phones_serve, keel_phones_stop, keel_phone_send, keel_phone_close, keel_module_read, keel_workspace_open, keel_workspace_read, keel_workspace_commit, keel_pc_send, keel_pc_close, keel_link_open, keel_link_send, keel_link_close, keel_net_start, keel_net_stop, keel_net_call, keel_nets, keel_set_keel_syncs, keel_reach, keel_set_reach, keel_background, keel_set_background, keel_set_autostart, keel_set_connect_at_start, keel_quit])
        .run(tauri::generate_context!())
        .expect("error while running Keel");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_written_takes_the_newest_profile_file() {
        let dir = std::env::temp_dir().join(format!("keel-backup-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let base = dir.join("Discipline.json");
        let at = |p: &std::path::Path, secs: u64| {
            std::fs::write(p, "{}").unwrap();
            std::fs::File::options().write(true).open(p).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
        };
        assert_eq!(backup_written(&base), None);
        at(&base, 1_000);
        at(&dir.join("Discipline (Work).json"), 3_000);
        at(&dir.join("Discipline (x).txt"), 9_000);
        at(&dir.join("Other (Work).json"), 9_000);
        assert_eq!(backup_written(&base), Some(3_000_000));
        // (only a profile's file there: the first profile's was never written)
        std::fs::remove_file(&base).unwrap();
        assert_eq!(backup_written(&base), Some(3_000_000));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keel_config_is_unchanged() {
        assert_eq!(KEEL, keel::known::KEEL);
    }
}
