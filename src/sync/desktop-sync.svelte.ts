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
 *                  { t: 'settings', updates?, backupPath? }   changed in Keel
 *   to Keel:       { t: 'status', v: 1, enabled, updates, backupPath }   on connecting and after each change
 */
import { log } from '../log';
import type { AddressKind } from './addresses';
import type { SyncStartup } from './phone-sync.svelte';
import { backupPathProblem } from '../desktop/paths';
import { errorMessage } from '../ui/errors';
import { notices } from '../ui/notice-list.svelte';
import { SyncManager } from './manager.svelte';
import { checkNames, type SyncNames, type SyncOptions } from './options';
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

	/** Listens for phones, then starts the endpoint. Returns the function that stops listening. */
	async start(): Promise<() => void> {
		const { listen } = await import('@tauri-apps/api/event');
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
			listen<{ event: 'connected' | 'message' | 'closed'; text?: string }>('keel-local', ({ payload }) => inOrder(() => void this.#fromKeel(payload.event, payload.text))),
			// (late events of a stopped instance don't count once networking is off)
			// (the addresses phones connect to; one address or null before 2026-12-13)
			listen<readonly string[] | string | null>('sync-address', ({ payload }) => {
				if (!this.enabled) return;
				const addresses = Array.isArray(payload) ? payload : payload ? [payload as string] : [];
				log.info('sync', addresses.length > 0 ? `Network addresses now ${addresses.join(', ')}` : 'No address on the home network or Tailscale: not reachable');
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
			listen<{ peerId: string; reason: string }>('sync-pc-refused', ({ payload }) => {
				log.warn('sync', `A PC refused the connection: ${payload.reason}`);
				this.manager.setProblem(payload.peerId, payload.reason);
			}),
		]);
		try {
			this.info = await invoke<DesktopInfo>('sync_start');
			log.info('sync', `Sync ready on ${this.info.name}`);
			for (const handle of waiting.splice(0)) handle();
			waiting = null;
			// (Keel may have linked before this window listened: its welcome event is gone)
			if (!this.keelLinked && (await invoke<boolean>('keel_local_linked').catch(() => false))) await this.#fromKeel('connected');
			// on at the start, if the user chose so: unless Keel is linked (then its Connect switch decides)
			const startup = this.info.startup ?? 'off';
			if (!this.keelLinked && !this.info.enabled && (startup === 'on' || (startup === 'last' && this.info.lastEnabled))) {
				log.info('sync', `Sync on at the start (${startup === 'on' ? 'always' : 'as last time'})`);
				await this.setEnabled(true).catch(() => undefined);
			}
			void this.#mirrorDataset();
			await Promise.all([this.refreshPhones(), this.refreshPcs(), this.refreshBlocked().catch(() => undefined)]);
		} catch (e) {
			this.problem = e instanceof Error ? e.message : String(e);
			log.error('sync', `Sync can’t start: ${this.problem}`);
		}
		const stopMirroring = this.#options.workspace.onDatasetChange?.(() => void this.#mirrorDataset()) ?? (() => {});
		return () => {
			for (const stop of stops) stop();
			stopMirroring();
			this.manager.stop();
		};
	}

	#connected(conn: number, peerId: string, isPhone: boolean): void {
		// (a newer connection to the same device replaces an older one: never two sessions with one base)
		for (const [other, c] of this.#connections) {
			if (c.peerId !== peerId) continue;
			c.closed();
			this.#connections.delete(other);
			void invoke('sync_close', { conn: other }).catch(() => undefined);
		}
		// one message after the other: separate invokes could overtake each other
		let chain: Promise<unknown> = Promise.resolve();
		const handlers = this.manager.attach(
			{
				peerId,
				send: (text) => void (chain = chain.then(() => invoke('sync_send', { conn, text })).catch(() => undefined)),
				close: () => void (chain = chain.then(() => invoke('sync_close', { conn })).catch(() => undefined)),
			},
			isPhone,
		);
		this.#connections.set(conn, { peerId, ...handlers });
	}

	async refreshPhones(): Promise<void> {
		this.phones = await invoke<PairedPhone[]>('sync_phones');
	}

	startPairing(): Promise<PairingQr> {
		return invoke<PairingQr>('sync_pairing_start');
	}

	stopPairing(): Promise<void> {
		return invoke('sync_pairing_stop');
	}

	/** Unpairs a phone: it can't connect any more until it's paired again. */
	async forget(phoneId: string): Promise<void> {
		await invoke('sync_forget', { phoneId });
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
		const store = this.#options.workspace;
		const mirrored = this.info?.dataset;
		try {
			if (mirrored && store.adoptDataset && (await store.adoptDataset(mirrored))) log.info('sync', `Data set renamed “${mirrored.name}” in Keel`);
			const dataset = store.dataset;
			if (!dataset) return;
			const info = await invoke<DesktopInfo>('sync_set_dataset', { dataset: { id: dataset.id, name: dataset.name, renamedAt: dataset.renamedAt } });
			if (this.info) this.info = { ...this.info, dataset: info.dataset ?? null };
			// (Keel's newer name stayed there: taken now)
			const kept = info.dataset;
			if (kept && kept.id === dataset.id && kept.renamedAt > dataset.renamedAt && store.adoptDataset) await store.adoptDataset(kept);
		} catch (e) {
			log.info('sync', `Data set not mirrored for Keel: ${errorMessage(e)}`);
		}
	}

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
		if (shown.kind === 'phone') await invoke('sync_phone_answer', { conn: shown.conn, code: shown.code, answer });
		else await invoke('sync_pc_answer', { code: shown.code, answer });
		void (shown.kind === 'phone' ? this.refreshPhones() : this.refreshPcs());
		if (answer === 'block') void this.refreshBlocked();
	}

	/** Asks a PC that refused this one again */
	async askAgain(peerId: string): Promise<void> {
		await invoke('sync_pc_ask_again', { peerId });
		await this.refreshPcs();
	}

	/** Keel's desktop app on this PC is linked: it switches sync and changes the settings it manages */
	keelLinked = $state(false);

	async #fromKeel(event: 'connected' | 'message' | 'closed', text?: string): Promise<void> {
		if (event !== 'message') {
			this.keelLinked = event === 'connected';
			if (this.keelLinked) log.info('sync', 'Keel’s desktop app is linked');
			if (this.keelLinked) await this.#tellKeel();
			return;
		}
		let message: { t?: unknown; on?: unknown; updates?: unknown; backupPath?: unknown };
		try {
			message = JSON.parse(text ?? '') as typeof message;
		} catch {
			return;
		}
		try {
			if (message.t === 'connect' && typeof message.on === 'boolean') {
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
				}
			}
		} catch (e) {
			log.warn('sync', `Can’t do what Keel asked: ${errorMessage(e)}`);
		}
		await this.#tellKeel();
	}

	/** This app's state, for Keel's grid (nothing if Keel isn't linked) */
	async #tellKeel(): Promise<void> {
		if (!this.keelLinked) return;
		const settings = this.#options.settings;
		const status = { t: 'status', v: 1, enabled: this.info?.enabled ?? false, updates: settings?.updates ?? null, backupPath: settings?.backupPath ?? null };
		await invoke('keel_local_send', { text: JSON.stringify(status) }).catch(() => undefined);
	}

	/** Turns networking on (listening, announcing this PC, connecting to paired PCs) or off. */
	async setEnabled(enabled: boolean): Promise<void> {
		const switched = this.#settings.then(() => invoke<DesktopInfo>('sync_set_enabled', { enabled }));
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
		const { paired, found } = await invoke<{ paired: PairedPc[]; found: FoundPc[] }>('sync_pcs');
		this.pcs = paired;
		this.found = found;
	}

	/** The user's priority (null: the kind's default) and pin of a paired PC's address */
	async setPcAddress(peerId: string, address: string, priority: number | null, pinned: boolean): Promise<void> {
		if (priority !== null && !(Number.isInteger(priority) && priority >= 0 && priority <= 255)) throw new Error('The priority is a whole number from 0 to 255.');
		await invoke('sync_pc_address_set', { peerId, address, priority, pinned });
		await this.refreshPcs();
	}

	/** Removes a paired PC's address (it comes back if the PC tells it again: then it really has it) */
	async removePcAddress(peerId: string, address: string): Promise<void> {
		await invoke('sync_pc_address_remove', { peerId, address });
		await this.refreshPcs();
	}

	async refreshBlocked(): Promise<void> {
		this.blocked = await invoke<BlockedDevice[]>('sync_blocked');
	}

	async unblock(id: string): Promise<void> {
		await invoke('sync_unblock', { id });
		log.info('sync', `Unblocked ${this.blocked.find((b) => b.id === id)?.name ?? id}`);
		await this.refreshBlocked();
	}

	/** Whether requests to sync from devices that aren't paired are refused without asking */
	async setRefuseRequests(refuse: boolean): Promise<void> {
		this.info = await invoke<DesktopInfo>('sync_set_refuse_requests', { refuse });
	}

	/** Whether sync is on when the app starts */
	async setStartup(startup: SyncStartup): Promise<void> {
		this.info = await invoke<DesktopInfo>('sync_set_startup', { startup });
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
			await invoke('sync_pc_pair', { peerId });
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
		await invoke('sync_pc_pair_confirm', { code: shown.code });
		if (this.pcPairing === shown) this.pcPairing = { ...shown, confirmed: true };
	}

	cancelPcPairing(): Promise<void> {
		this.pcPairing = null;
		this.pcPairingStarting = null;
		return invoke('sync_pc_pair_cancel');
	}

	/** Other PCs may start pairing with this one only while the Settings dialog is open */
	setPairingAllowed(allowed: boolean): void {
		this.#settings = this.#settings.then(() => invoke('sync_pc_pairing_allowed', { allowed })).catch(() => undefined);
	}

	/** Unpairs a PC: neither syncs with the other any more (until paired again). */
	async forgetPc(peerId: string): Promise<void> {
		await invoke('sync_forget_pc', { peerId });
		this.manager.forgetDevice(peerId);
		await this.#options.workspace.forgetPeer(peerId);
		await this.refreshPcs();
	}

	async rename(name: string): Promise<void> {
		this.info = await invoke<DesktopInfo>('sync_rename', { name });
	}
}
