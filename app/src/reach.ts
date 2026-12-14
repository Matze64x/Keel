/**
 * How the user's devices reach this PC (keel::sync::net::Reach, set here for Keel and every app on
 * this PC; each app tells it on every connection, and every device applies it): this PC's addresses
 * in the order they're tried, which ones devices keep although this PC doesn't have them now, and
 * which ones they forget.
 */

export interface Reach {
	/** When the user last changed it (ms since 1970) */
	readonly at: number;
	readonly addresses: readonly { readonly ip: string; readonly pinned: boolean }[];
	readonly removed: readonly string[];
}

export interface ReachRow {
	readonly ip: string;
	/** This PC has it now */
	readonly here: boolean;
	/** Devices keep it, also while this PC doesn't have it */
	readonly pinned: boolean;
}

export interface ReachList {
	readonly rows: readonly ReachRow[];
	/** Forgotten on every device (newest first) */
	readonly removed: readonly string[];
}

/** At most this many removed addresses are kept (the crate tells no more) */
const MAX_REMOVED = 16;
/** At most this many addresses are listed (devices keep no more) */
const MAX_LISTED = 8;

/**
 * The list shown: the user's order, then this PC's other addresses now. One removed but on this PC
 * again is listed (devices connect over it: it can't be forgotten while it's here).
 */
export function reachList(current: readonly string[], reach: Reach | null): ReachList {
	const removed = (reach?.removed ?? []).filter((ip) => !current.includes(ip));
	const seen = new Set<string>();
	const listed = (reach?.addresses ?? [])
		.filter((a) => !removed.includes(a.ip) && !seen.has(a.ip) && seen.add(a.ip))
		.map((a) => ({ ip: a.ip, here: current.includes(a.ip), pinned: a.pinned }));
	const more = current.filter((ip) => !removed.includes(ip) && !listed.some((r) => r.ip === ip)).map((ip) => ({ ip, here: true, pinned: false }));
	return { rows: [...listed, ...more].slice(0, MAX_LISTED), removed };
}

/** What's saved for a list; `at` is after the last one's (`before`), whatever the clock says */
export function toReach(list: ReachList, now: number, before: Reach | null = null): Reach {
	return { at: Math.max(now, (before?.at ?? 0) + 1), addresses: list.rows.map((r) => ({ ip: r.ip, pinned: r.pinned })), removed: list.removed.slice(0, MAX_REMOVED) };
}

/** Moves a row up (-1) or down (1) */
export function move(list: ReachList, index: number, by: -1 | 1): ReachList {
	const to = index + by;
	if (to < 0 || to >= list.rows.length) return list;
	const rows = [...list.rows];
	[rows[index], rows[to]] = [rows[to]!, rows[index]!];
	return { ...list, rows };
}

export function pin(list: ReachList, index: number, pinned: boolean): ReachList {
	return { ...list, rows: list.rows.map((r, i) => (i === index ? { ...r, pinned } : r)) };
}

/** Devices forget it (only one this PC doesn't have now: devices connect over the others) */
export function remove(list: ReachList, index: number): ReachList {
	const row = list.rows[index];
	if (!row || row.here) return list;
	return { rows: list.rows.filter((_, i) => i !== index), removed: [row.ip, ...list.removed.filter((ip) => ip !== row.ip)].slice(0, MAX_REMOVED) };
}

/** Devices may use it again (it's listed last if this PC has it) */
export function restore(list: ReachList, ip: string, current: readonly string[]): ReachList {
	const removed = list.removed.filter((r) => r !== ip);
	const rows = current.includes(ip) && !list.rows.some((r) => r.ip === ip) ? [...list.rows, { ip, here: true, pinned: false }] : list.rows;
	return { rows: rows.slice(0, MAX_LISTED), removed };
}
