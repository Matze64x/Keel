/**
 * The PCs' addresses as Keel's data (since 2026-12-17): each app's copies here know addresses of the
 * PCs they're paired with (keel/sync's `known`: the apps tell each other on connecting); Keel gathers
 * that by physical device (store `addresses`, shared with the other Keels) together with this PC's
 * own addresses, and merges it back into every app's copy here. So an address one app learned (or a
 * user removed or kept) reaches the other apps, also on other PCs, without them ever connecting.
 * Only apps Keel can change now (closed, or synced by Keel); a running app learns it from the others.
 */
import { addressKind, readKnown, readReach, typedIp, type Reach } from 'keel/sync';
import type { InstalledApp } from './apps';
import { copyKey, type DeviceAddresses, type DeviceStore } from './store.svelte';

/** This PC's own addresses count as seen again after this long (seconds): not at every round */
const OWN_SEEN_EVERY_S = 600;

export interface KnownBackend {
	invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

/** What Keel knows of this PC's addresses (`keel_reach`): the ones it has now, how the user wants it reached */
export function ownAddresses(store: DeviceStore, device: string, current: readonly string[], reach: Reach | null, now: number): DeviceAddresses {
	const old = store.data.addresses[device]?.ips ?? [];
	const removedAt = reach ? Math.floor(reach.at / 1000) : 0;
	const ips = current.map((ip) => {
		const seen = old.find((x) => x.ip === ip)?.seen ?? 0;
		// (not raised at every round: only once it's older)
		return { ip, seen: now - seen >= OWN_SEEN_EVERY_S ? now : seen };
	});
	for (const ip of reach?.removed ?? []) if (!current.includes(ip)) ips.push({ ip, seen: 0, gone: removedAt } as { ip: string; seen: number; gone?: number });
	return { ips, ...(reach ? { reach } : {}) };
}

/**
 * One round: gathers what this PC's apps (and this PC itself) know into Keel's data, then gives each
 * app what Keel knows of the PCs it's paired with. Returns the apps it gave something new.
 */
/**
 * What's told of a PC to an app: its order without addresses not kept that aren't known any more
 * (stale: a device would take them as never seen, kept for good), and an address the user added by
 * hand again after removing it without its old times (they'd count as stale: it's one never seen)
 */
export function toTell(entry: DeviceAddresses): DeviceAddresses {
	const reach = entry.reach;
	const present = (ip: string) => entry.ips.some((x) => x.ip === ip && (x.gone === undefined || x.seen > x.gone));
	const readded = (ip: string) => {
		const x = entry.ips.find((y) => y.ip === ip);
		return !!reach && x?.gone !== undefined && x.seen <= x.gone && reach.at > x.gone * 1000 && reach.addresses.some((a) => a.ip === ip && a.pinned);
	};
	const ips = entry.ips.filter((x) => !readded(x.ip));
	return { ips, ...(reach ? { reach: { ...reach, addresses: reach.addresses.filter((a) => a.pinned || present(a.ip)) } } : {}) };
}

export async function syncAddresses(
	backend: KnownBackend,
	store: DeviceStore,
	apps: readonly InstalledApp[],
	thisPc: string | null,
	now = Math.floor(Date.now() / 1000),
	/** What each app was given of each PC last (`identifier/pcId` → JSON): only what's new is given */
	given: Map<string, string> = new Map(),
): Promise<string[]> {
	const deviceOf = (identifier: string, copyId: string) => store.data.assignments[copyKey(identifier, copyId)]?.device ?? null;
	if (thisPc) {
		try {
			const view = await backend.invoke<{ current: string[]; reach: unknown }>('keel_reach');
			store.learnAddresses(thisPc, ownAddresses(store, thisPc, view.current, readReach(view.reach), now));
		} catch {
			// (its addresses aren't known now: next round)
		}
	}
	const open: InstalledApp[] = [];
	for (const app of apps) {
		try {
			const told = readKnown(await backend.invoke('keel_known_read', { identifier: app.identifier }));
			open.push(app);
			for (const entry of told) {
				const device = deviceOf(app.identifier, entry.id);
				if (device && device !== thisPc) store.learnAddresses(device, { ips: entry.ips, ...(entry.reach ? { reach: entry.reach } : {}) });
			}
		} catch {
			// (running, not synced by Keel: it learns from the others)
		}
	}
	const changed: string[] = [];
	for (const app of open) {
		const known = app.pcs.flatMap((pc) => {
			const device = deviceOf(app.identifier, pc.id);
			const addresses = device ? store.data.addresses[device] : undefined;
			if (!addresses) return [];
			const told = toTell(addresses);
			const entry = { id: pc.id, ips: told.ips, ...(told.reach ? { reach: told.reach } : {}) };
			return given.get(`${app.identifier}/${pc.id}`) === JSON.stringify(entry) ? [] : [entry];
		});
		if (known.length === 0) continue;
		try {
			if (await backend.invoke<boolean>('keel_known_merge', { identifier: app.identifier, known })) changed.push(app.identifier);
			for (const entry of known) given.set(`${app.identifier}/${entry.id}`, JSON.stringify(entry));
		} catch {
			// (opened meanwhile: next round)
		}
	}
	return changed;
}

/** A PC's address as the Keel app lists it */
export interface AddressRow {
	readonly ip: string;
	/** When it was last seen (Unix seconds; 0: added by hand, not seen since) */
	readonly seen: number;
	/** Kept (one added by hand always is, as on the devices: Remove takes it away) */
	readonly pinned: boolean;
}

/** At most this many addresses are listed (devices keep no more) */
const MAX_LISTED = 8;

/**
 * A PC's addresses as listed: its order first (one removed after the order was set left out), then
 * the others present, the latest seen first
 */
export function addressRows(entry: DeviceAddresses | undefined): AddressRow[] {
	if (!entry) return [];
	const reachAt = entry.reach?.at ?? 0;
	const seenOf = (ip: string) => entry.ips.find((x) => x.ip === ip)?.seen ?? 0;
	const goneOf = (ip: string) => entry.ips.find((x) => x.ip === ip)?.gone;
	const rows: AddressRow[] = [];
	const present = (ip: string) => entry.ips.some((x) => x.ip === ip && (x.gone === undefined || x.seen > x.gone));
	for (const a of entry.reach?.addresses ?? []) {
		const gone = goneOf(a.ip);
		// (a tie goes to the removal, as on the devices; one not kept that isn't known any more is stale)
		if (rows.some((r) => r.ip === a.ip) || (gone !== undefined && gone * 1000 >= reachAt && seenOf(a.ip) <= gone) || (!a.pinned && !present(a.ip))) continue;
		// (not seen since it was added by hand)
		rows.push({ ip: a.ip, seen: present(a.ip) ? seenOf(a.ip) : 0, pinned: a.pinned });
	}
	const others = entry.ips.filter((x) => (x.gone === undefined || x.seen > x.gone) && !rows.some((r) => r.ip === x.ip)).sort((x, y) => y.seen - x.seen);
	for (const x of others) rows.push({ ip: x.ip, seen: x.seen, pinned: false });
	return rows.slice(0, MAX_LISTED);
}

/**
 * The user's edit of a PC's addresses, as what's merged into Keel's data: the list's order and
 * pins as its newest order (`at` after the one before), and the removed one's removal
 */
export function editedAddresses(entry: DeviceAddresses | undefined, rows: readonly AddressRow[], removed: string | null, nowMs: number): DeviceAddresses {
	const at = Math.max(nowMs, (entry?.reach?.at ?? 0) + 1);
	const reach: Reach = { at, addresses: rows.filter((r) => r.ip !== removed).map((r) => ({ ip: r.ip, pinned: r.pinned })), removed: [] };
	const ips = removed ? [{ ip: removed, seen: entry?.ips.find((x) => x.ip === removed)?.seen ?? 0, gone: Math.floor(nowMs / 1000) }] : [];
	return { ips, reach };
}

/** The list with the user's address `ip` added last, kept (throws what's wrong, for the user) */
export function addAddress(rows: readonly AddressRow[], ip: string): AddressRow[] {
	const trimmed = typedIp(ip);
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) throw new Error('That isn’t an IP address.');
	if (!addressKind(trimmed)) throw new Error('Only addresses on your own networks can be used.');
	if (rows.some((r) => r.ip === trimmed)) throw new Error('That address is in the list already.');
	if (rows.length >= MAX_LISTED && rows.every((r) => r.pinned)) throw new Error(`All ${MAX_LISTED} addresses are kept: remove one first.`);
	// (the list full: the last one not kept makes room)
	const last = rows.map((x) => x.pinned).lastIndexOf(false);
	const next = rows.length >= MAX_LISTED ? rows.filter((_, i) => i !== last) : [...rows];
	return [...next, { ip: trimmed, seen: 0, pinned: true }];
}
