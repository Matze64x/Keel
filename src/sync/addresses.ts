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
		return { list: next, learned: 'known' };
	}
	const after = afterOrder(list);
	const entry: KnownAddress = { address, ...(after !== undefined ? { priority: after } : {}), lastUsed: used ? now : 0, lastSeen: now };
	if (list.length < MAX_ADDRESSES) return { list: [...list, entry], learned: 'added' };
	let oldest = -1;
	list.forEach((a, i) => {
		if (!a.pinned && (oldest < 0 || Math.max(a.lastUsed, a.lastSeen) < Math.max(list[oldest]!.lastUsed, list[oldest]!.lastSeen))) oldest = i;
	});
	if (oldest < 0) return { list: [...list], learned: 'full' };
	return { list: list.map((a, i) => (i === oldest ? entry : a)), learned: 'replaced' };
}

/**
 * The list with the user's address `ip` (a new one, or in place of `replacing`, keeping its
 * priority), on the port of the one it replaces, else of the most recently used one (the first of
 * those used last). It's pinned (the user's own) and not counted as told by the PC (`lastSeen` 0).
 * Throws what's wrong (for the user).
 */
export function put(list: readonly KnownAddress[], ip: string, replacing: string | null): KnownAddress[] {
	ip = ip.trim();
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
