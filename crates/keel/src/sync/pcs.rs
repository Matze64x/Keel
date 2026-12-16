//! Syncing between PCs on the local network: TCP with TLS 1.3, both sides showing the same
//! certificate as for phones and pinning each other's (stored at pairing). PCs find each other with
//! mDNS (`Config::service_type`, e.g. `_discipline._tcp`); each keeps a connection to every paired
//! PC it can reach.
//!
//! **Pairing** (a PC found on the network, confirmed on both screens): the TLS connection is made
//! without pinning, then a 6-digit code is derived from both certificates and two random numbers,
//! and both users check that their screens show the same code. The accepting PC commits to its
//! number (sends its hash) before it learns the dialer's, and reveals it only after the dialer sent
//! its own; both show the code from then on. So neither side can steer the code, and a machine in
//! the middle can't try codes against the accepting PC unseen: every attempt shows its code there
//! (against the dialing PC, each attempt takes a click). A PC accepts pairing only while its
//! Settings dialog is open, and at most one attempt every few seconds. The code also covers both
//! device ids, and a PC already paired under that id with another key is refused.
//!
//! **Connections:** both sides dial paired PCs they aren't connected to (the one with the higher id
//! a little later). Each PC tells the other its addresses (home network and Tailscale, see
//! `net.rs`); a PC's addresses are dialed by priority (home first), all of one priority at once,
//! and the first that proves the paired key is kept. While connected over a worse address, the PC
//! that dialed the connection tries the better ones now and then, and a connection over a better
//! one replaces it (only the dialing side: two users' differing priorities can't make the PCs
//! switch back and forth). If two connections come about otherwise, both keep the one dialed by
//! the lower id.
//! A paired PC is accepted from any address (its key decides); pairing and asking to sync only
//! from the home network or Tailscale. Messages are framed by a 4-byte length; an empty frame is a keepalive, and a
//! connection that stays silent too long counts as lost. After the first message (which says who
//! dials and why), sync messages pass between the window and the other PC; the sync itself
//! happens in the window, as with phones.

use std::collections::{HashMap, HashSet};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use tokio::sync::{mpsc, watch, Notify};
use tokio::time::{sleep, timeout};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use super::endpoint::next_conn;
use super::net::{is_nearby, now_seconds, AddressKind};
use super::state::{constant_time_eq, fingerprint, random_hex, sha256_hex, BlockedDevice, PairedPc, SyncState};
use super::{Answer, Config};

/// Ports tried after the configured one is taken
const PORT_TRIES: u16 = 10;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// For the TLS handshake and the first messages
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// The first messages (who dials, pairing) are small
const FIRST_MESSAGE_LIMIT: usize = 4 * 1024;
/// Later messages carry the whole data (about 5 MB at 20 000 transactions)
const MESSAGE_LIMIT: usize = 256 * 1024 * 1024;
/// An empty frame goes out after this long without sending anything
const KEEPALIVE: Duration = Duration::from_secs(15);
/// Nothing received for this long: the other PC is gone (asleep, off the network)
const SILENCE_LIMIT: Duration = Duration::from_secs(45);
/// How often paired PCs that aren't connected are dialed
const DIAL_INTERVAL: Duration = Duration::from_secs(15);
/// How often better addresses of a PC connected over a worse one are tried
const UPGRADE_INTERVAL: Duration = if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(30) };
/// A PC whose asking was ignored doesn't ask again for this long (and isn't heard sooner)
const IGNORE_PAUSE: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(600) };
/// The addresses a PC says it has, at most
const MAX_TOLD_ADDRESSES: usize = 16;
/// The PC with the higher id waits this long before dialing (the other one usually dials first)
const HIGHER_ID_DELAY: Duration = Duration::from_secs(3);
/// Incoming connections that haven't said who they are yet
const MAX_PENDING: usize = 8;
/// … of those from one address (so one device can't take them all)
const MAX_PENDING_PER_ADDRESS: usize = 2;
/// How long the users have to compare the code
const PAIRING_TIME: Duration = Duration::from_secs(120);
/// The least time between two incoming pairing attempts
const PAIRING_INTERVAL: Duration = Duration::from_secs(2);
/// The least time between two PCs asking to sync (asking needs no open Settings dialog)
const ASK_INTERVAL: Duration = if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(30) };
/// An address whose asking was refused, or that gave up asking, isn't heard again for this long
const ASK_COOLDOWN: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(300) };
/// Writing one message may take this long (a slow network); then the connection counts as lost
const WRITE_TIMEOUT: Duration = Duration::from_secs(120);
/// A connection that ends sooner than this counts as failed: the next dial waits longer each time
const SHORT_CONNECTION: Duration = Duration::from_secs(30);
const MAX_BACKOFF: Duration = Duration::from_secs(300);
/// PCs kept from the network (more are ignored, unless paired)
const MAX_FOUND: usize = 32;

/// A PC running the app, found on the network
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FoundPc {
    pub id: String,
    pub name: String,
    #[serde(skip)]
    pub addresses: Vec<SocketAddr>,
    #[serde(skip)]
    fullname: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PairingEvent {
    /// Both screens show this code now; the users compare and confirm it
    #[serde(rename_all = "camelCase")]
    Code { code: String, peer_id: String, peer_name: String, incoming: bool },
    #[serde(rename_all = "camelCase")]
    Done { peer_id: String, peer_name: String },
    /// Ended without pairing; the reason is empty if this side canceled
    Failed { reason: String },
}

/// A PC asking to sync with this one (it knows this PC, this one doesn't know it), or this PC asking
/// another: both screens show the code; only the asked PC's user decides
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum AskEvent {
    /// Another PC asks: Accept or Refuse (`sync_pc_answer`) once the code matches the one it shows
    #[serde(rename_all = "camelCase")]
    /// `sameName`: a paired PC has that name (the asking one may pose as it: compare carefully)
    Asked { code: String, peer_id: String, peer_name: String, same_name: bool },
    /// This PC asks another one, which shows the same code
    #[serde(rename_all = "camelCase")]
    Asking { code: String, peer_id: String, peer_name: String },
    /// Accepted (here, or there): they sync from now on
    #[serde(rename_all = "camelCase")]
    Accepted { peer_id: String, peer_name: String },
    /// The asked PC refused: not asked again until the user says so (`sync_pc_ask_again`)
    #[serde(rename_all = "camelCase")]
    Refused { peer_id: String, peer_name: String },
    /// Ended without an answer (timed out, canceled, the connection ended)
    #[serde(rename_all = "camelCase")]
    Ended { peer_id: String, reason: String },
}

#[derive(Clone, Debug, PartialEq)]
pub enum PcEvent {
    /// A paired PC is connected; messages can flow
    Connected { conn: u64, peer_id: String, peer_name: String },
    Message { conn: u64, text: String },
    Closed { conn: u64 },
    /// The PCs on the network changed
    Found(Vec<FoundPc>),
    Pairing(PairingEvent),
    /// A paired PC refused this one (e.g. it was removed there)
    Refused { peer_id: String, reason: String },
    Ask(AskEvent),
}

pub type Events = Arc<dyn Fn(PcEvent) + Send + Sync>;
pub type SaveState = Arc<dyn Fn(&SyncState) -> io::Result<()> + Send + Sync>;

pub struct PcNetConfig {
    /// The app's names (service type, host name, TLS name, pairing code hash)
    pub names: Config,
    /// This PC's certificate and key (DER), the same as for phones
    pub certificate: Vec<u8>,
    pub private_key: Vec<u8>,
    pub state: Arc<Mutex<SyncState>>,
    pub save: SaveState,
    /// Announce and find PCs with mDNS (off in tests)
    pub discovery: bool,
    /// A PC asking to sync gets a popup here; false (Keel standing in for a closed app, with nobody
    /// to answer): it's told "busy" and asks the app later
    pub answers_asks: Arc<AtomicBool>,
    /// The addresses this PC tells others (its port added); `net::local_addresses` but in tests
    pub addresses: fn() -> Vec<IpAddr>,
}

// ------------------------------------------------------------------------------------- TLS

/// Accepts any certificate, but checks that the other side holds its key (the handshake
/// signature). Which certificate is acceptable is decided after the handshake (pinning).
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl AnyCertificate {
    fn tls13(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
}

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 isn't used".into()))
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.tls13(message, cert, dss)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

impl ClientCertVerifier for AnyCertificate {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }
    fn verify_client_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: UnixTime) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 isn't used".into()))
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.tls13(message, cert, dss)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
    // (client certificates are required: `client_auth_mandatory` defaults to `offer_client_auth`, true)
}

fn tls_configs(certificate: &[u8], private_key: &[u8]) -> io::Result<(TlsConnector, TlsAcceptor)> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = Arc::new(AnyCertificate(Arc::clone(&provider)));
    let cert = CertificateDer::from(certificate.to_vec());
    let key = || PrivateKeyDer::try_from(private_key.to_vec()).map_err(io::Error::other);
    let client = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(io::Error::other)?
        .dangerous()
        .with_custom_certificate_verifier(verifier.clone())
        .with_client_auth_cert(vec![cert.clone()], key()?)
        .map_err(io::Error::other)?;
    let server = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(io::Error::other)?
        .with_client_cert_verifier(verifier)
        .with_single_cert(vec![cert], key()?)
        .map_err(io::Error::other)?;
    Ok((TlsConnector::from(Arc::new(client)), TlsAcceptor::from(Arc::new(server))))
}

fn peer_fingerprint(certificates: Option<&[CertificateDer<'_>]>) -> Option<String> {
    certificates.and_then(|c| c.first()).map(|c| fingerprint(c.as_ref()))
}

// ------------------------------------------------------------------------------------- framing

/// Reads one frame: the message, or None for a keepalive.
async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R, limit: usize) -> io::Result<Option<String>> {
    let len = reader.read_u32().await? as usize;
    if len > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    if len == 0 {
        return Ok(None);
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    String::from_utf8(buf).map(Some).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8"))
}

/// Reads one frame, giving up if nothing arrives for `silence` (a long message may take longer
/// in all, as long as it keeps coming).
async fn read_frame_patiently<R: AsyncRead + Unpin>(reader: &mut R, limit: usize, silence: Duration) -> io::Result<Option<String>> {
    let quiet = || io::Error::new(io::ErrorKind::TimedOut, "silent");
    let len = timeout(silence, reader.read_u32()).await.map_err(|_| quiet())?? as usize;
    if len > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    if len == 0 {
        return Ok(None);
    }
    let mut buf = vec![0u8; len];
    let mut filled = 0;
    while filled < len {
        let end = (filled + 64 * 1024).min(len);
        let n = timeout(silence, reader.read(&mut buf[filled..end])).await.map_err(|_| quiet())??;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        filled += n;
    }
    String::from_utf8(buf).map(Some).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not UTF-8"))
}

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, text: &str) -> io::Result<()> {
    let len = u32::try_from(text.len()).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "message too large"))?;
    writer.write_u32(len).await?;
    writer.write_all(text.as_bytes()).await?;
    writer.flush().await
}

/// A small JSON message (skipping keepalives), within the handshake time.
/// A first message (hello, ok) cut to what every version reads (`FIRST_MESSAGE_LIMIT`, also in
/// versions before `known`): the oldest removals in `known` go first, then whole entries
/// from the end
fn fitted(mut message: Value) -> Value {
    let budget = FIRST_MESSAGE_LIMIT - 256;
    while message.to_string().len() > budget {
        let Some(known) = message.get_mut("known").and_then(Value::as_array_mut) else { break };
        // (the oldest removal of any entry)
        let oldest = known
            .iter()
            .enumerate()
            .flat_map(|(e, entry)| entry["ips"].as_array().into_iter().flatten().enumerate().filter_map(move |(i, ip)| Some((ip["gone"].as_u64()?, e, i))))
            .min();
        match oldest {
            // (a present address keeps its place, only its older removal goes)
            Some((_, e, i)) => {
                if let Some(ips) = known[e]["ips"].as_array_mut() {
                    match ips[i].as_object_mut() {
                        Some(ip) if ip.get("seen").and_then(Value::as_u64).unwrap_or(0) > 0 => {
                            ip.remove("gone");
                        }
                        _ => {
                            ips.remove(i);
                        }
                    }
                }
            }
            None if known.pop().is_some() => {}
            None => break,
        }
    }
    message
}

async fn read_json<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Value> {
    timeout(HANDSHAKE_TIMEOUT, async {
        loop {
            if let Some(text) = read_frame(reader, FIRST_MESSAGE_LIMIT).await? {
                return serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e));
            }
        }
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "no answer"))?
}

async fn write_json<W: AsyncWrite + Unpin>(writer: &mut W, value: Value) -> io::Result<()> {
    write_frame(writer, &value.to_string()).await
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn is_device_id(id: &str) -> bool {
    id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn is_nonce(nonce: &str) -> bool {
    nonce.len() == 64 && nonce.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn clean_name(name: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(64).collect();
    if name.trim().is_empty() { "PC".into() } else { name.trim().to_string() }
}

/// The code both screens show while pairing: 6 digits from both certificates and both numbers
/// (`prefix`: `Config::pair_hash_prefix`)
pub fn pairing_code(prefix: &str, dialer: (&str, &str), server: (&str, &str), dialer_nonce: &str, server_nonce: &str) -> String {
    let ((dialer_id, dialer_fingerprint), (server_id, server_fingerprint)) = (dialer, server);
    let hash = sha256_hex(&format!("{prefix}|{dialer_id}|{dialer_fingerprint}|{server_id}|{server_fingerprint}|{dialer_nonce}|{server_nonce}"));
    let n = u32::from_str_radix(&hash[..8], 16).expect("hex") % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}

// ------------------------------------------------------------------------------------- state

enum Out {
    Text(String),
    Close,
}

struct Conn {
    peer_id: String,
    peer_name: String,
    /// Dialed by the PC with the lower id (the one both sides keep)
    preferred: bool,
    /// Dialed here (else the other PC dialed it)
    dialed_here: bool,
    /// The other PC's address (dialed there, or it connected from there)
    address: SocketAddr,
    tx: mpsc::UnboundedSender<Out>,
}

enum PairCommand {
    /// The user saw this code on both screens
    Confirm(String),
    Cancel,
    /// The user's answer to the PC asking to sync with this code (asked PC only)
    Answer(String, Answer),
}

struct ActivePairing {
    attempt: u64,
    commands: mpsc::UnboundedSender<PairCommand>,
}

struct Shared {
    names: Config,
    self_id: String,
    fingerprint: String,
    state: Arc<Mutex<SyncState>>,
    save: SaveState,
    answers_asks: Arc<AtomicBool>,
    events: Events,
    connector: TlsConnector,
    acceptor: TlsAcceptor,
    conns: Mutex<HashMap<u64, Conn>>,
    found: Mutex<HashMap<String, FoundPc>>,
    dialing: Mutex<HashSet<String>>,
    pairing: Mutex<Option<ActivePairing>>,
    /// Incoming pairing is accepted (the Settings dialog is open)
    pairing_allowed: AtomicBool,
    last_incoming_pairing: Mutex<Option<Instant>>,
    /// The last PC that asked to sync (asks are open at any time: rate-limited harder than pairing)
    last_incoming_ask: Mutex<Option<Instant>>,
    /// Addresses that asked and were refused, or gave up: not heard again until then
    ask_cooldown: Mutex<HashMap<IpAddr, Instant>>,
    /// PCs whose asking the user ignored: not heard again until then
    ignored: Mutex<HashMap<String, Instant>>,
    /// Per PC: when better addresses were last tried while connected over a worse one
    upgrades: Mutex<HashMap<String, Instant>>,
    addresses: fn() -> Vec<IpAddr>,
    /// Per PC: don't dial before this time, and how many connections in a row ended early
    backoff: Mutex<HashMap<String, (Instant, u32)>>,
    /// Per PC: how the last dial ended (logged only when it changes: a PC that's off is dialed every 15 s)
    dial_outcomes: Mutex<HashMap<String, String>>,
    next_attempt: AtomicU64,
    pending: Mutex<HashMap<IpAddr, usize>>,
    /// The port this PC listens on (other PCs remember it with the address)
    port: u16,
    wake_dialer: Notify,
    stop: watch::Receiver<bool>,
}

impl Shared {
    fn emit(&self, event: PcEvent) {
        (self.events)(event);
    }

    /// This instance was stopped (networking turned off, or serving restarted)
    fn stopped(&self) -> bool {
        *self.stop.borrow()
    }

    fn name(&self) -> String {
        self.state.lock().unwrap().name.clone()
    }

    fn connected(&self, peer_id: &str) -> bool {
        self.conns.lock().unwrap().values().any(|c| c.peer_id == peer_id)
    }

    /// The priority (as the user set it now) of the address this PC dialed its connection to that
    /// PC over (None: not connected, or the other PC dialed it)
    fn dialed_priority(&self, pc: &PairedPc) -> Option<u8> {
        let addresses: Vec<SocketAddr> = self.conns.lock().unwrap().values().filter(|c| c.peer_id == pc.id && c.dialed_here).map(|c| c.address).collect();
        addresses.into_iter().map(|a| pc.addresses.priority_of(a).unwrap_or(u8::MAX)).min()
    }

    /// The addresses this PC tells others: "ip:port" with its listening port
    fn told_addresses(&self) -> Vec<String> {
        // (not the ones the user removed: the other PCs are to forget them, `net::Reach`)
        let removed = self.state.lock().unwrap().reach.as_ref().map(|r| r.removed.clone()).unwrap_or_default();
        (self.addresses)().into_iter().filter(|ip| !removed.contains(&ip.to_string())).map(|ip| SocketAddr::new(ip, self.port).to_string()).collect()
    }

    /// How this PC wants to be reached (`net::Reach`; null: not set), told with its addresses
    fn told_reach(&self) -> Value {
        self.state.lock().unwrap().reach.as_ref().and_then(|r| serde_json::to_value(r).ok()).unwrap_or(Value::Null)
    }

    /// What this PC tells `to` about its other paired PCs (`net::KnownEntry`)
    fn told_known(&self, to: &str) -> Value {
        serde_json::to_value(self.state.lock().unwrap().tell_known(to)).unwrap_or(Value::Null)
    }

    /// What PC `from` knows about the other PCs paired here (`known`, from its message)
    fn learn_known(&self, from: &str, known: &Value) {
        if !known.is_array() {
            return;
        }
        let now = now_seconds();
        let dialed: Vec<(String, SocketAddr)> = self.conns.lock().unwrap().values().filter(|c| c.dialed_here).map(|c| (c.peer_id.clone(), c.address)).collect();
        let keep = |id: &str| dialed.iter().find(|(p, _)| p == id).map(|(_, a)| *a);
        let changed = self.state.lock().unwrap().clone().merge_known(known, from, now, keep);
        if changed {
            let _ = self.update_state(|s| {
                s.merge_known(known, from, now, keep);
            });
        }
    }

    /// Learns where a paired PC can be reached: the addresses it told (`told`, from its message),
    /// and `reached` (dialed there: `used`, or it connected from there)
    /// and how it wants to be reached (`reach`, on `port`: the port it listens on, if known)
    fn learn_addresses(&self, peer_id: &str, told: &Value, reached: Option<SocketAddr>, used: bool, reach: &Value, port: Option<u16>) {
        let told: Vec<SocketAddr> = told.as_array().map(|list| list.iter().take(MAX_TOLD_ADDRESSES).filter_map(|a| a.as_str()?.parse().ok()).collect()).unwrap_or_default();
        let reach = super::net::Reach::from_value(reach);
        let now = now_seconds();
        let changes = |pc: &mut PairedPc| {
            let mut changed = false;
            for address in &told {
                changed |= pc.learn(*address, now, false);
            }
            if let Some(address) = reached {
                changed |= pc.learn(address, now, used);
            }
            if let (Some(reach), Some(port)) = (&reach, port) {
                changed |= pc.apply_reach(reach, port, now, reached);
            }
            changed
        };
        let changed = self.state.lock().unwrap().pc(peer_id).cloned().is_some_and(|mut pc| changes(&mut pc));
        if changed {
            let _ = self.update_state(|s| {
                if let Some(pc) = s.pc_mut(peer_id) {
                    changes(pc);
                }
            });
        }
    }

    /// Changes the state and saves it; unchanged if saving fails.
    fn update_state(&self, change: impl FnOnce(&mut SyncState)) -> io::Result<()> {
        let mut state = self.state.lock().unwrap();
        let mut next = state.clone();
        change(&mut next);
        (self.save)(&next)?;
        *state = next;
        Ok(())
    }

    /// Notes how long a connection to a PC lasted: after short ones, the next dial waits longer.
    fn connection_ended(&self, peer_id: &str, lasted: Duration) {
        let mut backoff = self.backoff.lock().unwrap();
        if lasted >= SHORT_CONNECTION {
            backoff.remove(peer_id);
            return;
        }
        let failures = backoff.get(peer_id).map_or(0, |(_, n)| *n) + 1;
        let wait = (Duration::from_secs(5) * 2u32.saturating_pow(failures.min(10) - 1)).min(MAX_BACKOFF);
        backoff.insert(peer_id.to_string(), (Instant::now() + wait, failures));
    }

    /// Logs how dialing a PC ended, unless it ended that way last time too
    fn dial_outcome(&self, pc: &PairedPc, outcome: String) {
        let mut outcomes = self.dial_outcomes.lock().unwrap();
        if outcomes.get(&pc.id) != Some(&outcome) {
            log::info!("PC {} ({}): {outcome}", pc.name, pc.id);
            outcomes.insert(pc.id.clone(), outcome);
        }
    }

    fn may_dial(&self, peer_id: &str) -> bool {
        // (it refused this PC: not asked again until the user says so)
        if self.state.lock().unwrap().pc(peer_id).is_some_and(|pc| pc.refused_at.is_some()) {
            return false;
        }
        self.backoff.lock().unwrap().get(peer_id).is_none_or(|(at, _)| Instant::now() >= *at)
    }

    /// Whether a connection to this PC dialed by the lower id exists (a second one wouldn't be kept)
    fn has_preferred(&self, peer_id: &str) -> bool {
        self.conns.lock().unwrap().values().any(|c| c.peer_id == peer_id && c.preferred)
    }

    fn found_list(&self) -> Vec<FoundPc> {
        let mut list: Vec<FoundPc> = self.found.lock().unwrap().values().cloned().collect();
        list.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
        list
    }
}

/// Counts an incoming connection that hasn't said who it is yet, until dropped
struct Pending(Arc<Shared>, IpAddr);

impl Pending {
    /// None if there are too many already (in all, or from this address)
    fn new(shared: &Arc<Shared>, ip: IpAddr) -> Option<Pending> {
        let mut pending = shared.pending.lock().unwrap();
        let total: usize = pending.values().sum();
        if total >= MAX_PENDING || pending.get(&ip).is_some_and(|n| *n >= MAX_PENDING_PER_ADDRESS) {
            return None;
        }
        *pending.entry(ip).or_insert(0) += 1;
        Some(Pending(Arc::clone(shared), ip))
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        let mut pending = self.0.pending.lock().unwrap();
        if let Some(n) = pending.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                pending.remove(&self.1);
            }
        }
    }
}

/// Marks a PC as being dialed, until dropped
struct Dialing(Arc<Shared>, String);

impl Drop for Dialing {
    fn drop(&mut self) {
        self.0.dialing.lock().unwrap().remove(&self.1);
    }
}

// ------------------------------------------------------------------------------------- service

pub struct PcNet {
    shared: Arc<Shared>,
    stop: watch::Sender<bool>,
    local: SocketAddr,
    mdns: Option<ServiceDaemon>,
    runtime: Handle,
}

impl PcNet {
    /// Listens on `ip` (the configured port, or one of the next ones; the one it got is saved) and
    /// starts announcing, finding and dialing PCs.
    /// Listens on `bind` (all interfaces: 0.0.0.0; tests: 127.0.0.1).
    pub fn start(runtime: &Handle, bind: IpAddr, config: PcNetConfig, events: Events) -> io::Result<PcNet> {
        let ip = bind;
        let (connector, acceptor) = tls_configs(&config.certificate, &config.private_key)?;
        let (self_id, port) = {
            let s = config.state.lock().unwrap();
            (s.device_id.clone(), s.tcp_port)
        };
        // (the previous instance may still be letting go of the port: retry it briefly first)
        let preferred = (0..10).find_map(|attempt| {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(100));
            }
            std::net::TcpListener::bind(SocketAddr::new(ip, port)).ok()
        });
        let std_listener = preferred
            .or_else(|| (1..PORT_TRIES).find_map(|i| std::net::TcpListener::bind(SocketAddr::new(ip, port.wrapping_add(i))).ok()))
            .ok_or_else(|| io::Error::other("no free port"))?;
        std_listener.set_nonblocking(true)?;
        let local = std_listener.local_addr()?;
        let (stop_tx, stop_rx) = watch::channel(false);
        let shared = Arc::new(Shared {
            names: config.names,
            self_id: self_id.clone(),
            fingerprint: fingerprint(&config.certificate),
            state: config.state,
            save: config.save,
            answers_asks: config.answers_asks,
            events,
            connector,
            acceptor,
            conns: Mutex::new(HashMap::new()),
            found: Mutex::new(HashMap::new()),
            dialing: Mutex::new(HashSet::new()),
            pairing: Mutex::new(None),
            pairing_allowed: AtomicBool::new(false),
            last_incoming_pairing: Mutex::new(None),
            last_incoming_ask: Mutex::new(None),
            ask_cooldown: Mutex::new(HashMap::new()),
            ignored: Mutex::new(HashMap::new()),
            upgrades: Mutex::new(HashMap::new()),
            addresses: config.addresses,
            backoff: Mutex::new(HashMap::new()),
            dial_outcomes: Mutex::new(HashMap::new()),
            next_attempt: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            port: local.port(),
            wake_dialer: Notify::new(),
            stop: stop_rx,
        });
        // other PCs know this port from now on (port 0: tests)
        if port != 0 && local.port() != port
            && let Err(e) = shared.update_state(|s| s.tcp_port = local.port())
        {
            log::warn!("can't save the sync port: {e}");
        }
        let listener = {
            let _guard = runtime.enter();
            TcpListener::from_std(std_listener)?
        };
        runtime.spawn(accept_loop(Arc::clone(&shared), listener));
        runtime.spawn(dial_loop(Arc::clone(&shared)));

        let mdns = if config.discovery {
            let started = announce(&shared, local).and_then(|daemon| match daemon.browse(config.names.service_type) {
                Ok(receiver) => Ok((daemon, receiver)),
                Err(e) => {
                    let _ = daemon.shutdown();
                    Err(e)
                }
            });
            match started {
                Ok((daemon, receiver)) => {
                    runtime.spawn(discover(Arc::clone(&shared), receiver));
                    Some(daemon)
                }
                Err(e) => {
                    log::warn!("can't look for other PCs: {e}");
                    None
                }
            }
        } else {
            None
        };
        Ok(PcNet { shared, stop: stop_tx, local, mdns, runtime: runtime.clone() })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    pub fn found(&self) -> Vec<FoundPc> {
        self.shared.found_list()
    }

    /// The connections to paired PCs now: number, id and name
    pub fn connections(&self) -> Vec<(u64, String, String)> {
        self.shared.conns.lock().unwrap().iter().map(|(conn, c)| (*conn, c.peer_id.clone(), c.peer_name.clone())).collect()
    }

    /// The address each connected PC is connected over, by its id
    pub fn connected_addresses(&self) -> HashMap<String, SocketAddr> {
        let conns = self.shared.conns.lock().unwrap();
        conns.values().map(|c| (c.peer_id.clone(), c.address)).collect()
    }

    /// The user asks to connect now: every paired PC not connected is dialed at once, its pause
    /// after failures forgotten (one that refused this PC stays refused until "Ask again")
    pub fn retry_now(&self) {
        // (a PC whose user ignored this one keeps its pause: counted 0, `IGNORE_PAUSE`)
        self.shared.backoff.lock().unwrap().retain(|_, (_, failures)| *failures == 0);
        self.shared.dial_outcomes.lock().unwrap().clear();
        self.shared.wake_dialer.notify_one();
    }

    /// The addresses or priorities of a PC changed (the state has them already): dialed anew
    pub fn addresses_changed(&self, peer_id: &str) {
        self.shared.upgrades.lock().unwrap().remove(peer_id);
        self.shared.wake_dialer.notify_one();
    }

    /// Makes a PC known without mDNS (tests; the address must be its listening one)
    pub fn add_found(&self, id: &str, name: &str, address: SocketAddr) {
        let pc = FoundPc { id: id.into(), name: name.into(), addresses: vec![address], fullname: String::new() };
        self.shared.found.lock().unwrap().insert(id.into(), pc);
        self.shared.wake_dialer.notify_one();
    }

    pub fn send(&self, conn: u64, text: String) {
        if let Some(c) = self.shared.conns.lock().unwrap().get(&conn) {
            let _ = c.tx.send(Out::Text(text));
        }
    }

    pub fn close(&self, conn: u64) {
        if let Some(c) = self.shared.conns.lock().unwrap().get(&conn) {
            let _ = c.tx.send(Out::Close);
        }
    }

    /// Starts pairing with a PC found on the network. The progress comes as `Pairing` events.
    pub fn pair(&self, peer_id: &str) -> Result<(), String> {
        let peer = self.shared.found.lock().unwrap().get(peer_id).cloned().ok_or("That PC isn't on the network any more.")?;
        let (attempt, commands) = claim_pairing(&self.shared).ok_or("Already pairing.")?;
        self.runtime.spawn(pair_outgoing(Arc::clone(&self.shared), peer, attempt, commands));
        Ok(())
    }

    /// The user saw `code` on both screens (ignored unless it's the code of the pairing under way)
    pub fn confirm_pairing(&self, code: &str) {
        if let Some(p) = self.shared.pairing.lock().unwrap().as_ref() {
            let _ = p.commands.send(PairCommand::Confirm(code.to_string()));
        }
    }

    /// The user's answer to a PC asking to sync (`AskEvent::Asked` with this code)
    pub fn answer(&self, code: &str, answer: Answer) {
        if let Some(p) = self.shared.pairing.lock().unwrap().as_ref() {
            let _ = p.commands.send(PairCommand::Answer(code.to_string(), answer));
        }
    }

    /// Asks a PC that refused this one again (the user said so)
    pub fn ask_again(&self, peer_id: &str) -> io::Result<()> {
        self.shared.update_state(|s| {
            for p in s.pcs.iter_mut().filter(|p| p.id == peer_id) {
                p.refused_at = None;
            }
        })?;
        self.shared.backoff.lock().unwrap().remove(peer_id);
        self.shared.wake_dialer.notify_one();
        Ok(())
    }

    /// Whether other PCs may start pairing with this one (while the user has the Settings dialog open)
    pub fn set_pairing_allowed(&self, allowed: bool) {
        self.shared.pairing_allowed.store(allowed, Ordering::SeqCst);
    }

    pub fn cancel_pairing(&self) {
        if let Some(p) = self.shared.pairing.lock().unwrap().as_ref() {
            let _ = p.commands.send(PairCommand::Cancel);
        }
    }

    /// Unpairs a PC: removes it from the state and closes its connections.
    pub fn forget(&self, peer_id: &str) -> io::Result<()> {
        self.shared.update_state(|s| {
            s.forget_pc(peer_id);
        })?;
        for c in self.shared.conns.lock().unwrap().values().filter(|c| c.peer_id == peer_id) {
            let _ = c.tx.send(Out::Close);
        }
        Ok(())
    }

    /// Announces the new name (the state has it already), or this PC's new addresses
    pub fn renamed(&self) {
        if let Some(daemon) = &self.mdns
            && let Ok(info) = service_info(&self.shared, self.local)
        {
            let _ = daemon.register(info);
        }
    }

    pub fn stop(&self) {
        let _ = self.stop.send(true);
        if let Some(daemon) = &self.mdns {
            // (its command queue may be full for a moment: it must stop announcing)
            for _ in 0..20 {
                if !matches!(daemon.shutdown(), Err(mdns_sd::Error::Again)) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

impl Drop for PcNet {
    fn drop(&mut self) {
        self.stop();
    }
}

fn service_info(shared: &Shared, local: SocketAddr) -> mdns_sd::Result<ServiceInfo> {
    // (its home network addresses: mDNS doesn't reach further; listening on all interfaces, it has no one address)
    let ips: Vec<IpAddr> = if local.ip().is_unspecified() { (shared.addresses)().into_iter().filter(|ip| super::net::kind(*ip) == Some(AddressKind::Home)).collect() } else { vec![local.ip()] };
    service_info_of(&shared.names, &shared.self_id, &shared.name(), &ips, local.port())
}

/// What a PC announces: its id as the instance name, `<host prefix><id>.local.`, and `id`, `name`, `v`
fn service_info_of(names: &Config, self_id: &str, name: &str, ips: &[IpAddr], port: u16) -> mdns_sd::Result<ServiceInfo> {
    let properties = [("id", self_id), ("name", name), ("v", "1")];
    let ips = ips.iter().map(IpAddr::to_string).collect::<Vec<_>>().join(",");
    ServiceInfo::new(names.service_type, self_id, &format!("{}{self_id}.local.", names.mdns_host_prefix), ips, port, &properties[..])
}

fn announce(shared: &Shared, local: SocketAddr) -> mdns_sd::Result<ServiceDaemon> {
    let daemon = ServiceDaemon::new()?;
    daemon.register(service_info(shared, local)?)?;
    Ok(daemon)
}

async fn discover(shared: Arc<Shared>, receiver: mdns_sd::Receiver<ServiceEvent>) {
    let mut stop = shared.stop.clone();
    loop {
        let event = tokio::select! {
            event = receiver.recv_async() => event,
            _ = stop.changed() => return,
        };
        let changed = match event {
            Ok(ServiceEvent::ServiceResolved(service)) => {
                let id = service.get_property_val_str("id").unwrap_or_default().to_string();
                if !is_device_id(&id) || id == shared.self_id {
                    continue;
                }
                let addresses: Vec<SocketAddr> = service
                    .addresses
                    .iter()
                    .map(|a| a.to_ip_addr())
                    // (a link-local IPv6 address would need its interface)
                    .filter(|ip| is_nearby(*ip) && !matches!(ip, IpAddr::V6(v6) if (v6.segments()[0] & 0xffc0) == 0xfe80))
                    .map(|ip| SocketAddr::new(ip, service.port))
                    .collect();
                if addresses.is_empty() {
                    continue;
                }
                let pc = FoundPc { id: id.clone(), name: clean_name(service.get_property_val_str("name").unwrap_or_default()), addresses, fullname: service.fullname.clone() };
                let paired = shared.state.lock().unwrap().pc(&id).is_some();
                let mut found = shared.found.lock().unwrap();
                if !paired && !found.contains_key(&id) && found.len() >= MAX_FOUND {
                    continue;
                }
                let changed = found.insert(id, pc.clone()).is_none_or(|old| old != pc);
                drop(found);
                if changed {
                    log::info!("found PC {} ({}) at {}{}", pc.name, pc.id, pc.addresses.iter().map(SocketAddr::to_string).collect::<Vec<_>>().join(", "), if paired { " (paired)" } else { "" });
                    shared.wake_dialer.notify_one();
                }
                changed
            }
            Ok(ServiceEvent::ServiceRemoved(_, fullname)) => {
                let mut found = shared.found.lock().unwrap();
                let before = found.len();
                found.retain(|_, pc| pc.fullname != fullname);
                if found.len() != before {
                    log::info!("a PC left the network ({fullname})");
                }
                found.len() != before
            }
            Ok(_) => false,
            Err(e) => {
                log::warn!("looking for other PCs ended: {e}");
                return;
            }
        };
        if changed {
            shared.emit(PcEvent::Found(shared.found_list()));
        }
    }
}

// ------------------------------------------------------------------------------------- incoming

async fn accept_loop(shared: Arc<Shared>, listener: TcpListener) {
    let mut stop = shared.stop.clone();
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = stop.changed() => return,
        };
        match accepted {
            // (from any address: a paired PC proves its key; see `incoming` for the others)
            Ok((tcp, source)) => {
                let Some(pending) = Pending::new(&shared, source.ip()) else { continue };
                tokio::spawn(incoming(Arc::clone(&shared), tcp, source.ip(), pending));
            }
            Err(e) => {
                log::info!("accepting a PC's connection failed: {e}");
                sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

async fn incoming(shared: Arc<Shared>, tcp: TcpStream, source: IpAddr, pending: Pending) {
    let _ = tcp.set_nodelay(true);
    let mut tls = match timeout(HANDSHAKE_TIMEOUT, shared.acceptor.accept(tcp)).await {
        Ok(Ok(tls)) => tls,
        Ok(Err(e)) => return log::info!("connection from {source}: TLS failed: {e}"),
        Err(_) => return log::info!("connection from {source}: TLS timed out"),
    };
    if shared.stopped() {
        return;
    }
    let Some(peer_fp) = peer_fingerprint(tls.get_ref().1.peer_certificates()) else { return log::info!("connection from {source}: no certificate") };
    let first = match read_json(&mut tls).await {
        Ok(first) => first,
        Err(e) => return log::info!("connection from {source}: no first message ({e})"),
    };
    let id = text(&first, "id");
    let name = clean_name(&text(&first, "name"));
    if !is_device_id(&id) || id == shared.self_id {
        log::info!("connection from {source} refused: invalid id");
        let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "invalid" })).await;
        return;
    }
    // (a device that isn't paired may only make requests from the home network or Tailscale)
    let nearby = is_nearby(source);
    let blocked = shared.state.lock().unwrap().is_blocked(&id, Some(&peer_fp));
    match text(&first, "t").as_str() {
        "sync" => {
            let known = shared.state.lock().unwrap().pc(&id).map(|pc| (pc.fingerprint.clone(), pc.name.clone()));
            let reason = match &known {
                None => Some("unpaired"),
                Some((fp, _)) if !constant_time_eq(fp, &peer_fp) => Some("key"),
                Some(_) => None,
            };
            let asks = reason == Some("unpaired") && first.get("ask").and_then(Value::as_bool) == Some(true);
            // (removed or blocked here by the user: refused without asking, and it stops dialing)
            if asks && (blocked || shared.state.lock().unwrap().was_removed(&id)) {
                log::info!("PC {name} ({id}) from {source} refused: {}", if blocked { "blocked here" } else { "removed here" });
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "removed" })).await;
                return;
            }
            // a PC that knows this one asks (it was handed this PC, e.g. by Keel's desktop app): the user decides
            if asks {
                let address = told_port(&first).map(|p| SocketAddr::new(source, p));
                let cooling = shared.ask_cooldown.lock().unwrap().get(&source).is_some_and(|until| Instant::now() < *until)
                    || shared.ignored.lock().unwrap().get(&id).is_some_and(|until| Instant::now() < *until);
                let refused = !nearby || shared.state.lock().unwrap().refuse_requests;
                let claimed = if refused || cooling || !shared.answers_asks.load(Ordering::Relaxed) || ask_too_soon(&shared) { None } else { claim_pairing(&shared) };
                let Some((attempt, commands)) = claimed else {
                    log::info!("PC {name} ({id}) from {source} asks to sync: refused for now ({})", if !nearby { "not from an own network" } else if refused { "requests are turned off" } else { "busy" });
                    let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "busy" })).await;
                    return;
                };
                drop(pending);
                log::info!("PC {name} ({id}) from {source} asks to sync");
                let result = asked(&shared, tls, id.clone(), name, peer_fp, address, commands).await;
                // (refused, or it gave up: that address isn't heard again for a while)
                if !matches!(result, Ok(Answer::Accept)) {
                    shared.ask_cooldown.lock().unwrap().insert(source, Instant::now() + ASK_COOLDOWN);
                }
                end_ask(&shared, attempt, &id, result);
                return;
            }
            if let Some(reason) = reason {
                log::info!("PC {name} ({id}) from {source} refused: {}", if reason == "key" { "its key isn't the paired one" } else { "not paired" });
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": reason })).await;
                return;
            }
            // (it dialed a better address of this PC: this connection replaces the one there is)
            let replace = first.get("replace").and_then(Value::as_bool) == Some(true);
            // (else both PCs keep the connection dialed by the lower id)
            if !replace && id > shared.self_id && shared.has_preferred(&id) {
                log::info!("PC {name} ({id}) from {source}: connected already, kept the other connection");
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "duplicate" })).await;
                return;
            }
            // where it can be reached: the addresses it told, and the one it came from (with its port)
            shared.learn_addresses(&id, &first["addresses"], told_port(&first).map(|p| SocketAddr::new(source, p)), false, &first["reach"], told_port(&first));
            shared.learn_known(&id, &first["known"]);
            if known.is_some_and(|(_, old)| old != name) {
                let _ = shared.update_state(|s| {
                    if let Some(p) = s.pc_mut(&id) {
                        p.name = name.clone();
                    }
                });
            }
            if write_json(&mut tls, fitted(json!({ "t": "ok", "id": shared.self_id, "name": shared.name(), "addresses": shared.told_addresses(), "reach": shared.told_reach(), "known": shared.told_known(&id) }))).await.is_err() {
                return;
            }
            drop(pending);
            log::info!("PC {name} ({id}) connected from {source}");
            // (its source port is a random one: shown with the port it listens on, if it said)
            let from = SocketAddr::new(source, told_port(&first).unwrap_or(0));
            run_connection(shared, tls, id, name, peer_fp, Origin::Accepted(from), replace).await;
        }
        "pair" => {
            log::info!("PC {name} ({id}) from {source} wants to pair");
            if !nearby || blocked {
                log::info!("PC {name}: pairing refused ({})", if blocked { "blocked here" } else { "not from an own network" });
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "refused" })).await;
                return;
            }
            if !shared.pairing_allowed.load(Ordering::SeqCst) || shared.stopped() {
                log::info!("PC {name}: pairing refused (Devices isn't open here)");
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "closed" })).await;
                return;
            }
            let too_soon = too_soon(&shared);
            // (a PC paired under that id has its own key: one claiming it with another is refused)
            let impostor = shared.state.lock().unwrap().pc(&id).is_some_and(|pc| !constant_time_eq(&pc.fingerprint, &peer_fp));
            if impostor {
                log::info!("PC {name}: pairing refused (another PC is paired under its id)");
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "paired" })).await;
                return;
            }
            let claimed = if too_soon { None } else { claim_pairing(&shared) };
            let Some((attempt, commands)) = claimed else {
                log::info!("PC {name}: pairing refused (busy)");
                let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "busy" })).await;
                return;
            };
            drop(pending);
            let result = pair_incoming(&shared, tls, id, name, peer_fp, commands).await;
            end_pairing(&shared, attempt, result);
        }
        _ => {
            log::info!("connection from {source} refused: unknown request");
            let _ = write_json(&mut tls, json!({ "t": "denied", "reason": "invalid" })).await;
        }
    }
}

/// The port a PC listens on, from its first message (None: not said, or 0)
fn told_port(first: &Value) -> Option<u16> {
    first.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0)
}

/// Another PC asking came too soon after the last one
fn ask_too_soon(shared: &Shared) -> bool {
    let mut last = shared.last_incoming_ask.lock().unwrap();
    let too_soon = last.is_some_and(|at| at.elapsed() < ASK_INTERVAL);
    if !too_soon {
        *last = Some(Instant::now());
    }
    too_soon
}

/// Another incoming pairing (or asking) attempt came too soon after the last one
fn too_soon(shared: &Shared) -> bool {
    let mut last = shared.last_incoming_pairing.lock().unwrap();
    let too_soon = last.is_some_and(|at| at.elapsed() < PAIRING_INTERVAL);
    if !too_soon {
        *last = Some(Instant::now());
    }
    too_soon
}

// ------------------------------------------------------------------------------------- dialing

async fn dial_loop(shared: Arc<Shared>) {
    let mut stop = shared.stop.clone();
    loop {
        let pcs: Vec<PairedPc> = shared.state.lock().unwrap().pcs.clone();
        for pc in pcs {
            // connected (dialed here): over the best address it has, or better ones are tried now and then
            let below = match (shared.connected(&pc.id), shared.dialed_priority(&pc)) {
                (false, _) if shared.may_dial(&pc.id) => None,
                (false, _) | (true, None) => continue,
                (true, Some(current)) => {
                    let better = dial_groups(&shared, &pc).first().is_some_and(|(p, _)| *p < current);
                    let due = shared.upgrades.lock().unwrap().get(&pc.id).is_none_or(|at| at.elapsed() >= UPGRADE_INTERVAL);
                    if !better || !due {
                        continue;
                    }
                    Some(current)
                }
            };
            if !shared.dialing.lock().unwrap().insert(pc.id.clone()) {
                continue;
            }
            if below.is_some() {
                shared.upgrades.lock().unwrap().insert(pc.id.clone(), Instant::now());
            }
            let dialing = Dialing(Arc::clone(&shared), pc.id.clone());
            tokio::spawn(dial(Arc::clone(&shared), pc, dialing, below));
        }
        tokio::select! {
            _ = sleep(DIAL_INTERVAL.min(UPGRADE_INTERVAL)) => {}
            _ = shared.wake_dialer.notified() => {}
            _ = stop.changed() => return,
        }
    }
}

type ClientTls = tokio_rustls::client::TlsStream<TcpStream>;

async fn connect(shared: &Shared, address: SocketAddr) -> io::Result<(ClientTls, String)> {
    let tcp = timeout(CONNECT_TIMEOUT, TcpStream::connect(address)).await.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "connect"))??;
    let _ = tcp.set_nodelay(true);
    let name = ServerName::try_from(shared.names.tls_name).map_err(io::Error::other)?;
    let tls = timeout(HANDSHAKE_TIMEOUT, shared.connector.connect(name, tcp)).await.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "TLS"))??;
    let fp = peer_fingerprint(tls.get_ref().1.peer_certificates()).ok_or_else(|| io::Error::other("no certificate"))?;
    Ok((tls, fp))
}

/// A paired PC's addresses (and those it was found at on the network), grouped by priority, best first
fn dial_groups(shared: &Shared, pc: &PairedPc) -> Vec<(u8, Vec<SocketAddr>)> {
    let found = shared.found.lock().unwrap().get(&pc.id).map(|f| f.addresses.clone()).unwrap_or_default();
    pc.addresses.groups(&found)
}

/// How much of a head start each group of addresses gets over the next one (a dead address doesn't
/// hold up the others for a whole `CONNECT_TIMEOUT`; a better one found later replaces the
/// connection, `UPGRADE_INTERVAL`)
const GROUP_HEAD_START: Duration = if cfg!(test) { Duration::from_millis(100) } else { Duration::from_millis(750) };

/// Dials the groups of addresses, the best first, each group all at once and each next one a little
/// later (`GROUP_HEAD_START`); the first that shows `fingerprint` is kept, the others closed (with
/// the ones that failed before it: they aren't tried again). Err: why each failed.
async fn connect_first(shared: &Arc<Shared>, groups: &[Vec<SocketAddr>], fingerprint: &str) -> Result<(ClientTls, String, SocketAddr, Vec<(SocketAddr, String)>), Vec<String>> {
    let mut attempts = tokio::task::JoinSet::new();
    for (place, addresses) in groups.iter().enumerate() {
        for address in addresses {
            let (shared, address) = (Arc::clone(shared), *address);
            let wait = GROUP_HEAD_START * u32::try_from(place).unwrap_or(u32::MAX);
            attempts.spawn(async move {
                sleep(wait).await;
                (address, connect(&shared, address).await)
            });
        }
    }
    let mut failed = Vec::new();
    while let Some(done) = attempts.join_next().await {
        let Ok((address, result)) = done else { continue };
        match result {
            // another PC at that address, or one posing as it
            Ok((_, fp)) if !constant_time_eq(&fp, fingerprint) => failed.push((address, format!("{address}: another PC (its key isn't the paired one)"))),
            Ok((tls, fp)) => return Ok((tls, fp, address, failed)),
            Err(e) => failed.push((address, format!("{address}: {e}"))),
        }
    }
    Err(failed.into_iter().map(|(_, why)| why).collect())
}

/// Dials a paired PC: its addresses by priority, the best group first. `below`: it's connected over
/// an address of this priority, and only better ones are tried (the new connection replaces it).
async fn dial(shared: Arc<Shared>, pc: PairedPc, dialing: Dialing, below: Option<u8>) {
    if below.is_none() && shared.self_id > pc.id {
        sleep(HIGHER_ID_DELAY).await;
        if shared.connected(&pc.id) {
            return;
        }
    }
    let mut groups: Vec<Vec<SocketAddr>> = dial_groups(&shared, &pc).into_iter().filter(|(p, _)| below.is_none_or(|b| *p < b)).map(|(_, a)| a).collect();
    if groups.is_empty() && below.is_none() {
        shared.dial_outcome(&pc, "no address known (not found on the network yet)".into());
    }
    let mut failures = Vec::new();
    while !groups.is_empty() {
        if shared.stopped() {
            return;
        }
        let (mut tls, fp, address, failed) = match connect_first(&shared, &groups, &pc.fingerprint).await {
            Ok(connected) => connected,
            Err(f) => {
                failures.extend(f);
                break;
            }
        };
        // (if this one fails from here on, the others are tried again: not those that failed already)
        for group in &mut groups {
            group.retain(|a| *a != address && !failed.iter().any(|(f, _)| f == a));
        }
        failures.extend(failed.into_iter().map(|(_, why)| why));
        groups.retain(|g| !g.is_empty());
        if shared.stopped() {
            return;
        }
        // (`ask`: a PC that doesn't know this one yet asks its user instead of refusing)
        // (`replace`: over a better address than the connection there is, which it replaces)
        let hello = fitted(json!({ "t": "sync", "id": shared.self_id, "name": shared.name(), "port": shared.port, "ask": true, "replace": below.is_some(), "addresses": shared.told_addresses(), "reach": shared.told_reach(), "known": shared.told_known(&pc.id) }));
        if write_json(&mut tls, hello).await.is_err() {
            failures.push(format!("{address}: the connection ended"));
            continue;
        }
        let reply = match read_json(&mut tls).await {
            Ok(reply) => reply,
            Err(e) => {
                failures.push(format!("{address}: no answer ({e})"));
                continue;
            }
        };
        match text(&reply, "t").as_str() {
            "ok" if text(&reply, "id") == pc.id => {
                let name = clean_name(&text(&reply, "name"));
                shared.learn_addresses(&pc.id, &reply["addresses"], Some(address), true, &reply["reach"], Some(address.port()));
                shared.learn_known(&pc.id, &reply["known"]);
                if pc.name != name {
                    let _ = shared.update_state(|s| {
                        if let Some(p) = s.pc_mut(&pc.id) {
                            p.name = name.clone();
                        }
                    });
                }
                drop(dialing);
                log::info!("connected to PC {name} ({}) at {address}{}", pc.id, if below.is_some() { " (a better address)" } else { "" });
                shared.dial_outcomes.lock().unwrap().remove(&pc.id);
                run_connection(shared, tls, pc.id, name, fp, Origin::Dialed(address), below.is_some()).await;
                return;
            }
            // it doesn't know this PC yet: its user decides
            "ask" if text(&reply, "id") == pc.id => {
                asking(shared, tls, pc, reply, fp, dialing).await;
                return;
            }
            // (it has a connection to this PC already)
            "denied" if text(&reply, "reason") == "duplicate" => {
                if below.is_none() {
                    shared.dial_outcome(&pc, format!("{address}: connected already (the other connection is kept)"));
                    shared.connection_ended(&pc.id, Duration::ZERO);
                }
                return;
            }
            // (it's busy asking or pairing: tried again later, nothing to show)
            "denied" if text(&reply, "reason") == "busy" => {
                shared.dial_outcome(&pc, format!("{address}: busy"));
                shared.connection_ended(&pc.id, Duration::ZERO);
                return;
            }
            "denied" => {
                shared.dial_outcome(&pc, format!("{address}: refused ({})", text(&reply, "reason")));
                shared.connection_ended(&pc.id, Duration::ZERO);
                let reason = match text(&reply, "reason").as_str() {
                    // (a version that asks never answers "unpaired" to this PC's asking: it's older)
                    "unpaired" => format!("{} doesn’t know this PC, and its version can’t ask: update the app there, or pair again.", pc.name),
                    "key" => format!("{} removed this PC. Remove it here and pair again.", pc.name),
                    // (not dialed again until the user asks again: `ask_again`)
                    "removed" => {
                        let _ = shared.update_state(|s| {
                            if let Some(p) = s.pc_mut(&pc.id) {
                                p.refused_at = Some(now_seconds());
                            }
                        });
                        format!("{} removed this PC. Remove it here, or pair again.", pc.name)
                    }
                    _ => format!("{} refused the connection.", pc.name),
                };
                shared.emit(PcEvent::Refused { peer_id: pc.id.clone(), reason });
                return;
            }
            other => failures.push(format!("{address}: unexpected answer {other:?}")),
        }
    }
    if !failures.is_empty() {
        shared.dial_outcome(&pc, format!("{}: {}", if below.is_some() { "can't connect over a better address" } else { "can't connect" }, failures.join("; ")));
    }
}

// ------------------------------------------------------------------------------------- asking

/// This PC asks a PC it was handed (it knows that PC, that PC doesn't know it): both show a code
/// (from both keys and two numbers, as pairing does), and the other PC's user accepts or refuses.
async fn asking<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(shared: Arc<Shared>, mut stream: S, pc: PairedPc, reply: Value, peer_fp: String, dialing: Dialing) {
    let commit = text(&reply, "commit");
    let ended = |reason: String| PcEvent::Ask(AskEvent::Ended { peer_id: pc.id.clone(), reason });
    if !is_nonce(&commit) {
        return shared.emit(ended(format!("{} answered strangely.", pc.name)));
    }
    let lost = format!("The connection to {} ended.", pc.name);
    let nonce = random_hex(32);
    if write_json(&mut stream, json!({ "t": "nonce", "nonce": nonce })).await.is_err() {
        return shared.emit(ended(lost));
    }
    let reveal = match read_json(&mut stream).await {
        Ok(reveal) => reveal,
        Err(_) => return shared.emit(ended(lost)),
    };
    let their_nonce = text(&reveal, "nonce");
    if text(&reveal, "t") != "reveal" || !is_nonce(&their_nonce) || !constant_time_eq(&sha256_hex(&their_nonce), &commit) {
        return shared.emit(ended(format!("{} answered strangely.", pc.name)));
    }
    let code = pairing_code(shared.names.pair_hash_prefix, (&shared.self_id, &shared.fingerprint), (&pc.id, &peer_fp), &nonce, &their_nonce);
    log::info!("asking PC {} ({}) to sync", pc.name, pc.id);
    shared.emit(PcEvent::Ask(AskEvent::Asking { code, peer_id: pc.id.clone(), peer_name: pc.name.clone() }));
    let mut stop = shared.stop.clone();
    // (read without the usual 10 s limit: the other PC's user has PAIRING_TIME to answer)
    let wait_for_answer = async {
        loop {
            match read_frame(&mut stream, FIRST_MESSAGE_LIMIT).await {
                Ok(Some(text)) => return serde_json::from_str::<Value>(&text).ok(),
                Ok(None) => continue,
                Err(_) => return None,
            }
        }
    };
    let answer = tokio::select! {
        answer = timeout(PAIRING_TIME + Duration::from_secs(10), wait_for_answer) => answer.ok().flatten(),
        _ = stop.changed() => None,
    };
    // (no longer dialing: the dialer may try again)
    drop(dialing);
    match answer.as_ref().map(|a| text(a, "t")).as_deref() {
        Some("accepted") => {
            log::info!("PC {} ({}) accepted this PC", pc.name, pc.id);
            shared.emit(PcEvent::Ask(AskEvent::Accepted { peer_id: pc.id.clone(), peer_name: pc.name.clone() }));
            // (it knows this PC now: dialed again at once)
            shared.backoff.lock().unwrap().remove(&pc.id);
            shared.wake_dialer.notify_one();
        }
        Some("ignored") => {
            log::info!("PC {} ({}) ignored this PC's asking: asked again later", pc.name, pc.id);
            shared.backoff.lock().unwrap().insert(pc.id.clone(), (Instant::now() + IGNORE_PAUSE, 0));
            shared.emit(PcEvent::Ask(AskEvent::Ended { peer_id: pc.id.clone(), reason: format!("{} didn’t accept yet.", pc.name) }));
        }
        Some("refused") => {
            log::info!("PC {} ({}) refused this PC: not asked again until the user says so", pc.name, pc.id);
            let _ = shared.update_state(|s| {
                for p in s.pcs.iter_mut().filter(|p| p.id == pc.id) {
                    p.refused_at = Some(now_seconds());
                }
            });
            shared.emit(PcEvent::Ask(AskEvent::Refused { peer_id: pc.id.clone(), peer_name: pc.name.clone() }));
        }
        _ => {
            // (not answered: asked again later, not at once)
            shared.dial_outcome(&pc, "asked to sync: no answer".into());
            shared.connection_ended(&pc.id, Duration::ZERO);
            shared.emit(ended(format!("{} didn’t answer.", pc.name)));
        }
    }
}

/// A PC that knows this one asks to sync: the code is shown, and the user accepts it (it's stored as
/// a paired PC), ignores it (it may ask again later) or blocks it. Ok: the user's answer.
async fn asked<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    shared: &Arc<Shared>,
    mut stream: S,
    peer_id: String,
    peer_name: String,
    peer_fp: String,
    address: Option<SocketAddr>,
    mut commands: mpsc::UnboundedReceiver<PairCommand>,
) -> Result<Answer, String> {
    let lost = |_: io::Error| format!("The connection to {peer_name} ended.");
    // commit to our number first; reveal it only once the other PC sent its own
    let nonce = random_hex(32);
    write_json(&mut stream, json!({ "t": "ask", "id": shared.self_id, "name": shared.name(), "commit": sha256_hex(&nonce) })).await.map_err(lost)?;
    let theirs = read_json(&mut stream).await.map_err(lost)?;
    let their_nonce = text(&theirs, "nonce");
    if text(&theirs, "t") != "nonce" || !is_nonce(&their_nonce) {
        return Err(format!("{peer_name} answered strangely."));
    }
    write_json(&mut stream, json!({ "t": "reveal", "nonce": nonce })).await.map_err(lost)?;
    let code = pairing_code(shared.names.pair_hash_prefix, (&peer_id, &peer_fp), (&shared.self_id, &shared.fingerprint), &their_nonce, &nonce);
    let same_name = shared.state.lock().unwrap().pcs.iter().any(|p| p.name.eq_ignore_ascii_case(&peer_name));
    shared.emit(PcEvent::Ask(AskEvent::Asked { code: code.clone(), peer_id: peer_id.clone(), peer_name: peer_name.clone(), same_name }));
    let deadline = sleep(PAIRING_TIME);
    tokio::pin!(deadline);
    let mut stop = shared.stop.clone();
    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut closed = [0u8; 1];
    let result = loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(PairCommand::Answer(seen, _) | PairCommand::Confirm(seen)) if seen != code => {}
                Some(PairCommand::Answer(_, Answer::Accept) | PairCommand::Confirm(_)) => {
                    // (paired in the app meanwhile, or with another key under its id: not twice)
                    let known = shared.state.lock().unwrap().pc(&peer_id).map(|pc| pc.fingerprint.clone());
                    if known.as_ref().is_some_and(|fp| !constant_time_eq(fp, &peer_fp)) {
                        break Err(format!("Another PC is paired under {peer_name}’s id."));
                    }
                    if known.is_none() {
                        let mut pc = PairedPc::new(peer_id.clone(), peer_name.clone(), peer_fp.clone(), now_seconds());
                        if let Some(address) = address {
                            pc.learn(address, now_seconds(), false);
                        }
                        if let Err(e) = shared.update_state(|s| s.pair_pc(pc)) {
                            break Err(format!("Can't save: {e}"));
                        }
                    }
                    let _ = write_json(&mut writer, json!({ "t": "accepted" })).await;
                    break Ok(Answer::Accept);
                }
                Some(PairCommand::Answer(_, Answer::Ignore)) => {
                    shared.ignored.lock().unwrap().insert(peer_id.clone(), Instant::now() + IGNORE_PAUSE);
                    let _ = write_json(&mut writer, json!({ "t": "ignored" })).await;
                    break Ok(Answer::Ignore);
                }
                Some(PairCommand::Answer(_, Answer::Block)) => {
                    let device = BlockedDevice { id: peer_id.clone(), name: peer_name.clone(), kind: "pc".into(), fingerprint: Some(peer_fp.clone()), blocked_at: now_seconds() };
                    if let Err(e) = shared.update_state(|s| s.block(device)) {
                        log::warn!("can't save the blocked PC: {e}");
                    }
                    let _ = write_json(&mut writer, json!({ "t": "refused" })).await;
                    break Ok(Answer::Block);
                }
                Some(PairCommand::Cancel) | None => break Err(String::new()),
            },
            // (it gave up, or the connection ended)
            _ = reader.read(&mut closed) => break Err(format!("{peer_name} stopped asking.")),
            _ = &mut deadline => break Err("Not answered in time.".into()),
            _ = stop.changed() => break Err(String::new()),
        }
    };
    let _ = timeout(Duration::from_secs(2), writer.shutdown()).await;
    if result == Ok(Answer::Accept) {
        shared.emit(PcEvent::Ask(AskEvent::Accepted { peer_id: peer_id.clone(), peer_name: peer_name.clone() }));
    }
    result
}

fn end_ask(shared: &Shared, attempt: u64, peer_id: &str, result: Result<Answer, String>) {
    {
        let mut slot = shared.pairing.lock().unwrap();
        if slot.as_ref().is_some_and(|p| p.attempt == attempt) {
            *slot = None;
        }
    }
    match result {
        Ok(Answer::Accept) => log::info!("accepted PC {peer_id}"),
        Ok(answer) => {
            let what = if answer == Answer::Block { "blocked" } else { "ignored" };
            log::info!("{what} PC {peer_id}");
            shared.emit(PcEvent::Ask(AskEvent::Ended { peer_id: peer_id.into(), reason: what.into() }));
        }
        Err(reason) => {
            log::info!("PC {peer_id} asking ended: {}", if reason.is_empty() { "canceled" } else { &reason });
            shared.emit(PcEvent::Ask(AskEvent::Ended { peer_id: peer_id.into(), reason }));
        }
    }
}

// ------------------------------------------------------------------------------------- connected

/// Registers a connection to a paired PC. If there is one already, both PCs keep the one dialed by
/// the lower id (a reconnection replaces the old one); None: this one is dropped.
/// `replace`: dialed over a better address, it replaces the one there is in any case.
#[allow(clippy::too_many_arguments)]
fn register(shared: &Shared, peer_id: &str, peer_name: &str, fingerprint: &str, preferred: bool, replace: bool, origin: Origin) -> Option<(u64, mpsc::UnboundedReceiver<Out>)> {
    if shared.stopped() {
        return None;
    }
    let mut conns = shared.conns.lock().unwrap();
    // (removed, or paired anew, while this connection was being made)
    if !shared.state.lock().unwrap().pc(peer_id).is_some_and(|pc| constant_time_eq(&pc.fingerprint, fingerprint)) {
        return None;
    }
    let existing: Vec<u64> = conns.iter().filter(|(_, c)| c.peer_id == peer_id).map(|(k, _)| *k).collect();
    if !replace && existing.iter().any(|k| conns[k].preferred) && !preferred {
        return None;
    }
    for k in existing {
        let _ = conns[&k].tx.send(Out::Close);
    }
    let conn = next_conn();
    let (tx, rx) = mpsc::unbounded_channel();
    let (dialed_here, address) = match origin {
        Origin::Dialed(address) => (true, address),
        Origin::Accepted(address) => (false, address),
    };
    conns.insert(conn, Conn { peer_id: peer_id.into(), peer_name: peer_name.into(), preferred, dialed_here, address, tx });
    drop(conns);
    // (connected after all, e.g. it paired this PC itself: no longer refused)
    if shared.state.lock().unwrap().pc(peer_id).is_some_and(|pc| pc.refused_at.is_some()) {
        let _ = shared.update_state(|s| {
            for p in s.pcs.iter_mut().filter(|p| p.id == peer_id) {
                p.refused_at = None;
            }
        });
    }
    Some((conn, rx))
}

/// Where a connection came about: dialed here (to that address) or there (from that address)
#[derive(Clone, Copy)]
enum Origin {
    Dialed(SocketAddr),
    Accepted(SocketAddr),
}

async fn run_connection<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(shared: Arc<Shared>, stream: S, peer_id: String, peer_name: String, fingerprint: String, origin: Origin, replace: bool) {
    let dialed_here = matches!(origin, Origin::Dialed(..));
    let dialed_by_lower = if dialed_here { shared.self_id < peer_id } else { peer_id < shared.self_id };
    let Some((conn, mut outbox)) = register(&shared, &peer_id, &peer_name, &fingerprint, dialed_by_lower, replace, origin) else {
        return log::info!("PC {peer_name} ({peer_id}): connection not kept (another one is, or it was removed meanwhile)");
    };
    log::info!("PC connection {conn}: {peer_name} ({peer_id})");
    let started = Instant::now();
    shared.emit(PcEvent::Connected { conn, peer_id: peer_id.clone(), peer_name });
    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut stop = shared.stop.clone();
    let send = async {
        loop {
            tokio::select! {
                out = outbox.recv() => match out {
                    Some(Out::Text(text)) => timeout(WRITE_TIMEOUT, write_frame(&mut writer, &text)).await.map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??,
                    Some(Out::Close) | None => break,
                },
                _ = sleep(KEEPALIVE) => timeout(WRITE_TIMEOUT, write_frame(&mut writer, "")).await.map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??,
                _ = stop.changed() => break,
            }
        }
        let _ = timeout(Duration::from_secs(2), writer.shutdown()).await;
        Ok::<(), io::Error>(())
    };
    let receive = async {
        while let Ok(frame) = read_frame_patiently(&mut reader, MESSAGE_LIMIT, SILENCE_LIMIT).await {
            if let Some(text) = frame {
                shared.emit(PcEvent::Message { conn, text });
            }
        }
    };
    let why = tokio::select! {
        sent = send => match sent {
            Ok(()) => "closed here (replaced, removed, or sync turned off)".to_string(),
            Err(e) => format!("sending failed ({e})"),
        },
        _ = receive => "the other PC closed it, or went silent".to_string(),
    };
    log::info!("PC connection {conn} ({peer_id}) ended after {:.1} s: {why}", started.elapsed().as_secs_f64());
    let replaced = {
        let mut conns = shared.conns.lock().unwrap();
        conns.remove(&conn);
        conns.values().any(|c| c.peer_id == peer_id)
    };
    // (replaced by another connection, e.g. over a better address: that's no failure)
    if !replaced {
        shared.connection_ended(&peer_id, started.elapsed());
    }
    shared.emit(PcEvent::Closed { conn });
    shared.wake_dialer.notify_one();
}

// ------------------------------------------------------------------------------------- pairing

fn claim_pairing(shared: &Shared) -> Option<(u64, mpsc::UnboundedReceiver<PairCommand>)> {
    let mut slot = shared.pairing.lock().unwrap();
    if slot.is_some() {
        return None;
    }
    let attempt = shared.next_attempt.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::unbounded_channel();
    *slot = Some(ActivePairing { attempt, commands: tx });
    Some((attempt, rx))
}

fn end_pairing(shared: &Shared, attempt: u64, result: Result<(), String>) {
    {
        let mut slot = shared.pairing.lock().unwrap();
        if slot.as_ref().is_some_and(|p| p.attempt == attempt) {
            *slot = None;
        }
    }
    if let Err(reason) = result {
        log::info!("PC pairing ended: {}", if reason.is_empty() { "canceled" } else { &reason });
        shared.emit(PcEvent::Pairing(PairingEvent::Failed { reason }));
    }
}

async fn pair_outgoing(shared: Arc<Shared>, peer: FoundPc, attempt: u64, commands: mpsc::UnboundedReceiver<PairCommand>) {
    let result = async {
        let mut connected = None;
        for address in &peer.addresses {
            if shared.stopped() {
                return Err(String::new());
            }
            if let Ok(c) = connect(&shared, *address).await {
                connected = Some(c);
                break;
            }
        }
        let (mut tls, server_fp) = connected.ok_or_else(|| format!("{} can't be reached.", peer.name))?;
        let lost = |_: io::Error| format!("The connection to {} ended.", peer.name);
        write_json(&mut tls, json!({ "t": "pair", "id": shared.self_id, "name": shared.name() })).await.map_err(lost)?;
        let reply = read_json(&mut tls).await.map_err(lost)?;
        match text(&reply, "t").as_str() {
            "pair-ok" => {}
            "denied" if text(&reply, "reason") == "closed" => return Err(format!("Open Devices on {} first, then try again.", peer.name)),
            "denied" if text(&reply, "reason") == "busy" => return Err(format!("{} is busy pairing. Try again in a moment.", peer.name)),
            "denied" if text(&reply, "reason") == "paired" => return Err(format!("{} knows another PC by this one's id. Remove it there first.", peer.name)),
            _ => return Err(format!("{} refused to pair.", peer.name)),
        }
        // its number, committed to before it learns ours
        let commit = text(&reply, "commit");
        if text(&reply, "id") != peer.id || !is_nonce(&commit) {
            return Err(format!("{} answered strangely.", peer.name));
        }
        let name = clean_name(&text(&reply, "name"));
        let nonce = random_hex(32);
        write_json(&mut tls, json!({ "t": "nonce", "nonce": nonce })).await.map_err(lost)?;
        let reveal = read_json(&mut tls).await.map_err(lost)?;
        let their_nonce = text(&reveal, "nonce");
        if text(&reveal, "t") != "reveal" || !is_nonce(&their_nonce) || !constant_time_eq(&sha256_hex(&their_nonce), &commit) {
            return Err(format!("{name} answered strangely."));
        }
        let code = pairing_code(shared.names.pair_hash_prefix, (&shared.self_id, &shared.fingerprint), (&peer.id, &server_fp), &nonce, &their_nonce);
        confirm(&shared, tls, peer.id.clone(), name, server_fp, code, false, commands).await
    }
    .await;
    end_pairing(&shared, attempt, result);
}

async fn pair_incoming<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    shared: &Arc<Shared>,
    mut stream: S,
    peer_id: String,
    peer_name: String,
    peer_fp: String,
    commands: mpsc::UnboundedReceiver<PairCommand>,
) -> Result<(), String> {
    let lost = |_: io::Error| format!("The connection to {peer_name} ended.");
    // commit to our number first; reveal it only once the other PC sent its own
    let nonce = random_hex(32);
    write_json(&mut stream, json!({ "t": "pair-ok", "id": shared.self_id, "name": shared.name(), "commit": sha256_hex(&nonce) })).await.map_err(lost)?;
    let theirs = read_json(&mut stream).await.map_err(lost)?;
    let their_nonce = text(&theirs, "nonce");
    if text(&theirs, "t") != "nonce" || !is_nonce(&their_nonce) {
        return Err(format!("{peer_name} answered strangely."));
    }
    write_json(&mut stream, json!({ "t": "reveal", "nonce": nonce })).await.map_err(lost)?;
    let code = pairing_code(shared.names.pair_hash_prefix, (&peer_id, &peer_fp), (&shared.self_id, &shared.fingerprint), &their_nonce, &nonce);
    confirm(shared, stream, peer_id, peer_name, peer_fp, code, true, commands).await
}

/// Shows the code and waits until both users confirmed it (then the PCs are paired), or one cancels.
#[allow(clippy::too_many_arguments)]
async fn confirm<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    shared: &Arc<Shared>,
    stream: S,
    peer_id: String,
    peer_name: String,
    peer_fp: String,
    code: String,
    incoming: bool,
    mut commands: mpsc::UnboundedReceiver<PairCommand>,
) -> Result<(), String> {
    shared.emit(PcEvent::Pairing(PairingEvent::Code { code: code.clone(), peer_id: peer_id.clone(), peer_name: peer_name.clone(), incoming }));
    let (mut reader, mut writer) = tokio::io::split(stream);
    // (reading in its own task: a read cut short by another event would lose its bytes)
    let (received_tx, mut received) = mpsc::unbounded_channel();
    let reading = tokio::spawn(async move {
        loop {
            let message = match read_frame(&mut reader, FIRST_MESSAGE_LIMIT).await {
                Ok(None) => continue,
                Ok(Some(text)) => serde_json::from_str::<Value>(&text).ok(),
                Err(_) => None,
            };
            let end = message.is_none();
            if received_tx.send(message).is_err() || end {
                return;
            }
        }
    });
    let deadline = sleep(PAIRING_TIME);
    tokio::pin!(deadline);
    let mut stop = shared.stop.clone();
    let (mut mine, mut theirs) = (false, false);
    let result = loop {
        if mine && theirs {
            let pc = PairedPc::new(peer_id.clone(), peer_name.clone(), peer_fp.clone(), now_seconds());
            break match shared.update_state(|s| s.pair_pc(pc)) {
                Ok(()) => Ok(()),
                Err(e) => Err(format!("Can't save: {e}")),
            };
        }
        tokio::select! {
            command = commands.recv() => match command {
                // (a confirmation of another code: the user saw an earlier pairing's)
                Some(PairCommand::Confirm(seen)) if seen != code => {}
                Some(PairCommand::Confirm(_)) => {
                    if !mine {
                        mine = true;
                        if write_json(&mut writer, json!({ "t": "confirm" })).await.is_err() {
                            break Err(format!("The connection to {peer_name} ended."));
                        }
                    }
                }
                // (an answer belongs to an asking PC, never to a pairing)
                Some(PairCommand::Answer(..)) => {}
                Some(PairCommand::Cancel) | None => {
                    let _ = write_json(&mut writer, json!({ "t": "cancel" })).await;
                    break Err(String::new());
                }
            },
            message = received.recv() => match message.flatten() {
                Some(m) if text(&m, "t") == "confirm" => theirs = true,
                Some(m) if text(&m, "t") == "cancel" => break Err(format!("Canceled on {peer_name}.")),
                Some(_) => {}
                None => break Err(format!("The connection to {peer_name} ended.")),
            },
            _ = &mut deadline => {
                let _ = write_json(&mut writer, json!({ "t": "cancel" })).await;
                break Err("The code wasn't confirmed in time.".into());
            }
            _ = stop.changed() => break Err(String::new()),
        }
    };
    let _ = timeout(Duration::from_secs(2), writer.shutdown()).await;
    reading.abort();
    if result.is_ok() {
        log::info!("paired with PC {peer_name} ({peer_id})");
        shared.emit(PcEvent::Pairing(PairingEvent::Done { peer_id, peer_name }));
        shared.wake_dialer.notify_one();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc as std_mpsc;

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

    /// A paired PC (`address`: where it's reached)
    fn paired(id: impl Into<String>, name: &str, fingerprint: String, address: Option<String>) -> PairedPc {
        let mut pc = PairedPc::new(id.into(), name.into(), fingerprint, 0);
        if let Some(address) = address {
            pc.learn(address.parse().unwrap(), 1, false);
        }
        pc
    }

    fn loopback() -> Vec<IpAddr> {
        vec!["127.0.0.1".parse().unwrap()]
    }

    fn state(id: &str, name: &str) -> SyncState {
        serde_json::from_value(json!({
            "deviceId": id, "name": name, "certificate": "00", "privateKey": "00",
            "iceUfrag": "u", "icePass": "p", "port": 0, "tcpPort": 0, "phones": []
        }))
        .unwrap()
    }

    struct Pc {
        net: PcNet,
        events: std_mpsc::Receiver<PcEvent>,
        state: Arc<Mutex<SyncState>>,
        id: String,
    }

    impl Pc {
        fn start(runtime: &tokio::runtime::Runtime, id: &str, name: &str) -> Pc {
            Pc::start_on(runtime, id, name, "127.0.0.1".parse().unwrap(), loopback)
        }

        /// Listening on `bind`, telling `addresses`
        fn start_on(runtime: &tokio::runtime::Runtime, id: &str, name: &str, bind: IpAddr, addresses: fn() -> Vec<IpAddr>) -> Pc {
            let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().unwrap();
            let state = Arc::new(Mutex::new(state(id, name)));
            let (tx, events) = std_mpsc::channel();
            let tx = Mutex::new(tx);
            let config = PcNetConfig { names: NAMES, certificate: cert.certificate, private_key: cert.private_key, state: Arc::clone(&state), save: Arc::new(|_| Ok(())), discovery: false, answers_asks: Arc::new(AtomicBool::new(true)), addresses };
            let net = PcNet::start(runtime.handle(), bind, config, Arc::new(move |e| { let _ = tx.lock().unwrap().send(e); })).unwrap();
            // (as if the Settings dialog were open)
            net.set_pairing_allowed(true);
            Pc { net, events, state, id: id.into() }
        }

        /// The next event that `pick` accepts (others are skipped)
        fn wait<T>(&self, mut pick: impl FnMut(PcEvent) -> Option<T>) -> T {
            let end = std::time::Instant::now() + Duration::from_secs(20);
            while let Some(left) = end.checked_duration_since(std::time::Instant::now()) {
                if let Ok(event) = self.events.recv_timeout(left)
                    && let Some(found) = pick(event)
                {
                    return found;
                }
            }
            panic!("{}: the expected event didn't come", self.id);
        }

        fn code(&self) -> String {
            self.wait(|e| match e {
                PcEvent::Pairing(PairingEvent::Code { code, .. }) => Some(code),
                PcEvent::Pairing(PairingEvent::Failed { reason }) => panic!("pairing failed: {reason}"),
                _ => None,
            })
        }

        fn connected(&self) -> (u64, String) {
            self.wait(|e| match e {
                PcEvent::Connected { conn, peer_id, .. } => Some((conn, peer_id)),
                _ => None,
            })
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap()
    }

    #[test]
    fn the_code_depends_on_everything() {
        let code = |a: &str, b: &str, c: &str, d: &str, e: &str, f: &str| pairing_code("discipline-pair-v2", (a, b), (c, d), e, f);
        let base = code("i1", "aa", "i2", "bb", "11", "22");
        assert_eq!(base.len(), 7);
        assert_eq!(base, code("i1", "aa", "i2", "bb", "11", "22"));
        for other in [
            code("i3", "aa", "i2", "bb", "11", "22"),
            code("i1", "ab", "i2", "bb", "11", "22"),
            code("i1", "aa", "i3", "bb", "11", "22"),
            code("i1", "aa", "i2", "bc", "11", "22"),
            code("i1", "aa", "i2", "bb", "12", "22"),
            code("i1", "aa", "i2", "bb", "11", "23"),
        ] {
            assert_ne!(base, other);
        }
    }

    #[test]
    fn announces_the_apps_service_with_its_id_name_and_version() {
        let info = service_info_of(&NAMES, "00000000000000a1", "Büro", &["192.168.1.20".parse().unwrap()], 47680).unwrap();
        assert_eq!(info.get_type(), "_discipline._tcp.local.");
        assert_eq!(info.get_fullname(), "00000000000000a1._discipline._tcp.local.");
        assert_eq!(info.get_hostname(), "discipline-00000000000000a1.local.");
        assert_eq!(info.get_port(), 47680);
        assert_eq!(info.get_addresses_v4().len(), 1);
        assert_eq!(info.get_property_val_str("id"), Some("00000000000000a1"));
        assert_eq!(info.get_property_val_str("name"), Some("Büro"));
        assert_eq!(info.get_property_val_str("v"), Some("1"));
    }

    #[test]
    fn two_pcs_pair_with_the_same_code_then_connect_and_exchange_messages() {
        crate::desktop::log_buffer::capture();
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        a.net.add_found(&b.id, "Beta", b.net.local_addr());

        a.net.pair(&b.id).unwrap();
        let (code_a, code_b) = (a.code(), b.code());
        assert_eq!(code_a, code_b);
        // nothing is stored until both confirmed
        a.net.confirm_pairing(&code_a);
        std::thread::sleep(Duration::from_millis(200));
        assert!(a.state.lock().unwrap().pcs.is_empty());
        b.net.confirm_pairing(&code_b);
        for pc in [&a, &b] {
            pc.wait(|e| matches!(e, PcEvent::Pairing(PairingEvent::Done { .. })).then_some(()));
        }
        assert_eq!(a.state.lock().unwrap().pc(&b.id).unwrap().fingerprint, b.net.shared.fingerprint);
        assert_eq!(a.state.lock().unwrap().pc(&b.id).unwrap().name, "Beta");
        assert_eq!(b.state.lock().unwrap().pc(&a.id).unwrap().name, "Alpha");

        // then they connect by themselves (A knows B's address; B only accepts)
        let (conn_a, peer_a) = a.connected();
        let (conn_b, peer_b) = b.connected();
        assert_eq!((peer_a.as_str(), peer_b.as_str()), (b.id.as_str(), a.id.as_str()));
        // both know where the other listens (B learned it from A's connection)
        // each learned where the other can be reached (the one dialed: used)
        let addresses = |pc: &Pc, other: &Pc| pc.state.lock().unwrap().pc(&other.id).unwrap().addresses.0.iter().map(|a| a.address.clone()).collect::<Vec<_>>();
        assert_eq!(addresses(&a, &b), [b.net.local_addr().to_string()]);
        assert_eq!(addresses(&b, &a), [a.net.local_addr().to_string()]);
        let big = "Grüße € ".repeat(200_000);
        a.net.send(conn_a, big.clone());
        assert_eq!(b.wait(|e| match e { PcEvent::Message { conn, text } if conn == conn_b => Some(text), _ => None }), big);
        b.net.send(conn_b, "hello".into());
        assert_eq!(a.wait(|e| match e { PcEvent::Message { conn, text } if conn == conn_a => Some(text), _ => None }), "hello");

        // B removes A: the connection ends, and A is refused from then on
        b.net.forget(&a.id).unwrap();
        a.wait(|e| matches!(e, PcEvent::Closed { conn } if conn == conn_a).then_some(()));
        let reason = a.wait(|e| match e { PcEvent::Refused { reason, .. } => Some(reason), _ => None });
        assert!(reason.contains("removed this PC"), "{reason}");

        // the log says what happened, never the code to compare
        use crate::desktop::log_buffer::lines_with;
        assert!(!lines_with("paired with PC Beta (000000000000000b)").is_empty(), "no log lines captured");
        assert!(!lines_with("(000000000000000a) from").is_empty());
        assert_eq!(lines_with(&code_a), Vec::<String>::new());
        assert_eq!(lines_with(&code_a.replace(' ', "")), Vec::<String>::new());
    }

    #[test]
    fn canceling_on_one_side_ends_the_pairing_on_both() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        a.net.pair(&b.id).unwrap();
        a.code();
        b.code();
        b.net.cancel_pairing();
        let reason = a.wait(|e| match e { PcEvent::Pairing(PairingEvent::Failed { reason }) => Some(reason), _ => None });
        assert_eq!(reason, "Canceled on Beta.");
        assert_eq!(b.wait(|e| match e { PcEvent::Pairing(PairingEvent::Failed { reason }) => Some(reason), _ => None }), "");
        assert!(a.state.lock().unwrap().pcs.is_empty() && b.state.lock().unwrap().pcs.is_empty());
        // a new attempt works (once the least time between attempts passed)
        std::thread::sleep(PAIRING_INTERVAL);
        a.net.pair(&b.id).unwrap();
        assert_eq!(a.code(), b.code());
    }

    #[test]
    fn a_pc_with_another_key_is_refused_even_with_a_paired_id() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        // an impostor claiming to be A, with its own key
        let impostor = Pc::start(&rt, "000000000000000a", "Alpha");
        let fp_a = a.net.shared.fingerprint.clone();
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", fp_a, None));
        impostor.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", b.net.shared.fingerprint.clone(), Some(b.net.local_addr().to_string())));
        impostor.net.shared.wake_dialer.notify_one();
        let reason = impostor.wait(|e| match e { PcEvent::Refused { reason, .. } => Some(reason), _ => None });
        assert!(reason.contains("removed this PC"), "{reason}");
        std::thread::sleep(Duration::from_millis(200));
        assert!(b.events.try_iter().all(|e| !matches!(e, PcEvent::Connected { .. })));
    }

    #[test]
    fn a_pc_answering_with_another_key_is_not_connected_to() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        // A expects some other key at B's address
        a.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", "00".repeat(32), Some(b.net.local_addr().to_string())));
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", a.net.shared.fingerprint.clone(), None));
        a.net.shared.wake_dialer.notify_one();
        std::thread::sleep(Duration::from_millis(1500));
        assert!(a.events.try_iter().all(|e| !matches!(e, PcEvent::Connected { .. })));
        assert!(b.events.try_iter().all(|e| !matches!(e, PcEvent::Connected { .. })));
    }

    #[test]
    fn when_both_dial_both_keep_the_same_connection() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        let (fp_a, fp_b) = (a.net.shared.fingerprint.clone(), b.net.shared.fingerprint.clone());
        a.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", fp_b, None));
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", fp_a, None));
        // both find each other at once
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        b.net.add_found(&a.id, "Alpha", a.net.local_addr());
        std::thread::sleep(HIGHER_ID_DELAY + Duration::from_secs(2));
        let open = |pc: &Pc| {
            let mut open = HashSet::new();
            for e in pc.events.try_iter() {
                match e {
                    PcEvent::Connected { conn, .. } => {
                        open.insert(conn);
                    }
                    PcEvent::Closed { conn } => {
                        open.remove(&conn);
                    }
                    _ => {}
                }
            }
            open
        };
        let (open_a, open_b) = (open(&a), open(&b));
        assert_eq!((open_a.len(), open_b.len()), (1, 1));
        // it's one connection: a message gets through
        let conn_a = *open_a.iter().next().unwrap();
        let conn_b = *open_b.iter().next().unwrap();
        a.net.send(conn_a, "over the kept connection".into());
        assert_eq!(b.wait(|e| match e { PcEvent::Message { conn, text } if conn == conn_b => Some(text), _ => None }), "over the kept connection");
    }

    /// Alpha was handed Beta (e.g. by Keel's desktop app); Beta doesn't know Alpha
    fn handed_over(rt: &tokio::runtime::Runtime) -> (Pc, Pc) {
        let a = Pc::start(rt, "000000000000000a", "Alpha");
        let b = Pc::start(rt, "000000000000000b", "Beta");
        let fp_b = b.net.shared.fingerprint.clone();
        a.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", fp_b, Some(b.net.local_addr().to_string())));
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        (a, b)
    }

    fn asked(pc: &Pc) -> String {
        pc.wait(|e| match e {
            PcEvent::Ask(AskEvent::Asked { code, peer_id, .. }) if peer_id == "000000000000000a" => Some(code),
            _ => None,
        })
    }

    fn asking(pc: &Pc) -> String {
        pc.wait(|e| match e {
            PcEvent::Ask(AskEvent::Asking { code, .. }) => Some(code),
            PcEvent::Ask(AskEvent::Ended { reason, .. }) => panic!("asking ended: {reason}"),
            _ => None,
        })
    }

    #[test]
    fn a_pc_handed_another_asks_it_both_show_the_code_and_once_accepted_they_sync() {
        let rt = runtime();
        let (a, b) = handed_over(&rt);
        let code = asked(&b);
        assert_eq!(asking(&a), code);
        // the user takes their time (longer than a handshake may take): still waiting on both sides
        std::thread::sleep(Duration::from_secs(12));
        assert!(!a.events.try_iter().any(|e| matches!(e, PcEvent::Ask(AskEvent::Ended { .. }) | PcEvent::Refused { .. })));
        // (another code is the wrong one: nothing happens; nor does refusing another code)
        b.net.answer("0000000", Answer::Accept);
        b.net.answer("0000000", Answer::Block);
        assert!(b.state.lock().unwrap().pc(&a.id).is_none());
        b.net.answer(&code, Answer::Accept);
        a.wait(|e| matches!(e, PcEvent::Ask(AskEvent::Accepted { .. })).then_some(()));
        let stored = b.state.lock().unwrap().pc(&a.id).cloned().unwrap();
        assert_eq!(stored.fingerprint, a.net.shared.fingerprint);
        assert_eq!(stored.name, "Alpha");
        assert_eq!(a.connected().1, b.id);
        assert_eq!(b.connected().1, a.id);
    }

    #[test]
    fn a_block_is_remembered_until_the_user_asks_again_and_refused_without_asking() {
        let rt = runtime();
        let (a, b) = handed_over(&rt);
        let code = asked(&b);
        asking(&a);
        b.net.answer(&code, Answer::Block);
        a.wait(|e| matches!(e, PcEvent::Ask(AskEvent::Refused { .. })).then_some(()));
        assert!(b.state.lock().unwrap().pc(&a.id).is_none());
        assert!(b.state.lock().unwrap().is_blocked(&a.id, None));
        assert!(a.state.lock().unwrap().pc(&b.id).unwrap().refused_at.is_some());
        // not asked again by itself
        a.net.shared.wake_dialer.notify_one();
        std::thread::sleep(Duration::from_secs(2));
        assert!(!b.events.try_iter().any(|e| matches!(e, PcEvent::Ask(AskEvent::Asked { .. }))));
        // asked again: refused without asking (it's blocked there)
        std::thread::sleep(ASK_COOLDOWN);
        a.net.ask_again(&b.id).unwrap();
        assert!(a.state.lock().unwrap().pc(&b.id).unwrap().refused_at.is_none());
        a.wait(|e| matches!(e, PcEvent::Refused { .. }).then_some(()));
        assert!(!b.events.try_iter().any(|e| matches!(e, PcEvent::Ask(AskEvent::Asked { .. }))));
        // unblocked: it asks again
        b.state.lock().unwrap().unblock(&a.id);
        a.net.ask_again(&b.id).unwrap();
        asked(&b);
    }

    #[test]
    fn an_ignored_pc_asks_again_after_a_pause() {
        let rt = runtime();
        let (a, b) = handed_over(&rt);
        let code = asked(&b);
        asking(&a);
        b.net.answer(&code, Answer::Ignore);
        a.wait(|e| matches!(e, PcEvent::Ask(AskEvent::Ended { .. })).then_some(()));
        assert!(b.state.lock().unwrap().pc(&a.id).is_none() && b.state.lock().unwrap().blocked.is_empty());
        assert!(a.state.lock().unwrap().pc(&b.id).unwrap().refused_at.is_none());
        // after the pause, by itself
        std::thread::sleep(IGNORE_PAUSE.max(ASK_COOLDOWN));
        asked(&b);
    }

    #[test]
    fn a_first_message_stays_readable_by_every_version() {
        let entry = |i: usize| json!({ "id": format!("{i:016x}"), "ips": (0..24).map(|j| json!({ "ip": format!("192.168.{i}.{j}"), "seen": if j < 8 { 100 } else { 0 }, "gone": if j < 8 { Value::Null } else { json!(j) } })).collect::<Vec<_>>() });
        let message = fitted(json!({ "t": "sync", "id": "00000000000000d1", "known": (0..32).map(entry).collect::<Vec<_>>() }));
        assert!(message.to_string().len() <= FIRST_MESSAGE_LIMIT);
        // (removals go before addresses: what's left has no removal)
        let known = message["known"].as_array().unwrap();
        assert!(!known.is_empty() && known.iter().all(|e| e["ips"].as_array().unwrap().iter().all(|ip| ip["gone"].is_null())));
        let small = json!({ "t": "ok", "known": [entry(1)] });
        assert!(fitted(small.clone())["known"][0]["ips"].as_array().unwrap().len() >= 8);
    }

    #[test]
    fn they_tell_each_other_what_they_know_about_their_other_pcs() {
        let rt = runtime();
        let a = Pc::start(&rt, "00000000000000d1", "Alpha");
        let b = Pc::start(&rt, "00000000000000d2", "Beta");
        let c = "00000000000000d3";
        // A knows a Tailscale address of C, and its user removed C's old one; B knows only that old one
        let mut a_c = paired(c, "Gamma", "cd".repeat(32), Some("127.0.0.9:47000".into()));
        a_c.learn("100.64.0.3:47000".parse().unwrap(), 50, false);
        a_c.remove_address("127.0.0.9:47000", 60);
        let b_c = paired(c, "Gamma", "cd".repeat(32), Some("127.0.0.9:47001".into()));
        a.state.lock().unwrap().pair_pc(a_c);
        b.state.lock().unwrap().pair_pc(b_c);
        a.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", b.net.shared.fingerprint.clone(), Some(b.net.local_addr().to_string())));
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", a.net.shared.fingerprint.clone(), None));
        a.net.shared.wake_dialer.notify_one();
        a.connected();
        // B learned the Tailscale address (on its own port of C) and forgot the removed one
        let wait = Instant::now();
        loop {
            let state = b.state.lock().unwrap().clone();
            let pc = state.pc(c).unwrap();
            if pc.addresses.0.iter().map(|k| k.address.as_str()).collect::<Vec<_>>() == ["100.64.0.3:47001"] {
                assert_eq!(pc.gone.iter().map(|g| g.ip.as_str()).collect::<Vec<_>>(), ["127.0.0.9"]);
                break;
            }
            assert!(wait.elapsed() < Duration::from_secs(10), "{:?}", pc.addresses);
            std::thread::sleep(Duration::from_millis(50));
        }
        // (neither is told about itself)
        assert!(a.state.lock().unwrap().pc(&a.id).is_none() && b.state.lock().unwrap().pc(&b.id).is_none());
    }

    /// Two loopback addresses stand in for the home network and Tailscale (Linux and Windows route
    /// all of 127.0.0.0/8 to the machine itself)
    #[test]
    #[cfg(not(target_os = "macos"))]
    fn they_tell_their_addresses_and_switch_to_a_better_one() {
        let rt = runtime();
        let both = || vec!["127.0.0.1".parse().unwrap(), "127.0.0.2".parse().unwrap()];
        let a = Pc::start(&rt, "00000000000000c1", "Gamma");
        let b = Pc::start_on(&rt, "00000000000000c2", "Delta", "0.0.0.0".parse().unwrap(), both);
        let port = b.net.local_addr().port();
        let (first, second) = (SocketAddr::new("127.0.0.1".parse().unwrap(), port), SocketAddr::new("127.0.0.2".parse().unwrap(), port));
        // A knows only B's first address, and the user put it last
        let mut pc_b = paired(b.id.clone(), "Beta", b.net.shared.fingerprint.clone(), Some(first.to_string()));
        pc_b.addresses.set(&first.to_string(), Some(30), false);
        a.state.lock().unwrap().pair_pc(pc_b);
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", a.net.shared.fingerprint.clone(), None));
        a.net.shared.wake_dialer.notify_one();
        let (old, _) = a.connected();
        assert_eq!(a.net.connected_addresses().get(&b.id), Some(&first));
        // B told its other address: A learned it, after the user's order (it stays on the first)
        let known = a.state.lock().unwrap().pc(&b.id).unwrap().addresses.0.iter().map(|k| (k.address.clone(), k.priority)).collect::<Vec<_>>();
        assert_eq!(known, [(first.to_string(), Some(30)), (second.to_string(), Some(40))]);
        // the user moves it up: A switches to it
        a.state.lock().unwrap().pc_mut(&b.id).unwrap().addresses.order(&[second.to_string(), first.to_string()]);
        a.net.addresses_changed(&b.id);
        // (the new connection may come before the old one closes)
        let mut newer = None;
        a.wait(|e| match e {
            PcEvent::Connected { conn, .. } => {
                newer = Some(conn);
                None
            }
            PcEvent::Closed { conn } if conn == old => Some(()),
            _ => None,
        });
        let newer = newer.unwrap_or_else(|| a.connected().0);
        assert_ne!(newer, old);
        assert_eq!(a.net.connected_addresses().get(&b.id), Some(&second));
        // and stays on it (nothing better to try)
        std::thread::sleep(UPGRADE_INTERVAL * 3);
        assert!(!a.events.try_iter().any(|e| matches!(e, PcEvent::Closed { .. })));
    }

    #[test]
    fn connect_now_forgets_the_pause_after_failures() {
        let rt = runtime();
        let a = Pc::start(&rt, "00000000000000d1", "Epsilon");
        a.net.shared.connection_ended("00000000000000d2", Duration::ZERO);
        assert!(!a.net.shared.may_dial("00000000000000d2"));
        a.net.retry_now();
        assert!(a.net.shared.may_dial("00000000000000d2"));
    }

    #[test]
    fn requests_can_be_turned_off() {
        crate::desktop::log_buffer::capture();
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        b.state.lock().unwrap().refuse_requests = true;
        a.state.lock().unwrap().pair_pc(paired(b.id.clone(), "Beta", b.net.shared.fingerprint.clone(), Some(b.net.local_addr().to_string())));
        a.net.shared.wake_dialer.notify_one();
        std::thread::sleep(Duration::from_secs(2));
        assert!(!b.events.try_iter().any(|e| matches!(e, PcEvent::Ask(AskEvent::Asked { .. }))));
        assert!(!crate::desktop::log_buffer::lines_with("asks to sync: refused for now (requests are turned off)").is_empty());
    }

    #[test]
    fn of_two_connections_to_a_pc_the_one_dialed_by_the_lower_id_is_kept() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let shared = &a.net.shared;
        let (b, fp) = ("000000000000000b", "ff".repeat(32));
        let at = Origin::Dialed("127.0.0.1:1".parse().unwrap());
        // only a paired PC with that key
        assert!(register(shared, b, "Beta", &fp, true, false, at).is_none());
        a.state.lock().unwrap().pair_pc(paired(b, "Beta", fp.clone(), None));
        assert!(register(shared, b, "Beta", &"ee".repeat(32), true, false, at).is_none());
        let (_, mut first) = register(shared, b, "Beta", &fp, false, false, at).unwrap();
        let (_, mut preferred) = register(shared, b, "Beta", &fp, true, false, at).unwrap();
        assert!(matches!(first.try_recv(), Ok(Out::Close)));
        // one dialed by the higher id doesn't replace it
        assert!(register(shared, b, "Beta", &fp, false, false, at).is_none());
        assert!(preferred.try_recv().is_err());
        // a new one dialed by the lower id (a reconnection) does
        let (_, mut newer) = register(shared, b, "Beta", &fp, true, false, at).unwrap();
        assert!(matches!(preferred.try_recv(), Ok(Out::Close)));
        // one dialed over a better address does, whoever dialed it
        let (_, _best) = register(shared, b, "Beta", &fp, false, true, at).unwrap();
        assert!(matches!(newer.try_recv(), Ok(Out::Close)));
    }

    /// Needs a network with multicast (run by hand: `cargo test mdns -- --ignored`)
    #[test]
    #[ignore]
    fn two_pcs_find_each_other_with_mdns() {
        let rt = runtime();
        let ip = {
            let s = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
            s.connect("192.0.2.1:9").unwrap();
            s.local_addr().unwrap().ip()
        };
        let start = |id: &str, name: &str| {
            let cert = str0m::crypto::from_feature_flags().dtls_provider.generate_certificate().unwrap();
            let state = Arc::new(Mutex::new(state(id, name)));
            let (tx, events) = std_mpsc::channel();
            let tx = Mutex::new(tx);
            let config = PcNetConfig { names: NAMES, certificate: cert.certificate, private_key: cert.private_key, state: Arc::clone(&state), save: Arc::new(|_| Ok(())), discovery: true, answers_asks: Arc::new(AtomicBool::new(true)), addresses: crate::sync::net::local_addresses };
            let net = PcNet::start(rt.handle(), ip, config, Arc::new(move |e| { let _ = tx.lock().unwrap().send(e); })).unwrap();
            net.set_pairing_allowed(true);
            Pc { net, events, state, id: id.into() }
        };
        let a = start("00000000000000a1", "Alpha");
        let b = start("00000000000000b1", "Beta");
        let found = a.wait(|e| match e { PcEvent::Found(list) if list.iter().any(|f| f.id == b.id) => Some(list), _ => None });
        assert_eq!(found.iter().find(|f| f.id == b.id).unwrap().name, "Beta");
        assert!(found.iter().all(|f| f.id != a.id));
        b.wait(|e| matches!(e, PcEvent::Found(list) if list.iter().any(|f| f.id == a.id)).then_some(()));
        // and pairing by what was found works
        a.net.pair(&b.id).unwrap();
        assert_eq!(a.code(), b.code());
    }

    #[test]
    fn a_reveal_that_doesnt_match_the_commitment_ends_the_pairing() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        // a fake "B" that changes its number after seeing A's (as a machine in the middle would need)
        let fake = Pc::start(&rt, "000000000000000b", "Beta");
        let acceptor = fake.net.shared.acceptor.clone();
        let listener = rt.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let address = listener.local_addr().unwrap();
        rt.spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut tls = acceptor.accept(tcp).await.unwrap();
            read_json(&mut tls).await.unwrap();
            write_json(&mut tls, json!({ "t": "pair-ok", "id": "000000000000000b", "name": "Beta", "commit": sha256_hex(&"11".repeat(32)) })).await.unwrap();
            read_json(&mut tls).await.unwrap();
            write_json(&mut tls, json!({ "t": "reveal", "nonce": "22".repeat(32) })).await.unwrap();
            sleep(Duration::from_secs(5)).await;
        });
        a.net.add_found("000000000000000b", "Beta", address);
        a.net.pair("000000000000000b").unwrap();
        let reason = a.wait(|e| match e {
            PcEvent::Pairing(PairingEvent::Failed { reason }) => Some(reason),
            PcEvent::Pairing(PairingEvent::Code { .. }) => panic!("a code was shown"),
            _ => None,
        });
        assert_eq!(reason, "Beta answered strangely.");
    }

    #[test]
    fn every_attempt_that_learns_the_code_shows_it_and_attempts_are_limited() {
        let rt = runtime();
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let (address, shared) = (b.net.local_addr(), Arc::clone(&a.net.shared));
        // a dialer that learns B's number (and so the code) and hangs up
        let attempt = |shared: Arc<Shared>| async move {
            let (mut tls, _) = connect(&shared, address).await.unwrap();
            write_json(&mut tls, json!({ "t": "pair", "id": "000000000000000a", "name": "Alpha" })).await.unwrap();
            let reply = read_json(&mut tls).await.unwrap();
            if text(&reply, "t") != "pair-ok" {
                return text(&reply, "reason");
            }
            write_json(&mut tls, json!({ "t": "nonce", "nonce": "33".repeat(32) })).await.unwrap();
            let reveal = read_json(&mut tls).await.unwrap();
            assert_eq!(text(&reveal, "t"), "reveal");
            "revealed".into()
        };
        assert_eq!(rt.block_on(attempt(Arc::clone(&shared))), "revealed");
        // B showed that code
        b.code();
        // trying again right away is refused
        assert_eq!(rt.block_on(attempt(Arc::clone(&shared))), "busy");
        // and nobody can start pairing while B's Settings dialog is closed
        b.net.set_pairing_allowed(false);
        std::thread::sleep(PAIRING_INTERVAL);
        assert_eq!(rt.block_on(attempt(shared)), "closed");
    }

    #[test]
    fn confirming_another_code_does_nothing() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        a.net.pair(&b.id).unwrap();
        let code = a.code();
        b.code();
        a.net.confirm_pairing("000 000");
        b.net.confirm_pairing("000 000");
        std::thread::sleep(Duration::from_millis(300));
        assert!(a.state.lock().unwrap().pcs.is_empty() && b.state.lock().unwrap().pcs.is_empty());
        a.net.confirm_pairing(&code);
        b.net.confirm_pairing(&code);
        a.wait(|e| matches!(e, PcEvent::Pairing(PairingEvent::Done { .. })).then_some(()));
    }

    #[test]
    fn one_address_cant_take_all_unauthenticated_slots() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let ip = |n: u8| IpAddr::from([10, 0, 0, n]);
        let first = Pending::new(&a.net.shared, ip(1)).unwrap();
        let _second = Pending::new(&a.net.shared, ip(1)).unwrap();
        assert!(Pending::new(&a.net.shared, ip(1)).is_none());
        // others still get in, up to the limit in all
        let _others: Vec<Pending> = (2..MAX_PENDING as u8).map(|n| Pending::new(&a.net.shared, ip(n)).unwrap()).collect();
        assert!(Pending::new(&a.net.shared, ip(100)).is_none());
        drop(first);
        assert!(Pending::new(&a.net.shared, ip(1)).is_some());
    }

    #[test]
    fn once_stopped_nothing_listens_connects_or_registers() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        a.net.pair(&b.id).unwrap();
        let code = a.code();
        b.code();
        a.net.confirm_pairing(&code);
        b.net.confirm_pairing(&code);
        let (conn_a, _) = a.connected();
        b.connected();
        b.net.stop();
        // the connection ends on both sides, and B's port is closed
        a.wait(|e| matches!(e, PcEvent::Closed { conn } if conn == conn_a).then_some(()));
        std::thread::sleep(Duration::from_millis(200));
        assert!(std::net::TcpStream::connect_timeout(&b.net.local_addr(), Duration::from_secs(1)).is_err());
        assert!(register(&b.net.shared, &a.id, "Alpha", &a.net.shared.fingerprint, true, false, Origin::Accepted("127.0.0.1:1".parse().unwrap())).is_none());
        // A keeps trying (and failing) to reach B; B never reports a connection again
        a.net.shared.wake_dialer.notify_one();
        std::thread::sleep(Duration::from_millis(500));
        assert!(b.events.try_iter().all(|e| !matches!(e, PcEvent::Connected { .. })));
    }

    #[test]
    fn a_pairing_under_an_already_paired_id_with_another_key_is_refused() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let b = Pc::start(&rt, "000000000000000b", "Beta");
        // B knows "A" by another key
        b.state.lock().unwrap().pair_pc(paired(a.id.clone(), "Alpha", "00".repeat(32), None));
        a.net.add_found(&b.id, "Beta", b.net.local_addr());
        a.net.pair(&b.id).unwrap();
        let reason = a.wait(|e| match e { PcEvent::Pairing(PairingEvent::Failed { reason }) => Some(reason), PcEvent::Pairing(PairingEvent::Code { .. }) => panic!("a code was shown"), _ => None });
        assert!(reason.contains("Remove it there first"), "{reason}");
    }

    #[test]
    fn short_lived_connections_make_the_next_dial_wait_longer() {
        let rt = runtime();
        let a = Pc::start(&rt, "000000000000000a", "Alpha");
        let shared = &a.net.shared;
        assert!(shared.may_dial("000000000000000b"));
        shared.connection_ended("000000000000000b", Duration::from_secs(1));
        assert!(!shared.may_dial("000000000000000b"));
        let wait = |s: &Shared| s.backoff.lock().unwrap()["000000000000000b"].0.saturating_duration_since(Instant::now());
        let first = wait(shared);
        shared.connection_ended("000000000000000b", Duration::from_secs(1));
        assert!(wait(shared) > first + Duration::from_secs(3));
        for _ in 0..20 {
            shared.connection_ended("000000000000000b", Duration::ZERO);
        }
        assert!(wait(shared) <= MAX_BACKOFF);
        // a connection that lasted resets it
        shared.connection_ended("000000000000000b", SHORT_CONNECTION);
        assert!(shared.may_dial("000000000000000b"));
    }
}
