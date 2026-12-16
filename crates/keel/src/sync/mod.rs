//! Syncing with phones and other PCs on the home network and over Tailscale: the window loads the sync state
//! (`sync_start`) once it's ready for connections; the user turns networking on (`sync_set_enabled`;
//! off at every start: nothing listens, announces or connects until then), pairs devices, and exchanges the sync messages
//! with connected devices through commands (`sync_send`) and events (`sync-connected`,
//! `sync-message`, `sync-closed`, …). Phones connect over WebRTC (`endpoint.rs`), PCs over TLS
//! (`pcs.rs`); connection numbers are unique across both.
//!
//! The app's names come in as a literal [`Config`] (`keel::Config::sync`); the commands are
//! registered by `keel::desktop::builder` (or `keel::generate_handler!`), with these names.

pub mod endpoint;
pub mod framing;
pub mod local;
pub mod net;
pub mod pcs;
pub mod state;
pub mod test_endpoint;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use qrcode::render::svg;
use qrcode::QrCode;
use serde::Serialize;
use str0m::config::DtlsCert;
use str0m::{IceCreds, RtcConfig};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::desktop::DataDir;
use endpoint::{Command, Endpoint, EndpointConfig, EndpointEvent};
use pcs::{PcEvent, PcNet, PcNetConfig};
use state::{random_text, state_path, SyncState};

/// The app's names on the wire and on disk: literal values, never derived from each other (a typo
/// loses pairings or discovery, so each app's values are pinned by Keel's tests).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    /// The UDP and TCP port of a new identity, e.g. `47680` (then sync.json keeps the ports in use)
    pub default_port: u16,
    /// The QR code's first field, e.g. `"DS1"`: the phone's parser accepts only its app's
    pub code_prefix: &'static str,
    /// The WebRTC data channel's label, e.g. `"discipline"` (as keel/sync's `channelLabel`)
    pub channel_label: &'static str,
    /// The mDNS service type PCs announce and look for, e.g. `"_discipline._tcp.local."`
    pub service_type: &'static str,
    /// The start of the announced mDNS host name (then the device id and `.local.`), e.g. `"discipline-"`
    pub mdns_host_prefix: &'static str,
    /// The TLS server name a PC dials with, e.g. `"discipline"`
    pub tls_name: &'static str,
    /// What the PC pairing code's hash starts with, e.g. `"discipline-pair-v2"`: both PCs must use the same
    pub pair_hash_prefix: &'static str,
    /// The name of the phones' endpoint thread, e.g. `"discipline-sync"`
    pub thread_name: &'static str,
}

/// The user's answer to a device asking to sync (it has this PC's address and key, but this PC
/// doesn't know it)
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Answer {
    /// Paired from now on
    Accept,
    /// Not now: it may ask again after a pause
    Ignore,
    /// Refused for good, without asking, until the user unblocks it
    Block,
}

/// What the pairing QR code holds: `<prefix>|ip|port|ufrag|pass|fingerprint|secret|pcId` (as
/// keel/sync's `parsePairingCode` reads it).
pub fn pairing_payload(code_prefix: &str, address: SocketAddr, ufrag: &str, pass: &str, fingerprint: &str, secret: &str, device_id: &str) -> String {
    format!("{code_prefix}|{}|{}|{ufrag}|{pass}|{fingerprint}|{secret}|{device_id}", address.ip(), address.port())
}

/// How long a pairing QR code works
const PAIRING_TIME: Duration = Duration::from_secs(5 * 60);
/// How often the PC checks whether its network addresses changed
const ADDRESS_CHECK: Duration = Duration::from_secs(20);
/// Ports tried after the configured one is taken
pub const PORT_TRIES: u16 = 10;

struct Running {
    commands: Sender<Command>,
    thread: Option<JoinHandle<()>>,
    /// Where phones connect (home network first, then Tailscale), all on one port
    addresses: Vec<SocketAddr>,
    /// Connections to other PCs (None if it couldn't start)
    pcs: Option<PcNet>,
}

impl Running {
    fn stop(&mut self) {
        if let Some(pcs) = &self.pcs {
            pcs.stop();
        }
        let _ = self.commands.send(Command::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Sync's Tauri state (managed by `keel::desktop::builder`): the app's own `SyncNet`, loaded at `sync_start`.
pub struct SyncService {
    config: Config,
    net: SyncNet,
}

impl SyncService {
    pub fn new(config: Config) -> Self {
        SyncService { config, net: SyncNet::default() }
    }
}

/// Sends an event to whoever runs the sync (the app's window, or Keel's desktop app for an app): its name and payload
pub type Emit = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

fn send_event<T: Serialize>(emit: &Emit, name: &str, payload: T) {
    if let Ok(value) = serde_json::to_value(payload) {
        emit(name, value);
    }
}

/// An app's sync networking: its sync state (`sync.json`), serving phones (WebRTC) and other PCs
/// (TLS) while turned on, and the operations the app's window asks for (the `sync_*` commands).
/// The app runs its own; Keel's desktop app runs one per app it syncs for (`call` takes the
/// window's commands then). Events go to `emit`. A clone shares the same networking.
#[derive(Clone, Default)]
pub struct SyncNet {
    shared: Arc<Mutex<Option<Inner>>>,
}

struct Inner {
    config: Config,
    state: Arc<Mutex<SyncState>>,
    path: PathBuf,
    cert: DtlsCert,
    fingerprint: String,
    running: Option<Running>,
    /// The user turned networking on (it may still not run: no local network)
    enabled: bool,
    /// Other PCs may start pairing (the Settings dialog is open); kept here, so it survives restarts of serving
    pairing_allowed: bool,
    /// Bumped on each start and stop, so an old address watcher stops
    generation: u64,
    /// The last line logged about serving phones and PCs, by subject: the address watcher retries
    /// every 20 s, and the same line each time would push the rest out of the log (`report`)
    reported: HashMap<&'static str, String>,
    emit: Emit,
    /// A device asking to sync gets a popup (someone answers: the app's window, or Keel's for an app it shows)
    answers_asks: Arc<AtomicBool>,
}

/// Logs a line about `subject` (e.g. serving phones), unless it's the same as the last one about it.
fn report(inner: &mut Inner, subject: &'static str, level: log::Level, line: String) {
    if inner.reported.get(subject) != Some(&line) {
        log::log!(level, "{line}");
        inner.reported.insert(subject, line);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SyncInfo {
    device_id: String,
    name: String,
    /// Networking is on
    enabled: bool,
    /// "ip:port" phones connect to (the first of `addresses`), or null if networking is off or
    /// this PC isn't on a network
    address: Option<String>,
    /// Every "ip:port" phones connect to: home network, then Tailscale (since 2026-12-13)
    addresses: Vec<String>,
    /// Requests to sync from devices that aren't paired are refused without asking
    refuse_requests: bool,
    /// Whether sync is on when the app starts: "on", "off" or "last"
    startup: String,
    /// Sync was on when it was last switched (the window turns it on at a start for "last")
    last_enabled: bool,
    /// The data set as mirrored in sync.json (Keel's desktop app may have renamed it meanwhile)
    dataset: Option<state::DatasetMirror>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PhoneInfo {
    id: String,
    name: String,
    paired_at: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    /// What the QR code holds
    payload: String,
    svg: String,
    seconds: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PhoneAskPayload {
    conn: u64,
    phone_id: String,
    phone_name: String,
    code: String,
    same_name: bool,
    /// The name of a phone paired under that id (accepting replaces its pairing)
    replaces: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PcInfo {
    id: String,
    name: String,
    paired_at: u64,
    /// It refused this PC (not asked again until the user says so; since 2026-12-11)
    refused: bool,
    /// Where it can be reached (since 2026-12-13)
    addresses: Vec<AddressInfo>,
    /// An address it has that wasn't kept: all its addresses are pinned
    waiting_address: Option<String>,
    /// The address it's connected over now (None: not connected)
    connected_address: Option<String>,
}

/// A paired PC's address, as the Devices screen shows it
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AddressInfo {
    address: String,
    kind: Option<net::AddressKind>,
    /// The priority it's dialed with (lower first)
    priority: Option<u8>,
    /// The user set the priority (else the kind's default)
    custom_priority: bool,
    pinned: bool,
    /// Unix seconds, 0: never
    last_used: u64,
    /// When the PC last said it has it, or it was used (Unix seconds)
    last_seen: u64,
}

fn pc_info(pc: &state::PairedPc, connected: Option<&SocketAddr>) -> PcInfo {
    let addresses = pc.addresses.0.iter().map(|a| AddressInfo { address: a.address.clone(), kind: a.kind(), priority: a.effective_priority(), custom_priority: a.priority.is_some(), pinned: a.pinned, last_used: a.last_used, last_seen: a.last_seen }).collect();
    PcInfo { id: pc.id.clone(), name: pc.name.clone(), paired_at: pc.paired_at, refused: pc.refused_at.is_some(), addresses, waiting_address: pc.waiting_address.clone(), connected_address: connected.map(SocketAddr::to_string) }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PcsInfo {
    paired: Vec<PcInfo>,
    /// PCs on the network (paired ones too)
    found: Vec<pcs::FoundPc>,
}

/// A connection as `sync-connected` describes it
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub conn: u64,
    pub peer_id: String,
    pub peer_name: String,
    /// "phone" or "pc"
    pub kind: &'static str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ConnectedPayload {
    conn: u64,
    peer_id: String,
    peer_name: String,
    /// "phone" or "pc"
    kind: &'static str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RefusedPayload {
    peer_id: String,
    reason: String,
}

#[derive(Serialize, Clone)]
struct MessagePayload {
    conn: u64,
    text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PairedPayload {
    phone_id: String,
    phone_name: String,
}

/// The certificate's fingerprint as phones see it in the DTLS handshake (hex)
pub(crate) fn fingerprint_hex(cert: &DtlsCert) -> String {
    let mut probe = RtcConfig::new().set_dtls_cert(cert.clone()).build(Instant::now());
    state::hex(&probe.direct_api().local_dtls_fingerprint().bytes)
}

fn load(dir: &Path, config: Config, emit: Emit, answers_asks: Arc<AtomicBool>) -> Result<Inner, String> {
    let path = state_path(dir);
    let provider = str0m::crypto::from_feature_flags();
    let state = SyncState::load_or_create(&path, config.default_port, || {
        let cert = provider.dtls_provider.generate_certificate().expect("a certificate");
        (cert.certificate, cert.private_key)
    })
    .map_err(|e| format!("Can't load the sync settings: {e}"))?;
    let cert = DtlsCert { certificate: state.certificate_der().unwrap(), private_key: state.private_key_der().unwrap() };
    Ok(Inner { config, fingerprint: fingerprint_hex(&cert), state: Arc::new(Mutex::new(state)), path, cert, running: None, enabled: false, pairing_allowed: false, generation: 0, reported: HashMap::new(), emit, answers_asks })
}

/// Binds the endpoint's sockets on this PC's addresses (`ips`: home network, Tailscale) and starts serving.
/// Serving PCs goes on (it listens on all interfaces): only announced anew.
fn start_endpoint(inner: &mut Inner, ips: &[IpAddr]) -> Option<Vec<SocketAddr>> {
    let mut pcs = None;
    if let Some(mut running) = inner.running.take() {
        pcs = running.pcs.take();
        running.stop();
    }
    if ips.is_empty() {
        report(inner, "phones", log::Level::Warn, "not connected to a network: phones and PCs can't connect".into());
        return None;
    }
    let (port, ice) = {
        let s = inner.state.lock().unwrap();
        (s.port, IceCreds { ufrag: s.ice_ufrag.clone(), pass: s.ice_pass.clone() })
    };
    let shown = ips.iter().map(IpAddr::to_string).collect::<Vec<_>>().join(", ");
    let Some(sockets) = net::bind_udp(ips, port, PORT_TRIES) else {
        report(inner, "phones", log::Level::Warn, format!("can't serve phones: UDP ports {port} to {} on {shown} are all taken", port.wrapping_add(PORT_TRIES - 1)));
        return None;
    };
    let addresses: Vec<SocketAddr> = sockets.iter().filter_map(|s| s.local_addr().ok()).collect();
    let bound = addresses.first()?.port();
    report(inner, "phones", log::Level::Info, format!("serving phones at {shown}, port {bound} (UDP){}", if bound != port { format!(", as port {port} is taken") } else { String::new() }));
    // phones paired from now on know this port: keep it (also for when the usual one is free again)
    if bound != port {
        let mut s = inner.state.lock().unwrap();
        let mut next = s.clone();
        next.port = bound;
        match next.save(&inner.path) {
            Ok(()) => *s = next,
            Err(e) => log::warn!("can't save the sync port: {e}"),
        }
    }
    let path = inner.path.clone();
    let config = EndpointConfig {
        channel_label: inner.config.channel_label,
        cert: inner.cert.clone(),
        ice,
        device_id: inner.state.lock().unwrap().device_id.clone(),
        state: Arc::clone(&inner.state),
        save: Box::new(move |s: &SyncState| s.save(&path)),
        answers_asks: Arc::clone(&inner.answers_asks),
    };
    let emit = Arc::clone(&inner.emit);
    let events = Box::new(move |event: EndpointEvent| {
        match event {
            EndpointEvent::Connected { conn, phone_id, phone_name } => send_event(&emit, "sync-connected", ConnectedPayload { conn, peer_id: phone_id, peer_name: phone_name, kind: "phone" }),
            EndpointEvent::Message { conn, text } => send_event(&emit, "sync-message", MessagePayload { conn, text }),
            EndpointEvent::Closed { conn } => send_event(&emit, "sync-closed", conn),
            EndpointEvent::Paired { phone_id, phone_name } => send_event(&emit, "sync-paired", PairedPayload { phone_id, phone_name }),
            EndpointEvent::Asked { conn, phone_id, phone_name, code, same_name, replaces } => send_event(&emit, "sync-phone-ask", PhoneAskPayload { conn, phone_id, phone_name, code, same_name, replaces }),
            EndpointEvent::AskEnded { conn } => send_event(&emit, "sync-phone-ask-ended", conn),
        }
    });
    let endpoint = match Endpoint::new(sockets, config, events) {
        Ok(endpoint) => endpoint,
        Err(e) => {
            report(inner, "phones", log::Level::Warn, format!("can't serve phones: {e}"));
            return None;
        }
    };
    let (commands, receiver) = mpsc::channel();
    let thread = match std::thread::Builder::new().name(inner.config.thread_name.into()).spawn(move || endpoint.run(receiver)) {
        Ok(thread) => thread,
        Err(e) => {
            report(inner, "phones", log::Level::Warn, format!("can't serve phones: {e}"));
            return None;
        }
    };
    let pcs = match pcs {
        Some(pcs) => {
            pcs.renamed();
            Some(pcs)
        }
        None => start_pcs(inner),
    };
    inner.running = Some(Running { commands, thread: Some(thread), addresses: addresses.clone(), pcs });
    Some(addresses)
}

fn start_pcs(inner: &mut Inner) -> Option<PcNet> {
    let emit = Arc::clone(&inner.emit);
    let events: pcs::Events = Arc::new(move |event: PcEvent| match event {
        PcEvent::Connected { conn, peer_id, peer_name } => send_event(&emit, "sync-connected", ConnectedPayload { conn, peer_id, peer_name, kind: "pc" }),
        PcEvent::Message { conn, text } => send_event(&emit, "sync-message", MessagePayload { conn, text }),
        PcEvent::Closed { conn } => send_event(&emit, "sync-closed", conn),
        PcEvent::Found(found) => send_event(&emit, "sync-pcs-found", found),
        PcEvent::Pairing(pairing) => send_event(&emit, "sync-pc-pairing", pairing),
        PcEvent::Refused { peer_id, reason } => send_event(&emit, "sync-pc-refused", RefusedPayload { peer_id, reason }),
        PcEvent::Ask(ask) => send_event(&emit, "sync-pc-ask", ask),
    });
    let path = inner.path.clone();
    let config = PcNetConfig {
        names: inner.config,
        certificate: inner.cert.certificate.clone(),
        private_key: inner.cert.private_key.clone(),
        state: Arc::clone(&inner.state),
        save: Arc::new(move |s: &SyncState| s.save(&path)),
        discovery: true,
        answers_asks: Arc::clone(&inner.answers_asks),
        addresses: net::local_addresses,
    };
    // (on all interfaces: a paired PC proves its key, from wherever it connects)
    let pcs = match PcNet::start(tauri::async_runtime::handle().inner(), IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), config, events) {
        Ok(pcs) => pcs,
        Err(e) => {
            report(inner, "pcs", log::Level::Warn, format!("can't serve other PCs: {e}"));
            return None;
        }
    };
    report(inner, "pcs", log::Level::Info, format!("serving other PCs at {} (TCP)", pcs.local_addr()));
    pcs.set_pairing_allowed(inner.pairing_allowed);
    Some(pcs)
}

fn info(inner: &Inner) -> SyncInfo {
    let s = inner.state.lock().unwrap();
    let addresses: Vec<String> = inner.running.as_ref().map(|r| r.addresses.iter().map(SocketAddr::to_string).collect()).unwrap_or_default();
    SyncInfo { device_id: s.device_id.clone(), name: s.name.clone(), enabled: inner.enabled, address: addresses.first().cloned(), addresses, refuse_requests: s.refuse_requests, startup: s.startup.clone().unwrap_or_else(|| "off".into()), last_enabled: s.last_enabled, dataset: s.dataset.clone() }
}

fn pcs_of(inner: &Inner) -> Result<&PcNet, String> {
    if !inner.enabled {
        return Err("Turn on syncing first.".into());
    }
    inner.running.as_ref().and_then(|r| r.pcs.as_ref()).ok_or_else(|| "This PC isn't connected to a network.".into())
}

fn send(inner: &Inner, command: Command) {
    if let Some(running) = &inner.running {
        let _ = running.commands.send(command);
    }
}

/// Loads the sync state. Networking is off at every start (also after the window reloaded): the
/// window must be listening for events before it's turned on.
#[tauri::command(async)]
pub fn sync_start(app: AppHandle, service: State<'_, SyncService>) -> Result<SyncInfo, String> {
    if !service.net.loaded() {
        let dir = app.try_state::<DataDir>().ok_or("The app has no data folder.")?.path.clone();
        let emit: Emit = Arc::new(move |name, payload| {
            let _ = app.emit(name, payload);
        });
        service.net.load(&dir, service.config, emit, Arc::new(AtomicBool::new(true)))?;
    }
    service.net.start()
}

/// Turns networking on (listening for phones and PCs, announcing this PC, dialing paired PCs) or off.
#[tauri::command(async)]
pub fn sync_set_enabled(service: State<'_, SyncService>, enabled: bool) -> Result<SyncInfo, String> {
    service.net.set_enabled(enabled)
}

fn stop_serving(inner: &mut Inner) {
    if inner.enabled {
        log::info!("sync networking off");
    }
    if let Some(mut running) = inner.running.take() {
        running.stop();
    }
    inner.enabled = false;
    inner.generation += 1;
    // (turned on again: logged anew)
    inner.reported.clear();
}

/// Reads in how this PC wants to be reached (Keel's desktop app may have changed it)
fn refresh_reach(inner: &Inner) {
    let reach = inner.path.parent().and_then(net::Reach::read);
    inner.state.lock().unwrap().reach = reach;
}

fn serve(shared: &Arc<Mutex<Option<Inner>>>, inner: &mut Inner) {
    log::info!("sync networking on");
    inner.enabled = true;
    refresh_reach(inner);
    let mut ips = net::local_addresses();
    start_endpoint(inner, &ips);
    inner.generation += 1;
    let generation = inner.generation;
    let addresses = inner.running.as_ref().map(|r| r.addresses.clone());

    // new network addresses (other Wi-Fi, a new lease, Tailscale turned on): serve there instead
    let watcher = Arc::downgrade(shared);
    std::thread::spawn(move || {
        let mut current = addresses;
        loop {
            std::thread::sleep(ADDRESS_CHECK);
            // (the networking is gone: nothing to watch)
            let Some(shared) = watcher.upgrade() else { return };
            let mut guard = shared.lock().unwrap();
            let Some(inner) = guard.as_mut() else { return };
            if inner.generation != generation {
                return;
            }
            refresh_reach(inner);
            // (also if the endpoint stopped, e.g. it panicked)
            let stopped = inner.running.as_ref().is_some_and(|r| r.thread.as_ref().is_none_or(|t| t.is_finished()));
            // (the addresses last seen: they may be there while serving on them fails)
            let now = net::local_addresses();
            // (not serving although it has addresses, e.g. the port was taken: tried again)
            if stopped || now != ips || (current.is_none() && !now.is_empty()) {
                if stopped {
                    log::warn!("the phones' endpoint stopped: restarting it");
                } else if now != ips {
                    let shown = |ips: &[IpAddr]| if ips.is_empty() { "none".to_string() } else { ips.iter().map(IpAddr::to_string).collect::<Vec<_>>().join(", ") };
                    log::info!("network addresses changed: {} -> {}", shown(&ips), shown(&now));
                }
                ips = now;
                let previous = current.clone();
                current = start_endpoint(inner, &ips);
                // (the window logs each: only a change, or a restart)
                if current != previous || stopped {
                    send_event(&inner.emit, "sync-address", current.as_ref().map(|a| a.iter().map(SocketAddr::to_string).collect::<Vec<_>>()).unwrap_or_default());
                }
            } else if inner.running.as_ref().is_some_and(|r| r.pcs.is_none()) {
                // (serving PCs couldn't start: try again)
                let pcs = start_pcs(inner);
                if let Some(running) = inner.running.as_mut() {
                    running.pcs = pcs;
                }
            }
        }
    });
}

fn with_inner<T>(net: &SyncNet, f: impl FnOnce(&mut Inner) -> Result<T, String>) -> Result<T, String> {
    let mut guard = net.shared.lock().unwrap();
    let inner = guard.as_mut().ok_or("Syncing hasn't started.")?;
    f(inner)
}

/// An argument of a command called through `SyncNet::call` (missing: null, e.g. for an `Option`)
fn arg<T: serde::de::DeserializeOwned>(args: &serde_json::Value, name: &str) -> Result<T, String> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(serde_json::Value::Null)).map_err(|e| format!("{name}: {e}"))
}

fn json<T: Serialize>(result: Result<T, String>) -> Result<serde_json::Value, String> {
    result.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
}

impl SyncNet {
    /// Loads the sync state from `dir` (the app's data folder), or makes a new identity there.
    /// Loaded already: stays as it is. `answers_asks`: whether a device asking to sync gets a popup.
    pub fn load(&self, dir: &Path, config: Config, emit: Emit, answers_asks: Arc<AtomicBool>) -> Result<(), String> {
        let mut guard = self.shared.lock().unwrap();
        if guard.is_none() {
            *guard = Some(load(dir, config, emit, answers_asks)?);
        }
        Ok(())
    }

    pub fn loaded(&self) -> bool {
        self.shared.lock().unwrap().is_some()
    }

    /// The window starts: networking off (it must listen for events before it's turned on), and the
    /// state read anew (Keel's desktop app may have changed it meanwhile, e.g. while it synced for the app)
    pub fn start(&self) -> Result<SyncInfo, String> {
        with_inner(self, |inner| {
            stop_serving(inner);
            match SyncState::parse(&std::fs::read_to_string(&inner.path).map_err(|e| format!("Can't load the sync settings: {e}"))?, inner.config.default_port) {
                Ok(state) => *inner.state.lock().unwrap() = state,
                Err(e) => return Err(format!("Can't load the sync settings: {e}")),
            }
            // (a reloaded window has no dialog open)
            inner.pairing_allowed = false;
            Ok(info(inner))
        })
    }

    /// Turns networking on (listening for phones and PCs, announcing this PC, dialing paired PCs) or off.
    pub fn set_enabled(&self, enabled: bool) -> Result<SyncInfo, String> {
        let mut guard = self.shared.lock().unwrap();
        let inner = guard.as_mut().ok_or("Syncing hasn't started.")?;
        if enabled && !inner.enabled {
            serve(&self.shared, inner);
        } else if !enabled {
            stop_serving(inner);
        }
        // (remembered for "as last time" at the next start; not saving it only costs that)
        if inner.state.lock().unwrap().last_enabled != enabled {
            let _ = change_state(inner, |s| {
                s.last_enabled = enabled;
                Ok(())
            });
        }
        Ok(info(inner))
    }

    /// Stops networking for good (Keel lets go of an app)
    pub fn stop(&self) {
        if let Some(inner) = self.shared.lock().unwrap().as_mut() {
            stop_serving(inner);
        }
    }

    /// The phones and PCs connected now (Keel's desktop app hands them to the app's window when it
    /// takes over, and back)
    pub fn connections(&self) -> Vec<ConnectionInfo> {
        let guard = self.shared.lock().unwrap();
        let Some(running) = guard.as_ref().and_then(|i| i.running.as_ref()) else { return Vec::new() };
        let mut list: Vec<ConnectionInfo> = running.pcs.as_ref().map(|p| p.connections()).unwrap_or_default().into_iter().map(|(conn, peer_id, peer_name)| ConnectionInfo { conn, peer_id, peer_name, kind: "pc" }).collect();
        let (tx, rx) = mpsc::channel();
        if running.commands.send(Command::Connections(tx)).is_ok()
            && let Ok(phones) = rx.recv_timeout(Duration::from_secs(2))
        {
            list.extend(phones.into_iter().map(|(conn, peer_id, peer_name)| ConnectionInfo { conn, peer_id, peer_name, kind: "phone" }));
        }
        list
    }

    /// The sync state (shared with the networking: a change shows at once)
    pub fn state(&self) -> Option<Arc<Mutex<SyncState>>> {
        self.shared.lock().unwrap().as_ref().map(|i| Arc::clone(&i.state))
    }

    /// Runs a window's command (as its `sync_*` command would, with its arguments in camelCase)
    pub fn call(&self, command: &str, args: &serde_json::Value) -> Result<serde_json::Value, String> {
        match command {
            "sync_start" => json(self.start()),
            "sync_info" => json(with_inner(self, |inner| Ok(info(inner)))),
            "sync_set_enabled" => json(self.set_enabled(arg(args, "enabled")?)),
            "sync_pairing_start" => json(self.pairing_start()),
            "sync_pairing_stop" => json(self.pairing_stop()),
            "sync_phones" => json(self.phones()),
            "sync_forget" => json(self.forget(arg(args, "phoneId")?)),
            "sync_rename" => json(self.rename(arg(args, "name")?)),
            "sync_set_dataset" => json(self.set_dataset(arg(args, "dataset")?)),
            "sync_set_profiles" => json(self.set_profiles(arg(args, "profiles")?)),
            "sync_send" => json(self.send(arg(args, "conn")?, arg(args, "text")?)),
            "sync_close" => json(self.close(arg(args, "conn")?)),
            "sync_pcs" => json(self.pcs()),
            "sync_pc_answer" => json(self.pc_answer(arg(args, "code")?, arg(args, "answer")?)),
            "sync_phone_answer" => json(self.phone_answer(arg(args, "conn")?, arg(args, "code")?, arg(args, "answer")?)),
            "sync_pc_ask_again" => json(self.pc_ask_again(arg(args, "peerId")?)),
            "sync_pc_pair" => json(self.pc_pair(arg(args, "peerId")?)),
            "sync_pc_pair_confirm" => json(self.pc_pair_confirm(arg(args, "code")?)),
            "sync_pc_pairing_allowed" => json(self.pc_pairing_allowed(arg(args, "allowed")?)),
            "sync_pc_pair_cancel" => json(self.pc_pair_cancel()),
            "sync_forget_pc" => json(self.forget_pc(arg(args, "peerId")?)),
            "sync_pc_address_set" => json(self.pc_address_set(arg(args, "peerId")?, arg(args, "address")?, arg(args, "priority")?, arg(args, "pinned")?)),
            "sync_pc_address_remove" => json(self.pc_address_remove(arg(args, "peerId")?, arg(args, "address")?)),
            "sync_retry" => json(self.retry()),
            "sync_pc_address_put" => json(self.pc_address_put(arg(args, "peerId")?, arg(args, "ip")?, arg(args, "replacing")?)),
            "sync_pc_addresses_order" => json(self.pc_addresses_order(arg(args, "peerId")?, arg(args, "addresses")?)),
            "sync_blocked" => json(self.blocked()),
            "sync_unblock" => json(self.unblock(arg(args, "id")?)),
            "sync_set_refuse_requests" => json(self.set_refuse_requests(arg(args, "refuse")?)),
            "sync_set_startup" => json(self.set_startup(arg(args, "startup")?)),
            _ => Err(format!("unknown command {command}")),
        }
    }

    /// Opens pairing for a few minutes: returns the QR code a phone scans.
    pub fn pairing_start(&self) -> Result<PairingCode, String> {
        with_inner(self, |inner| {
            if !inner.enabled {
                return Err("Turn on syncing first.".into());
            }
            let address = inner.running.as_ref().and_then(|r| r.addresses.first().copied()).ok_or("This PC isn't connected to a network.")?;
            let secret = random_text(20);
            let (ufrag, pass, id) = {
                let s = inner.state.lock().unwrap();
                (s.ice_ufrag.clone(), s.ice_pass.clone(), s.device_id.clone())
            };
            let payload = pairing_payload(inner.config.code_prefix, address, &ufrag, &pass, &inner.fingerprint, &secret, &id);
            let code = QrCode::new(payload.as_bytes()).map_err(|e| e.to_string())?;
            let svg = code.render::<svg::Color>().min_dimensions(240, 240).quiet_zone(true).build();
            send(inner, Command::Pairing(Some((secret, Instant::now() + PAIRING_TIME))));
            Ok(PairingCode { payload, svg, seconds: PAIRING_TIME.as_secs() })
        })
    }
    pub fn pairing_stop(&self) -> Result<(), String> {
        with_inner(self, |inner| {
            send(inner, Command::Pairing(None));
            Ok(())
        })
    }
    pub fn phones(&self) -> Result<Vec<PhoneInfo>, String> {
        with_inner(self, |inner| {
            let s = inner.state.lock().unwrap();
            Ok(s.phones.iter().map(|p| PhoneInfo { id: p.id.clone(), name: p.name.clone(), paired_at: p.paired_at }).collect())
        })
    }
    /// Unpairs a phone: it can't connect any more (until paired again).
    pub fn forget(&self, phone_id: String) -> Result<(), String> {
        with_inner(self, |inner| {
            {
                let mut s = inner.state.lock().unwrap();
                let mut next = s.clone();
                if next.forget_phone(&phone_id) {
                    next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                    *s = next;
                }
            }
            send(inner, Command::Forget { phone_id });
            Ok(())
        })
    }
    pub fn rename(&self, name: String) -> Result<SyncInfo, String> {
        with_inner(self, |inner| {
            let name: String = name.chars().filter(|c| !c.is_control()).take(64).collect::<String>().trim().to_string();
            if name.is_empty() {
                return Err("Enter a name.".into());
            }
            {
                let mut s = inner.state.lock().unwrap();
                let mut next = s.clone();
                next.name = name;
                next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                *s = next;
            }
            if let Ok(pcs) = pcs_of(inner) {
                pcs.renamed();
            }
            Ok(info(inner))
        })
    }
    /// Mirrors the app's data set in sync.json (see `SyncState::dataset`). A newer name of the same data
    /// set already there (Keel renamed it while the app was closed) stays: the page takes it from
    /// `SyncInfo::dataset`.
    pub fn set_dataset(&self, dataset: state::DatasetMirror) -> Result<SyncInfo, String> {
        with_inner(self, |inner| {
            let dataset = dataset.checked().ok_or("That data set isn't valid.")?;
            {
                let mut s = inner.state.lock().unwrap();
                let newer_there = s.dataset.as_ref().is_some_and(|d| d.id == dataset.id && d.renamed_at > dataset.renamed_at);
                if !newer_there && s.dataset.as_ref() != Some(&dataset) {
                    let mut next = s.clone();
                    next.dataset = Some(dataset);
                    next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                    *s = next;
                }
            }
            Ok(info(inner))
        })
    }
    /// Mirrors every profile's data set in sync.json (see `SyncState::profiles`)
    pub fn set_profiles(&self, profiles: Vec<state::DatasetMirror>) -> Result<SyncInfo, String> {
        with_inner(self, |inner| {
            let profiles = state::checked_profiles(profiles);
            {
                let mut s = inner.state.lock().unwrap();
                if s.profiles.as_ref() != Some(&profiles) {
                    let mut next = s.clone();
                    next.profiles = Some(profiles);
                    next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                    *s = next;
                }
            }
            Ok(info(inner))
        })
    }
    pub fn send(&self, conn: u64, text: String) -> Result<(), String> {
        with_inner(self, |inner| {
            // (the connection is a phone's or a PC's; each side ignores numbers it doesn't know)
            if let Ok(pcs) = pcs_of(inner) {
                pcs.send(conn, text.clone());
            }
            send(inner, Command::Send { conn, text });
            Ok(())
        })
    }
    pub fn close(&self, conn: u64) -> Result<(), String> {
        with_inner(self, |inner| {
            if let Ok(pcs) = pcs_of(inner) {
                pcs.close(conn);
            }
            send(inner, Command::Close { conn });
            Ok(())
        })
    }
    /// The paired PCs, and the PCs on the network.
    pub fn pcs(&self) -> Result<PcsInfo, String> {
        with_inner(self, |inner| {
            let connected = pcs_of(inner).map(PcNet::connected_addresses).unwrap_or_default();
            let paired = inner.state.lock().unwrap().pcs.iter().map(|p| pc_info(p, connected.get(&p.id))).collect();
            let found = pcs_of(inner).map(PcNet::found).unwrap_or_default();
            Ok(PcsInfo { paired, found })
        })
    }
    /// The user's answer to a PC asking to sync (`sync-pc-ask` with state `asked` and this code)
    pub fn pc_answer(&self, code: String, answer: Answer) -> Result<(), String> {
        with_inner(self, |inner| {
            pcs_of(inner)?.answer(&code, answer);
            Ok(())
        })
    }
    /// The user's answer to a phone asking to sync (`sync-phone-ask` with this connection and code)
    pub fn phone_answer(&self, conn: u64, code: String, answer: Answer) -> Result<(), String> {
        with_inner(self, |inner| {
            send(inner, Command::Answer { conn, code, answer });
            Ok(())
        })
    }
    /// Asks a PC that refused this one again
    pub fn pc_ask_again(&self, peer_id: String) -> Result<(), String> {
        with_inner(self, |inner| pcs_of(inner)?.ask_again(&peer_id).map_err(|e| format!("Can't save: {e}")))
    }
    /// Starts pairing with a PC on the network; both screens then show a code (`sync-pc-pairing`).
    pub fn pc_pair(&self, peer_id: String) -> Result<(), String> {
        with_inner(self, |inner| pcs_of(inner)?.pair(&peer_id))
    }
    /// The user confirmed that both screens show this code.
    pub fn pc_pair_confirm(&self, code: String) -> Result<(), String> {
        with_inner(self, |inner| {
            pcs_of(inner)?.confirm_pairing(&code);
            Ok(())
        })
    }
    /// Other PCs may start pairing with this one only while this is on (the Settings dialog is open).
    pub fn pc_pairing_allowed(&self, allowed: bool) -> Result<(), String> {
        with_inner(self, |inner| {
            inner.pairing_allowed = allowed;
            if let Ok(pcs) = pcs_of(inner) {
                pcs.set_pairing_allowed(allowed);
            }
            Ok(())
        })
    }
    pub fn pc_pair_cancel(&self) -> Result<(), String> {
        with_inner(self, |inner| {
            if let Ok(pcs) = pcs_of(inner) {
                pcs.cancel_pairing();
            }
            Ok(())
        })
    }
    /// Changes the sync state as Keel's desktop app changes a closed app's (a rename, a pairing):
    /// `change` returns whether it changed anything (then it's saved). The networking sees it at
    /// once (it shares the state); a removed phone or PC goes through `forget`/`forget_pc` instead.
    pub fn change(&self, change: impl FnOnce(&mut SyncState) -> bool) -> Result<(), String> {
        with_inner(self, |inner| {
            let mut s = inner.state.lock().unwrap();
            let mut next = s.clone();
            if change(&mut next) {
                next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                *s = next;
            }
            Ok(())
        })
    }
    /// Unpairs a PC: it can't connect any more (until paired again).
    pub fn forget_pc(&self, peer_id: String) -> Result<(), String> {
        with_inner(self, |inner| match pcs_of(inner) {
            Ok(pcs) => pcs.forget(&peer_id).map_err(|e| format!("Can't save: {e}")),
            // (not serving right now: just remove it)
            Err(_) => {
                let mut s = inner.state.lock().unwrap();
                let mut next = s.clone();
                if next.forget_pc(&peer_id) {
                    next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
                    *s = next;
                }
                Ok(())
            }
        })
    }
    /// The user's priority (None: the kind's default) and pin of a paired PC's address
    pub fn pc_address_set(&self, peer_id: String, address: String, priority: Option<u8>, pinned: bool) -> Result<(), String> {
        with_inner(self, |inner| {
            change_state(inner, |s| {
                let pc = s.pc_mut(&peer_id).ok_or("That PC isn't paired any more.")?;
                if !pc.addresses.set(&address, priority, pinned) {
                    return Err("That address isn't known any more.".into());
                }
                pc.edited(now_ms());
                pc.make_room(net::now_seconds());
                Ok(())
            })?;
            if let Ok(pcs) = pcs_of(inner) {
                pcs.addresses_changed(&peer_id);
            }
            Ok(())
        })
    }
    /// "Connect now": the paired PCs not connected are dialed at once (phones connect by themselves)
    pub fn retry(&self) -> Result<(), String> {
        with_inner(self, |inner| {
            pcs_of(inner)?.retry_now();
            Ok(())
        })
    }
    /// The user's address of a paired PC, by its IP (new, or in place of `replacing`): see `Addresses::put`
    pub fn pc_address_put(&self, peer_id: String, ip: String, replacing: Option<String>) -> Result<String, String> {
        self.change_addresses(&peer_id, |pc| {
            let address = pc.addresses.put(&ip, replacing.as_deref(), net::now_seconds())?;
            pc.put_address(&address, replacing.as_deref(), net::now_seconds());
            pc.edited(now_ms());
            Ok(address)
        })
    }
    /// The order a paired PC's addresses are dialed in (the user's)
    pub fn pc_addresses_order(&self, peer_id: String, addresses: Vec<String>) -> Result<(), String> {
        self.change_addresses(&peer_id, |pc| {
            pc.addresses.order(&addresses);
            pc.edited(now_ms());
            Ok(())
        })
    }
    fn change_addresses<T>(&self, peer_id: &str, change: impl FnOnce(&mut state::PairedPc) -> Result<T, String>) -> Result<T, String> {
        with_inner(self, |inner| {
            let mut result = None;
            change_state(inner, |s| {
                let pc = s.pc_mut(peer_id).ok_or("That PC isn't paired any more.")?;
                result = Some(change(pc)?);
                pc.make_room(net::now_seconds());
                Ok(())
            })?;
            if let Ok(pcs) = pcs_of(inner) {
                pcs.addresses_changed(peer_id);
            }
            result.ok_or_else(|| "That PC isn't paired any more.".into())
        })
    }
    /// Removes an address of a paired PC (one that was waiting for room takes its place)
    pub fn pc_address_remove(&self, peer_id: String, address: String) -> Result<(), String> {
        with_inner(self, |inner| {
            change_state(inner, |s| {
                let pc = s.pc_mut(&peer_id).ok_or("That PC isn't paired any more.")?;
                // (it comes back if the PC tells it again: then it's really one of its addresses;
                // the other devices forget it too, `PairedPc::gone`)
                pc.remove_address(&address, net::now_seconds());
                pc.make_room(net::now_seconds());
                Ok(())
            })?;
            if let Ok(pcs) = pcs_of(inner) {
                pcs.addresses_changed(&peer_id);
            }
            Ok(())
        })
    }
    /// The devices the user blocked
    pub fn blocked(&self) -> Result<Vec<state::BlockedDevice>, String> {
        with_inner(self, |inner| Ok(inner.state.lock().unwrap().blocked.clone()))
    }
    pub fn unblock(&self, id: String) -> Result<(), String> {
        with_inner(self, |inner| {
            change_state(inner, |s| {
                s.unblock(&id);
                Ok(())
            })
        })
    }
    /// Whether requests to sync from devices that aren't paired are refused without asking
    pub fn set_refuse_requests(&self, refuse: bool) -> Result<SyncInfo, String> {
        with_inner(self, |inner| {
            change_state(inner, |s| {
                s.refuse_requests = refuse;
                Ok(())
            })?;
            Ok(info(inner))
        })
    }
    /// Whether sync is on when the app starts: "on", "off" or "last" (as it was last)
    pub fn set_startup(&self, startup: String) -> Result<SyncInfo, String> {
        if !matches!(startup.as_str(), "on" | "off" | "last") {
            return Err("Unknown choice.".into());
        }
        with_inner(self, |inner| {
            change_state(inner, |s| {
                s.startup = Some(startup);
                Ok(())
            })?;
            Ok(info(inner))
        })
    }
}

/// Opens pairing for a few minutes: returns the QR code a phone scans.
#[tauri::command(async)]
pub fn sync_pairing_start(service: State<'_, SyncService>) -> Result<PairingCode, String> {
    service.net.pairing_start()
}

#[tauri::command(async)]
pub fn sync_pairing_stop(service: State<'_, SyncService>) -> Result<(), String> {
    service.net.pairing_stop()
}

#[tauri::command(async)]
pub fn sync_phones(service: State<'_, SyncService>) -> Result<Vec<PhoneInfo>, String> {
    service.net.phones()
}

/// Unpairs a phone: it can't connect any more (until paired again).
#[tauri::command(async)]
pub fn sync_forget(service: State<'_, SyncService>, phone_id: String) -> Result<(), String> {
    service.net.forget(phone_id)
}

#[tauri::command(async)]
pub fn sync_rename(service: State<'_, SyncService>, name: String) -> Result<SyncInfo, String> {
    service.net.rename(name)
}

/// Mirrors the app's data set in sync.json (see `SyncState::dataset`). A newer name of the same data
/// set already there (Keel renamed it while the app was closed) stays: the page takes it from
/// `SyncInfo::dataset`.
#[tauri::command(async)]
pub fn sync_set_dataset(service: State<'_, SyncService>, dataset: state::DatasetMirror) -> Result<SyncInfo, String> {
    service.net.set_dataset(dataset)
}

/// Mirrors every profile's data set in sync.json (see `SyncState::profiles`)
#[tauri::command(async)]
pub fn sync_set_profiles(service: State<'_, SyncService>, profiles: Vec<state::DatasetMirror>) -> Result<SyncInfo, String> {
    service.net.set_profiles(profiles)
}

#[tauri::command(async)]
pub fn sync_send(service: State<'_, SyncService>, conn: u64, text: String) -> Result<(), String> {
    service.net.send(conn, text)
}

#[tauri::command(async)]
pub fn sync_close(service: State<'_, SyncService>, conn: u64) -> Result<(), String> {
    service.net.close(conn)
}

/// The paired PCs, and the PCs on the network.
#[tauri::command(async)]
pub fn sync_pcs(service: State<'_, SyncService>) -> Result<PcsInfo, String> {
    service.net.pcs()
}

/// The user's answer to a PC asking to sync (`sync-pc-ask` with state `asked` and this code)
#[tauri::command(async)]
pub fn sync_pc_answer(service: State<'_, SyncService>, code: String, answer: Answer) -> Result<(), String> {
    service.net.pc_answer(code, answer)
}

/// The user's answer to a phone asking to sync (`sync-phone-ask` with this connection and code)
#[tauri::command(async)]
pub fn sync_phone_answer(service: State<'_, SyncService>, conn: u64, code: String, answer: Answer) -> Result<(), String> {
    service.net.phone_answer(conn, code, answer)
}

/// Asks a PC that refused this one again
#[tauri::command(async)]
pub fn sync_pc_ask_again(service: State<'_, SyncService>, peer_id: String) -> Result<(), String> {
    service.net.pc_ask_again(peer_id)
}

/// Starts pairing with a PC on the network; both screens then show a code (`sync-pc-pairing`).
#[tauri::command(async)]
pub fn sync_pc_pair(service: State<'_, SyncService>, peer_id: String) -> Result<(), String> {
    service.net.pc_pair(peer_id)
}

/// The user confirmed that both screens show this code.
#[tauri::command(async)]
pub fn sync_pc_pair_confirm(service: State<'_, SyncService>, code: String) -> Result<(), String> {
    service.net.pc_pair_confirm(code)
}

/// Other PCs may start pairing with this one only while this is on (the Settings dialog is open).
#[tauri::command(async)]
pub fn sync_pc_pairing_allowed(service: State<'_, SyncService>, allowed: bool) -> Result<(), String> {
    service.net.pc_pairing_allowed(allowed)
}

#[tauri::command(async)]
pub fn sync_pc_pair_cancel(service: State<'_, SyncService>) -> Result<(), String> {
    service.net.pc_pair_cancel()
}

/// Unpairs a PC: it can't connect any more (until paired again).
#[tauri::command(async)]
pub fn sync_forget_pc(service: State<'_, SyncService>, peer_id: String) -> Result<(), String> {
    service.net.forget_pc(peer_id)
}

/// Changes the sync state and saves it (unchanged if saving fails)
fn change_state(inner: &Inner, change: impl FnOnce(&mut SyncState) -> Result<(), String>) -> Result<(), String> {
    let mut s = inner.state.lock().unwrap();
    let mut next = s.clone();
    change(&mut next)?;
    next.save(&inner.path).map_err(|e| format!("Can't save: {e}"))?;
    *s = next;
    Ok(())
}

/// The user's priority (None: the kind's default) and pin of a paired PC's address
#[tauri::command(async)]
pub fn sync_pc_address_set(service: State<'_, SyncService>, peer_id: String, address: String, priority: Option<u8>, pinned: bool) -> Result<(), String> {
    service.net.pc_address_set(peer_id, address, priority, pinned)
}

/// "Connect now": the paired PCs not connected are dialed at once
#[tauri::command(async)]
pub fn sync_retry(service: State<'_, SyncService>) -> Result<(), String> {
    service.net.retry()
}

/// The user's address of a paired PC, by its IP (new, or in place of `replacing`)
#[tauri::command(async)]
pub fn sync_pc_address_put(service: State<'_, SyncService>, peer_id: String, ip: String, replacing: Option<String>) -> Result<String, String> {
    service.net.pc_address_put(peer_id, ip, replacing)
}

/// The order a paired PC's addresses are dialed in
#[tauri::command(async)]
pub fn sync_pc_addresses_order(service: State<'_, SyncService>, peer_id: String, addresses: Vec<String>) -> Result<(), String> {
    service.net.pc_addresses_order(peer_id, addresses)
}

/// Removes an address of a paired PC (one that was waiting for room takes its place)
#[tauri::command(async)]
pub fn sync_pc_address_remove(service: State<'_, SyncService>, peer_id: String, address: String) -> Result<(), String> {
    service.net.pc_address_remove(peer_id, address)
}

/// The devices the user blocked
#[tauri::command(async)]
pub fn sync_blocked(service: State<'_, SyncService>) -> Result<Vec<state::BlockedDevice>, String> {
    service.net.blocked()
}

#[tauri::command(async)]
pub fn sync_unblock(service: State<'_, SyncService>, id: String) -> Result<(), String> {
    service.net.unblock(id)
}

/// Whether requests to sync from devices that aren't paired are refused without asking
#[tauri::command(async)]
pub fn sync_set_refuse_requests(service: State<'_, SyncService>, refuse: bool) -> Result<SyncInfo, String> {
    service.net.set_refuse_requests(refuse)
}

/// Whether sync is on when the app starts: "on", "off" or "last" (as it was last)
#[tauri::command(async)]
pub fn sync_set_startup(service: State<'_, SyncService>, startup: String) -> Result<SyncInfo, String> {
    service.net.set_startup(startup)
}

/// ms since 1970
fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAMES: Config = Config {
        default_port: 47680,
        code_prefix: "DS1",
        channel_label: "discipline",
        service_type: "_discipline._tcp.local.",
        mdns_host_prefix: "discipline-",
        tls_name: "discipline",
        pair_hash_prefix: "discipline-pair-v2",
        thread_name: "discipline-sync",
    };

    #[test]
    fn a_window_command_runs_through_call_with_its_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let net = SyncNet::default();
        assert_eq!(net.call("sync_pcs", &serde_json::json!({})).unwrap_err(), "Syncing hasn't started.");
        net.load(dir.path(), NAMES, Arc::new(|_, _| {}), Arc::new(AtomicBool::new(false))).unwrap();
        let info = net.call("sync_start", &serde_json::json!({})).unwrap();
        assert_eq!(info["enabled"], false);
        assert_eq!(info["startup"], "off");
        let renamed = net.call("sync_rename", &serde_json::json!({ "name": " Desk " })).unwrap();
        assert_eq!(renamed["name"], "Desk");
        assert_eq!(net.state().unwrap().lock().unwrap().name, "Desk");
        net.call("sync_set_startup", &serde_json::json!({ "startup": "last" })).unwrap();
        assert!(net.call("sync_set_startup", &serde_json::json!({ "startup": "sometimes" })).is_err());
        assert_eq!(net.call("sync_pcs", &serde_json::json!({})).unwrap(), serde_json::json!({ "paired": [], "found": [] }));
        assert!(net.call("sync_rename", &serde_json::json!({})).unwrap_err().starts_with("name:"));
        assert_eq!(net.call("sync_nonsense", &serde_json::json!({})).unwrap_err(), "unknown command sync_nonsense");
        // saved in the app's data folder
        let saved = SyncState::parse(&std::fs::read_to_string(state_path(dir.path())).unwrap(), 47680).unwrap();
        assert_eq!((saved.name.as_str(), saved.startup.as_deref()), ("Desk", Some("last")));
    }
}
