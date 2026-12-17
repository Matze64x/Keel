/**
 * Keel ↔ Keel: the Keels on the user's PCs pair with each other (a code both compare, as the apps'
 * PCs do) and, while both are open with networking on, tell each other which apps they have and
 * pair those apps' copies with each other: each Keel changes only its own PC's apps (while they're
 * closed), at the other's request.
 *
 * The transport is the keel crate's (the same commands and events as the apps' desktop sync: TLS
 * with pinned certificates, mDNS `_keel._tcp`); the messages are Keel's own (version 1):
 *   inventory { name, address, apps }      this PC's apps, sent on connecting and after each change
 *   link { req, identifier, pc }            pair this PC's copy of the app with that PC's (its key)
 *   unlink { req, identifier, pcId }        unpair it
 *   link-phone { req, identifier, phone }   accept this phone in that app (its token's hash)
 *   unlink-phone { req, identifier, phoneId }
 *   edit { req, identifier, name?, dataset? }  rename this PC or the data set in that app (2026-12-11)
 *   rename-keel { req, name }              rename this PC (Keel's own name; 2026-12-11)
 *   done { req, ok, error? }                the answer to the requests above
 *   devices { data }                        Keel's device list (store.svelte.ts), merged (2026-12-11)
 * An inventory since 2026-12-17 says its Keel makes the changes waiting for its phones (`appliesPending`).
 * An inventory since 2026-12-11 also has each app's `dataset`, its PCs' and phones' names, and the
 * phones connected to that Keel (`sessions`). A Keel from before ignores the new messages: a request
 * it doesn't know goes unanswered (NoAnswerError).
 * Phones that connect to Keel's own port are closed; phones are answered in an app's place instead
 * (phones.svelte.ts).
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { log } from 'keel/log';
import { errorMessage } from 'keel/ui';
import { readProfiles, type Dataset, type InstalledApp, type KeelSettingsView } from './apps';
import { readAppVersion, type AppVersion } from './phones.svelte';
import { readProfileChange, type ProfileChange } from './stand-ins.svelte';

const VERSION = 1;
/** How long an answer may take (changing an app's file takes a moment) */
export const ANSWER_MS = 15_000;

type Answer = { kind: 'ok' } | { kind: 'refused'; error: string } | { kind: 'lost' };

/** The other Keel's answer didn't come: it may or may not have done it */
export class NoAnswerError extends Error {
	constructor() {
		super('No answer from that PC: it may have changed its side.');
	}
}

/** The desktop side: Tauri's (a test passes its own) */
export interface Backend {
	invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
	listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void>;
}

const tauri: Backend = { invoke: tauriInvoke, listen };

export interface NetInfo {
	readonly deviceId: string;
	readonly name: string;
	readonly enabled: boolean;
	/** "ip:port" (the first of `addresses`); null: off, or not on a network */
	readonly address: string | null;
	/** Every "ip:port" phones connect to: home network first, then Tailscale */
	readonly addresses?: readonly string[];
}

export interface KeelPc {
	readonly id: string;
	readonly name: string;
	/** It refused this PC (not dialed until it's paired again) */
	readonly refused?: boolean;
}

/** Another PC's copy of an app, as its Keel describes it */
export interface PeerApp {
	readonly identifier: string;
	readonly state: InstalledApp['state'];
	readonly deviceId: string | null;
	readonly deviceName: string | null;
	readonly fingerprint: string | null;
	readonly tcpPort: number | null;
	/** What a phone needs to reach it (as in its QR code) */
	readonly udpPort: number | null;
	readonly iceUfrag: string | null;
	readonly icePass: string | null;
	/** The PCs it's paired with (their ids and keys; names since 2026-12-11) */
	readonly pcs: readonly { readonly id: string; readonly fingerprint: string | null; readonly name?: string }[];
	/** The phones it's paired with (their ids) */
	readonly phones: readonly string[];
	/** The same with their names (since 2026-12-11) */
	readonly phoneNames?: readonly { readonly id: string; readonly name: string }[];
	readonly dataset?: Dataset | null;
	/** Every profile's data set (since 2026-12-15: missing from an older Keel, or not known) */
	readonly profiles?: readonly Dataset[] | null;
	/** Its Keel settings (since step 5: missing from an older Keel) */
	readonly settings?: KeelSettingsView | null;
	/** Its Keel can take a phone (`link-phone`): not one from before that */
	readonly givesPhones?: boolean;
	/** The newer version its Keel found for it (since 2026-12-15; null: none, or not known) */
	readonly newVersion?: string | null;
	/** Its Keel changes its profiles now (`t: 'profiles'`; since 2026-12-15, missing: an older Keel) */
	readonly changesProfiles?: boolean;
}

/** A phone connected to a Keel, as it tells the others */
export interface PeerSession {
	readonly identifier: string;
	readonly phoneId: string;
	readonly name: string;
	readonly pairings: readonly { readonly pcId: string; readonly name: string }[] | null;
	readonly dataset: Dataset | null;
	/** Every profile's data set (since 2026-12-15: missing from an older Keel, or not known) */
	readonly profiles?: readonly Dataset[] | null;
	/** Its Updates choice (null: not known, or a phone that can't tell it) */
	readonly updates?: 'auto' | 'ask' | null;
	/** Its version and whether it found an update (since 2026-12-15) */
	readonly app?: AppVersion | null;
}

/** A connected Keel: its PC and apps */
export interface Peer {
	readonly id: string;
	readonly name: string;
	/** Its IP address on the network (for its apps' addresses) */
	readonly ip: string | null;
	readonly apps: readonly PeerApp[];
	readonly sessions: readonly PeerSession[];
	/** Its Keel installs apps there when asked (`t: 'install'`; since 2026-12-15) */
	readonly installs?: boolean;
	/** Its Keel makes the changes waiting for the phones connected to it (store `pendingChanges`; since 2026-12-17) */
	readonly appliesPending?: boolean;
}

/** A phone another PC's Keel gives this PC's copy of an app (the token's hash: the token goes to the phone only) */
export interface OtherPhone {
	readonly id: string;
	readonly name: string;
	readonly tokenHash: string;
}

/** An app's identity on a PC, to pair another copy with it */
export interface OtherPc {
	readonly id: string;
	readonly name: string;
	readonly fingerprint: string;
	readonly lastAddress: string | null;
}

type Message =
	| { t: 'inventory'; v: number; name: string; ip: string | null; apps: PeerApp[]; sessions?: PeerSession[]; installs?: boolean; appliesPending?: boolean }
	| { t: 'install'; v: number; req: string; identifier: string }
	| { t: 'devices'; v: number; data: unknown }
	| { t: 'edit'; v: number; req: string; identifier: string; name?: string; dataset?: Dataset; updates?: 'auto' | 'ask'; backup?: { path: string | null } }
	| { t: 'rename-keel'; v: number; req: string; name: string }
	| { t: 'link'; v: number; req: string; identifier: string; pc: OtherPc }
	| { t: 'unlink'; v: number; req: string; identifier: string; pcId: string }
	| { t: 'link-phone'; v: number; req: string; identifier: string; phone: OtherPhone }
	| { t: 'unlink-phone'; v: number; req: string; identifier: string; phoneId: string }
	| { t: 'profiles'; v: number; req: string; identifier: string; change: ProfileChange }
	| { t: 'done'; v: number; req: string; ok: boolean; error?: string };

export interface PcPairing {
	readonly code: string;
	readonly peerId: string;
	readonly peerName: string;
	readonly incoming: boolean;
	readonly confirmed: boolean;
}

type PairingEvent = { state: 'code'; code: string; peerId: string; peerName: string; incoming: boolean } | { state: 'done'; peerId: string; peerName: string } | { state: 'failed'; reason: string };

const ipOf = (address: string | null) => address?.replace(/:\d+$/, '') ?? null;

/**
 * Another Keel's app as received: a Keel from before phones were given PCs (2026-12-10) sends no
 * `phones`, `udpPort` or ICE credentials (`givesPhones` false then: it can't take a phone).
 */
function normalized(app: Partial<PeerApp>): PeerApp {
	return {
		identifier: String(app.identifier),
		state: app.state ?? 'unknown',
		deviceId: app.deviceId ?? null,
		deviceName: app.deviceName ?? null,
		fingerprint: app.fingerprint ?? null,
		tcpPort: app.tcpPort ?? null,
		udpPort: app.udpPort ?? null,
		iceUfrag: app.iceUfrag ?? null,
		icePass: app.icePass ?? null,
		pcs: Array.isArray(app.pcs) ? app.pcs : [],
		phones: Array.isArray(app.phones) ? app.phones : [],
		phoneNames: Array.isArray(app.phoneNames) ? app.phoneNames : undefined,
		dataset: app.dataset ?? null,
		profiles: readProfiles(app.profiles),
		settings: app.settings,
		givesPhones: Array.isArray(app.phones),
		newVersion: typeof app.newVersion === 'string' ? app.newVersion.slice(0, 64) : null,
		changesProfiles: app.changesProfiles === true,
	};
}

/** What a Keel tells others about one of this PC's apps */
export function peerApp(app: InstalledApp): PeerApp {
	return {
		identifier: app.identifier,
		state: app.state,
		deviceId: app.deviceId,
		deviceName: app.deviceName,
		fingerprint: app.fingerprint,
		tcpPort: app.tcpPort,
		udpPort: app.udpPort,
		iceUfrag: app.iceUfrag,
		icePass: app.icePass,
		pcs: app.pcs.map((p) => ({ id: p.id, fingerprint: p.fingerprint, name: p.name })),
		phones: app.phones.map((p) => p.id),
		phoneNames: app.phones.map((p) => ({ id: p.id, name: p.name })),
		dataset: app.dataset,
		profiles: app.profiles,
		settings: app.settings,
	};
}

export interface SharedState {
	devices(): unknown;
	sessions(): PeerSession[];
	receiveDevices(data: unknown): void;
}

const NOTHING_SHARED: SharedState = { devices: () => null, sessions: () => [], receiveDevices: () => {} };

export class KeelNet {
	info = $state.raw<NetInfo | null>(null);
	/** Keel installs apps on this PC (told to the other Keels) */
	installs = false;
	/** Whether Keel can change one of this PC's apps' profiles now (its stand-in runs) */
	profilesChangeable: (identifier: string) => boolean = () => false;
	/** Changes one of this PC's apps' profiles (another Keel asked: through the app's stand-in) */
	changeProfiles: (identifier: string, change: ProfileChange) => Promise<void> = () => Promise.reject(new Error('Keel doesn’t sync for this app on that PC.'));
	/** The newer version Keel found for one of this PC's apps (told to the other Keels) */
	newVersionOf: (app: InstalledApp) => string | null = () => null;
	/** Paired Keels */
	pcs = $state.raw<readonly KeelPc[]>([]);
	/** Keels on the network (paired ones too) */
	found = $state.raw<readonly KeelPc[]>([]);
	/** Connected Keels, by id */
	peers = $state.raw<Readonly<Record<string, Peer>>>({});
	pairing = $state.raw<PcPairing | null>(null);
	pairingResult = $state.raw<{ readonly ok: boolean; readonly message: string } | null>(null);
	problem = $state<string | null>(null);
	/** Connected Keels (also before their apps arrived) */
	connected = $state.raw<readonly string[]>([]);
	/** Connected Keels of another version (nothing is exchanged with them), by id: their version */
	incompatible = $state.raw<Readonly<Record<string, number>>>({});

	readonly #connections = new Map<number, { peerId: string; send: (m: Message) => void }>();
	readonly #waiting = new Map<string, { peerId: string; resolve: (answer: Answer) => void }>();
	#settings: Promise<unknown> = Promise.resolve();
	#requests = 0;

	/** This PC's apps now (read when telling other Keels) */
	readonly #apps: () => readonly InstalledApp[];
	/** Loads this PC's apps anew (after another Keel changed one) */
	readonly #changed: () => Promise<void>;
	readonly #backend: Backend;

	/** Keel's device list to share, the phones connected here, and what to do with another Keel's list */
	readonly #shared: SharedState;

	constructor(apps: () => readonly InstalledApp[], changed: () => Promise<void>, backend: Backend = tauri, shared: SharedState = NOTHING_SHARED) {
		this.#apps = apps;
		this.#changed = changed;
		this.#backend = backend;
		this.#shared = shared;
	}

	async #invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
		try {
			return await this.#backend.invoke<T>(command, args);
		} catch (e) {
			throw new Error(errorMessage(e));
		}
	}

	get enabled(): boolean {
		return this.info?.enabled ?? false;
	}

	async start(): Promise<() => void> {
		let waiting: (() => void)[] | null = [];
		const inOrder = (handle: () => void) => (waiting ? waiting.push(handle) : handle());
		const listen = this.#backend.listen;
		const stops = await Promise.all([
			listen<{ conn: number; peerId: string; peerName: string; kind: 'phone' | 'pc' }>('sync-connected', ({ payload }) =>
				inOrder(() => this.#connected(payload.conn, payload.peerId, payload.peerName, payload.kind)),
			),
			listen<{ conn: number; text: string }>('sync-message', ({ payload }) => inOrder(() => this.#message(payload.conn, payload.text))),
			listen<number>('sync-closed', ({ payload }) => inOrder(() => this.#closed(payload))),
			// (the addresses phones connect to, home network first)
			listen<readonly string[]>('sync-address', ({ payload }) => {
				if (this.info && this.enabled) this.info = { ...this.info, address: payload[0] ?? null, addresses: payload };
				this.sendInventory();
			}),
			listen<KeelPc[]>('sync-pcs-found', ({ payload }) => {
				if (this.enabled) this.found = payload;
			}),
			listen<PairingEvent>('sync-pc-pairing', ({ payload }) => {
				if (this.enabled) this.#pairingEvent(payload);
			}),
			listen<{ peerId: string; reason: string }>('sync-pc-refused', ({ payload }) => log.warn('keel', `A PC refused the connection: ${payload.reason}`)),
		]);
		try {
			this.info = await this.#invoke<NetInfo>('sync_start');
			for (const handle of waiting.splice(0)) handle();
			waiting = null;
			await this.refreshPcs();
		} catch (e) {
			this.problem = errorMessage(e);
		}
		return () => stops.forEach((stop) => stop());
	}

	async setEnabled(enabled: boolean): Promise<void> {
		const switched = this.#settings.then(() => this.#invoke<NetInfo>('sync_set_enabled', { enabled }));
		this.#settings = switched.catch(() => undefined);
		this.info = await switched;
		if (!enabled) {
			this.pairing = null;
			this.peers = {};
		}
		await this.refreshPcs();
	}

	async refreshPcs(): Promise<void> {
		const { paired, found } = await this.#invoke<{ paired: KeelPc[]; found: KeelPc[] }>('sync_pcs');
		this.pcs = paired;
		this.found = found;
	}

	/** Other Keels may start pairing only while this is on (the pairing panel is open) */
	setPairingAllowed(allowed: boolean): void {
		this.#settings = this.#settings.then(() => this.#invoke('sync_pc_pairing_allowed', { allowed })).catch(() => undefined);
	}

	async pair(peerId: string): Promise<void> {
		this.pairingResult = null;
		await this.#invoke('sync_pc_pair', { peerId });
	}

	async confirmPairing(): Promise<void> {
		const shown = this.pairing;
		if (!shown) return;
		await this.#invoke('sync_pc_pair_confirm', { code: shown.code });
		if (this.pairing === shown) this.pairing = { ...shown, confirmed: true };
	}

	cancelPairing(): Promise<void> {
		this.pairing = null;
		return this.#invoke('sync_pc_pair_cancel');
	}

	/** Renames this PC (Keel's own name, as other Keels see it) */
	async rename(name: string): Promise<void> {
		this.info = await this.#invoke<NetInfo>('sync_rename', { name });
		this.sendInventory();
	}

	/** "Connect now": the paired PCs not connected are dialed at once */
	async retry(): Promise<void> {
		await this.#invoke('sync_retry');
	}

	async forget(peerId: string): Promise<void> {
		await this.#invoke('sync_forget_pc', { peerId });
		const { [peerId]: _, ...others } = this.peers;
		this.peers = others;
		await this.refreshPcs();
	}

	#pairingEvent(event: PairingEvent): void {
		if (event.state === 'code') {
			this.pairingResult = null;
			this.pairing = { code: event.code, peerId: event.peerId, peerName: event.peerName, incoming: event.incoming, confirmed: false };
			return;
		}
		const shown = this.pairing !== null;
		this.pairing = null;
		if (event.state === 'done') {
			this.pairingResult = { ok: true, message: `Paired with ${event.peerName}.` };
			void this.refreshPcs();
		} else if (shown) {
			this.pairingResult = event.reason ? { ok: false, message: event.reason } : null;
		}
	}

	// ------------------------------------------------------------------ connections

	#connected(conn: number, peerId: string, peerName: string, kind: 'phone' | 'pc'): void {
		if (kind === 'phone') {
			void this.#invoke('sync_close', { conn }).catch(() => undefined);
			return;
		}
		for (const [other, c] of this.#connections) {
			if (c.peerId !== peerId) continue;
			this.#connections.delete(other);
			void this.#invoke('sync_close', { conn: other }).catch(() => undefined);
		}
		let chain: Promise<unknown> = Promise.resolve();
		const send = (m: Message) => void (chain = chain.then(() => this.#invoke('sync_send', { conn, text: JSON.stringify(m) })).catch(() => undefined));
		this.#connections.set(conn, { peerId, send });
		this.#publish();
		log.info('keel', `Connected with Keel on ${peerName}`);
		send(this.#inventory());
		send({ t: 'devices', v: VERSION, data: this.#shared.devices() });
	}

	#closed(conn: number): void {
		const c = this.#connections.get(conn);
		this.#connections.delete(conn);
		if (!c || [...this.#connections.values()].some((o) => o.peerId === c.peerId)) return;
		const { [c.peerId]: _, ...others } = this.peers;
		this.peers = others;
		const { [c.peerId]: __, ...compatible } = this.incompatible;
		this.incompatible = compatible;
		this.#publish();
		// (its answers can't come any more)
		for (const [req, w] of this.#waiting) {
			if (w.peerId !== c.peerId) continue;
			this.#waiting.delete(req);
			w.resolve({ kind: 'lost' });
		}
	}

	#publish(): void {
		this.connected = [...new Set([...this.#connections.values()].map((c) => c.peerId))];
	}

	#inventory(): Message {
		return { t: 'inventory', v: VERSION, name: this.info?.name ?? 'PC', ip: ipOf(this.info?.address ?? null), apps: this.#apps().map((a) => ({ ...peerApp(a), newVersion: this.newVersionOf(a), changesProfiles: this.profilesChangeable(a.identifier) })), sessions: this.#shared.sessions(), installs: this.installs, appliesPending: true };
	}

	/** Tells the connected Keels about Keel's device list (after it changed here) */
	sendDevices(): void {
		const message: Message = { t: 'devices', v: VERSION, data: this.#shared.devices() };
		for (const c of this.#connections.values()) c.send(message);
	}

	/** Tells the connected Keels about this PC's apps (after they changed) */
	sendInventory(): void {
		if (!this.info) return;
		const inventory = this.#inventory();
		for (const c of this.#connections.values()) c.send(inventory);
	}

	#message(conn: number, text: string): void {
		const c = this.#connections.get(conn);
		if (!c) return;
		let m: Message;
		try {
			m = JSON.parse(text) as Message;
		} catch {
			return;
		}
		if (m.v !== VERSION) {
			if (this.incompatible[c.peerId] !== m.v) log.warn('keel', `Keel on that PC is another version (${m.v}, here ${VERSION}): update both`);
			this.incompatible = { ...this.incompatible, [c.peerId]: m.v };
			return;
		}
		switch (m.t) {
			case 'inventory':
				this.peers = {
					...this.peers,
					[c.peerId]: { id: c.peerId, name: m.name, ip: m.ip, apps: (Array.isArray(m.apps) ? m.apps : []).map(normalized), sessions: (Array.isArray(m.sessions) ? m.sessions : []).map((s: PeerSession) => ({ ...s, profiles: readProfiles(s?.profiles), app: readAppVersion(s?.app) })), installs: m.installs === true, appliesPending: m.appliesPending === true },
				};
				return;
			case 'devices':
				this.#shared.receiveDevices(m.data);
				return;
			case 'done':
				this.#waiting.get(m.req)?.resolve(m.ok ? { kind: 'ok' } : { kind: 'refused', error: m.error ?? 'That PC refused.' });
				this.#waiting.delete(m.req);
				return;
			case 'link':
			case 'unlink':
			case 'link-phone':
			case 'unlink-phone':
			case 'edit':
			case 'rename-keel':
			case 'profiles':
			case 'install':
				void this.#change(c, m);
				return;
		}
	}

	/** Another Keel's request to change one of this PC's apps */
	async #change(c: { peerId: string; send: (m: Message) => void }, m: Message & { t: 'link' | 'unlink' | 'link-phone' | 'unlink-phone' | 'edit' | 'rename-keel' | 'profiles' | 'install' }): Promise<void> {
		const from = this.peers[c.peerId]?.name ?? c.peerId;
		const what =
			m.t === 'link'
				? `pair ${m.identifier} with ${m.pc.name} (${m.pc.id})`
				: m.t === 'unlink'
					? `unpair ${m.identifier} from ${m.pcId}`
					: m.t === 'link-phone'
						? `pair ${m.identifier} with the phone ${m.phone.name} (${m.phone.id})`
						: m.t === 'unlink-phone'
							? `unpair ${m.identifier} from the phone ${m.phoneId}`
							: m.t === 'edit'
								? `change ${m.name ? `this PC’s name to “${m.name}”` : m.dataset ? `the data set’s name to “${m.dataset.name}”` : m.updates ? `Updates to ${m.updates}` : `the backup to ${m.backup?.path ?? 'off'}`} in ${m.identifier}`
								: m.t === 'profiles'
									? `change the profiles of ${m.identifier} (${m.change?.op})`
									: m.t === 'install'
										? `install ${m.identifier}`
									: `rename this PC “${m.name}”`;
		try {
			if (m.t === 'link') await this.#invoke('keel_link_pc', { identifier: m.identifier, pc: m.pc });
			else if (m.t === 'unlink') await this.#invoke('keel_forget', { identifier: m.identifier, kind: 'pc', id: m.pcId });
			else if (m.t === 'link-phone') await this.#invoke('keel_link_phone', { identifier: m.identifier, phone: m.phone });
			else if (m.t === 'unlink-phone') await this.#invoke('keel_forget', { identifier: m.identifier, kind: 'phone', id: m.phoneId });
			else if (m.t === 'edit') {
				if (m.name) await this.#invoke('keel_rename', { identifier: m.identifier, name: m.name });
				if (m.dataset) await this.#invoke('keel_rename_dataset', { identifier: m.identifier, dataset: m.dataset });
				if (m.updates || m.backup) {
					await this.#invoke('keel_set_settings', {
						identifier: m.identifier,
						updates: m.updates ?? null,
						backupPath: m.backup?.path ?? null,
						backupOff: m.backup !== undefined && m.backup.path === null,
					});
				}
			} else if (m.t === 'install') {
				await this.#invoke('keel_app_install', { identifier: m.identifier });
			} else if (m.t === 'profiles') {
				const change = readProfileChange(m.change);
				if (!change) throw new Error('That change isn’t valid.');
				await this.changeProfiles(m.identifier, change);
			} else await this.rename(m.name);
			log.info('keel', `At the request of Keel on ${from}: ${what}`);
			c.send({ t: 'done', v: VERSION, req: m.req, ok: true });
		} catch (e) {
			log.warn('keel', `Keel on ${from} asked to ${what}: ${errorMessage(e)}`);
			c.send({ t: 'done', v: VERSION, req: m.req, ok: false, error: errorMessage(e) });
		}
		await this.#changed();
	}

	/**
	 * Asks a connected Keel to change one of its PC's apps. Throws its refusal, or `NoAnswerError`
	 * if the answer didn't come (the connection was lost, or 15 s passed): it may have done it.
	 */
	async request(
		peerId: string,
		message:
			| { t: 'link'; identifier: string; pc: OtherPc }
			| { t: 'unlink'; identifier: string; pcId: string }
			| { t: 'link-phone'; identifier: string; phone: OtherPhone }
			| { t: 'unlink-phone'; identifier: string; phoneId: string }
			| { t: 'edit'; identifier: string; name?: string; dataset?: Dataset; updates?: 'auto' | 'ask'; backup?: { path: string | null } }
			| { t: 'rename-keel'; name: string }
			| { t: 'profiles'; identifier: string; change: ProfileChange }
			| { t: 'install'; identifier: string },
		timeout = ANSWER_MS,
	): Promise<void> {
		const c = [...this.#connections.values()].find((x) => x.peerId === peerId);
		if (!c) throw new Error('That PC isn’t connected any more.');
		const req = `${Date.now()}-${++this.#requests}`;
		const answer = new Promise<Answer>((resolve) => {
			this.#waiting.set(req, { peerId, resolve });
			setTimeout(() => {
				if (this.#waiting.delete(req)) resolve({ kind: 'lost' });
			}, timeout);
		});
		c.send({ ...message, v: VERSION, req } as Message);
		const result = await answer;
		if (result.kind === 'refused') throw new Error(result.error);
		if (result.kind === 'lost') throw new NoAnswerError();
	}
}

/** Another PC's copy of an app, and whether the two copies know each other */
export interface Other {
	readonly peer: Peer;
	readonly theirs: PeerApp;
	/** This PC's copy knows the other's */
	readonly here: boolean;
	/** The other's knows this one */
	readonly there: boolean;
}

/** The connected Keels whose PC has the app (synced at least once there) */
export function othersOf(app: InstalledApp, peers: Readonly<Record<string, Peer>>): Other[] {
	return Object.values(peers).flatMap((peer) => {
		const theirs = peer.apps.find((a) => a.identifier === app.identifier && a.deviceId !== null);
		if (!theirs) return [];
		const here = app.pcs.some((p) => p.id === theirs.deviceId && p.fingerprint === theirs.fingerprint);
		const there = theirs.pcs.some((p) => p.id === app.deviceId && p.fingerprint === app.fingerprint);
		return [{ peer, theirs, here, there }];
	});
}

/** This PC's own changes to its apps (the desktop side's commands) */
export interface LocalApps {
	linkPc(identifier: string, pc: OtherPc): Promise<void>;
	forgetPc(identifier: string, pcId: string): Promise<void>;
}

/**
 * Pairs the app between this PC and the other: there first (its Keel), then here, so the other copy
 * never dials one that doesn't know it yet; if here fails, it's undone there. Throws why it failed.
 */
export async function pairApp(net: KeelNet, local: LocalApps, app: InstalledApp, other: Other): Promise<void> {
	const mine = asOtherPc(app, ipOf(net.info?.address ?? null));
	const its = asOtherPc(other.theirs, other.peer.ip);
	if (!mine || !its) throw new Error('One of the two hasn’t synced yet.');
	let linkedThere = false;
	if (!other.there) {
		try {
			await net.request(other.peer.id, { t: 'link', identifier: app.identifier, pc: mine });
		} catch (e) {
			// (it may have paired its side: undone if it can be, else "paired on one side only" shows it)
			if (e instanceof NoAnswerError) await net.request(other.peer.id, { t: 'unlink', identifier: app.identifier, pcId: mine.id }).catch(() => undefined);
			throw e;
		}
		linkedThere = true;
	}
	if (!other.here) {
		try {
			await local.linkPc(app.identifier, its);
		} catch (e) {
			if (linkedThere) await net.request(other.peer.id, { t: 'unlink', identifier: app.identifier, pcId: mine.id }).catch(() => undefined);
			throw e;
		}
	}
}

/** Unpairs the app between this PC and the other, on both sides */
export async function unpairApp(net: KeelNet, local: LocalApps, app: InstalledApp, other: Other): Promise<void> {
	if (other.there && app.deviceId) await net.request(other.peer.id, { t: 'unlink', identifier: app.identifier, pcId: app.deviceId });
	if (other.here && other.theirs.deviceId) await local.forgetPc(app.identifier, other.theirs.deviceId);
}

/** This PC's copy of an app as another PC's copy pairs with it */
export function asOtherPc(app: { deviceId: string | null; deviceName: string | null; fingerprint: string | null; tcpPort: number | null }, ip: string | null): OtherPc | null {
	if (!app.deviceId || !app.fingerprint) return null;
	return { id: app.deviceId, name: app.deviceName ?? 'PC', fingerprint: app.fingerprint, lastAddress: ip && app.tcpPort ? `${ip}:${app.tcpPort}` : null };
}

export { ipOf };
