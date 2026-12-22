/**
 * Syncing in the desktop app: phones and other PCs connect to the Rust side (the app's
 * `src-tauri/src/sync`), which hands this window authenticated connections; the sync itself runs
 * here (`SyncManager`). Also pairing (QR codes for phones, a code to compare for PCs), the paired
 * devices and this PC's name.
 *
 * The Rust side's commands (`sync_start`, `sync_set_enabled`, `sync_pairing_start`,
 * `sync_pairing_stop`, `sync_phones`, `sync_forget`, `sync_rename`, `sync_send`, `sync_close`,
 * `sync_pcs`, `sync_pc_pair`, `sync_pc_pair_confirm`, `sync_pc_pair_cancel`,
 * `sync_pc_pairing_allowed`, `sync_forget_pc`) and events (`sync-connected`, `sync-message`,
 * `sync-closed`, `sync-paired`, `sync-address`, `sync-pcs-found`, `sync-pc-pairing`,
 * `sync-pc-refused`) keep their names and arguments: the desktop app bundles this code with its
 * Rust side, both must match.
 *
 * Keel's desktop app on this PC (2026-12-12) is linked to the running app (the crate's
 * `sync::local`: event `keel-local`, command `keel_local_send`) and sends lines of JSON:
 *   to the app:    { t: 'connect', on }   Keel's Connect switch: the app's sync follows it
 *                  { t: 'settings', updates?, backupPath? }   changed in Keel (a new backup path: written at once)
 *                  { t: 'backup', n }   "Write now" in Keel: every profile's backup file (2026-12-16)
 *   to Keel:       { t: 'status', v: 1, enabled, updates, backupPath, backupNow }   on connecting and after each
 *                  change (`backupNow`: it takes `backup`); the answer to `backup` adds `backupDone: n`
 *                  (and `backupError` if it failed)
 */
import { log } from '../log';
import { keelLink, KeelUnavailableError, type KeelMode, type KeelTransport } from '../desktop/keel-link';
import { typedIp, type AddressKind } from './addresses';
import type { SyncStartup } from './phone-sync.svelte';
import { backupPathProblem } from '../desktop/paths';
import { errorMessage } from '../ui/errors';
import { notices } from '../ui/notice-list.svelte';
import { SyncManager, type ManagerState } from './manager.svelte';
import { checkNames, type SyncNames, type SyncOptions } from './options';
import { profilesMirror, profilesOf } from './profiles-mirror';
import type { Dataset } from './types';

export interface DesktopInfo {
	readonly deviceId: string;
	readonly name: string;
	/** Networking is on (off at every start) */
	readonly enabled: boolean;
	/** "ip:port" phones connect to (the first of `addresses`); null: off, or not on a network */
	readonly address: string | null;
	/** Every "ip:port" phones connect to: home network first, then Tailscale (missing before 2026-12-13) */
	readonly addresses?: readonly string[];
	/** Requests to sync from devices that aren't paired are refused without asking (missing before 2026-12-13) */
	readonly refuseRequests?: boolean;
	/** Whether sync is on when the app starts (missing before 2026-12-13: always off) */
	readonly startup?: SyncStartup;
	/** Sync was on when it was last switched (for `startup` "last") */
	readonly lastEnabled?: boolean;
	/** The data set as mirrored in sync.json (Keel's desktop app may have renamed it); missing before 2026-12-11 */
	readonly dataset?: Dataset | null;
}

export interface PairedPhone {
	readonly id: string;
	readonly name: string;
	/** Unix seconds */
	readonly pairedAt: number;
}

export interface PairedPc {
	readonly id: string;
	readonly name: string;
	/** Unix seconds */
	readonly pairedAt: number;
	/** It refused this PC: not asked again until "Ask again" (missing before 2026-12-11) */
	readonly refused?: boolean;
	/** Where it can be reached (missing before 2026-12-13) */
	readonly addresses?: readonly PcAddressInfo[];
	/** An address it has that wasn't kept: all its addresses are pinned */
	readonly waitingAddress?: string | null;
	/** The address it's connected over now */
	readonly connectedAddress?: string | null;
}

/** A paired PC's address, as the crate describes it */
export interface PcAddressInfo {
	/** "ip:port" */
	readonly address: string;
	readonly kind: AddressKind | null;
	/** The priority it's tried with (lower first) */
	readonly priority: number | null;
	/** The user set the priority (else the kind's default) */
	readonly customPriority: boolean;
	readonly pinned: boolean;
	/** Unix seconds, 0: never */
	readonly lastUsed: number;
	/** When the PC last said it has it, or it was used (Unix seconds; missing before 2026-12-14) */
	readonly lastSeen?: number;
}

/** A device the user blocked: its requests are refused without asking */
export interface BlockedDevice {
	readonly id: string;
	readonly name: string;
	readonly kind: 'phone' | 'pc';
	/** Unix seconds */
	readonly blockedAt: number;
}

/**
 * Asking: a PC that knows this one (it was handed this PC, e.g. by Keel's desktop app) asks to sync,
 * or this PC asks one it was handed. Both screens show the code; the asked PC's user decides.
 */
export interface Asked {
	/** A PC asks (over Keel's PC connection), or a phone (`conn`: its connection) */
	readonly kind: 'pc' | 'phone';
	readonly conn?: number;
	readonly code: string;
	readonly peerId: string;
	readonly peerName: string;
	/** A paired device has that name: the one asking may pose as it (compare carefully) */
	readonly sameName: boolean;
	/** A phone is paired under that id: accepting gives the asking one its pairing (its stored name) */
	readonly replaces?: string | null;
}

/** This PC asking a PC it was handed */
export interface Asking {
	readonly code: string;
	readonly peerId: string;
	readonly peerName: string;
}

type AskEvent =
	| { state: 'asked'; code: string; peerId: string; peerName: string; sameName: boolean }
	| { state: 'asking'; code: string; peerId: string; peerName: string }
	| { state: 'accepted'; peerId: string; peerName: string }
	| { state: 'refused'; peerId: string; peerName: string }
	| { state: 'ended'; peerId: string; reason: string };

/** A PC running the app on the network */
export interface FoundPc {
	readonly id: string;
	readonly name: string;
}

/** Pairing with another PC: both screens show the code until both users confirmed it */
export interface PcPairing {
	readonly code: string;
	readonly peerId: string;
	readonly peerName: string;
	/** Started on the other PC */
	readonly incoming: boolean;
	/** Confirmed here; waiting for the other PC */
	readonly confirmed: boolean;
}

type PairingEvent =
	| { state: 'code'; code: string; peerId: string; peerName: string; incoming: boolean }
	| { state: 'done'; peerId: string; peerName: string }
	| { state: 'failed'; reason: string };

export interface PairingQr {
	readonly payload: string;
	readonly svg: string;
	readonly seconds: number;
}

async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	try {
		return await invoke<T>(command, args);
	} catch (e) {
		throw new Error(errorMessage(e));
	}
}

/** The user's answer to a device asking to sync */
export type AskAnswer = 'accept' | 'ignore' | 'block';

export class DesktopSync<D extends object, S> {
	readonly #options: SyncOptions<D, S>;
	/** The app's names (literal) */
	readonly names: SyncNames;
	readonly manager: SyncManager<D, S>;
	info = $state.raw<DesktopInfo | null>(null);
	phones = $state.raw<readonly PairedPhone[]>([]);
	/** The devices the user blocked */
	blocked = $state.raw<readonly BlockedDevice[]>([]);
	pcs = $state.raw<readonly PairedPc[]>([]);
	/** PCs on the network (paired ones too) */
	found = $state.raw<readonly FoundPc[]>([]);
	pcPairing = $state.raw<PcPairing | null>(null);
	/** Devices asking to sync with this PC (the sync switch shows the first: Accept / Refuse) */
	askedList = $state.raw<readonly Asked[]>([]);
	/** This PC asking a PC it was handed (the sync switch shows the code) */
	asking = $state.raw<Asking | null>(null);
	/** The PC a pairing was started with here, until both show the code */
	pcPairingStarting = $state<string | null>(null);
	/** How the last PC pairing ended (null while none ended, or once seen) */
	pcPairingResult = $state.raw<{ readonly ok: boolean; readonly message: string } | null>(null);
	/** Why syncing couldn't start */
	problem = $state<string | null>(null);
	readonly #connections = new Map<number, { peerId: string; receive: (text: string) => void; closed: () => void }>();
	/** Switching networking and the pairing gate: one after the other (separate invokes can overtake each other) */
	#settings: Promise<unknown> = Promise.resolve();
	/** Called when a phone was paired (e.g. to close the QR code) */
	onPaired: ((name: string) => void) | null = null;

	constructor(options: SyncOptions<D, S>) {
		this.names = checkNames(options.names);
		this.#options = options;
		this.manager = new SyncManager(options, () => ({ id: this.info!.deviceId, name: this.info!.name, kind: 'pc' }));
	}

	/**
	 * Keel's desktop app syncs for this app (its keel-settings.json says `keelSyncs`, and Keel is
	 * linked): the sync commands and events go through Keel (`KeelTransport`), and this window runs
	 * the sync rounds on the connections Keel hands it. Else (null) the app's own Rust side serves.
	 */
	#keel: KeelTransport | null = null;
	/** Whether Keel syncs for this app (its setting, "Let Keel sync") */
	keelSyncs = $state(false);
	/**
	 * Sync runs through Keel (it syncs for this app): it's on whenever Keel's Connect is, and only
	 * Keel switches it (`keelActive`: it runs now; else `problem` says why not)
	 */
	viaKeel = $state(false);

	/** A sync command: the app's own Rust side, or Keel's for this app */
	#call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
		return this.#keel ? this.#keel.call<T>(command, args) : invoke<T>(command, args);
	}

	/**
	 * This window is Keel's client (a Keel that knows it: client-server): Keel holds the data and
	 * runs the sync rounds, and this window shows Keel's state and passes on the user's answers. Else,
	 * with an older Keel, the window takes over Keel's connections and runs the rounds (`attach`).
	 */
	#client = false;

	/** The window takes part in Keel's syncing for the app: as its client, or by taking over the connections (an older Keel) */
	async #takeOver(): Promise<void> {
		if (this.#client) {
			// (Keel's stand-in syncs: the screens show its state, and the user's choices go to it)
			this.manager.remote = (action) => void invoke('keel_local_send', { text: JSON.stringify({ t: 'sync-action', action: action.t, peerId: action.peerId }) }).catch(() => undefined);
			await this.#keel?.call('keel_client');
		} else await this.#keel?.attach();
	}

	/** Listens for phones, then starts the endpoint. Returns the function that stops listening. */
	async start(): Promise<() => void> {
		const { listen: tauriListen } = await import('@tauri-apps/api/event');
		await keelLink.start().catch((e: unknown) => log.warn('sync', `Can’t hear Keel’s desktop app: ${errorMessage(e)}`));
		// (decided once for the window: its data goes the same way, keel/workspace's desktopBackend)
		let mode: KeelMode | 'unavailable';
		try {
			mode = await keelLink.mode();
		} catch (e) {
			if (!(e instanceof KeelUnavailableError)) throw e;
			mode = 'unavailable';
		}
		this.keelSyncs = mode !== 'off';
		// (Keel holds this app's ports: the app never serves by itself then, even while Keel isn't there)
		if (this.keelSyncs) {
			this.#keel = keelLink.transport;
			this.viaKeel = true;
			log.info('sync', 'Keel’s desktop app syncs for this app');
			// (the app's own networking may still run from before the window started anew: Keel holds the ports now)
			await invoke('sync_set_enabled', { enabled: false }).catch(() => undefined);
			if (mode === 'unavailable') log.warn('sync', 'Keel syncs for this app, but it isn’t running');
			else {
				this.#client = mode === 'client';
				this.keelLinked = true;
				log.info('sync', this.#client ? 'This window is Keel’s client: Keel holds the data and syncs it' : 'An older Keel: this window runs the sync on its connections');
			}
		}
		const keel = this.#keel;
		// (the networking's events: from Keel, or from the app's own Rust side)
		const listen = (keel ? (event: string, handler: (e: { payload: unknown }) => void) => keel.listen(event, handler) : tauriListen) as typeof tauriListen;
		// a phone may connect before `sync_start` answered (this PC's id isn't known yet): its events
		// wait until then, in order
		let waiting: (() => void)[] | null = [];
		const inOrder = (handle: () => void) => (waiting ? waiting.push(handle) : handle());
		const stops = await Promise.all([
			listen<{ conn: number; peerId: string; peerName: string; kind: 'phone' | 'pc' }>('sync-connected', ({ payload }) => {
				log.info('sync', `${payload.kind === 'phone' ? 'Phone' : 'PC'} ${payload.peerName} connected (connection ${payload.conn})`);
				inOrder(() => this.#connected(payload.conn, payload.peerId, payload.kind === 'phone'));
			}),
			listen<{ conn: number; text: string }>('sync-message', ({ payload }) => inOrder(() => this.#connections.get(payload.conn)?.receive(payload.text))),
			listen<number>('sync-closed', ({ payload }) =>
				inOrder(() => {
					log.info('sync', `Connection ${payload} closed`);
					this.#connections.get(payload)?.closed();
					this.#connections.delete(payload);
				}),
			),
			listen<{ phoneId: string; phoneName: string }>('sync-paired', ({ payload }) => {
				log.info('sync', `Paired with the phone ${payload.phoneName}`);
				void this.refreshPhones();
				this.onPaired?.(payload.phoneName);
			}),
			// (Keel's answers and events for the sync go to the transport at once, not behind the start)
			Promise.resolve(keelLink.onOther((event, text) => inOrder(() => void this.#fromKeel(event, text)))),
			// (late events of a stopped instance don't count once networking is off)
			// (the addresses phones connect to; one address or null before 2026-12-13)
			listen<readonly string[] | string | null>('sync-address', ({ payload }) => {
				if (!this.enabled) return;
				const addresses = Array.isArray(payload) ? payload : payload ? [payload as string] : [];
				log.info('sync', addresses.length > 0 ? `Network addresses now ${addresses.join(', ')}` : 'Not connected to a network: not reachable');
				this.info = { ...this.info!, address: addresses[0] ?? null, addresses };
				void this.refreshPcs();
			}),
			listen<FoundPc[]>('sync-pcs-found', ({ payload }) => {
				if (!this.enabled) return;
				log.info('sync', `PCs on the network: ${payload.map((pc) => pc.name).join(', ') || 'none'}`);
				this.found = payload;
			}),
			listen<PairingEvent>('sync-pc-pairing', ({ payload }) => {
				if (this.enabled) this.#pairingEvent(payload);
			}),
			listen<AskEvent>('sync-pc-ask', ({ payload }) => {
				if (this.enabled) this.#askEvent(payload);
			}),
			listen<{ conn: number; phoneId: string; phoneName: string; code: string; sameName: boolean; replaces?: string | null }>('sync-phone-ask', ({ payload }) => {
				if (!this.enabled) return;
				log.info('sync', `Phone ${payload.phoneName} asks to sync`);
				this.#addAsked({ kind: 'phone', conn: payload.conn, code: payload.code, peerId: payload.phoneId, peerName: payload.phoneName, sameName: payload.sameName, replaces: payload.replaces ?? null });
			}),
			listen<number>('sync-phone-ask-ended', ({ payload }) => {
				this.askedList = this.askedList.filter((a) => !(a.kind === 'phone' && a.conn === payload));
			}),
			// (Keel's stand-in's state, while this window is its client)
			listen<ManagerState>('keel-sync-state', ({ payload }) => {
				if (this.#client && this.keelActive) this.manager.mirror(payload);
			}),
			// (why Keel can't sync the app's data now, e.g. its version doesn't hand Keel its module: null once it can)
			listen<string | null>('keel-standin-problem', ({ payload }) => {
				if (!this.#client || !this.keelActive) return;
				if (payload) log.warn('sync', `Keel can’t sync the data: ${payload}`);
				this.problem = payload;
			}),
			listen<{ peerId: string; reason: string }>('sync-pc-refused', ({ payload }) => {
				log.warn('sync', `A PC refused the connection: ${payload.reason}`);
				this.manager.setProblem(payload.peerId, payload.reason);
			}),
		]);
		try {
			this.info = await this.#call<DesktopInfo>('sync_start');
			log.info('sync', `Sync ready on ${this.info.name}`);
			for (const handle of waiting.splice(0)) handle();
			waiting = null;
			// (Keel may have linked before this window listened: its welcome event is gone)
			if (!this.keelLinked && (await invoke<boolean>('keel_local_linked').catch(() => false))) await this.#fromKeel('connected');
			// (Keel hands this window the connections there are: it runs their sync from now on)
			if (this.#keel && !this.keelActive) {
				this.keelActive = true;
				await this.#takeOver();
			}
			// on at the start, if the user chose so: unless Keel is linked (then its Connect switch decides)
			const startup = this.info.startup ?? 'off';
			if (!this.#keel && !this.keelLinked && !this.info.enabled && (startup === 'on' || (startup === 'last' && this.info.lastEnabled))) {
				log.info('sync', `Sync on at the start (${startup === 'on' ? 'always' : 'as last time'})`);
				await this.setEnabled(true).catch(() => undefined);
			}
			void this.#mirrorDataset();
			await Promise.all([this.refreshPhones(), this.refreshPcs(), this.refreshBlocked().catch(() => undefined)]);
		} catch (e) {
			// (not taken over; Keel's Connect is off: asking to take over gets its `paused`, with the reason to show)
			this.keelActive = false;
			if (this.#keel && this.keelLinked) void this.#takeOver().catch(() => undefined);
			// (Keel isn't linked yet: the app takes over once it links, `#keelLink`)
			this.problem = this.#keel && !this.keelLinked ? `Keel syncs ${this.names.appName} on this PC, but it isn’t running. Start Keel.` : e instanceof Error ? e.message : String(e);
			log.error('sync', `Sync can’t start: ${this.problem}`);
		}
		const stopMirroring = this.#options.workspace.onDatasetChange?.(() => void this.#mirrorDataset()) ?? (() => {});
		const stopProfiles = profilesOf(this.#options.workspace)?.onProfilesChange(() => void this.#mirrorProfiles()) ?? (() => {});
		return () => {
			for (const stop of stops) stop();
			stopMirroring();
			stopProfiles();
			this.manager.stop();
		};
	}

	#connected(conn: number, peerId: string, isPhone: boolean): void {
		// (a newer connection to the same device replaces an older one: never two sessions with one base)
		for (const [other, c] of this.#connections) {
			if (c.peerId !== peerId) continue;
			// (the same connection again, e.g. Keel naming it twice while handing it over: kept as it is)
			if (other === conn) return;
			c.closed();
			this.#connections.delete(other);
			void this.#call('sync_close', { conn: other }).catch(() => undefined);
		}
		// one message after the other: separate invokes could overtake each other
		let chain: Promise<unknown> = Promise.resolve();
		const handlers = this.manager.attach(
			{
				peerId,
				send: (text) => void (chain = chain.then(() => this.#call('sync_send', { conn, text })).catch(() => undefined)),
				close: () => void (chain = chain.then(() => this.#call('sync_close', { conn })).catch(() => undefined)),
			},
			isPhone,
		);
		this.#connections.set(conn, { peerId, ...handlers });
	}

	async refreshPhones(): Promise<void> {
		this.phones = await this.#call<PairedPhone[]>('sync_phones');
	}

	startPairing(): Promise<PairingQr> {
		return this.#call<PairingQr>('sync_pairing_start');
	}

	stopPairing(): Promise<void> {
		return this.#call('sync_pairing_stop');
	}

	/** Unpairs a phone: it can't connect any more until it's paired again. */
	async forget(phoneId: string): Promise<void> {
		await this.#call('sync_forget', { phoneId });
		this.manager.forgetDevice(phoneId);
		await this.#options.workspace.forgetPeer(phoneId);
		await this.refreshPhones();
	}

	get enabled(): boolean {
		return this.info?.enabled ?? false;
	}

	/**
	 * Keeps the data set's mirror in sync.json current, for Keel's desktop app, and takes a newer name
	 * Keel left there while the app was closed. Quiet if it can't (an older desktop side, data not loaded).
	 */
	async #mirrorDataset(): Promise<void> {
		void this.#mirrorProfiles();
		const store = this.#options.workspace;
		const mirrored = this.info?.dataset;
		try {
			if (mirrored && store.adoptDataset && (await store.adoptDataset(mirrored))) log.info('sync', `Data set renamed “${mirrored.name}” in Keel`);
			const dataset = store.dataset;
			if (!dataset) return;
			const info = await this.#call<DesktopInfo>('sync_set_dataset', { dataset: { id: dataset.id, name: dataset.name, renamedAt: dataset.renamedAt } });
			if (this.info) this.info = { ...this.info, dataset: info.dataset ?? null };
			// (Keel's newer name stayed there: taken now)
			const kept = info.dataset;
			if (kept && kept.id === dataset.id && kept.renamedAt > dataset.renamedAt && store.adoptDataset) await store.adoptDataset(kept);
		} catch (e) {
			log.info('sync', `Data set not mirrored for Keel: ${errorMessage(e)}`);
		}
	}

	/** What `#mirrorProfiles` mirrored last (the same isn't written again) */
	#profilesMirrored: string | null = null;

	/** Keeps every profile's data set mirrored in sync.json, for Keel's grid. Quiet if it can't (an older desktop side). */
	async #mirrorProfiles(): Promise<void> {
		const workspace = profilesOf(this.#options.workspace);
		if (!workspace) return;
		const profiles = profilesMirror(workspace);
		const text = JSON.stringify(profiles);
		if (profiles === null || text === this.#profilesMirrored) return;
		this.#profilesMirrored = text;
		// (one after the other: a later list never lands before an earlier one)
		const run = this.#profilesQueue.then(async () => {
			try {
				await this.#call('sync_set_profiles', { profiles });
			} catch (e) {
				if (this.#profilesMirrored === text) this.#profilesMirrored = null;
				log.info('sync', `Profiles not mirrored for Keel: ${errorMessage(e)}`);
			}
		});
		this.#profilesQueue = run;
		await run;
	}
	#profilesQueue: Promise<void> = Promise.resolve();

	#askEvent(event: AskEvent): void {
		switch (event.state) {
			case 'asked':
				log.info('sync', `PC ${event.peerName} asks to sync`);
				this.#addAsked({ kind: 'pc', code: event.code, peerId: event.peerId, peerName: event.peerName, sameName: event.sameName });
				return;
			case 'asking':
				log.info('sync', `Asking PC ${event.peerName} to sync`);
				this.asking = { code: event.code, peerId: event.peerId, peerName: event.peerName };
				return;
		}
		this.askedList = this.askedList.filter((a) => !(a.kind === 'pc' && a.peerId === event.peerId));
		if (this.asking?.peerId === event.peerId) this.asking = null;
		if (event.state === 'accepted') {
			notices.info(`Syncing with ${event.peerName} from now on.`);
			void this.refreshPcs();
		} else if (event.state === 'refused') {
			notices.info(`${event.peerName} refused to sync with this PC.`);
			void this.refreshPcs();
		}
	}

	/** The device asking first (the one shown) */
	get asked(): Asked | null {
		return this.askedList[0] ?? null;
	}

	#addAsked(asked: Asked): void {
		// (the same device again replaces its earlier ask)
		this.askedList = [...this.askedList.filter((a) => !(a.kind === asked.kind && a.peerId === asked.peerId)), asked];
	}

	/** The user's answer to the device asking first (`asked`): accept it, ignore it (it may ask
	 * again after a pause) or block it (refused without asking until unblocked) */
	async answerAsk(answer: AskAnswer): Promise<void> {
		const shown = this.asked;
		if (!shown) return;
		this.askedList = this.askedList.filter((a) => a !== shown);
		const done = { accept: 'Accepted', ignore: 'Ignored', block: 'Blocked' }[answer];
		log.info('sync', `${done} ${shown.kind === 'phone' ? 'phone' : 'PC'} ${shown.peerName}`);
		if (shown.kind === 'phone') await this.#call('sync_phone_answer', { conn: shown.conn, code: shown.code, answer });
		else await this.#call('sync_pc_answer', { code: shown.code, answer });
		void (shown.kind === 'phone' ? this.refreshPhones() : this.refreshPcs());
		if (answer === 'block') void this.refreshBlocked();
	}

	/** Asks a PC that refused this one again */
	async askAgain(peerId: string): Promise<void> {
		await this.#call('sync_pc_ask_again', { peerId });
		await this.refreshPcs();
	}

	/** Keel's desktop app on this PC is linked: it switches sync and changes the settings it manages */
	keelLinked = $state(false);

	/**
	 * Keel syncs for this app and its link closed (Keel quit) or came back: the connections were
	 * Keel's, so they're gone here; back, Keel hands this window the ones there are again.
	 */
	async #keelLink(linked: boolean): Promise<void> {
		if (!linked) {
			return this.#keelPaused(`Keel’s desktop app closed: ${this.names.appName} syncs again once it runs.`);
		}
		// (taken over already: once is enough, whatever told this window again)
		if (this.keelActive) return;
		this.keelActive = true;
		this.problem = null;
		try {
			// (a window that started while Keel wasn't there learns now whether it's Keel's client)
			if (!this.#client) this.#client = (await keelLink.mode()) === 'client';
			this.info = await this.#call<DesktopInfo>('sync_start');
			await this.#takeOver();
		} catch (e) {
			// (not taken over: the next `resume` or link tries again)
			this.keelActive = false;
			this.problem = `Can’t sync through Keel: ${errorMessage(e)}`;
			log.warn('sync', this.problem);
			return;
		}
		await Promise.all([this.refreshPhones(), this.refreshPcs()]).catch(() => undefined);
	}

	/** This window runs the sync of the connections Keel holds for the app (it attached) */
	keelActive = $state(false);

	/** Keel doesn't run the networking for this app now: the connections (Keel's) are gone here */
	#keelPaused(problem: string): void {
		this.keelActive = false;
		// (Keel's stand-in's state no longer holds: no connections, nothing to choose)
		if (this.#client) this.manager.mirror({ connections: [], problems: {}, unrelated: {}, lastSynced: this.manager.lastSynced });
		for (const [conn, c] of this.#connections) {
			c.closed();
			this.#connections.delete(conn);
		}
		this.problem = problem;
		log.warn('sync', problem);
	}

	/**
	 * "Let Keel sync": Keel's desktop app syncs for this app from now on, or the app itself again.
	 * Keel decides and makes the switch (it writes the setting, takes or frees the ports, and tells
	 * this window, which starts anew); an error if Keel isn't linked.
	 */
	async setKeelSyncs(on: boolean): Promise<void> {
		// (Keel isn't there, e.g. uninstalled: the app turns it off by itself, and syncs itself again)
		if (!this.keelLinked && !on) {
			const text = await invoke<string | null>('keel_settings_read').catch(() => null);
			const settings = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			await invoke('keel_settings_write', { text: JSON.stringify({ ...settings, keelSyncs: false }) });
			log.info('sync', 'Keel no longer syncs for this app (changed here: Keel isn’t running)');
			location.reload();
			return;
		}
		if (!this.keelLinked) throw new Error('Open Keel to change this.');
		await invoke('keel_local_send', { text: JSON.stringify({ t: 'keel-syncs', on }) });
		log.info('sync', on ? 'Asked Keel to sync for this app' : 'Asked Keel to stop syncing for this app');
	}

	async #fromKeel(event: 'connected' | 'message' | 'closed', text?: string): Promise<void> {
		if (event !== 'message') {
			this.keelLinked = event === 'connected';
			if (this.keelLinked) log.info('sync', 'Keel’s desktop app is linked');
			if (this.#keel) return this.#keelLink(event === 'connected');
			if (this.keelLinked) await this.#tellKeel();
			return;
		}
		let message: { t?: unknown; on?: unknown; updates?: unknown; backupPath?: unknown; n?: unknown };
		try {
			message = JSON.parse(text ?? '') as typeof message;
		} catch {
			return;
		}
		// (Keel syncs for this app, but doesn't run now (its Connect is off), or runs again)
		if (this.#keel && message.t === 'paused') return this.#keelPaused(`Keel’s Connect is off: ${this.names.appName} syncs once it’s on.`);
		if (this.#keel && message.t === 'resume') return this.#keelLink(true);
		// (Keel took over syncing for this app, or let go of it: the window starts anew that way, the
		// app's own networking off first: Keel holds the ports now)
		const mode = (message as { keel?: unknown }).keel;
		if (message.t === 'mode' && typeof mode === 'boolean' && mode !== (this.#keel !== null)) {
			log.info('sync', mode ? 'Keel syncs for this app now: starting anew' : 'Keel no longer syncs for this app: starting anew');
			if (mode) await invoke('sync_set_enabled', { enabled: false }).catch(() => undefined);
			location.reload();
			return;
		}
		try {
			if (message.t === 'connect' && typeof message.on === 'boolean' && !this.#keel) {
				if (message.on !== (this.info?.enabled ?? false)) {
					log.info('sync', `Keel turns sync ${message.on ? 'on' : 'off'}`);
					await this.setEnabled(message.on);
				}
			} else if (message.t === 'settings') {
				const settings = this.#options.settings;
				if ((message.updates === 'auto' || message.updates === 'ask') && settings && message.updates !== settings.updates) {
					log.info('sync', `Keel sets Updates to ${message.updates === 'auto' ? 'Automatic' : 'Manual'}`);
					await settings.setUpdates(message.updates);
				}
				if (typeof message.backupPath === 'string' && backupPathProblem(message.backupPath)) {
					log.warn('sync', `Keel’s backup file isn’t taken: ${backupPathProblem(message.backupPath)}`);
				} else if ((typeof message.backupPath === 'string' || message.backupPath === null) && settings?.setBackupPath && message.backupPath !== settings.backupPath) {
					log.info('sync', `Keel sets the backup file: ${message.backupPath ?? 'none'}`);
					await settings.setBackupPath(message.backupPath);
					// (every profile's file goes to the new place at once, not only at its next change)
					if (message.backupPath !== null) await this.#backupAll();
				}
			} else if (message.t === 'backup' && typeof message.n === 'number') {
				log.info('sync', 'Keel asks to write the backup files');
				const error = await this.#backupAll();
				return await this.#tellKeel({ backupDone: message.n, ...(error ? { backupError: error } : {}) });
			}
		} catch (e) {
			log.warn('sync', `Can’t do what Keel asked: ${errorMessage(e)}`);
		}
		await this.#tellKeel();
	}

	/** Writes every profile's backup file; returns the failure, if any */
	async #backupAll(): Promise<string | null> {
		try {
			await this.#options.workspace.backupAll?.();
			return null;
		} catch (e) {
			const error = errorMessage(e);
			log.warn('sync', `Can’t write the backup files: ${error}`);
			return error;
		}
	}

	/** This app's state, for Keel's grid (nothing if Keel isn't linked); `extra`: the answer to a request */
	async #tellKeel(extra: Record<string, unknown> = {}): Promise<void> {
		if (!this.keelLinked) return;
		const settings = this.#options.settings;
		const status = {
			t: 'status',
			v: 1,
			enabled: this.info?.enabled ?? false,
			updates: settings?.updates ?? null,
			backupPath: settings?.backupPath ?? null,
			backupNow: typeof this.#options.workspace.backupAll === 'function',
			...extra,
		};
		await invoke('keel_local_send', { text: JSON.stringify(status) }).catch(() => undefined);
	}

	/** Turns networking on (listening, announcing this PC, connecting to paired PCs) or off. */
	async setEnabled(enabled: boolean): Promise<void> {
		if (this.#keel) throw new Error(`Keel syncs ${this.names.appName} on this PC: it’s switched there (Connect, or “Let Keel sync”).`);
		const switched = this.#settings.then(() => this.#call<DesktopInfo>('sync_set_enabled', { enabled }));
		this.#settings = switched.catch(() => undefined);
		try {
			this.info = await switched;
		} catch (e) {
			log.warn('sync', `Can’t turn sync ${enabled ? 'on' : 'off'}: ${errorMessage(e)}`);
			throw e;
		}
		log.info('sync', enabled ? `Sync turned on: ${this.info.address ? `reachable at ${this.info.address}` : 'no local network address'}` : 'Sync turned off');
		void this.#mirrorDataset();
		if (!enabled) {
			this.pcPairing = null;
			this.pcPairingStarting = null;
			this.askedList = [];
			this.asking = null;
		}
		void this.#tellKeel();
		await this.refreshPcs();
	}

	async refreshPcs(): Promise<void> {
		const { paired, found } = await this.#call<{ paired: PairedPc[]; found: FoundPc[] }>('sync_pcs');
		this.pcs = paired;
		this.found = found;
	}

	/** The user's priority (null: the kind's default) and pin of a paired PC's address */
	async setPcAddress(peerId: string, address: string, priority: number | null, pinned: boolean): Promise<void> {
		if (priority !== null && !(Number.isInteger(priority) && priority >= 0 && priority <= 255)) throw new Error('The priority is a whole number from 0 to 255.');
		await this.#call('sync_pc_address_set', { peerId, address, priority, pinned });
		await this.refreshPcs();
	}

	/** "Connect now": the paired PCs not connected are dialed at once (phones connect by themselves) */
	async retry(): Promise<void> {
		await this.#call('sync_retry');
		log.info('sync', 'Connecting now (asked in Settings)');
	}

	/** The user's address of a paired PC, by its IP: a new one, or in place of `replacing` */
	async putPcAddress(peerId: string, ip: string, replacing: string | null = null): Promise<void> {
		await this.#call('sync_pc_address_put', { peerId, ip: typedIp(ip), replacing });
		await this.refreshPcs();
	}

	/** The order a paired PC's addresses are dialed in (the user's) */
	async orderPcAddresses(peerId: string, addresses: readonly string[]): Promise<void> {
		await this.#call('sync_pc_addresses_order', { peerId, addresses });
		await this.refreshPcs();
	}

	/** Removes a paired PC's address (it comes back if the PC tells it again: then it really has it) */
	async removePcAddress(peerId: string, address: string): Promise<void> {
		await this.#call('sync_pc_address_remove', { peerId, address });
		await this.refreshPcs();
	}

	async refreshBlocked(): Promise<void> {
		this.blocked = await this.#call<BlockedDevice[]>('sync_blocked');
	}

	async unblock(id: string): Promise<void> {
		await this.#call('sync_unblock', { id });
		log.info('sync', `Unblocked ${this.blocked.find((b) => b.id === id)?.name ?? id}`);
		await this.refreshBlocked();
	}

	/** Whether requests to sync from devices that aren't paired are refused without asking */
	async setRefuseRequests(refuse: boolean): Promise<void> {
		this.info = await this.#call<DesktopInfo>('sync_set_refuse_requests', { refuse });
	}

	/** Whether sync is on when the app starts */
	async setStartup(startup: SyncStartup): Promise<void> {
		this.info = await this.#call<DesktopInfo>('sync_set_startup', { startup });
	}

	#pairingEvent(event: PairingEvent): void {
		const started = this.pcPairingStarting !== null;
		this.pcPairingStarting = null;
		if (event.state === 'code') {
			this.pcPairingResult = null;
			this.pcPairing = { code: event.code, peerId: event.peerId, peerName: event.peerName, incoming: event.incoming, confirmed: false };
			return;
		}
		const shown = this.pcPairing !== null;
		this.pcPairing = null;
		log.info('sync', event.state === 'done' ? `Paired with the PC ${event.peerName}` : `Pairing with a PC failed${event.reason ? `: ${event.reason}` : ''}`);
		if (event.state === 'done') {
			this.manager.forgetProblem(event.peerId);
			this.pcPairingResult = { ok: true, message: `Paired with ${event.peerName}.` };
			void this.refreshPcs();
		} else if (started || shown) {
			// (attempts nobody saw here, e.g. a stranger's, aren't reported)
			this.pcPairingResult = event.reason ? { ok: false, message: event.reason } : null;
		}
	}

	/** Starts pairing with a PC on the network: both then show a code (`pcPairing`). */
	async pairPc(peerId: string): Promise<void> {
		this.pcPairingResult = null;
		this.pcPairingStarting = peerId;
		try {
			await this.#call('sync_pc_pair', { peerId });
		} catch (e) {
			this.pcPairingStarting = null;
			throw e;
		}
	}

	/** The user saw the same code on both PCs */
	async confirmPcPairing(): Promise<void> {
		const shown = this.pcPairing;
		if (!shown) return;
		// (the code goes along: a confirmation never applies to another pairing's code)
		await this.#call('sync_pc_pair_confirm', { code: shown.code });
		if (this.pcPairing === shown) this.pcPairing = { ...shown, confirmed: true };
	}

	cancelPcPairing(): Promise<void> {
		this.pcPairing = null;
		this.pcPairingStarting = null;
		return this.#call('sync_pc_pair_cancel');
	}

	/** Other PCs may start pairing with this one only while the Settings dialog is open */
	setPairingAllowed(allowed: boolean): void {
		this.#settings = this.#settings.then(() => this.#call('sync_pc_pairing_allowed', { allowed })).catch(() => undefined);
	}

	/** Unpairs a PC: neither syncs with the other any more (until paired again). */
	async forgetPc(peerId: string): Promise<void> {
		await this.#call('sync_forget_pc', { peerId });
		this.manager.forgetDevice(peerId);
		await this.#options.workspace.forgetPeer(peerId);
		await this.refreshPcs();
	}

	async rename(name: string): Promise<void> {
		this.info = await this.#call<DesktopInfo>('sync_rename', { name });
	}
}
