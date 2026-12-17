/**
 * Keel's own data (`devices.json` in its data folder), shared with the connected Keels:
 * - `devices`: the physical devices (a PC: its Keel's id; a phone: made by the user in Keel);
 * - `assignments`: which device each app copy is on (a copy: an app's identity on a device,
 *   `<identifier>/<its device id there>`);
 * - `seen`: what Keel last saw of each copy, shown while it isn't connected;
 * - `pendingNames`: a device's new name for a copy that couldn't be changed when it was renamed
 *   (given to it the next time it can be);
 * - `pendingChanges` (since 2026-12-17): changes to a copy made while it couldn't be changed (a phone
 *   not connected to this Keel; a PC's away, or open there); the Keel that next can (the one the
 *   phone connects to; the PC's own, once the app is closed) makes them in the order made and marks
 *   them done;
 * - `addresses` (since 2026-12-17): what the Keels know of each PC's addresses, by device (from every
 *   app's copies on every PC: keel/sync's `known`, IPs only), merged into each app's copies here.
 * Every entry carries the time it was last set: two Keels' data merge entry by entry, the newer
 * wins (`merged`). Nothing is ever deleted, only marked (`gone`, `done`), so a merge can't bring an
 * entry back.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { log } from 'keel/log';
import { errorMessage } from 'keel/ui';
import { MAX_ADDRESSES, MAX_GONE, readKnown, STALE_S, type Reach } from 'keel/sync';
import type { Dataset } from './apps';

export type Kind = 'pc' | 'phone';

export interface PhysicalDevice {
	readonly id: string;
	readonly name: string;
	readonly kind: Kind;
	/** When the name was set (ms since 1970) */
	readonly at: number;
	/** Removed by the user: its copies are unassigned */
	readonly gone?: boolean;
}

export interface Assignment {
	/** null: unassigned by the user */
	readonly device: string | null;
	readonly at: number;
}

export interface PairedSeen {
	readonly id: string;
	readonly name: string;
}

/** What Keel last saw of an app copy */
export interface CopySeen {
	readonly identifier: string;
	/** Its device id in the app */
	readonly copyId: string;
	readonly kind: Kind;
	/** The device's name in the app */
	readonly name: string;
	readonly dataset: Dataset | null;
	/** Every profile's data set (since 2026-12-15; null or missing: not known) */
	readonly profiles?: readonly Dataset[] | null;
	readonly pcs: readonly PairedSeen[];
	/** (a PC's copy: its phones) */
	readonly phones: readonly PairedSeen[];
	/** Its Updates choice (since step 5; null or missing: not known) */
	readonly updates?: 'auto' | 'ask' | null;
	/** (a PC's copy) its backup file (since step 5; null or missing: not known) */
	readonly backup?: Backup | null;
	/** (a PC's copy) how others reach it: handed to a copy that pairs with it while it's away */
	readonly address?: PcAddressSeen | null;
	/** (a phone's copy) its version, as the app shows it (since 2026-12-15; missing: not known) */
	readonly version?: string;
	/** (a PC's copy) its Keel makes the changes waiting for it (since 2026-12-17; missing: an older Keel) */
	readonly waits?: boolean;
	readonly seenAt: number;
}

/** A PC copy's identity and address, as its app's pairing code holds it (no secrets) */
export interface PcAddressSeen {
	readonly ip: string;
	readonly tcpPort: number;
	readonly udpPort: number;
	readonly ufrag: string;
	readonly pass: string;
	readonly fingerprint: string;
}

export interface Backup {
	/** null: off */
	readonly path: string | null;
	/** When the file was last written (ms since 1970; null: not yet) */
	readonly writtenAt: number | null;
}

export interface PendingName {
	readonly name: string;
	readonly at: number;
	/** Given to the copy (or no longer wanted) */
	readonly done?: boolean;
}

/**
 * A change to a copy. A phone's: keel/sync's `keel` message (phones.svelte.ts `PhoneChange`); a PC's:
 * what Keel ↔ Keel asks of an app there (net.svelte.ts `link`, `unlink`, `link-phone`, `unlink-phone`,
 * `edit`).
 */
export interface WaitingChange {
	/** (a phone) PCs to add (each a pairing as the phone takes it: its token, if any, only until it's done) */
	readonly add?: readonly Record<string, unknown>[];
	/** (a phone) PCs to remove (their ids in the app) */
	readonly remove?: readonly string[];
	/** (a PC) PCs to pair with (`OtherPc`) */
	readonly link?: readonly { readonly id: string; readonly name: string; readonly fingerprint: string; readonly lastAddress: string | null }[];
	/** (a PC) PCs to unpair */
	readonly unlink?: readonly string[];
	/** (a PC) phones to accept (`OtherPhone`: the token's hash) */
	readonly linkPhone?: readonly { readonly id: string; readonly name: string; readonly tokenHash: string }[];
	/** (a PC) phones to forget */
	readonly unlinkPhone?: readonly string[];
	readonly name?: string;
	readonly dataset?: Dataset;
	readonly updates?: 'auto' | 'ask';
	/** (a PC) its backup file (path null: off) */
	readonly backup?: { readonly path: string | null };
}

export interface PendingChange {
	/** The copy (`copyKey`) */
	readonly copy: string;
	/** Emptied once done */
	readonly change: WaitingChange;
	/** When it was made or last changed (ms since 1970) */
	readonly at: number;
	/** When it was made (its place in the order) */
	readonly made: number;
	/** Why the last try failed (it's tried again the next time the phone connects) */
	readonly error?: string;
	/** Made, or cancelled */
	readonly done?: boolean;
}

/** What's known of one PC's addresses: per IP when it was last seen and removed (Unix seconds), its order and pins (keel/sync `KnownEntry` without its id) */
export interface DeviceAddresses {
	readonly ips: readonly { readonly ip: string; readonly seen: number; readonly gone?: number }[];
	readonly reach?: Reach;
}

export interface StoreData {
	readonly v: 1;
	readonly devices: Readonly<Record<string, PhysicalDevice>>;
	readonly assignments: Readonly<Record<string, Assignment>>;
	readonly seen: Readonly<Record<string, CopySeen>>;
	readonly pendingNames: Readonly<Record<string, PendingName>>;
	readonly pendingChanges: Readonly<Record<string, PendingChange>>;
	readonly addresses: Readonly<Record<string, DeviceAddresses>>;
}

export const EMPTY: StoreData = { v: 1, devices: {}, assignments: {}, seen: {}, pendingNames: {}, pendingChanges: {}, addresses: {} };

export const copyKey = (identifier: string, copyId: string) => `${identifier}/${copyId}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Only well-formed entries of `value` (from the file or another Keel) */
function entries<T>(value: unknown, valid: (v: Record<string, unknown>) => boolean): Record<string, T> {
	if (!isObject(value)) return {};
	return Object.fromEntries(Object.entries(value).filter(([k, v]) => k.length <= 200 && isObject(v) && valid(v))) as Record<string, T>;
}

const str = (v: unknown, max = 200) => typeof v === 'string' && v.length <= max;
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const paired = (v: unknown) => Array.isArray(v) && v.every((p) => isObject(p) && str(p.id) && str(p.name));
const optional = (v: unknown, valid: (v: unknown) => boolean) => v === undefined || v === null || valid(v);
const backup = (v: unknown) => isObject(v) && (v.path === null || str(v.path, 100_000)) && (v.writtenAt === null || num(v.writtenAt));
const address = (v: unknown) => isObject(v) && str(v.ip, 64) && num(v.tcpPort) && num(v.udpPort) && str(v.ufrag, 64) && str(v.pass, 128) && typeof v.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(v.fingerprint);
const dataset = (v: unknown) => v === null || (isObject(v) && str(v.id) && str(v.name) && num(v.renamedAt));

/** Reads stored or received data; anything malformed is left out */
export function parsed(value: unknown): StoreData {
	if (!isObject(value)) return EMPTY;
	return {
		v: 1,
		devices: entries(value.devices, (d) => str(d.id) && str(d.name) && (d.kind === 'pc' || d.kind === 'phone') && num(d.at)),
		assignments: entries(value.assignments, (a) => (a.device === null || str(a.device)) && num(a.at)),
		seen: entries(value.seen, (c) => str(c.identifier) && str(c.copyId) && (c.kind === 'pc' || c.kind === 'phone') && str(c.name) && num(c.seenAt) && dataset(c.dataset) && paired(c.pcs) && paired(c.phones) && optional(c.updates, (u) => u === 'auto' || u === 'ask') && optional(c.backup, backup) && optional(c.address, address) && optional(c.version, (v) => str(v, 64)) && optional(c.waits, (w) => typeof w === 'boolean') && optional(c.profiles, (l) => Array.isArray(l) && l.length <= 100 && l.every((d) => d !== null && dataset(d)))),
		pendingNames: entries(value.pendingNames, (p) => str(p.name) && num(p.at)),
		pendingChanges: entries(value.pendingChanges, (p) => str(p.copy) && isObject(p.change) && waitingChange(p.change) && num(p.at) && num(p.made) && optional(p.error, (e) => str(e, 500))),
		addresses: readAddresses(value.addresses),
	};
}

/** Told addresses by device: each read as keel/sync reads a told `known` (valid IPs and times, capped) */
function readAddresses(value: unknown): Record<string, DeviceAddresses> {
	if (!isObject(value)) return {};
	const out: Record<string, DeviceAddresses> = {};
	for (const [device, v] of Object.entries(value).slice(0, 200)) {
		if (device.length > 200 || !isObject(v)) continue;
		const [entry] = readKnown([{ ...v, id: 'x' }]);
		if (entry) out[device] = { ips: entry.ips, ...(entry.reach ? { reach: entry.reach } : {}) };
	}
	return out;
}

/**
 * Two devices' knowledge of a PC's addresses merged: per IP the later seen and the later removal,
 * the newer order and pins; then the stale ones dropped (not seen for `STALE_S` before the
 * freshest, unless kept) and capped as keel/sync tells them. The same in any order.
 */
export function mergedAddresses(a: DeviceAddresses | undefined, b: DeviceAddresses | undefined): DeviceAddresses {
	const ips = new Map<string, { seen: number; gone?: number }>();
	for (const x of [...(a?.ips ?? []), ...(b?.ips ?? [])]) {
		const old = ips.get(x.ip);
		const gone = Math.max(old?.gone ?? -1, x.gone ?? -1);
		ips.set(x.ip, { seen: Math.max(old?.seen ?? 0, x.seen), ...(gone >= 0 ? { gone } : {}) });
	}
	const ra = a?.reach;
	const rb = b?.reach;
	const reach = !ra ? rb : !rb ? ra : rb.at > ra.at || (rb.at === ra.at && JSON.stringify(rb) > JSON.stringify(ra)) ? rb : ra;
	const kept = new Set((reach?.addresses ?? []).filter((r) => r.pinned).map((r) => r.ip));
	const all = [...ips].map(([ip, v]) => ({ ip, ...v }));
	const present = all.filter((x) => x.gone === undefined || x.seen > x.gone);
	const newest = Math.max(0, ...present.map((x) => x.seen));
	const order = (x: { ip: string; seen: number }, y: { ip: string; seen: number }) => y.seen - x.seen || (x.ip < y.ip ? -1 : 1);
	const keep = present.filter((x) => kept.has(x.ip) || x.seen + STALE_S >= newest).sort(order).slice(0, MAX_ADDRESSES);
	const removed = all
		.filter((x) => x.gone !== undefined && x.seen <= x.gone)
		.sort((x, y) => y.gone! - x.gone! || (x.ip < y.ip ? -1 : 1))
		.slice(0, MAX_GONE);
	return { ips: [...keep, ...removed].sort((x, y) => (x.ip < y.ip ? -1 : 1)), ...(reach ? { reach } : {}) };
}

/** A well-formed waiting change */
function waitingChange(c: Record<string, unknown>): boolean {
	return (
		optional(c.add, (l) => Array.isArray(l) && l.length <= 32 && l.every((p) => isObject(p) && str(p.pcId) && JSON.stringify(p).length <= 2000)) &&
		optional(c.remove, (l) => Array.isArray(l) && l.length <= 32 && l.every((id) => str(id))) &&
		optional(c.name, (n) => str(n, 64)) &&
		optional(c.dataset, (d) => d !== null && dataset(d)) &&
		optional(c.updates, (u) => u === 'auto' || u === 'ask') &&
		optional(c.link, (l) => Array.isArray(l) && l.length <= 32 && l.every((p) => isObject(p) && str(p.id) && str(p.name) && str(p.fingerprint) && (p.lastAddress === null || str(p.lastAddress, 64)))) &&
		optional(c.unlink, (l) => Array.isArray(l) && l.length <= 32 && l.every((id) => str(id))) &&
		optional(c.linkPhone, (l) => Array.isArray(l) && l.length <= 32 && l.every((p) => isObject(p) && str(p.id) && str(p.name) && str(p.tokenHash))) &&
		optional(c.unlinkPhone, (l) => Array.isArray(l) && l.length <= 32 && l.every((id) => str(id))) &&
		optional(c.backup, (b) => isObject(b) && (b.path === null || str(b.path, 100_000)))
	);
}

function newer<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>, at: (t: T) => number): Record<string, T> {
	const out: Record<string, T> = { ...a };
	for (const [key, value] of Object.entries(b)) {
		const mine = out[key];
		// (a tie goes the same way on every Keel: to the larger entry)
		if (mine === undefined || at(value) > at(mine) || (at(value) === at(mine) && JSON.stringify(value) > JSON.stringify(mine))) out[key] = value;
	}
	return out;
}

/** The two merged entry by entry (the newer wins; a tie the same way on both sides) */
export function merged(a: StoreData, b: StoreData): StoreData {
	return {
		v: 1,
		devices: newer(a.devices, b.devices, (d) => d.at),
		assignments: newer(a.assignments, b.assignments, (x) => x.at),
		seen: newer(a.seen, b.seen, (c) => c.seenAt),
		pendingNames: newer(a.pendingNames, b.pendingNames, (p) => p.at),
		pendingChanges: newerChanges(a.pendingChanges, b.pendingChanges),
		addresses: Object.fromEntries([...new Set([...Object.keys(a.addresses), ...Object.keys(b.addresses)])].map((d) => [d, mergedAddresses(a.addresses[d], b.addresses[d])])),
	};
}

/** Waiting changes merged: a done one always wins (a try that failed later elsewhere mustn't bring it back), else the newer */
function newerChanges(a: Readonly<Record<string, PendingChange>>, b: Readonly<Record<string, PendingChange>>): Record<string, PendingChange> {
	const out = newer(a, b, (p) => p.at);
	for (const key of Object.keys(out)) {
		if (out[key]!.done) continue;
		const done = [a[key], b[key]].find((p) => p?.done);
		if (done) out[key] = done;
	}
	return out;
}

/** What a change sets: its fields, and each PC it adds or removes */
function targets(change: WaitingChange): string[] {
	const out: string[] = [];
	for (const f of ['name', 'dataset', 'updates', 'backup'] as const) if (change[f] !== undefined) out.push(f);
	for (const p of change.add ?? []) out.push(`pc:${String(p['pcId'])}`);
	for (const id of change.remove ?? []) out.push(`pc:${id}`);
	for (const p of change.link ?? []) out.push(`pc:${p.id}`);
	for (const id of change.unlink ?? []) out.push(`pc:${id}`);
	for (const p of change.linkPhone ?? []) out.push(`phone:${p.id}`);
	for (const id of change.unlinkPhone ?? []) out.push(`phone:${id}`);
	return out;
}

export interface StoreBackend {
	invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

/** How often a copy that's still there is recorded as seen again (ms) */
export const SEEN_EVERY_MS = 10 * 60_000;

/** How long changes gather before they're written */
const SAVE_MS = 500;

export class DeviceStore {
	data = $state.raw<StoreData>(EMPTY);
	problem = $state<string | null>(null);
	/** Called after each change (to tell the other Keels) */
	onChange: (() => void) | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#saving: Promise<unknown> = Promise.resolve();
	/** The file couldn't be read: never written over (it may be fine again next start) */
	#unreadable = false;
	readonly #backend: StoreBackend;

	constructor(backend: StoreBackend = { invoke: tauriInvoke }) {
		this.#backend = backend;
	}

	async load(): Promise<void> {
		try {
			const text = await this.#backend.invoke<string | null>('keel_store_read');
			this.data = merged(this.data, text ? parsed(JSON.parse(text)) : EMPTY);
		} catch (e) {
			this.#unreadable = true;
			this.problem = `Keel’s device list can’t be read (changes aren’t saved): ${errorMessage(e)}`;
		}
	}

	#set(next: StoreData, tell = true): void {
		if (next === this.data) return;
		this.data = next;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.flush(), SAVE_MS);
		if (tell) this.onChange?.();
	}

	/** Writes now what waits to be written */
	flush(): Promise<unknown> {
		clearTimeout(this.#timer);
		if (this.#unreadable) return this.#saving;
		const text = JSON.stringify(this.data);
		this.#saving = this.#saving
			.then(() => this.#backend.invoke('keel_store_write', { text }))
			.then(() => (this.problem = null))
			.catch((e: unknown) => {
				this.problem = `Keel’s device list can’t be saved: ${errorMessage(e)}`;
				log.warn('keel', this.problem);
			});
		return this.#saving;
	}

	/** Another Keel's data: merged in. Whether anything changed here. */
	receive(value: unknown): boolean {
		const next = merged(this.data, parsed(value));
		if (JSON.stringify(next) === JSON.stringify(this.data)) return false;
		// (passed on to the other connected Keels; the one it came from finds nothing new in it)
		this.#set(next);
		return true;
	}

	device(id: string): PhysicalDevice | null {
		const d = this.data.devices[id];
		return d && !d.gone ? d : null;
	}

	/** Makes or renames a device */
	putDevice(device: Omit<PhysicalDevice, 'at'>, at = Date.now()): void {
		const old = this.data.devices[device.id];
		if (old && old.name === device.name && old.kind === device.kind && !old.gone) return;
		this.#set({ ...this.data, devices: { ...this.data.devices, [device.id]: { ...device, at: Math.max(at, (old?.at ?? 0) + 1) } } });
	}

	/** A PC's own device (its Keel): made with that name if it's new, kept as the user named it otherwise */
	ensurePc(id: string, name: string): void {
		if (!this.data.devices[id]) this.putDevice({ id, name, kind: 'pc' }, 1);
	}

	removeDevice(id: string): void {
		const old = this.data.devices[id];
		if (!old || old.gone) return;
		this.#set({ ...this.data, devices: { ...this.data.devices, [id]: { ...old, gone: true, at: Math.max(Date.now(), old.at + 1) } } });
	}

	assign(key: string, device: string | null, at = Date.now()): void {
		const old = this.data.assignments[key];
		if (old && old.device === device) return;
		this.#set({ ...this.data, assignments: { ...this.data.assignments, [key]: { device, at: Math.max(at, (old?.at ?? 0) + 1) } } });
	}

	/**
	 * What was just seen of a copy: saved if it differs from what's stored, or the time it was seen
	 * is older than `SEEN_EVERY_MS` (so every Keel shows when any Keel last saw it)
	 */
	see(copy: Omit<CopySeen, 'seenAt'>, now = Date.now()): void {
		const old = this.data.seen[copyKey(copy.identifier, copy.copyId)];
		if (old && now - old.seenAt < SEEN_EVERY_MS) {
			const { seenAt: _, ...rest } = old;
			if (JSON.stringify(rest) === JSON.stringify(copy)) return;
		}
		this.#set({ ...this.data, seen: { ...this.data.seen, [copyKey(copy.identifier, copy.copyId)]: { ...copy, seenAt: Math.max(now, (old?.seenAt ?? 0) + 1) } } });
	}

	pending(key: string): PendingName | null {
		const p = this.data.pendingNames[key];
		return p && !p.done ? p : null;
	}

	/** What's known of a PC's addresses merged in (from an app's copy, or this PC's own) */
	learnAddresses(device: string, told: DeviceAddresses): void {
		const old = this.data.addresses[device];
		const next = mergedAddresses(old, told);
		if (JSON.stringify(next) === JSON.stringify(old ?? null)) return;
		this.#set({ ...this.data, addresses: { ...this.data.addresses, [device]: next } });
	}

	/** The changes waiting for a copy, in the order made */
	waiting(key: string): (PendingChange & { readonly id: string })[] {
		return Object.entries(this.data.pendingChanges)
			.filter(([, p]) => p.copy === key && !p.done)
			.map(([id, p]) => ({ ...p, id }))
			.sort((a, b) => a.made - b.made || (a.id < b.id ? -1 : 1));
	}

	/**
	 * A change made to a copy (at once, or waiting): the waiting ones it sets anew (each of their
	 * fields and PCs) are no longer wanted (done), so an older one can't undo it later
	 */
	supersede(key: string, change: WaitingChange, now = Date.now()): void {
		const mine = targets(change);
		const pendingChanges: Record<string, PendingChange> = { ...this.data.pendingChanges };
		let changed = false;
		for (const old of this.waiting(key)) {
			const theirs = targets(old.change);
			if (theirs.length > 0 && theirs.every((t) => mine.includes(t))) {
				pendingChanges[old.id] = { copy: key, change: {}, at: Math.max(now, old.at + 1), made: old.made, done: true };
				changed = true;
			}
		}
		if (changed) this.#set({ ...this.data, pendingChanges });
	}

	/**
	 * Marks done the waiting changes to a copy that a later waiting one sets anew (two Keels may each
	 * have let one wait before they merged: only the later counts)
	 */
	compact(key: string, now = Date.now()): void {
		const list = this.waiting(key);
		const pendingChanges: Record<string, PendingChange> = { ...this.data.pendingChanges };
		let changed = false;
		list.forEach((old, i) => {
			const theirs = targets(old.change);
			const later = list.slice(i + 1).flatMap((l) => targets(l.change));
			if (theirs.length > 0 && theirs.every((t) => later.includes(t))) {
				pendingChanges[old.id] = { copy: key, change: {}, at: Math.max(now, old.at + 1), made: old.made, done: true };
				changed = true;
			}
		});
		if (changed) this.#set({ ...this.data, pendingChanges });
	}

	/** Lets a change to a copy wait for it (the waiting ones it sets anew are done). Returns its id. */
	wait(key: string, change: WaitingChange, now = Date.now()): string {
		this.supersede(key, change, now);
		const id = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		// (after every one made before, also within the same millisecond)
		let made = now;
		for (const p of Object.values(this.data.pendingChanges)) if (p.made >= made) made = p.made + 1;
		this.#set({ ...this.data, pendingChanges: { ...this.data.pendingChanges, [id]: { copy: key, change, at: made, made } } });
		return id;
	}

	/** A waiting change was made (`error` null) or cancelled (`cancel`), or its try failed (`error`) */
	settle(id: string, error: string | null, now = Date.now()): void {
		const old = this.data.pendingChanges[id];
		if (!old || old.done) return;
		const at = Math.max(now, old.at + 1);
		const next: PendingChange = error === null ? { copy: old.copy, change: {}, at, made: old.made, done: true } : { copy: old.copy, change: old.change, at, made: old.made, error: error.slice(0, 500) };
		this.#set({ ...this.data, pendingChanges: { ...this.data.pendingChanges, [id]: next } });
	}

	setPending(key: string, name: string | null): void {
		const old = this.data.pendingNames[key];
		if (name === null && (!old || old.done)) return;
		const at = Math.max(Date.now(), (old?.at ?? 0) + 1);
		this.#set({ ...this.data, pendingNames: { ...this.data.pendingNames, [key]: name === null ? { name: old!.name, at, done: true } : { name, at } } });
	}
}
