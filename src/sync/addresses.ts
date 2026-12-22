/**
 * The addresses a phone keeps for a paired PC, with the same rules as the PCs' own list (the
 * crate's `sync/net.rs`): only home network and Tailscale addresses, at most `MAX_ADDRESSES`; a new
 * one replaces the least recently used unpinned one; the user may set a priority (lower is tried
 * first) and pin one. Each PC tells its addresses when a phone connects, so a phone paired at
 * home knows the PC's Tailscale address before it leaves.
 */

export const MAX_ADDRESSES = 8;

export type AddressKind = 'home' | 'tailscale';

/** An address kept for a paired PC (the same fields as in the PCs' sync.json) */
export interface KnownAddress {
	/** "ip:port" */
	readonly address: string;
	/** The user's priority (lower is tried first); missing: the kind's default */
	readonly priority?: number;
	/** Kept when the list is full (only the user removes it) */
	readonly pinned?: boolean;
	/** When a connection over it last worked (Unix seconds, 0: never) */
	readonly lastUsed: number;
	/** When the PC last said it has it, or it was used (Unix seconds) */
	readonly lastSeen: number;
}

const DEFAULT_PRIORITY: Record<AddressKind, number> = { home: 10, tailscale: 20 };

function ipv4Parts(ip: string): number[] | null {
	const parts = ip.split('.');
	// (no leading zeros: one address, one spelling, as the PCs write it)
	if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
	return parts.map(Number);
}

/** An IP as the user typed it, read: a phone's number keyboard may have only `,` for `.` */
export function typedIp(text: string): string {
	return text.trim().replaceAll(',', '.');
}

/** The kind of an IPv4 address, or null for one that isn't used (the internet, loopback) */
export function addressKind(ip: string): AddressKind | null {
	const parts = ipv4Parts(ip);
	if (!parts) return null;
	const [a, b] = parts as [number, number];
	if (a === 100 && (b & 0xc0) === 64) return 'tailscale';
	if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return 'home';
	return null;
}

/** "ip:port" split, or null if it isn't one (IPv4, port 1 to 65535) */
export function splitAddress(address: string): { ip: string; port: number } | null {
	const match = /^(\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/.exec(address);
	if (!match || !ipv4Parts(match[1]!)) return null;
	const port = Number(match[2]);
	return port >= 1 && port <= 65535 ? { ip: match[1]!, port } : null;
}

/** The priority an address is tried with (null: not tried) */
export function priorityOf(known: KnownAddress): number | null {
	const split = splitAddress(known.address);
	const kind = split && addressKind(split.ip);
	return kind ? (known.priority ?? DEFAULT_PRIORITY[kind]) : null;
}

/** An unpinned address not seen for this long (seconds) before the PC's freshest one is forgotten */
export const STALE_S = 30 * 86_400;

/** Times further ahead than this are a wrong clock: not taken */
const FUTURE_S = 86_400;

const freshness = (a: KnownAddress) => Math.max(a.lastUsed, a.lastSeen);

/** The freshest time of any address (times beyond a day ahead of `now` left out) */
function newest(list: readonly KnownAddress[], now: number): number {
	return Math.max(0, ...list.map(freshness).filter((f) => f <= now + FUTURE_S));
}

/**
 * The list without the unpinned addresses not seen for `STALE_S` before the freshest one (the PC
 * used another address since: a PC away for a while keeps them all; an address without any time, the
 * user's own once unpinned, stays; `keep`, the address a connection runs over, too). A time further
 * ahead than `FUTURE_S` (a wrong clock) doesn't count as the freshest. The crate's
 * `Addresses::expire` does the same.
 */
export function expire(list: readonly KnownAddress[], now: number, keep: string | null = null): KnownAddress[] {
	const top = newest(list, now);
	return list.filter((a) => a.pinned || freshness(a) === 0 || freshness(a) + STALE_S >= top || a.address === keep);
}

export type Learned = 'ignored' | 'known' | 'added' | 'replaced' | 'full';

/** Where a new address goes once the user ordered them: after the last (undefined: no order, the kind's default) */
function afterOrder(list: readonly KnownAddress[]): number | undefined {
	const set = list.flatMap((a) => (a.priority === undefined ? [] : [a.priority]));
	return set.length ? Math.min(255, Math.max(...set) + 10) : undefined;
}

/**
 * The list with `address` learned (the PC said it has it, or it was used: `used`). `full`: all
 * addresses are pinned and it wasn't kept.
 */
export function learn(list: readonly KnownAddress[], address: string, now: number, used = false): { list: KnownAddress[]; learned: Learned } {
	const split = splitAddress(address);
	if (!split || !addressKind(split.ip)) return { list: [...list], learned: 'ignored' };
	const index = list.findIndex((a) => a.address === address);
	if (index >= 0) {
		const old = list[index]!;
		const next = list.map((a, i) => (i === index ? { ...old, lastSeen: Math.max(old.lastSeen, now), ...(used ? { lastUsed: now } : {}) } : a));
		return { list: expire(next, now, address), learned: 'known' };
	}
	const after = afterOrder(list);
	const entry: KnownAddress = { address, ...(after !== undefined ? { priority: after } : {}), lastUsed: used ? now : 0, lastSeen: now };
	if (list.length < MAX_ADDRESSES) return { list: expire([...list, entry], now, address), learned: 'added' };
	let oldest = -1;
	list.forEach((a, i) => {
		if (!a.pinned && (oldest < 0 || Math.max(a.lastUsed, a.lastSeen) < Math.max(list[oldest]!.lastUsed, list[oldest]!.lastSeen))) oldest = i;
	});
	if (oldest < 0) return { list: [...list], learned: 'full' };
	return { list: expire(list.map((a, i) => (i === oldest ? entry : a)), now, address), learned: 'replaced' };
}

/**
 * The list with the user's address `ip` (a new one, or in place of `replacing`, keeping its
 * priority), on the port of the one it replaces, else of the most recently used one (the first of
 * those used last). It's pinned (the user's own) and not counted as told by the PC (`lastSeen` 0).
 * Throws what's wrong (for the user).
 */
export function put(list: readonly KnownAddress[], ip: string, replacing: string | null): KnownAddress[] {
	ip = typedIp(ip);
	if (!splitAddress(`${ip}:1`)) throw new Error('That isn’t an IP address.');
	if (!addressKind(ip)) throw new Error('Only addresses on your own networks can be used.');
	const old = replacing === null ? -1 : list.findIndex((a) => a.address === replacing);
	if (replacing !== null && old < 0) throw new Error('That address isn’t known any more.');
	const port =
		old >= 0
			? splitAddress(list[old]!.address)?.port
			: [...list]
					.filter((a) => splitAddress(a.address))
					.sort((x, y) => y.lastUsed - x.lastUsed)
					.map((a) => splitAddress(a.address)!.port)[0];
	if (port === undefined) throw new Error('Its port isn’t known yet: let it connect once first.');
	const address = `${ip}:${port}`;
	if (list.some((a, i) => a.address === address && i !== old)) throw new Error('That address is in the list already.');
	if (old >= 0) return list.map((a, i) => (i === old ? { ...a, address, pinned: true, lastUsed: 0, lastSeen: 0 } : a));
	let next = [...list];
	if (next.length >= MAX_ADDRESSES) {
		let oldest = -1;
		next.forEach((a, i) => {
			if (!a.pinned && (oldest < 0 || Math.max(a.lastUsed, a.lastSeen) < Math.max(next[oldest]!.lastUsed, next[oldest]!.lastSeen))) oldest = i;
		});
		if (oldest < 0) throw new Error(`All ${MAX_ADDRESSES} addresses are kept: remove one first.`);
		next = next.filter((_, i) => i !== oldest);
	}
	const after = afterOrder(next);
	return [...next, { address, ...(after !== undefined ? { priority: after } : {}), pinned: true, lastUsed: 0, lastSeen: 0 }];
}

/**
 * How a PC wants to be reached, set once in Keel's desktop app for all its apps (told in its connect
 * reply; since 2026-12-15): its addresses (IPs: each app adds its own port) in the order to try them,
 * which to keep (pinned), and which to forget. Applied when newer than the one applied last (`at`).
 */
export interface Reach {
	/** When the user last changed it (ms since 1970) */
	readonly at: number;
	readonly addresses: readonly { readonly ip: string; readonly pinned: boolean }[];
	readonly removed: readonly string[];
}

/** A told `reach` (null: none, or not one) */
export function readReach(value: unknown): Reach | null {
	if (!value || typeof value !== 'object') return null;
	const v = value as { at?: unknown; addresses?: unknown; removed?: unknown };
	if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null;
	const addresses = (Array.isArray(v.addresses) ? v.addresses : [])
		.filter((a): a is { ip: string; pinned?: unknown } => !!a && typeof a === 'object' && typeof (a as { ip?: unknown }).ip === 'string')
		.slice(0, MAX_ADDRESSES)
		.map((a) => ({ ip: a.ip, pinned: a.pinned === true }));
	const removed = (Array.isArray(v.removed) ? v.removed : []).filter((r): r is string => typeof r === 'string').slice(0, 16);
	return { at: v.at, addresses, removed };
}

/**
 * The list as the PC wants to be reached (`reach`), on `port` (this app's): its listed addresses
 * first, in its order, kept as it says; the others after them; the removed ones forgotten (the
 * crate's `Addresses::apply_reach` does the same on a PC)
 */
export function applyReach(list: readonly KnownAddress[], reach: Reach, port: number, now: number, keep: string | null = null): KnownAddress[] {
	const ipOf = (address: string) => splitAddress(address)?.ip;
	// (`keep`: the address the device is connected over, never forgotten: it works)
	let next = list.filter((a) => a.address === keep || !reach.removed.includes(ipOf(a.address) ?? ''));
	const listed: string[] = [];
	reach.addresses.forEach((wanted, place) => {
		if (!addressKind(wanted.ip.trim())) return;
		const address = `${wanted.ip.trim()}:${port}`;
		if (!next.some((a) => a.address === address)) {
			const result = learn(next, address, now);
			if (result.learned !== 'added' && result.learned !== 'replaced') return;
			next = result.list;
		}
		next = next.map((a) => (a.address === address ? { ...a, priority: Math.min(255, (place + 1) * 10), pinned: wanted.pinned } : a));
		listed.push(address);
	});
	const after = Math.min(255, (reach.addresses.length + 1) * 10);
	return next.map((a) => (listed.includes(a.address) || (a.priority !== undefined && a.priority >= after) ? a : { ...a, priority: after }));
}

/** The user's order: tried one after the other in this order (each gets a priority by its place; ones not named keep theirs) */
export function order(list: readonly KnownAddress[], addresses: readonly string[]): KnownAddress[] {
	return list.map((a) => {
		const place = addresses.indexOf(a.address);
		return place < 0 ? a : { ...a, priority: Math.min(255, (place + 1) * 10) };
	});
}

/** The addresses to try, best first: grouped by priority, within a group the most recently used first */
export function dialOrder(list: readonly KnownAddress[]): { address: string; ip: string; port: number; priority: number }[] {
	return list
		.flatMap((a) => {
			const priority = priorityOf(a);
			const split = splitAddress(a.address);
			return priority === null || !split ? [] : [{ ...split, address: a.address, priority, lastUsed: a.lastUsed }];
		})
		.sort((x, y) => x.priority - y.priority || y.lastUsed - x.lastUsed)
		.map(({ lastUsed: _, ...rest }) => rest);
}

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * Shared knowledge of the PCs' addresses (since 2026-12-16): every device tells the devices it
 * connects to what it knows of the other PCs they may share, so an address learned (or removed) on
 * one device reaches all. Per PC and IP two max-registers: `seen`, when the PC was last known to
 * have it (only direct observation sets it), and `gone`, when a user removed it (present iff seen >
 * gone); per PC one last-writer-wins order and pins (`reach`, the PC's own Keel setting or a user's
 * edit anywhere). Merged in any order, every device ends up with the same. IPs only: each device
 * adds the port it knows that PC by (the crate's `net.rs` does the same on a PC).
 */
export interface KnownEntry {
	/** The PC's device id */
	readonly id: string;
	/** Unix seconds; `seen` 0: not known to have it (only a tombstone) */
	readonly ips: readonly { readonly ip: string; readonly seen: number; readonly gone?: number }[];
	/** Its order and pins, if anyone set them */
	readonly reach?: Reach;
}

/** An address a user removed (`at`: Unix seconds), kept so the removal reaches the other devices */
export interface Gone {
	readonly ip: string;
	readonly at: number;
}

/** At most this many PCs are told */
export const MAX_KNOWN_DEVICES = 32;
/** At most this many removed addresses are kept and told per PC (the newest) */
export const MAX_GONE = 16;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Told knowledge (`known` in a connect message or reply): the valid entries, each PC once */
export function readKnown(value: unknown): KnownEntry[] {
	const out: KnownEntry[] = [];
	for (const raw of Array.isArray(value) ? value : []) {
		if (out.length >= MAX_KNOWN_DEVICES) break;
		if (!raw || typeof raw !== 'object') continue;
		const e = raw as { id?: unknown; ips?: unknown; reach?: unknown };
		if (typeof e.id !== 'string' || e.id === '' || e.id.length > 64 || out.some((o) => o.id === e.id)) continue;
		const ips: { ip: string; seen: number; gone?: number }[] = [];
		let present = 0;
		let removed = 0;
		for (const a of Array.isArray(e.ips) ? e.ips : []) {
			if (!a || typeof a !== 'object') continue;
			const { ip, seen, gone } = a as { ip?: unknown; seen?: unknown; gone?: unknown };
			if (typeof ip !== 'string' || !addressKind(ip) || ips.some((o) => o.ip === ip)) continue;
			const s = isTime(seen) ? seen : 0;
			const g = isTime(gone) ? gone : undefined;
			if (s === 0 && g === undefined) continue;
			const isPresent = g === undefined || s > g;
			if (isPresent ? present >= MAX_ADDRESSES : removed >= MAX_GONE) continue;
			if (isPresent) present++;
			else removed++;
			ips.push({ ip, seen: s, ...(g !== undefined ? { gone: g } : {}) });
		}
		const reach = readReach(e.reach);
		out.push({ id: e.id, ips, ...(reach ? { reach } : {}) });
	}
	return out;
}

/** The newest `MAX_GONE` tombstones, one per IP */
function capGone(gone: readonly Gone[]): Gone[] {
	return [...gone].sort((x, y) => y.at - x.at).slice(0, MAX_GONE);
}

/** What this device tells of one paired PC: its addresses' IPs, the removed ones, its order and pins (only once someone set them: `reachAt`) */
export function tellKnown(id: string, list: readonly KnownAddress[], gone: readonly Gone[] = [], reachAt?: number): KnownEntry {
	const seen = new Map<string, number>();
	for (const a of list) {
		const ip = splitAddress(a.address)?.ip;
		if (ip && addressKind(ip)) seen.set(ip, Math.max(seen.get(ip) ?? 0, a.lastSeen));
	}
	const ips: { ip: string; seen: number; gone?: number }[] = [...seen].filter(([, s]) => s > 0).slice(0, MAX_ADDRESSES).map(([ip, s]) => {
		const g = gone.find((x) => x.ip === ip);
		return { ip, seen: s, ...(g ? { gone: g.at } : {}) };
	});
	for (const g of capGone(gone)) if (!ips.some((a) => a.ip === g.ip)) ips.push({ ip: g.ip, seen: 0, gone: g.at });
	let reach: Reach | undefined;
	if (reachAt !== undefined) {
		const addresses: { ip: string; pinned: boolean }[] = [];
		for (const d of dialOrder(list)) {
			if (addresses.some((a) => a.ip === d.ip)) continue;
			addresses.push({ ip: d.ip, pinned: list.find((a) => a.address === d.address)?.pinned === true });
		}
		reach = { at: reachAt, addresses: addresses.slice(0, MAX_ADDRESSES), removed: [] };
	}
	return { id, ips, ...(reach ? { reach } : {}) };
}

/** A user edited the order or pins here (ms): newer than anything applied before, so it wins everywhere */
export function editedReachAt(reachAt: number | undefined, nowMs: number = Date.now()): number {
	return Math.max(nowMs, (reachAt ?? 0) + 1);
}

/** The tombstones with `ip` removed at `at` (Unix seconds; an older one replaced, a newer one kept) */
export function addGone(gone: readonly Gone[], ip: string, at: number): Gone[] {
	const old = gone.find((g) => g.ip === ip);
	if (old && old.at >= at) return [...gone];
	return capGone([...gone.filter((g) => g.ip !== ip), { ip, at }]);
}

/**
 * A PC's `reach` with the tombstones: its removed IPs become tombstones at its time; a listed IP
 * with a tombstone at or after its time isn't taken (removed later); a listed one drops older ones
 */
export function reachWithGone(reach: Reach, gone: readonly Gone[]): { reach: Reach; gone: Gone[] } {
	const atS = Math.floor(reach.at / 1000);
	let next = [...gone];
	for (const ip of reach.removed) if (addressKind(ip.trim())) next = addGone(next, ip.trim(), atS);
	// (a tie goes to the removal)
	const addresses = reach.addresses.filter((a) => !next.some((g) => g.ip === a.ip.trim() && g.at * 1000 >= reach.at));
	next = next.filter((g) => !(addresses.some((a) => a.ip.trim() === g.ip) && g.at * 1000 < reach.at));
	return { reach: { ...reach, addresses }, gone: next };
}

/**
 * One PC's addresses with what another device told of it (`entry`), on `port` (the port this
 * device knows that PC by); `now` Unix seconds; `keep`: the address a connection runs over (never
 * forgotten). `changed`: anything to save.
 */
export function mergeKnown(
	list: readonly KnownAddress[],
	gone: readonly Gone[],
	reachAt: number | undefined,
	entry: KnownEntry,
	port: number,
	now: number,
	keep: string | null = null,
): { list: KnownAddress[]; gone: Gone[]; reachAt: number | undefined; changed: boolean } {
	let next = [...list];
	let tombs = [...gone];
	const ipOf = (address: string) => splitAddress(address)?.ip;
	// (a time further ahead than a day is a wrong clock: not taken)
	const time = (t: number | undefined) => (t !== undefined && t <= now + FUTURE_S ? t : undefined);
	const seenOf = (ip: string) => time(entry.ips.find((a) => a.ip === ip)?.seen) ?? 0;
	// 1. removed: the newest removal; addresses not seen since forgotten (also when the removal is too old to be kept)
	for (const a of entry.ips) {
		const removedAt = time(a.gone);
		if (removedAt === undefined) continue;
		// (an address in the order set here after that removal stays: listing undoes an older removal, as in `reachWithGone`)
		if (reachAt !== undefined && removedAt * 1000 < reachAt && next.some((k) => ipOf(k.address) === a.ip)) continue;
		tombs = addGone(tombs, a.ip, removedAt);
		next = next.filter((k) => ipOf(k.address) !== a.ip || k.lastSeen > removedAt || k.address === keep);
	}
	// 2. seen: raised, or a new address (where there's room, or fresher than the least recently used unpinned one)
	const offer = (ip: string, seen: number) => {
		if (next.some((k) => ipOf(k.address) === ip)) {
			next = next.map((k) => (ipOf(k.address) === ip && k.lastSeen < seen ? { ...k, lastSeen: seen } : k));
			return;
		}
		const address = `${ip}:${port}`;
		if (!splitAddress(address)) return;
		// (already stale: it would only take a place and go again; one without a time, a user's own
		// in someone's order, is never stale)
		if (seen > 0 && seen + STALE_S < newest(next, now)) return;
		const after = afterOrder(next);
		const added: KnownAddress = { address, ...(after !== undefined ? { priority: after } : {}), lastUsed: 0, lastSeen: seen };
		if (next.length < MAX_ADDRESSES) {
			next.push(added);
			return;
		}
		const fresh = (k: KnownAddress) => Math.max(k.lastUsed, k.lastSeen);
		let oldest = -1;
		next.forEach((k, i) => {
			if (!k.pinned && (oldest < 0 || fresh(k) < fresh(next[oldest]!))) oldest = i;
		});
		if (oldest >= 0 && fresh(next[oldest]!) < seen) next[oldest] = added;
	};
	for (const a of entry.ips) {
		const seen = seenOf(a.ip);
		const t = tombs.find((g) => g.ip === a.ip);
		if (seen <= 0 || (t && t.at >= seen)) continue;
		offer(a.ip, seen);
	}
	// 3. order and pins: the newest. A listed address that's new here counts as seen when the telling
	// device saw it (not now: being listed isn't being seen)
	let at = reachAt;
	const told = entry.reach;
	if (told && (at === undefined || told.at > at) && told.at <= (now + FUTURE_S) * 1000) {
		const r = reachWithGone(told, tombs);
		tombs = r.gone;
		for (const a of r.reach.addresses) if (addressKind(a.ip.trim())) offer(a.ip.trim(), seenOf(a.ip.trim()));
		const addresses = r.reach.addresses.filter((a) => next.some((k) => k.address === `${a.ip.trim()}:${port}`));
		next = applyReach(next, { ...r.reach, addresses }, port, now, keep);
		at = told.at;
	}
	next = expire(next, now, keep);
	const changed = at !== reachAt || JSON.stringify(next) !== JSON.stringify(list) || JSON.stringify(tombs) !== JSON.stringify(gone);
	return { list: next, gone: tombs, reachAt: at, changed };
}
