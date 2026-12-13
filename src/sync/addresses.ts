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
	const entry: KnownAddress = { address, lastUsed: used ? now : 0, lastSeen: now };
	if (list.length < MAX_ADDRESSES) return { list: [...list, entry], learned: 'added' };
	let oldest = -1;
	list.forEach((a, i) => {
		if (!a.pinned && (oldest < 0 || Math.max(a.lastUsed, a.lastSeen) < Math.max(list[oldest]!.lastUsed, list[oldest]!.lastSeen))) oldest = i;
	});
	if (oldest < 0) return { list: [...list], learned: 'full' };
	return { list: list.map((a, i) => (i === oldest ? entry : a)), learned: 'replaced' };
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
