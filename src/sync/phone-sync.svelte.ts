/**
 * Syncing on a phone (or in a browser): it pairs with PCs by their QR code and, while the app is
 * open, keeps a connection to one of them (whichever answers; one is enough, the PCs sync among
 * themselves). It reconnects by itself: when the app comes back to the foreground, the network
 * returns, or after a growing pause. Only one tab of the app syncs at a time (Web Locks).
 */
import { get, set, update } from 'idb-keyval';
import { log } from '../log';
import { errorMessage } from '../ui/errors';
import { SyncManager } from './manager.svelte';
import { checkNames, type SyncNames, type SyncOptions } from './options';
import type { PairingCode, PcAddress } from './pairing-code';
import { authMessage, connectToPc, LinkError, pairMessage, type PcLink } from './phone-link';
import type { DeviceInfo } from './protocol';

export interface Pairing extends PcAddress {
	readonly pcId: string;
	/** The PC's name, as it said last */
	readonly name: string;
	/** Proves this device to the PC */
	readonly token: string;
	/** ms since 1970 */
	readonly pairedAt: number;
}

/** What's stored under the app's `storageKey` (on users' devices: never change it) */
export interface StoredSync {
	readonly device: { readonly id: string; readonly name: string };
	readonly pairings: readonly Pairing[];
}

/** Pauses between connection attempts while no PC answers or syncing fails (the last one repeats).
 * Short: a try on the local network costs next to nothing, and the PC (or the phone's Wi-Fi after
 * waking up) is often ready a moment later; longer pauses kept the phone waiting up to 30 s. */
const RETRY_MS = [2_000, 5_000, 10_000];
/** The pause before reconnecting after a connection that worked ended */
const RECONNECT_MS = 1_000;
/** After the app was in the background this long, its connection may be dead: reconnect */
const STALE_AFTER_HIDDEN_MS = 10_000;

export type PhoneSyncStatus = 'starting' | 'off' | 'unpaired' | 'connecting' | 'connected' | 'unreachable' | 'other-tab';

function defaultName(): string {
	const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
	if (/iPhone/.test(ua)) return 'iPhone';
	if (/iPad/.test(ua)) return 'iPad';
	if (/Android/.test(ua)) return 'Android phone';
	return 'Browser';
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/** "Desk (192.168.1.20:47680)" */
const describePc = (pc: { name?: string; ip: string; port: number }) => `${pc.name ? `${pc.name} ` : ''}(${pc.ip}:${pc.port})`;

function randomId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class PhoneSync<D extends object, S> {
	readonly #options: SyncOptions<D, S>;
	/** The app's names (literal) */
	readonly names: SyncNames;
	readonly manager: SyncManager<D, S>;
	device = $state.raw<{ id: string; name: string } | null>(null);
	pairings = $state.raw<readonly Pairing[]>([]);
	status = $state<PhoneSyncStatus>('starting');
	/** The PC connected to, by id */
	connectedTo = $state<string | null>(null);
	/** Why the last attempt to connect or sync failed */
	problem = $state<string | null>(null);
	/** Whether this tab may change the pairings: only the tab that syncs does (others would overwrite them) */
	canChange = $state(false);
	/** Networking is on (off at every start: this device connects to nothing until then) */
	enabled = $state(false);
	#link: PcLink | null = null;
	#running = false;
	#wake: (() => void) | null = null;
	#retry = 0;
	/** The pause before the next connection attempt (set when a connection ended) */
	#pause = 0;
	#busy = false;
	/** Ends connection attempts under way when networking is turned off */
	#attempts = new AbortController();
	/** How connecting to each PC failed last (logged once: see `#logFailure`), by its id; cleared when a round with it synced */
	#failures = new Map<string, string>();
	/** The last connection attempt logged something (then the pause after it is logged too) */
	#attemptLogged = false;

	constructor(options: SyncOptions<D, S>) {
		this.names = checkNames(options.names);
		this.#options = options;
		this.manager = new SyncManager(options, () => this.#self());
	}

	#self(): DeviceInfo {
		const device = this.device!;
		return { id: device.id, name: device.name, kind: 'phone' };
	}

	async #save(): Promise<void> {
		await set(this.names.storageKey, { device: this.device!, pairings: this.pairings } satisfies StoredSync);
	}

	/** Reads this device and its pairings; the first start makes the device id (once, even with several tabs starting). */
	async #load(): Promise<void> {
		await update<StoredSync>(this.names.storageKey, (stored) => stored ?? { device: { id: randomId(), name: defaultName() }, pairings: [] });
		const stored = (await get<StoredSync>(this.names.storageKey))!;
		this.device = stored.device;
		this.pairings = stored.pairings;
	}

	#backoff(): number {
		return RETRY_MS[Math.min(this.#retry++, RETRY_MS.length - 1)]!;
	}

	/** Logs the pause before the next connection attempt, and why */
	#logPause(ms: number, why: string): void {
		log.info('sync', `${why}: next try in ${seconds(ms)}`);
	}

	/**
	 * Logs how connecting to a PC failed, unless it failed the same way (`key`) last time: an
	 * unreachable PC is tried every few seconds, and the same lines again and again would push the
	 * rest out of the log. Logged again once it connected and synced, or when the failure changes.
	 */
	#logFailure(pcId: string, key: string, message: string): void {
		if (this.#failures.get(pcId) === key) return;
		const first = !this.#failures.has(pcId);
		this.#failures.set(pcId, key);
		this.#attemptLogged = true;
		log.warn('sync', `${message}${first ? ' (the same failure isn’t logged again until it syncs)' : ''}`);
	}

	/** Loads the pairings and keeps connecting while the app runs. Returns the function that stops it. */
	async start(): Promise<() => void> {
		await this.#load();
		const wake = () => this.#wake?.();
		let hiddenSince: number | null = null;
		const onVisible = () => {
			if (document.visibilityState !== 'visible') {
				hiddenSince = Date.now();
				if (this.enabled) log.info('sync', 'App in the background');
				return;
			}
			const hiddenFor = hiddenSince === null ? null : Date.now() - hiddenSince;
			if (this.enabled) log.info('sync', `App in the foreground${hiddenFor === null ? '' : ` after ${seconds(hiddenFor)}`}`);
			// (a phone suspends a page in the background: its connection may be dead without saying so)
			if (hiddenFor !== null && hiddenFor > STALE_AFTER_HIDDEN_MS && this.#link) {
				log.info('sync', 'Closing the connection: it may have died in the background');
				this.#link.close();
			}
			hiddenSince = null;
			this.#retry = 0;
			this.#pause = 0;
			wake();
		};
		const onOnline = () => {
			if (this.enabled) log.info('sync', 'The network is back (online)');
			wake();
		};
		document.addEventListener('visibilitychange', onVisible);
		addEventListener('online', onOnline);
		this.#running = true;
		let releaseLock = () => {};
		// one tab syncs and changes the pairings: the others wait for the lock (and take over when that tab closes)
		if (navigator.locks) {
			this.status = 'other-tab';
			void navigator.locks.request(this.names.lockName, async () => {
				if (!this.#running) return;
				log.info('sync', 'This tab syncs');
				// (the tab that had the lock may have changed them)
				await this.#load();
				this.canChange = true;
				void this.#loop();
				return new Promise<void>((resolve) => (releaseLock = resolve));
			});
		} else {
			this.canChange = true;
			void this.#loop();
		}
		return () => {
			this.#running = false;
			this.canChange = false;
			document.removeEventListener('visibilitychange', onVisible);
			removeEventListener('online', onOnline);
			this.#link?.close();
			wake();
			releaseLock();
		};
	}

	async #sleep(ms: number): Promise<void> {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			this.#wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		this.#wake = null;
	}

	/** Turns connecting to PCs on or off (in the tab that syncs). */
	setEnabled(enabled: boolean): void {
		this.#mayChange();
		if (enabled !== this.enabled) log.info('sync', `Sync turned ${enabled ? `on (${this.pairings.length} PC${this.pairings.length === 1 ? '' : 's'} paired)` : 'off'}`);
		if (enabled) this.#failures.clear();
		this.enabled = enabled;
		this.#retry = 0;
		this.#pause = 0;
		if (!enabled) {
			this.status = 'off';
			this.#attempts.abort();
			this.#attempts = new AbortController();
			this.#link?.close();
		}
		this.#wake?.();
	}

	async #loop(): Promise<void> {
		while (this.#running) {
			if (!this.enabled) {
				this.status = 'off';
				await this.#sleep(60_000);
				continue;
			}
			if (this.#link || this.#busy) {
				await this.#sleep(60_000);
				continue;
			}
			if (this.pairings.length === 0) {
				this.status = 'unpaired';
				await this.#sleep(60_000);
				continue;
			}
			if (document.visibilityState !== 'visible') {
				await this.#sleep(60_000);
				continue;
			}
			if (this.#pause > 0) {
				const pause = this.#pause;
				this.#pause = 0;
				await this.#sleep(pause);
				continue;
			}
			this.#attemptLogged = false;
			await this.#connectAny();
			if (!this.#link && this.#running && this.enabled) {
				const pause = this.#backoff();
				if (this.#attemptLogged) this.#logPause(pause, 'No PC reached');
				await this.#sleep(pause);
			}
		}
	}

	async #connectAny(): Promise<void> {
		this.status = 'connecting';
		for (const pairing of this.pairings) {
			if (!this.#running || !this.enabled || this.#link) return;
			let link: PcLink | null = null;
			const started = Date.now();
			const failed = this.#failures.get(pairing.pcId);
			// (quiet while it fails as before)
			if (failed === undefined) {
				log.info('sync', `Connecting to ${describePc(pairing)}`);
				this.#attemptLogged = true;
			}
			try {
				link = await connectToPc(pairing, authMessage(this.device!.id, pairing.token, this.device!.name), this.names, this.#attempts.signal);
				if (link.reply.id !== pairing.pcId) throw new LinkError('A different PC answered.');
				// (not again while each connection ends before it synced, as the last one did)
				if (!failed?.startsWith('unsynced:')) log.info('sync', `Connected to ${describePc(pairing)} in ${Date.now() - started} ms`);
				// (stopped, or paired meanwhile)
				if (!this.#running || this.#link) return link.close();
				if (link.reply.name !== pairing.name) await this.#update(pairing.pcId, { name: link.reply.name });
				this.#attach(link, pairing.pcId);
				return;
			} catch (e) {
				link?.close();
				if (!this.enabled) {
					log.info('sync', `Stopped connecting to ${describePc(pairing)} (sync turned off)`);
					return;
				}
				this.problem = errorMessage(e);
				this.#logFailure(pairing.pcId, `connect:${this.problem}`, `Can’t connect to ${describePc(pairing)} after ${Date.now() - started} ms: ${this.problem}`);
			}
		}
		if (this.enabled) this.status = 'unreachable';
	}

	#attach(link: PcLink, pcId: string): void {
		// (turned off or stopped meanwhile)
		if (!this.#running || !this.enabled) return link.close();
		this.#link?.close();
		this.#link = link;
		this.status = 'connected';
		this.connectedTo = pcId;
		let synced = false;
		const handlers = this.manager.attach({ peerId: pcId, send: (text) => link.send(text), close: () => link.close() }, false, {
			synced: () => {
				synced = true;
				this.#failures.delete(pcId);
				this.#retry = 0;
				this.problem = null;
			},
		});
		link.onMessage = handlers.receive;
		const name = this.pairings.find((p) => p.pcId === pcId)?.name ?? pcId;
		link.onClose = () => {
			handlers.closed();
			const why = `Connection to ${name} closed (${link.closeReason ?? 'unknown reason'}; ${synced ? 'had synced' : 'never synced'})`;
			if (this.#link === link) {
				this.#link = null;
				this.connectedTo = null;
				this.status = this.enabled ? 'connecting' : 'off';
				const failure = this.manager.problems[pcId];
				if (failure) this.problem = failure;
				// a connection that never synced (e.g. the versions differ) is retried with growing pauses, not right away
				this.#pause = synced && !failure ? RECONNECT_MS : this.#backoff();
				if (!this.enabled) log.info('sync', why);
				else if (synced && !failure) this.#logPause(this.#pause, why);
				else this.#logFailure(pcId, `unsynced:${failure ?? link.closeReason}`, `${why}${failure ? `: ${failure}` : ''}: next try in ${seconds(this.#pause)}`);
				this.#wake?.();
			} else {
				log.info('sync', why);
			}
		};
	}

	async #update(pcId: string, changes: Partial<Pairing>): Promise<void> {
		this.pairings = this.pairings.map((p) => (p.pcId === pcId ? { ...p, ...changes } : p));
		await this.#save();
	}

	#mayChange(): void {
		if (!this.canChange) throw new Error('Another tab syncs: change devices there.');
	}

	/** Pairs with the PC whose code was scanned, and connects to it. Throws with a reason to show. */
	async pair(code: PairingCode): Promise<string> {
		this.#mayChange();
		if (!this.enabled) throw new Error('Turn on syncing first.');
		if (this.#busy) throw new LinkError('Already pairing.');
		this.#busy = true;
		const started = Date.now();
		log.info('sync', `Pairing with the PC at ${describePc(code)}`);
		try {
			const link = await connectToPc(code, pairMessage(code.secret, this.device!.id, this.device!.name), this.names);
			const { id, name, token } = link.reply;
			if (id !== code.pcId || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
				link.close();
				throw new LinkError('The PC answered strangely. Try again.');
			}
			const { secret: _, ...address } = code;
			const pairing: Pairing = { ...address, pcId: id, name, token, pairedAt: Date.now() };
			this.pairings = [...this.pairings.filter((p) => p.pcId !== id), pairing];
			try {
				await this.#save();
			} catch (e) {
				link.close();
				throw e;
			}
			this.#retry = 0;
			this.manager.forgetProblem(id);
			log.info('sync', `Paired with ${describePc({ name, ip: code.ip, port: code.port })} in ${Date.now() - started} ms`);
			this.#attach(link, id);
			return name;
		} catch (e) {
			log.warn('sync', `Pairing with ${describePc(code)} failed after ${Date.now() - started} ms: ${errorMessage(e)}`);
			throw e;
		} finally {
			this.#busy = false;
			this.#wake?.();
		}
	}

	/** Unpairs a PC here (the PC keeps knowing this device until it's removed there too). */
	async forget(pcId: string): Promise<void> {
		this.#mayChange();
		log.info('sync', `Removed the pairing with ${this.pairings.find((p) => p.pcId === pcId)?.name ?? pcId}`);
		this.pairings = this.pairings.filter((p) => p.pcId !== pcId);
		await this.#save();
		if (this.connectedTo === pcId) this.#link?.close();
		this.manager.forgetDevice(pcId);
		await this.#options.workspace.forgetPeer(pcId);
	}

	async rename(name: string): Promise<void> {
		this.#mayChange();
		const trimmed = name.trim().slice(0, 64);
		if (!trimmed) throw new Error('Enter a name.');
		this.device = { ...this.device!, name: trimmed };
		await this.#save();
	}
}
