/**
 * The grid Keel shows: a column per app, a row per physical device, a cell per app copy (an app's
 * identity on a device), and below each column the copies not on a device yet. Built from what's
 * live (this PC's apps, the connected Keels' apps, the phones connected to Keel) and from what
 * Keel saw before (the store). Pure: no side effects.
 */
import type { AppStatus } from './links.svelte';
import type { Dataset, InstalledApp, KnownApp } from './apps';
import type { Peer, PeerApp, PeerSession } from './net.svelte';
import type { AppVersion, PhoneSession } from './phones.svelte';
import { isBehind } from './versions';
import { copyKey, type Backup, type Kind, type PairedSeen, type PcAddressSeen, type PhysicalDevice, type StoreData } from './store.svelte';

/** Where an app copy is, and so who can change it */
export type Place =
	/** `linked`: the app runs and Keel is linked to it (its settings change through the link) */
	| { readonly at: 'here'; readonly app: InstalledApp; readonly linked?: boolean }
	| { readonly at: 'peer'; readonly peer: Peer; readonly app: PeerApp }
	| { readonly at: 'phone'; readonly session: PhoneSession }
	| { readonly at: 'peer-phone'; readonly peer: Peer; readonly session: PeerSession }
	/** Not connected: what Keel saw last (seenAt null: only known from another copy's pairings) */
	| { readonly at: 'away'; readonly seenAt: number | null };

export interface Copy {
	readonly key: string;
	readonly identifier: string;
	readonly copyId: string;
	readonly kind: Kind;
	/** The device's name in the app */
	readonly name: string;
	readonly dataset: Dataset | null;
	/** Every profile's data set (null: not known, a version from before profiles) */
	readonly profiles: readonly Dataset[] | null;
	/** Its PCs (null: not known yet, e.g. a phone that hasn't answered) */
	readonly pcs: readonly PairedSeen[] | null;
	readonly phones: readonly PairedSeen[];
	/** Its Updates choice (null: not known, or its version can't tell) */
	readonly updates: 'auto' | 'ask' | null;
	/** A PC copy's backup file (null: a phone, or not known: its version has no keel-settings.json) */
	readonly backup: Backup | null;
	/** A PC copy's address and key (null: a phone, or not known) */
	readonly address: PcAddressSeen | null;
	/** Keel syncs for this copy on this PC ("Let Keel sync"; missing: not a copy here) */
	readonly keelSyncs?: boolean;
	readonly place: Place;
	/** Why it can't be changed now ('': it can) */
	readonly locked: string;
	/** (a PC's copy) its Keel makes the changes waiting for it (store `pendingChanges`): one made while it can't be changed waits */
	readonly waits?: boolean;
	/** The device it's on (null: unassigned) */
	readonly device: string | null;
	/** Put on its device by Keel (a PC's own apps), not by the user */
	readonly automatic: boolean;
	/** A newer version is out for it (`to`: its name, null: not known which); null: none, or not known */
	readonly newer?: { readonly to: string | null } | null;
	/** (a phone's copy) its version, as the app shows it (missing: not known) */
	readonly version?: string;
}

export interface Row {
	readonly device: PhysicalDevice;
	readonly cells: Readonly<Record<string, Copy>>;
	/** "This PC", "Connected", "Not connected" … */
	readonly status: string;
	readonly live: boolean;
	/** This PC */
	readonly here?: boolean;
	/** A connected PC whose Keel installs apps (this PC, or one that says so in its inventory) */
	readonly installs?: boolean;
	/** The apps on that PC (also one that hasn't set up its sync yet; a PC's only) */
	readonly present?: readonly string[];
}

export interface Grid {
	readonly columns: readonly KnownApp[];
	readonly rows: readonly Row[];
	/** By app: its copies on no device */
	readonly unassigned: Readonly<Record<string, readonly Copy[]>>;
}

export interface GridInput {
	readonly known: readonly KnownApp[];
	/** This PC's Keel (its id is this PC's device id); null until it's known */
	readonly thisPc: { readonly id: string; readonly name: string } | null;
	/** This PC's IP address on the network (null: not connected) */
	readonly thisIp?: string | null;
	readonly apps: readonly InstalledApp[];
	readonly peers: Readonly<Record<string, Peer>>;
	readonly sessions: readonly PhoneSession[];
	readonly store: StoreData;
	/** Connect is on */
	readonly connected: boolean;
	/** The running apps Keel is linked to, with their state (null: not told yet) */
	readonly links?: Readonly<Record<string, AppStatus | null>>;
	/** Keel installs apps on this PC */
	readonly installsHere?: boolean;
	/** The newer version Keel found for one of this PC's apps (its name; null: none) */
	readonly newerFor?: (app: InstalledApp) => string | null;
	/** An app's latest release, as the apps show their version (null: not known) */
	readonly latestOf?: (identifier: string) => string | null;
}

/** How others reach a PC copy (its app's pairing code, without secrets) */
function addressOf(app: { fingerprint: string | null; tcpPort: number | null; udpPort: number | null; iceUfrag: string | null; icePass: string | null }, ip: string | null | undefined): PcAddressSeen | null {
	if (!ip || !app.fingerprint || !app.tcpPort || !app.udpPort || !app.iceUfrag || !app.icePass) return null;
	return { ip, tcpPort: app.tcpPort, udpPort: app.udpPort, ufrag: app.iceUfrag, pass: app.icePass, fingerprint: app.fingerprint };
}

const pcSettings = (settings: InstalledApp['settings'] | undefined) => ({
	updates: settings?.updates ?? null,
	backup: settings ? { path: settings.backupPath, writtenAt: settings.backupWrittenAt } : null,
	...(settings ? { keelSyncs: settings.keelSyncs === true } : {}),
});

const STATE_LOCK: Record<InstalledApp['state'], (name: string, where: string) => string> = {
	closed: () => '',
	running: (name, where) => `${name} is open on ${where}: close it to change this.`,
	unknown: (name, where) => `Update ${name} on ${where} and open it once, then close it to change this.`,
};

const newer = (to: string | null) => (to === null ? null : { to });

export function buildGrid(input: GridInput): Grid {
	const { known, thisPc, apps, peers, sessions, store } = input;
	const nameOf = (identifier: string) => known.find((k) => k.identifier === identifier)?.name ?? identifier;
	const copies = new Map<string, Copy>();
	/** Copies only heard of (in another copy's pairings): their names, by key */
	const heard = new Map<string, { identifier: string; copyId: string; kind: Kind; name: string }>();
	const assignment = (key: string) => {
		const a = store.assignments[key];
		return a?.device && store.devices[a.device] && !store.devices[a.device]!.gone ? a.device : null;
	};
	const put = (given: Omit<Copy, 'key' | 'device' | 'automatic'> & { device?: string }) => {
		const key = copyKey(given.identifier, given.copyId);
		// (a phone that isn't connected here shows as it will be once its waiting changes are made)
		// (as does another PC's that can't be changed now; this PC's shows what it has: Keel records it as seen)
		const pending = given.kind === 'phone' ? given.place.at === 'peer-phone' || given.place.at === 'away' : given.place.at === 'away' || (given.place.at === 'peer' && given.locked !== '');
		const copy = pending ? withWaiting(given, store, key) : given;
		const automatic = copy.device !== undefined;
		copies.set(key, { ...copy, key, device: copy.device ?? assignment(key), automatic });
		return key;
	};
	/**
	 * A phone's update: a connected phone's own word (it checks the web app itself, which is never
	 * older than the release), else a release newer than the version it showed last
	 */
	const phoneNewer = (identifier: string, version: string | undefined, told: AppVersion | null | undefined) => {
		if (told) return told.update ? { to: told.newVersion } : null;
		const latest = input.latestOf?.(identifier) ?? null;
		return version && latest && isBehind(version, latest) ? { to: latest } : null;
	};
	const versionOf = (app: AppVersion | null | undefined) => (app ? { version: app.version } : {});
	const hear = (identifier: string, list: readonly PairedSeen[] | null, kind: Kind) => {
		for (const p of list ?? []) {
			const key = copyKey(identifier, p.id);
			if (!heard.has(key)) heard.set(key, { identifier, copyId: p.id, kind, name: p.name });
		}
	};

	// this PC's apps
	for (const app of apps) {
		if (!app.deviceId) continue;
		const pcs = app.pcs.map((p) => ({ id: p.id, name: p.name }));
		const phones = app.phones.map((p) => ({ id: p.id, name: p.name }));
		// (a running app Keel is linked to: its settings change through the link; they're shown from its keel-settings.json, which it keeps current)
		const status = app.state === 'running' ? input.links?.[app.identifier] : undefined;
		const linked = status !== undefined && status !== null;
		put({
			identifier: app.identifier,
			copyId: app.deviceId,
			kind: 'pc',
			name: app.deviceName ?? 'PC',
			dataset: app.dataset,
			profiles: app.profiles,
			pcs,
			phones,
			...pcSettings(app.settings),
			address: addressOf(app, input.thisIp),
			place: { at: 'here', app, ...(linked ? { linked } : {}) },
			// (not one whose lock won't clear by closing it)
			waits: !app.error && app.state !== 'unknown',
			newer: newer(input.newerFor?.(app) ?? null),
			locked: app.error ?? STATE_LOCK[app.state](app.name, 'this PC'),
			...(thisPc ? { device: thisPc.id } : {}),
		});
		hear(app.identifier, pcs, 'pc');
		hear(app.identifier, phones, 'phone');
	}
	// the connected Keels' apps
	for (const peer of Object.values(peers)) {
		for (const app of peer.apps) {
			if (!app.deviceId) continue;
			const pcs = app.pcs.map((p) => ({ id: p.id, name: p.name ?? 'PC' }));
			const phones = app.phoneNames ?? app.phones.map((id) => ({ id, name: 'Phone' }));
			put({
				identifier: app.identifier,
				copyId: app.deviceId,
				kind: 'pc',
				name: app.deviceName ?? peer.name,
				dataset: app.dataset ?? null,
				profiles: app.profiles ?? null,
				pcs,
				phones,
				...pcSettings(app.settings),
				address: addressOf(app, peer.ip),
				place: { at: 'peer', peer, app },
				waits: peer.appliesPending === true && app.state !== 'unknown',
				newer: newer(app.newVersion ?? null),
				locked: STATE_LOCK[app.state](nameOf(app.identifier), peer.name),
				device: peer.id,
			});
			hear(app.identifier, pcs, 'pc');
			hear(app.identifier, phones, 'phone');
		}
	}
	// phones connected here, then to other Keels
	for (const session of sessions) {
		const pcs = session.pairings?.map((p) => ({ id: p.pcId, name: p.name })) ?? null;
		put({
			identifier: session.identifier,
			copyId: session.phoneId,
			kind: 'phone',
			name: session.name,
			dataset: session.dataset,
			profiles: session.profiles,
			pcs,
			phones: [],
			updates: session.updates,
			backup: null,
			address: null,
			place: { at: 'phone', session },
			newer: phoneNewer(session.identifier, session.app?.version, session.app),
			...versionOf(session.app),
			locked: session.outdated ? `Update ${nameOf(session.identifier)} on ${session.name} to change it from Keel.` : session.pairings === null ? 'Waiting for the phone…' : '',
		});
		hear(session.identifier, pcs, 'pc');
	}
	for (const peer of Object.values(peers)) {
		for (const session of peer.sessions) {
			const key = copyKey(session.identifier, session.phoneId);
			if (copies.has(key)) continue;
			const pcs = session.pairings?.map((p) => ({ id: p.pcId, name: p.name })) ?? null;
			put({
				identifier: session.identifier,
				copyId: session.phoneId,
				kind: 'phone',
				name: session.name,
				dataset: session.dataset,
				profiles: session.profiles ?? null,
				pcs,
				phones: [],
				updates: session.updates ?? null,
				backup: null,
				address: null,
				place: { at: 'peer-phone', peer, session },
				newer: phoneNewer(session.identifier, session.app?.version, session.app),
				...versionOf(session.app),
				// (changes wait in Keel's device list: that Keel makes them, if its version does)
				locked: peer.appliesPending ? '' : `Update Keel on ${peer.name} to change it from here.`,
			});
			hear(session.identifier, pcs, 'pc');
		}
	}
	// what Keel saw before
	for (const [key, seen] of Object.entries(store.seen)) {
		if (copies.has(key)) continue;
		put({
			identifier: seen.identifier,
			copyId: seen.copyId,
			kind: seen.kind,
			name: seen.name,
			dataset: seen.dataset,
			profiles: seen.profiles ?? null,
			pcs: seen.pcs,
			phones: seen.phones,
			updates: seen.updates ?? null,
			backup: seen.backup ?? null,
			address: seen.address ?? null,
			place: { at: 'away', seenAt: seen.seenAt },
			...(seen.kind === 'pc' ? { waits: seen.waits === true } : {}),
			...(seen.kind === 'phone' ? { newer: phoneNewer(seen.identifier, seen.version, null), ...(seen.version ? { version: seen.version } : {}) } : {}),
			// (a phone's changes wait for it in Keel's device list)
			locked: seen.kind === 'phone' ? '' : away(input.connected),
		});
		hear(seen.identifier, seen.pcs, 'pc');
		hear(seen.identifier, seen.phones, 'phone');
	}
	// only heard of
	for (const [key, h] of heard) {
		if (copies.has(key) || !known.some((k) => k.identifier === h.identifier)) continue;
		put({ ...h, dataset: null, profiles: null, pcs: null, phones: [], updates: null, backup: null, address: null, place: { at: 'away', seenAt: null }, locked: h.kind === 'phone' ? '' : away(input.connected) });
	}

	// rows: the devices with a copy on them (this PC always), by name
	const byDevice = new Map<string, Record<string, Copy>>();
	const unassigned: Record<string, Copy[]> = {};
	for (const copy of copies.values()) {
		if (!known.some((k) => k.identifier === copy.identifier)) continue;
		if (copy.device) {
			const cells = byDevice.get(copy.device) ?? {};
			// (two copies of one app on one device: the live one shows, the other stays unassigned)
			const other = cells[copy.identifier];
			if (!other || (other.place.at === 'away' && copy.place.at !== 'away')) {
				if (other) (unassigned[copy.identifier] ??= []).push({ ...other, device: null });
				cells[copy.identifier] = copy;
			} else {
				(unassigned[copy.identifier] ??= []).push({ ...copy, device: null });
			}
			byDevice.set(copy.device, cells);
		} else {
			(unassigned[copy.identifier] ??= []).push(copy);
		}
	}
	if (thisPc && !byDevice.has(thisPc.id)) byDevice.set(thisPc.id, {});
	const rows: Row[] = [...byDevice.entries()]
		.map(([id, cells]) => {
			const device: PhysicalDevice = store.devices[id] ?? (id === thisPc?.id ? { id, name: thisPc.name, kind: 'pc', at: 0 } : { id, name: peers[id]?.name ?? 'PC', kind: 'pc', at: 0 });
			const values = Object.values(cells);
			const here = id === thisPc?.id;
			const live = here || peers[id] !== undefined || values.some((c) => c.place.at === 'phone' || c.place.at === 'peer-phone');
			const seen = Math.max(0, ...values.map((c) => (c.place.at === 'away' ? (c.place.seenAt ?? 0) : 0)));
			const status = here ? 'This PC' : live ? 'Connected' : seen ? seenText(seen) : 'Not connected';
			const present = here ? apps.map((a) => a.identifier) : (peers[id]?.apps.map((a) => a.identifier) ?? []);
			return { device, cells, status, live, here, installs: here ? input.installsHere === true : peers[id]?.installs === true, present };
		})
		// (this PC first, the others by name)
		.sort((a, b) => Number(b.device.id === thisPc?.id) - Number(a.device.id === thisPc?.id) || a.device.name.localeCompare(b.device.name, undefined, { sensitivity: 'base' }) || a.device.id.localeCompare(b.device.id));
	for (const list of Object.values(unassigned)) list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	return { columns: orderColumns(known, rows, unassigned), rows, unassigned };
}

/**
 * The apps by name, the ones in use (a copy on any device Keel knows, or installed on a PC) before
 * the unused ones (user, 2026-12-16)
 */
function orderColumns(known: readonly KnownApp[], rows: readonly Row[], unassigned: Readonly<Record<string, readonly Copy[]>>): KnownApp[] {
	const used = (id: string) => rows.some((r) => r.cells[id] !== undefined || r.present?.includes(id)) || (unassigned[id]?.length ?? 0) > 0;
	const byName = (a: KnownApp, b: KnownApp) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.identifier.localeCompare(b.identifier);
	return [...known].sort((a, b) => Number(used(b.identifier)) - Number(used(a.identifier)) || byName(a, b));
}

/** Why a PC's copy that isn't connected can't be changed */
function away(connected: boolean): string {
	return connected ? 'That PC isn’t connected: open Keel there.' : 'Turn on Connect (and open Keel on that PC) to change it here.';
}

/** A copy's name for one of its paired devices: the device Keel has it on, else the name it was paired with */
export function pairedName(grid: Grid, identifier: string, paired: PairedSeen): string {
	for (const row of grid.rows) if (row.cells[identifier]?.copyId === paired.id) return row.device.name;
	return paired.name;
}

/** A copy as it will be once the changes waiting for it (store `pendingChanges`) are made, in the order made */
function withWaiting<T extends Pick<Copy, 'name' | 'dataset' | 'pcs' | 'phones' | 'updates' | 'backup'>>(copy: T, store: StoreData, key: string): T {
	const waiting = Object.values(store.pendingChanges ?? {})
		.filter((p) => p.copy === key && !p.done)
		.sort((a, b) => a.made - b.made);
	let next = copy;
	for (const { change } of waiting) {
		const gone = [...(change.remove ?? []), ...(change.unlink ?? [])];
		let pcs = gone.length ? (next.pcs ?? []).filter((p) => !gone.includes(p.id)) : next.pcs;
		const added = [...(change.add ?? []).map((p) => ({ id: String(p['pcId']), name: typeof p['name'] === 'string' ? p['name'] : String(p['pcId']) })), ...(change.link ?? []).map((p) => ({ id: p.id, name: p.name }))];
		for (const p of added) pcs = [...(pcs ?? []).filter((x) => x.id !== p.id), p];
		let phones = next.phones.filter((p) => !(change.unlinkPhone ?? []).includes(p.id));
		for (const p of change.linkPhone ?? []) phones = [...phones.filter((x) => x.id !== p.id), { id: p.id, name: p.name }];
		next = {
			...next,
			pcs,
			phones,
			...(change.name ? { name: change.name } : {}),
			...(change.dataset ? { dataset: change.dataset } : {}),
			...(change.updates ? { updates: change.updates } : {}),
			...(change.backup ? { backup: { path: change.backup.path, writtenAt: next.backup?.writtenAt ?? null } } : {}),
		};
	}
	return next;
}

/** A phone's copy whose changes wait (it isn't connected to this Keel): the Keel it next connects to makes them */
export const waitsForPhone = (c: Copy) => c.kind === 'phone' && (c.place.at === 'peer-phone' || c.place.at === 'away');

/** A change to a copy that can't be made now waits for it (a phone not connected here; a PC whose Keel makes waiting changes) */
export const canWait = (c: Copy) => (c.kind === 'phone' ? waitsForPhone(c) && c.locked === '' : !changeableNow(c) && c.waits === true);

/** Whether a PC copy can be changed now (it's then paired on both sides; else it's only handed over and asks there) */
export const changeableNow = (c: Copy) => c.locked === '' && (c.place.at === 'here' || c.place.at === 'peer');

/**
 * The copies of an app on PCs that a copy could be paired with: those that can be changed now, and
 * those Keel knows the address and key of (handed over: they ask with a code the first time)
 */
export function pairingCandidates(grid: Grid, copy: Copy): Copy[] {
	const all = [...grid.rows.map((r) => r.cells[copy.identifier]), ...(grid.unassigned[copy.identifier] ?? [])].filter((c): c is Copy => c !== undefined);
	return all.filter((c) => c.kind === 'pc' && c.key !== copy.key && (changeableNow(c) || c.address !== null) && !(copy.pcs ?? []).some((p) => p.id === c.copyId));
}

const DAY = 86_400_000;

/** "Seen today", "Seen 3 days ago", "Seen 12/1/2026" */
export function seenText(ms: number, now = Date.now()): string {
	const days = Math.floor(now / DAY) - Math.floor(ms / DAY);
	if (days <= 0) return 'Seen today';
	if (days === 1) return 'Seen yesterday';
	if (days < 7) return `Seen ${days} days ago`;
	return `Seen ${new Date(ms).toLocaleDateString()}`;
}

/** How a cell's status looks: ok (in sync or reachable), warn (to look at), info (open), off (away) */
export type Tone = 'ok' | 'warn' | 'info' | 'off';

/** A cell's status in a word or two, and one line under it */
export function cellStatus(copy: Copy): { readonly text: string; readonly tone: Tone; readonly detail: string } {
	const counts = `${copy.pcs === null ? '?' : copy.pcs.length} PC${copy.pcs?.length === 1 ? '' : 's'}${copy.kind === 'pc' ? ` · ${copy.phones.length} phone${copy.phones.length === 1 ? '' : 's'}` : ''}`;
	const facts = `${profileText(copy)} · ${counts}`;
	const away = copy.place.at === 'away';
	const detail = away ? (copy.place.seenAt ? seenText(copy.place.seenAt) : 'Not seen yet') : facts;
	if (copy.newer) return { text: 'Update available', tone: 'warn', detail };
	switch (copy.place.at) {
		case 'here':
			if (copy.place.app.state === 'running') return { text: 'Open', tone: 'info', detail };
			if (copy.locked) return { text: 'Can’t be changed', tone: 'warn', detail };
			return { text: copy.keelSyncs ? 'Synced by Keel' : 'Closed', tone: 'ok', detail };
		case 'peer':
			if (copy.locked) return { text: 'Open there', tone: 'info', detail };
			return { text: copy.keelSyncs ? 'Synced by Keel' : 'Connected', tone: 'ok', detail };
		case 'phone':
			return { text: 'Connected', tone: 'ok', detail };
		case 'peer-phone':
			return { text: `Via ${copy.place.peer.name}`, tone: 'ok', detail };
		case 'away':
			return { text: 'Away', tone: 'off', detail };
	}
}

/** Where a copy is, in a few words */
export function placeText(copy: Copy): string {
	switch (copy.place.at) {
		case 'here':
			return copy.locked ? (copy.place.app.state === 'running' ? 'Open on this PC' : 'Can’t be changed') : 'Closed on this PC';
		case 'peer':
			return copy.locked ? 'Open there' : 'Connected';
		case 'phone':
			return 'Connected';
		case 'peer-phone':
			return `Connected to ${copy.place.peer.name}`;
		case 'away':
			return copy.place.seenAt ? seenText(copy.place.seenAt) : 'Not seen yet';
	}
}

/**
 * A copy's profiles' names, as the grid shows them. The shown one's record (`dataset`) is the newest
 * (Keel renames it there): its name wins; a list without it is out of date (an app on a version
 * before profiles, which Keel's stand-in gave a list once) and only the shown one is named.
 */
export function profileText(copy: Pick<Copy, 'dataset' | 'profiles'>): string {
	const list = copy.profiles;
	const shown = copy.dataset;
	// (none: the shown one's record stays behind when the last profile is deleted)
	if (list?.length === 0) return 'No profile';
	if (!list || (shown && !list.some((p) => p.id === shown.id))) return shown ? shown.name : 'Profile not known';
	return list.map((p) => (p.id === shown?.id ? shown.name : p.name)).join(', ');
}
