//! Network addresses for syncing: which kinds are used (the home network and Tailscale, nothing
//! else), this PC's own addresses, and the addresses remembered for a paired device.
//!
//! A device tells the others its own addresses on every connection, and the dialing side keeps up
//! to [`MAX_ADDRESSES`] of them per device (see [`Addresses`]). Who may connect is decided by keys,
//! not addresses: a paired device is accepted from any address; only requests from devices that
//! aren't paired yet (pairing, asking to sync) must come from the home network or Tailscale.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Addresses remembered per paired device
pub const MAX_ADDRESSES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AddressKind {
    /// Private, link-local and loopback addresses
    Home,
    /// 100.64.0.0/10 and fd7a:115c:a1e0::/48
    Tailscale,
}

impl AddressKind {
    /// Lower is dialed first
    pub fn default_priority(self) -> u8 {
        match self {
            AddressKind::Home => 10,
            AddressKind::Tailscale => 20,
        }
    }
}

/// The kind of an address, or None for one that isn't used (the internet)
pub fn kind(ip: IpAddr) -> Option<AddressKind> {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            if a == 100 && (b & 0xc0) == 64 {
                Some(AddressKind::Tailscale)
            } else if v4.is_private() || v4.is_link_local() || v4.is_loopback() {
                Some(AddressKind::Home)
            } else {
                None
            }
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            if s[..3] == [0xfd7a, 0x115c, 0xa1e0] {
                Some(AddressKind::Tailscale)
            } else if v6.is_loopback() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 {
                Some(AddressKind::Home)
            } else {
                None
            }
        }
    }
}

/// Whether a device that isn't paired may make a request from there (the home network or Tailscale)
pub fn is_nearby(ip: IpAddr) -> bool {
    kind(ip).is_some()
}

/// The address used to reach other machines (no packet is sent); None if there's no route
fn route_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified()).then_some(ip)
}

/// Interfaces of containers and virtual machines (their addresses mean nothing to other devices)
fn is_virtual(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["docker", "br-", "veth", "virbr", "vmnet", "vboxnet", "lxc", "lxd", "podman", "cni", "flannel", "vethernet", "zt"].iter().any(|p| name.starts_with(p))
}

/// This PC's addresses other devices can reach it at: its address on the home network (the one
/// its traffic leaves from) and its Tailscale addresses, home first. IPv4 only. Other private
/// interfaces (Docker, virtual machines) are left out: they'd only fill the other side's list.
/// With a Tailscale exit node, traffic leaves over Tailscale: the home address then comes from the
/// interfaces.
pub fn local_addresses() -> Vec<IpAddr> {
    let usable_home = |ip: IpAddr| ip.is_ipv4() && kind(ip) == Some(AddressKind::Home) && !ip.is_loopback() && !matches!(ip, IpAddr::V4(v4) if v4.is_link_local());
    let interfaces = if_addrs::get_if_addrs().unwrap_or_default();
    let mut ips = Vec::new();
    match route_ip() {
        Some(ip) if usable_home(ip) => ips.push(ip),
        _ => ips.extend(interfaces.iter().filter(|i| !is_virtual(&i.name) && usable_home(i.ip())).map(|i| i.ip())),
    }
    for interface in &interfaces {
        let ip = interface.ip();
        if ip.is_ipv4() && kind(ip) == Some(AddressKind::Tailscale) && !ips.contains(&ip) {
            ips.push(ip);
        }
    }
    ips
}

/// Binds a UDP socket on each address, all on one port: `port`, or the first of the next `tries - 1`
/// free on every address (port 0: one the system picks for the first address). None if there's no
/// such port.
pub fn bind_udp(ips: &[IpAddr], port: u16, tries: u16) -> Option<Vec<UdpSocket>> {
    let bind_all = |port: u16| -> Option<Vec<UdpSocket>> {
        let (first, rest) = ips.split_first()?;
        let first = UdpSocket::bind(SocketAddr::new(*first, port)).ok()?;
        let port = first.local_addr().ok()?.port();
        let mut sockets = vec![first];
        for ip in rest {
            sockets.push(UdpSocket::bind(SocketAddr::new(*ip, port)).ok()?);
        }
        Some(sockets)
    };
    if port == 0 {
        return (0..tries.max(5)).find_map(|_| bind_all(0));
    }
    (0..tries).find_map(|i| bind_all(port.wrapping_add(i)))
}

pub fn now_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// How a PC wants to be reached, set once in Keel's desktop app for all its apps (kept in each app's
/// keel-settings.json as `reach`, told on every connection; since 2026-12-15): its addresses (IPs:
/// each app adds its own port) in the order to try them, which ones devices keep (pinned), and
/// which ones they forget. A device applies one newer than the one it applied last (`at`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reach {
    /// When the user last changed it (ms since 1970)
    pub at: u64,
    #[serde(default)]
    pub addresses: Vec<ReachAddress>,
    #[serde(default)]
    pub removed: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReachAddress {
    pub ip: String,
    #[serde(default)]
    pub pinned: bool,
}

/// An unpinned address not seen for this long (seconds) before the device's freshest one is forgotten
pub const STALE_S: u64 = 30 * 86_400;

/// At most this many removed addresses are told (the newest)
const MAX_REMOVED: usize = 16;

impl Reach {
    /// The app's `reach` in its keel-settings.json (`dir`: its data folder)
    #[cfg(feature = "desktop")]
    pub fn read(dir: &std::path::Path) -> Option<Reach> {
        crate::desktop::settings::read(dir).ok().flatten()?.get("reach").and_then(Reach::from_value)
    }

    /// A told or stored `reach` (None: none, or not one: an older or damaged one is ignored)
    pub fn from_value(value: &serde_json::Value) -> Option<Reach> {
        let mut reach: Reach = serde_json::from_value(value.clone()).ok()?;
        reach.addresses.truncate(MAX_ADDRESSES);
        reach.removed.truncate(MAX_REMOVED);
        Some(reach)
    }
}

/// A user removed this address of a paired device (`ip`), at `at` (Unix seconds): devices forget
/// it unless the device was seen with it later (since 2026-12-16)
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Gone {
    pub ip: String,
    pub at: u64,
}

/// Removed addresses kept per device (the newest)
pub const MAX_GONE: usize = 16;
/// Devices told about in one `known`
pub const MAX_KNOWN_DEVICES: usize = 32;
/// A told time (Unix seconds) further ahead than this is a wrong clock: not taken
pub const FUTURE_S: u64 = 86_400;

/// What a device knows about one of its paired PCs, told to every device it connects to (`known`,
/// since 2026-12-16), so all of the user's devices share where each PC can be reached: its addresses
/// (IPs: each device adds the port it knows), when it was last known to have each (`seen`, Unix
/// seconds), the ones a user removed (`gone`), and the order and pins last set for it (`reach`, by
/// its Keel or a user anywhere; the newest `at` wins). Merging is order-free: the latest `seen` and
/// `gone` per address win, an address is there while `seen > gone`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownEntry {
    pub id: String,
    #[serde(default)]
    pub ips: Vec<KnownIp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reach: Option<Reach>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownIp {
    pub ip: String,
    /// 0: only removed (`gone`)
    #[serde(default)]
    pub seen: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gone: Option<u64>,
}

/// A told `known` (anything not valid is left out)
pub fn read_known(value: &serde_json::Value) -> Vec<KnownEntry> {
    let Some(list) = value.as_array() else { return Vec::new() };
    let mut out: Vec<KnownEntry> = Vec::new();
    for item in list {
        if out.len() >= MAX_KNOWN_DEVICES {
            break;
        }
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        if id.is_empty() || id.len() > 64 || out.iter().any(|e| e.id == id) {
            continue;
        }
        let mut ips: Vec<KnownIp> = Vec::new();
        for ip in item.get("ips").and_then(|v| v.as_array()).map(Vec::as_slice).unwrap_or_default() {
            let Some(text) = ip.get("ip").and_then(|v| v.as_str()) else { continue };
            let Some(parsed) = text.trim().parse::<IpAddr>().ok().filter(|ip| kind(*ip).is_some()) else { continue };
            let seen = ip.get("seen").and_then(|v| v.as_u64()).unwrap_or(0);
            let gone = ip.get("gone").and_then(|v| v.as_u64());
            if (seen > 0 || gone.is_some()) && !ips.iter().any(|k| k.ip == parsed.to_string()) {
                ips.push(KnownIp { ip: parsed.to_string(), seen, gone });
            }
        }
        // (at most MAX_ADDRESSES there and MAX_GONE removed)
        let (mut present, mut removed): (Vec<KnownIp>, Vec<KnownIp>) = ips.into_iter().partition(|k| k.gone.is_none_or(|g| k.seen > g));
        present.truncate(MAX_ADDRESSES);
        removed.truncate(MAX_GONE);
        present.extend(removed);
        let reach = item.get("reach").and_then(Reach::from_value);
        out.push(KnownEntry { id: id.to_string(), ips: present, reach });
    }
    out
}

/// An address remembered for a paired device
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownAddress {
    /// "ip:port"
    pub address: String,
    /// The user's priority (lower is dialed first); None: the kind's default
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    /// Kept when the list is full (only the user removes it)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    /// When a connection over it last worked (Unix seconds, 0: never)
    #[serde(default)]
    pub last_used: u64,
    /// When the device last said it has it, or it was used (Unix seconds)
    #[serde(default)]
    pub last_seen: u64,
}

impl KnownAddress {
    pub fn socket_addr(&self) -> Option<SocketAddr> {
        self.address.parse().ok()
    }

    pub fn kind(&self) -> Option<AddressKind> {
        self.socket_addr().and_then(|a| kind(a.ip()))
    }

    /// The user's priority, or the kind's default (None: not dialed)
    pub fn effective_priority(&self) -> Option<u8> {
        self.kind().map(|k| self.priority.unwrap_or(k.default_priority()))
    }

    /// For replacing the least recently used one
    fn freshness(&self) -> u64 {
        self.last_used.max(self.last_seen)
    }
}

/// What learning an address did
#[derive(Debug, PartialEq, Eq)]
pub enum Learned {
    /// Not a home or Tailscale address (or not one at all)
    Ignored,
    Known,
    Added,
    /// Added in place of this one, the least recently used unpinned one
    Replaced(String),
    /// All addresses are pinned: not kept (the user removes one to keep it)
    Full,
}

/// The addresses of one paired device, at most [`MAX_ADDRESSES`]
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Addresses(pub Vec<KnownAddress>);

impl Addresses {
    fn find(&mut self, address: &str) -> Option<&mut KnownAddress> {
        self.0.iter_mut().find(|a| a.address == address)
    }

    /// The device has this address (it said so, or it connected from there)
    pub fn learn(&mut self, address: SocketAddr, now: u64) -> Learned {
        if kind(address.ip()).is_none() || address.port() == 0 {
            return Learned::Ignored;
        }
        let text = address.to_string();
        // (as keel/sync's `learn`: the stale ones go after each step; the one learned is kept)
        if let Some(known) = self.find(&text) {
            known.last_seen = known.last_seen.max(now);
            self.expire(now, Some(address));
            return Learned::Known;
        }
        let entry = KnownAddress { address: text, priority: self.after_order(), pinned: false, last_used: 0, last_seen: now };
        if self.0.len() < MAX_ADDRESSES {
            self.0.push(entry);
            self.expire(now, Some(address));
            return Learned::Added;
        }
        let Some(oldest) = self.0.iter().enumerate().filter(|(_, a)| !a.pinned).min_by_key(|(_, a)| a.freshness()).map(|(i, _)| i) else {
            return Learned::Full;
        };
        let old = std::mem::replace(&mut self.0[oldest], entry);
        self.expire(now, Some(address));
        Learned::Replaced(old.address)
    }

    /// How the device wants to be reached (`Reach`), on `port` (this app's): its listed addresses
    /// first, in its order, kept as it says; the others after them; the removed ones forgotten.
    /// `keep`: the address the device is connected over (never forgotten: it works). Returns whether
    /// anything changed.
    pub fn apply_reach(&mut self, reach: &Reach, port: u16, now: u64, keep: Option<SocketAddr>) -> bool {
        let before = self.clone();
        let ip_of = |text: &str| text.trim().parse::<IpAddr>().ok();
        for removed in reach.removed.iter().filter_map(|r| ip_of(r)) {
            self.0.retain(|a| a.socket_addr().is_none_or(|s| s.ip() != removed || Some(s) == keep));
        }
        let mut listed = Vec::new();
        for (place, wanted) in reach.addresses.iter().enumerate() {
            let Some(ip) = ip_of(&wanted.ip).filter(|ip| kind(*ip).is_some()) else { continue };
            let address = SocketAddr::new(ip, port);
            if self.find(&address.to_string()).is_none() && !matches!(self.learn(address, now), Learned::Added | Learned::Replaced(_)) {
                continue;
            }
            if let Some(known) = self.find(&address.to_string()) {
                known.priority = Some(u8::try_from((place + 1) * 10).unwrap_or(u8::MAX));
                known.pinned = wanted.pinned;
                listed.push(known.address.clone());
            }
        }
        let after = u8::try_from((reach.addresses.len() + 1) * 10).unwrap_or(u8::MAX);
        for known in self.0.iter_mut().filter(|k| !listed.contains(&k.address)) {
            if known.priority.is_none_or(|p| p < after) {
                known.priority = Some(after);
            }
        }
        *self != before
    }

    /// Another device knows the device had this address at `seen` (Unix seconds; told in
    /// `known`): a known one's `last_seen` rises to it; a new one is kept if there's room or it's
    /// fresher than the least recently used unpinned one (it waits for no room). Whether anything
    /// changed.
    pub fn offer(&mut self, address: SocketAddr, seen: u64, now: u64) -> bool {
        if kind(address.ip()).is_none() || address.port() == 0 {
            return false;
        }
        // (known by its IP, also on another port: that one is raised)
        let same_ip: Vec<&mut KnownAddress> = self.0.iter_mut().filter(|a| a.socket_addr().is_some_and(|s| s.ip() == address.ip())).collect();
        if !same_ip.is_empty() {
            let mut changed = false;
            for known in same_ip {
                if known.last_seen < seen {
                    known.last_seen = seen;
                    changed = true;
                }
            }
            return changed;
        }
        // (already stale: it would only take a place and go again; one without a time, a user's own
        // in someone's order, is never stale)
        if seen > 0 && seen.saturating_add(STALE_S) < self.newest(now) {
            return false;
        }
        let entry = KnownAddress { address: address.to_string(), priority: self.after_order(), pinned: false, last_used: 0, last_seen: seen };
        if self.0.len() < MAX_ADDRESSES {
            self.0.push(entry);
            return true;
        }
        match self.0.iter().enumerate().filter(|(_, a)| !a.pinned).min_by_key(|(_, a)| a.freshness()) {
            Some((oldest, a)) if a.freshness() < seen => {
                self.0[oldest] = entry;
                true
            }
            _ => false,
        }
    }

    /// Forgets the unpinned addresses not seen for [`STALE_S`] before the freshest one (the
    /// device used another address since: a device away for a while keeps them all; an address
    /// without any time, the user's own once unpinned, stays; `keep`, the address a connection runs
    /// over, too); whether any went. A time further ahead than [`FUTURE_S`] (a wrong clock) doesn't
    /// count as the freshest. keel/sync's `expire` does the same.
    pub fn expire(&mut self, now: u64, keep: Option<SocketAddr>) -> bool {
        let newest = self.newest(now);
        let before = self.0.len();
        self.0.retain(|a| a.pinned || a.freshness() == 0 || a.freshness().saturating_add(STALE_S) >= newest || (keep.is_some() && a.socket_addr() == keep));
        self.0.len() != before
    }

    /// The freshest time of any address (times beyond a day ahead of `now` left out)
    fn newest(&self, now: u64) -> u64 {
        self.0.iter().map(KnownAddress::freshness).filter(|f| *f <= now.saturating_add(FUTURE_S)).max().unwrap_or(0)
    }

    /// The port the device is reached on: of the most recently used address (the first of those
    /// used last); None while none is known
    pub fn known_port(&self) -> Option<u16> {
        self.0
            .iter()
            .filter_map(|a| Some((a.last_used, a.socket_addr()?.port())))
            .fold(None, |best: Option<(u64, u16)>, (used, port)| if best.is_none_or(|(b, _)| used > b) { Some((used, port)) } else { best })
            .map(|(_, port)| port)
    }

    /// The order and pins as a `Reach` (dialing order, the kind's default for ones without one)
    pub fn as_reach(&self, at: u64) -> Reach {
        // (as keel/sync's `tellKnown`: by priority, then the most recently used; each IP once)
        let mut list: Vec<(u8, &KnownAddress)> = self.0.iter().filter_map(|a| Some((a.effective_priority()?, a))).collect();
        list.sort_by_key(|(p, a)| (*p, std::cmp::Reverse(a.last_used)));
        let mut addresses: Vec<ReachAddress> = Vec::new();
        for (_, a) in list {
            let Some(s) = a.socket_addr() else { continue };
            if !addresses.iter().any(|r| r.ip == s.ip().to_string()) {
                addresses.push(ReachAddress { ip: s.ip().to_string(), pinned: a.pinned });
            }
        }
        addresses.truncate(MAX_ADDRESSES);
        Reach { at, addresses, removed: Vec::new() }
    }

    /// A connection over this address worked
    pub fn used(&mut self, address: SocketAddr, now: u64) -> Learned {
        let learned = self.learn(address, now);
        if let Some(known) = self.find(&address.to_string()) {
            known.last_used = now;
        }
        learned
    }

    pub fn remove(&mut self, address: &str) -> bool {
        let before = self.0.len();
        self.0.retain(|a| a.address != address);
        self.0.len() != before
    }

    /// The user's priority (None: the default) and pin; false if there's no such address
    pub fn set(&mut self, address: &str, priority: Option<u8>, pinned: bool) -> bool {
        match self.find(address) {
            Some(known) => {
                known.priority = priority;
                known.pinned = pinned;
                true
            }
            None => false,
        }
    }

    /// Where a new address goes once the user ordered them: after the last (None: no order, the
    /// kind's default)
    fn after_order(&self) -> Option<u8> {
        self.0.iter().filter_map(|a| a.priority).max().map(|p| p.saturating_add(10))
    }

    /// The user's address `ip` (IPv4; a new one, or in place of `replacing`, keeping its priority):
    /// on the port of the one it replaces, else of the most recently used one (the first of those
    /// used last). It's pinned (the user's own), and not counted as told by the device
    /// (`last_seen` 0). Returns the "ip:port" it's known by.
    pub fn put(&mut self, ip: &str, replacing: Option<&str>, _now: u64) -> Result<String, String> {
        let ip: std::net::Ipv4Addr = ip.trim().parse().map_err(|_| "That isn't an IP address.".to_string())?;
        let ip = std::net::IpAddr::V4(ip);
        if kind(ip).is_none() || ip.is_loopback() {
            return Err("Only addresses on your own networks can be used.".into());
        }
        let old = replacing.and_then(|r| self.0.iter().position(|a| a.address == r));
        if replacing.is_some() && old.is_none() {
            return Err("That address isn't known any more.".into());
        }
        let port = match old {
            Some(i) => self.0[i].socket_addr().map(|a| a.port()),
            None => self.known_port(),
        }
        .ok_or("Its port isn't known yet: let it connect once first.")?;
        let address = SocketAddr::new(ip, port).to_string();
        if self.0.iter().enumerate().any(|(i, a)| a.address == address && Some(i) != old) {
            return Err("That address is in the list already.".into());
        }
        match old {
            Some(i) => {
                let known = &mut self.0[i];
                known.address = address.clone();
                known.pinned = true;
                known.last_used = 0;
                known.last_seen = 0;
            }
            None => {
                if self.0.len() >= MAX_ADDRESSES {
                    let Some(oldest) = self.0.iter().enumerate().filter(|(_, a)| !a.pinned).min_by_key(|(_, a)| a.freshness()).map(|(i, _)| i) else {
                        return Err(format!("All {MAX_ADDRESSES} addresses are kept: remove one first."));
                    };
                    self.0.remove(oldest);
                }
                let priority = self.after_order();
                self.0.push(KnownAddress { address: address.clone(), priority, pinned: true, last_used: 0, last_seen: 0 });
            }
        }
        Ok(address)
    }

    /// The user's order: the addresses are dialed one after the other in this order (each gets a
    /// priority by its place; ones not named keep theirs)
    pub fn order(&mut self, addresses: &[String]) {
        for (place, address) in addresses.iter().enumerate() {
            if let Some(known) = self.find(address) {
                known.priority = Some(u8::try_from((place + 1) * 10).unwrap_or(u8::MAX));
            }
        }
    }

    /// The priority this address is dialed with (an unknown one: its kind's default)
    pub fn priority_of(&self, address: SocketAddr) -> Option<u8> {
        let text = address.to_string();
        match self.0.iter().find(|a| a.address == text) {
            Some(known) => known.effective_priority(),
            None => kind(address.ip()).map(|k| self.after_order().unwrap_or(k.default_priority())),
        }
    }

    /// The addresses to dial (these and `extra`, e.g. found on the network), grouped by priority,
    /// the best group first; within a group the most recently used first.
    pub fn groups(&self, extra: &[SocketAddr]) -> Vec<(u8, Vec<SocketAddr>)> {
        let mut all: Vec<(u8, u64, SocketAddr)> = self.0.iter().filter_map(|a| Some((a.effective_priority()?, a.last_used, a.socket_addr()?))).collect();
        for address in extra {
            if !all.iter().any(|(_, _, a)| a == address)
                && let Some(priority) = self.priority_of(*address)
            {
                all.push((priority, 0, *address));
            }
        }
        all.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
        let mut groups: Vec<(u8, Vec<SocketAddr>)> = Vec::new();
        for (priority, _, address) in all {
            match groups.last_mut() {
                Some((p, list)) if *p == priority => list.push(address),
                _ => groups.push((priority, vec![address])),
            }
        }
        groups
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_user_adds_and_edits_addresses_by_ip_on_the_known_port_and_orders_them() {
        let mut list = Addresses::default();
        assert!(list.put("192.168.1.20", None, 1).is_err(), "no port known yet");
        list.used("192.168.1.10:47680".parse().unwrap(), 5);
        assert_eq!(list.put("100.101.1.2", None, 6), Ok("100.101.1.2:47680".into()));
        assert!(list.0[1].pinned, "the user's own is kept");
        assert!(list.put("8.8.8.8", None, 6).is_err(), "not on an own network");
        assert!(list.put("100.101.1.2", None, 6).is_err(), "twice");
        list.set("192.168.1.10:47680", Some(30), true);
        assert_eq!(list.put("192.168.1.11", Some("192.168.1.10:47680"), 7), Ok("192.168.1.11:47680".into()));
        assert_eq!((list.0[0].priority, list.0[0].pinned, list.0[0].last_used, list.0[0].last_seen), (Some(30), true, 0, 0), "keeps its priority, the user's own");
        list.order(&["100.101.1.2:47680".into(), "192.168.1.11:47680".into()]);
        assert_eq!(list.groups(&[]).iter().map(|(_, a)| a[0].to_string()).collect::<Vec<_>>(), ["100.101.1.2:47680", "192.168.1.11:47680"]);
        // (once ordered, new ones go last, also ones found on the network)
        list.learn("192.168.1.12:47680".parse().unwrap(), 8);
        assert_eq!(list.0.last().unwrap().priority, Some(30));
        assert_eq!(list.priority_of("10.0.0.9:47680".parse().unwrap()), Some(40));
        assert!(list.put("127.0.0.1", None, 9).is_err(), "loopback");
        assert!(list.put("fd7a:115c:a1e0::1", None, 9).is_err(), "IPv4 only");
    }

    use super::*;

    fn addr(text: &str) -> SocketAddr {
        text.parse().unwrap()
    }

    #[test]
    fn kinds() {
        for ip in ["192.168.1.2", "10.0.0.1", "172.16.5.4", "169.254.1.1", "127.0.0.1", "::1", "fd00::1", "fe80::1"] {
            assert_eq!(kind(ip.parse().unwrap()), Some(AddressKind::Home), "{ip}");
        }
        for ip in ["100.64.0.1", "100.100.100.100", "100.127.255.255", "fd7a:115c:a1e0::1"] {
            assert_eq!(kind(ip.parse().unwrap()), Some(AddressKind::Tailscale), "{ip}");
        }
        for ip in ["8.8.8.8", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2001:db8::1"] {
            assert_eq!(kind(ip.parse().unwrap()), None, "{ip}");
        }
    }

    /// (Linux and Windows route all of 127.0.0.0/8 to the machine itself, macOS only 127.0.0.1)
    #[test]
    #[cfg(not(target_os = "macos"))]
    fn binds_one_port_on_every_address() {
        let any = bind_udp(&["127.0.0.1".parse().unwrap(), "127.0.0.3".parse().unwrap()], 0, 1).unwrap();
        assert_eq!(any[0].local_addr().unwrap().port(), any[1].local_addr().unwrap().port());
        let ips: Vec<IpAddr> = vec!["127.0.0.1".parse().unwrap(), "127.0.0.2".parse().unwrap()];
        let Some(first) = bind_udp(&ips[..1], 0, 1) else { panic!("no port") };
        let port = first[0].local_addr().unwrap().port();
        // (taken on one of them: the next port free on both)
        if let Some(sockets) = bind_udp(&ips, port, 10) {
            let ports: Vec<u16> = sockets.iter().map(|s| s.local_addr().unwrap().port()).collect();
            assert!(ports.iter().all(|p| *p == ports[0] && *p != port), "{ports:?}");
        }
    }

    #[test]
    fn this_pcs_addresses_are_home_or_tailscale() {
        for ip in local_addresses() {
            assert!(kind(ip).is_some() && !ip.is_loopback(), "{ip}");
        }
    }

    #[test]
    fn forgets_unpinned_addresses_not_seen_for_a_month_before_the_freshest_one() {
        let day = 86_400;
        let mut list = Addresses::default();
        list.learn(addr("192.168.1.2:47680"), 100);
        list.learn(addr("192.168.1.3:47680"), 100);
        list.set("192.168.1.3:47680", None, true);
        list.put("192.168.1.4", None, 100).unwrap();
        list.set("192.168.1.4:47680", None, false);
        // (the device away for longer than a month: nothing goes)
        assert!(!list.expire(200, None));
        list.learn(addr("100.64.0.1:47680"), 100 + 30 * day);
        assert_eq!(list.0.len(), 4, "exactly a month");
        // (learning expires too)
        list.learn(addr("100.64.0.1:47680"), 101 + 30 * day);
        assert!(!list.expire(101 + 30 * day, None));
        let left: Vec<&str> = list.0.iter().map(|a| a.address.as_str()).collect();
        assert_eq!(left, ["192.168.1.3:47680", "192.168.1.4:47680", "100.64.0.1:47680"], "kept, without a time, fresh");
    }

    #[test]
    fn learns_up_to_eight_then_replaces_the_least_recently_used_unpinned_one() {
        let mut list = Addresses::default();
        assert_eq!(list.learn(addr("8.8.8.8:1"), 1), Learned::Ignored);
        assert_eq!(list.learn(addr("192.168.1.2:0"), 1), Learned::Ignored);
        for i in 0..8 {
            assert_eq!(list.learn(addr(&format!("192.168.1.{i}:47680")), 10 + i), Learned::Added);
        }
        assert_eq!(list.learn(addr("192.168.1.3:47680"), 30), Learned::Known);
        // .0 is the stalest, but used recently; .1 is next
        list.used(addr("192.168.1.0:47680"), 40);
        assert_eq!(list.learn(addr("100.64.0.1:47680"), 50), Learned::Replaced("192.168.1.1:47680".into()));
        assert_eq!(list.0.len(), 8);
        // pinned ones stay
        for a in list.0.clone() {
            assert!(list.set(&a.address, None, true));
        }
        assert_eq!(list.learn(addr("100.64.0.2:47680"), 60), Learned::Full);
        assert!(list.remove("192.168.1.2:47680"));
        assert_eq!(list.learn(addr("100.64.0.2:47680"), 60), Learned::Added);
        assert!(!list.set("10.0.0.9:1", Some(1), false));
    }

    #[test]
    fn dials_by_priority_groups() {
        let mut list = Addresses::default();
        list.learn(addr("100.64.0.1:47680"), 1);
        list.learn(addr("192.168.1.2:47680"), 1);
        list.used(addr("192.168.1.3:47680"), 5);
        let groups = list.groups(&[addr("192.168.1.2:47680"), addr("10.0.0.5:47680")]);
        assert_eq!(groups, vec![(10, vec![addr("192.168.1.3:47680"), addr("192.168.1.2:47680"), addr("10.0.0.5:47680")]), (20, vec![addr("100.64.0.1:47680")])]);
        // the user prefers Tailscale
        list.set("100.64.0.1:47680", Some(5), false);
        assert_eq!(list.groups(&[])[0], (5, vec![addr("100.64.0.1:47680")]));
        assert_eq!(list.priority_of(addr("100.64.0.1:47680")), Some(5));
        // (an unknown one, once the user set an order: after it)
        assert_eq!(list.priority_of(addr("10.1.1.1:1")), Some(15));
    }

    #[test]
    fn applies_how_the_device_wants_to_be_reached() {
        let mut list = Addresses::default();
        for (ip, used) in [("192.168.1.10", 5), ("192.168.178.20", 9), ("100.64.0.9", 0)] {
            list.learn(format!("{ip}:47680").parse().unwrap(), 1);
            if used > 0 {
                list.used(format!("{ip}:47680").parse().unwrap(), used);
            }
        }
        let reach = Reach {
            at: 1000,
            addresses: vec![ReachAddress { ip: "100.64.0.9".into(), pinned: true }, ReachAddress { ip: "192.168.1.10".into(), pinned: false }, ReachAddress { ip: "100.70.1.2".into(), pinned: true }, ReachAddress { ip: "8.8.8.8".into(), pinned: true }],
            removed: vec!["192.168.178.20".into()],
        };
        assert!(list.apply_reach(&reach, 47680, 50, None));
        let shown: Vec<(String, Option<u8>, bool)> = list.0.iter().map(|a| (a.address.clone(), a.effective_priority(), a.pinned)).collect();
        // the removed one is gone; the listed ones in its order, on this app's port (a new one added,
        // the internet one ignored), pinned as said
        assert_eq!(shown, vec![("192.168.1.10:47680".to_string(), Some(20), false), ("100.64.0.9:47680".to_string(), Some(10), true), ("100.70.1.2:47680".to_string(), Some(30), true)]);
        // the same again: nothing changes
        assert!(!list.apply_reach(&reach, 47680, 60, None));
        // one the device told later, not listed: tried after the listed ones
        list.learn("192.168.1.11:47680".parse().unwrap(), 70);
        assert!(list.apply_reach(&reach, 47680, 80, None));
        assert_eq!(list.0.iter().find(|a| a.address == "192.168.1.11:47680").and_then(KnownAddress::effective_priority), Some(50));
        // the address it's connected over is never forgotten, removed or not
        let mut connected = Addresses::default();
        connected.used("192.168.178.20:47680".parse().unwrap(), 1);
        connected.apply_reach(&reach, 47680, 2, Some("192.168.178.20:47680".parse().unwrap()));
        assert!(connected.0.iter().any(|a| a.address == "192.168.178.20:47680"));
        // stored and told as Keel writes it; anything else isn't one
        assert_eq!(Reach::from_value(&serde_json::json!({ "at": 5, "addresses": [{ "ip": "100.64.0.9" }] })).map(|r| r.addresses[0].pinned), Some(false));
        assert_eq!(Reach::from_value(&serde_json::json!(null)), None);
        assert_eq!(Reach::from_value(&serde_json::json!({ "addresses": [] })), None);
    }

    #[test]
    fn stored_form() {
        let mut list = Addresses::default();
        list.used(addr("192.168.1.2:47680"), 7);
        assert_eq!(serde_json::to_value(&list).unwrap(), serde_json::json!([{ "address": "192.168.1.2:47680", "lastUsed": 7, "lastSeen": 7 }]));
        let back: Addresses = serde_json::from_value(serde_json::json!([{ "address": "100.64.0.1:1", "priority": 3, "pinned": true }])).unwrap();
        assert_eq!(back.0[0], KnownAddress { address: "100.64.0.1:1".into(), priority: Some(3), pinned: true, last_used: 0, last_seen: 0 });
    }
}
