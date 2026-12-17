/**
 * Syncing on a phone (or in a browser): it pairs with PCs by their QR code and, while the app is
 * open, keeps a connection to one of them (whichever answers; one is enough, the PCs sync among
 * themselves). It reconnects by itself: when the app comes back to the foreground, the network
 * returns, or after a growing pause. Only one tab of the app syncs at a time (Web Locks).
 */
import { get, set, update } from '../kv';
import { log } from '../log';
import { updateStatus } from '../updates/status';
import { errorMessage } from '../ui/errors';
import { SyncManager } from './manager.svelte';
import { addGone, applyReach, dialOrder, editedReachAt, learn, MAX_KNOWN_DEVICES, mergeKnown, nowSeconds, order, put, reachWithGone, readKnown, readReach, splitAddress, tellKnown, type Gone, type KnownAddress, type KnownEntry } from './addresses';
import { checkNames, type SyncNames, type SyncOptions } from './options';
import { isPcAddress, type PairingCode, type PcAddress } from './pairing-code';
import { askMessage, authMessage, connectToPc, LinkError, pairMessage, RefusedError, type PcLink } from './phone-link';
import type { DeviceInfo } from './protocol';
import type { Dataset } from './types';

export interface Pairing extends PcAddress {
	readonly pcId: string;
	/** The PC's name, as it said last */
	readonly name: string;
	/**
	 * Proves this device to the PC. Missing: this device was handed the PC (by Keel's desktop app)
	 * and asks it to sync first; the PC's user accepts, and it gets its token then (since 2026-12-11).
	 */
	readonly token?: string;
	/** ms since 1970 */
	readonly pairedAt: number;
	/** The PC refused this device when it asked: not asked again until "Ask again" */
	readonly refused?: boolean;
	/**
	 * Where the PC can be reached (its home network and Tailscale addresses; since 2026-12-13).
	 * Missing (stored before): `ip` and `port` are the only address. `ip` and `port` stay the
	 * address used last.
	 */
	readonly addresses?: readonly KnownAddress[];
	/** An address the PC has that wasn't kept, as all its addresses are pinned (the user removes one) */
	readonly waitingAddress?: string;
	/**
	 * The `at` of the order and pins applied or set last (ms): the PC's `reach` (set in Keel; since
	 * 2026-12-15), or since 2026-12-16 also a user's edit here or on another device
	 */
	readonly reachAt?: number;
	/** Its addresses a user removed (here or on another device), so the removal reaches every device (since 2026-12-16) */
	readonly gone?: readonly Gone[];
}

/** What this device tells a PC it connects to of its other PCs (addresses.ts `KnownEntry`) */
function knownFor(pairings: readonly Pairing[], pcId: string): KnownEntry[] {
	return pairings
		.filter((p) => p.pcId !== pcId)
		.slice(0, MAX_KNOWN_DEVICES)
		.map((p) => tellKnown(p.pcId, addressesOf(p), p.gone ?? [], p.reachAt));
}

/** The addresses kept for a PC (one stored before 2026-12-13 has only `ip` and `port`) */
export function addressesOf(pairing: Pick<Pairing, 'ip' | 'port' | 'addresses'>): readonly KnownAddress[] {
	return pairing.addresses ?? [{ address: `${pairing.ip}:${pairing.port}`, lastUsed: 0, lastSeen: 0 }];
}

/** The addresses a PC told, at most this many */
const MAX_TOLD_ADDRESSES = 16;

/**
 * The changes to a pairing after connecting: the address used (`used`), the addresses the PC told
 * (`told`, from its reply), and how it wants to be reached (`told reach`, applied once per change)
 */
function learned(pairing: Pairing, used: string | null, told: unknown, toldReach: unknown = null): Pairing {
	const now = nowSeconds();
	let list = addressesOf(pairing);
	let waiting = pairing.waitingAddress;
	const add = (address: string, isUsed: boolean) => {
		const result = learn(list, address, now, isUsed);
		list = result.list;
		if (result.learned === 'full') waiting = address;
		else if ((result.learned === 'added' || result.learned === 'replaced') && waiting === address) waiting = undefined;
	};
	for (const address of (Array.isArray(told) ? told : []).slice(0, MAX_TOLD_ADDRESSES)) if (typeof address === 'string') add(address, false);
	const split = used ? splitAddress(used) : null;
	if (used && split) add(used, true);
	const reach = readReach(toldReach);
	const applied = reach && (pairing.reachAt === undefined || reach.at > pairing.reachAt);
	let gone = pairing.gone;
	if (applied) {
		// (its removed addresses become tombstones, so the removal reaches the other devices too)
		const r = reachWithGone(reach, gone ?? []);
		gone = r.gone;
		list = applyReach(list, r.reach, split?.port ?? pairing.port, now, split ? used : null);
	}
	const { waitingAddress: _, gone: __, ...rest } = pairing;
	return {
		...rest,
		addresses: list,
		...(split ? { ip: split.ip, port: split.port } : {}),
		...(waiting ? { waitingAddress: waiting } : {}),
		...(applied ? { reachAt: reach.at } : {}),
		...(gone?.length ? { gone } : {}),
	};
}

/** After the PC's user didn't answer, it's asked again only after this long */
const ASK_AGAIN_MS = 6 * 60_000;

/** What's stored under the app's `storageKey` (on users' devices: never change it) */
export interface StoredSync {
	readonly device: { readonly id: string; readonly name: string };
	readonly pairings: readonly Pairing[];
	/** Whether sync is on when the app starts (missing: "off", as it always was before 2026-12-13) */
	readonly startup?: SyncStartup;
	/** Sync was on when it was last switched (for `startup` "last") */
	readonly lastEnabled?: boolean;
}

/** Whether sync is on when the app starts: on, off, or as it was last */
export type SyncStartup = 'on' | 'off' | 'last';

/** Pauses between connection attempts while no PC answers or syncing fails (the last one repeats).
 * Short: a try on the local network costs next to nothing, and the PC (or the phone's Wi-Fi after
 * waking up) is often ready a moment later; longer pauses kept the phone waiting up to 30 s. */
const RETRY_MS = [2_000, 5_000, 10_000];
/** The PCs tried at once start this far apart (the one used last first) */
const STAGGER_MS = 1_500;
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
/** A PC with the addresses tried at once (one: as `describePc`) */
const describeTried = (pc: { name?: string; ip: string; port: number }, candidates: readonly { address: string }[]) =>
	candidates.length > 1 ? `${pc.name ? `${pc.name} ` : ''}(${candidates.map((c) => c.address).join(', ')}: all at once)` : describePc(candidates.length === 1 ? { ...pc, ...splitAddress(candidates[0]!.address) } : pc);
/** A PC with the address a connection runs over (null: the browser didn't say, the address used before) */
const describeOver = (pc: { name?: string; ip: string; port: number }, used: string | null) => describePc(used ? { ...pc, ...splitAddress(used) } : pc);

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
	/** The PC's address the connection is over ("ip:port"; null: not known) */
	connectedAddress = $state<string | null>(null);
	/** Why the last attempt to connect or sync failed */
	problem = $state<string | null>(null);
	/** Whether this tab may change the pairings: only the tab that syncs does (others would overwrite them) */
	canChange = $state(false);
	/** Networking is on (off at every start: this device connects to nothing until then) */
	enabled = $state(false);
	/** What Keel (the desktop app managing the user's devices) changed last, for the Devices screen */
	/** Asking a PC to sync: the code it shows too (the sync switch shows it) */
	asking = $state.raw<{ readonly pcId: string; readonly pcName: string; readonly code: string } | null>(null);
	/** When each PC last didn't answer this device's asking */
	readonly #unanswered = new Map<string, number>();
	fromKeel = $state.raw<{ readonly from: string; readonly added: readonly string[]; readonly removed: readonly string[] } | null>(null);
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
	/** Whether sync is on when the app starts */
	startup = $state<SyncStartup>('off');
	/** Sync was on when it was last switched */
	#lastEnabled = false;

	constructor(options: SyncOptions<D, S>) {
		this.names = checkNames(options.names);
		this.#options = options;
		this.manager = new SyncManager(options, () => this.#self());
	}

	#self(): DeviceInfo {
		const device = this.device!;
		const { version, available, newVersion } = updateStatus;
		return { id: device.id, name: device.name, kind: 'phone', ...(version ? { app: { version, update: available, newVersion } } : {}) };
	}

	async #save(): Promise<void> {
		const stored: StoredSync = { device: this.device!, pairings: this.pairings, ...(this.startup !== 'off' ? { startup: this.startup } : {}), ...(this.#lastEnabled ? { lastEnabled: true } : {}) };
		await set(this.names.storageKey, stored);
	}

	/** Reads this device and its pairings; the first start makes the device id (once, even with several tabs starting). */
	async #load(): Promise<void> {
		await update<StoredSync>(this.names.storageKey, (stored) => stored ?? { device: { id: randomId(), name: defaultName() }, pairings: [] });
		const stored = (await get<StoredSync>(this.names.storageKey))!;
		this.device = stored.device;
		this.pairings = stored.pairings;
		this.startup = stored.startup === 'on' || stored.startup === 'last' ? stored.startup : 'off';
		this.#lastEnabled = stored.lastEnabled === true;
	}

	/** Turns sync on at the start if the user chose so (in the tab that syncs) */
	#applyStartup(): void {
		if (this.startup === 'on' || (this.startup === 'last' && this.#lastEnabled)) {
			log.info('sync', `Sync on at the start (${this.startup === 'on' ? 'always' : 'as last time'})`);
			this.setEnabled(true);
		}
	}

	/** Whether sync is on when the app starts (in the tab that syncs) */
	async setStartup(startup: SyncStartup): Promise<void> {
		this.#mayChange();
		this.startup = startup;
		await this.#save();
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
				this.#applyStartup();
				void this.#loop();
				return new Promise<void>((resolve) => (releaseLock = resolve));
			});
		} else {
			this.canChange = true;
			this.#applyStartup();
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
		// (remembered for "as last time")
		if (this.#lastEnabled !== enabled) {
			this.#lastEnabled = enabled;
			void this.#save().catch(() => undefined);
		}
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

	/**
	 * Connects to one of the paired PCs (the phone syncs with one; the PCs sync among themselves).
	 * The PCs it has a token for are tried all at once, the one used last first and each other one
	 * `STAGGER_MS` later (an unreachable PC takes `connectToPc`'s whole timeout: tried one after the
	 * other, a PC that's off held up the others): the first that accepts is kept, the other attempts
	 * stop. PCs it must ask (no token) come after, one at a time (each may show a code there).
	 */
	async #connectAny(): Promise<void> {
		this.status = 'connecting';
		// (refused: not again until "Ask again"; not answered: not again for a while)
		const eligible = this.pairings.filter((p) => !p.refused && (p.token || Date.now() - (this.#unanswered.get(p.pcId) ?? -Infinity) >= ASK_AGAIN_MS));
		const lastUsed = (p: Pairing) => Math.max(0, ...addressesOf(p).map((a) => a.lastUsed));
		const known = eligible.filter((p) => p.token).sort((x, y) => lastUsed(y) - lastUsed(x));
		if (known.length > 0 && (await this.#race(known))) return;
		for (const pairing of eligible.filter((p) => !p.token)) {
			if (!this.#running || !this.enabled || this.#link) return;
			const connected = await this.#tryOne(pairing, this.#attempts.signal);
			if (connected) return this.#finish(connected);
		}
		if (this.enabled && !this.#link) this.status = 'unreachable';
	}

	/** Tries the PCs at once (see `#connectAny`); whether one was connected */
	async #race(pairings: readonly Pairing[]): Promise<boolean> {
		const outer = this.#attempts.signal;
		const controllers = pairings.map(() => new AbortController());
		const stopAll = () => controllers.forEach((c) => c.abort());
		outer.addEventListener('abort', stopAll, { once: true });
		let won = false;
		/** Waits `ms`, or less if `signal` stops it */
		const wait = (ms: number, signal: AbortSignal) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
			});
		try {
			await Promise.all(
				pairings.map(async (pairing, i) => {
					if (i > 0) await wait(i * STAGGER_MS, controllers[i]!.signal);
					if (won || controllers[i]!.signal.aborted || !this.#running || !this.enabled || this.#link) return;
					const connected = await this.#tryOne(pairing, controllers[i]!.signal);
					if (!connected) return;
					if (won || this.#link) return connected.link.close();
					won = true;
					// (the others stop; this one's controller stays: aborting it would close its link)
					controllers.forEach((c, j) => j !== i && c.abort());
					await this.#finish(connected);
				}),
			);
		} finally {
			// (sync turned off later closes the kept link itself: `setEnabled`, `stop`)
			outer.removeEventListener('abort', stopAll);
		}
		return won;
	}

	/**
	 * One attempt at a PC: its link once it accepted this device (a token it gave is saved), or null
	 * (why is logged, and shown as the problem; nothing when `signal` stopped it)
	 */
	async #tryOne(pairing: Pairing, signal: AbortSignal): Promise<{ pairing: Pairing; link: PcLink; used: string | null; started: number; failed: string | undefined } | null> {
		let link: PcLink | null = null;
		const started = Date.now();
		const failed = this.#failures.get(pairing.pcId);
		// (all its addresses are offered at once: the browser checks them side by side and takes the best that answers)
		const candidates = dialOrder(addressesOf(pairing));
		// (quiet while it fails as before)
		if (failed === undefined) {
			log.info('sync', `Connecting to ${describeTried(pairing, candidates)}`);
			this.#attemptLogged = true;
		}
		try {
			const asks = !pairing.token;
			const known = knownFor(this.pairings, pairing.pcId);
			const first = pairing.token ? authMessage(this.device!.id, pairing.token, this.device!.name, known) : askMessage(this.device!.id, this.device!.name, known);
			const onCode = (code: string) => {
				log.info('sync', `Asking ${describePc(pairing)} to sync`);
				this.asking = { pcId: pairing.pcId, pcName: pairing.name, code };
			};
			try {
				link = await connectToPc(pairing, first, this.names, signal, asks ? { pcId: pairing.pcId, onCode } : undefined, candidates);
			} finally {
				// (no answer, or it can't answer: not asked again for a while)
				if (asks && !link && !signal.aborted) this.#unanswered.set(pairing.pcId, Date.now());
				if (this.asking?.pcId === pairing.pcId) this.asking = null;
			}
			if (link.reply.id !== pairing.pcId) throw new LinkError('A different PC answered.');
			if (asks) {
				const token = link.reply.token;
				if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new LinkError('The PC answered strangely.');
				await this.#update(pairing.pcId, { token });
				this.#unanswered.delete(pairing.pcId);
				log.info('sync', `${describePc(pairing)} accepted this device`);
			}
			// (a browser that doesn't say which address it took: with one, it's that)
			const used = link.address ?? (candidates.length === 1 ? candidates[0]!.address : null);
			return { pairing, link, used, started, failed };
		} catch (e) {
			link?.close();
			// (another PC answered first, or sync was turned off)
			if (signal.aborted) {
				log.info('sync', `Stopped connecting to ${describePc(pairing)} (${this.enabled ? 'another PC answered first' : 'sync turned off'})`);
				return null;
			}
			if (e instanceof RefusedError) {
				await this.#update(pairing.pcId, { refused: true });
				this.problem = e.refusal === 'removed' ? `${pairing.name} removed this device.` : `${pairing.name} refused to sync with this device.`;
				log.info('sync', `${describePc(pairing)} ${e.refusal === 'removed' ? 'removed this device earlier' : 'refused this device'}: not asked again until "Ask again"`);
				return null;
			}
			if (!this.enabled) {
				log.info('sync', `Stopped connecting to ${describePc(pairing)} (sync turned off)`);
				return null;
			}
			this.problem = errorMessage(e);
			const tried = e instanceof LinkError && e.tried ? ` (${e.tried})` : '';
			this.#logFailure(pairing.pcId, `connect:${this.problem}`, `Can’t connect to ${describeTried(pairing, candidates)} after ${Date.now() - started} ms: ${this.problem}${tried}`);
			return null;
		}
	}

	/** Keeps the link of a PC that accepted this device: what it told is saved, and the sync starts */
	async #finish({ pairing, link, used, started, failed }: { pairing: Pairing; link: PcLink; used: string | null; started: number; failed: string | undefined }): Promise<void> {
		// (not again while each connection ends before it synced, as the last one did)
		if (!failed?.startsWith('unsynced:')) log.info('sync', `Connected to ${describeOver(pairing, used)} in ${Date.now() - started} ms`);
		// (stopped, or paired meanwhile)
		if (!this.#running || this.#link) return link.close();
		try {
			// (from the pairing as it is now: the user may have changed its addresses meanwhile)
			const current = this.pairings.find((p) => p.pcId === pairing.pcId) ?? pairing;
			await this.#replace({ ...learned(current, used, link.reply.addresses, link.reply.reach), name: link.reply.name });
			await this.#learnKnown(pairing.pcId, link.reply.known);
		} catch (e) {
			// (e.g. the browser storage was lost in the background: the next round tries again)
			link.close();
			this.problem = errorMessage(e);
			this.#logFailure(pairing.pcId, `save:${this.problem}`, `Connected to ${describePc(pairing)}, but can’t save what it told: ${this.problem}`);
			return;
		}
		this.#attach(link, pairing.pcId, used);
	}

	#attach(link: PcLink, pcId: string, address: string | null): void {
		// (turned off or stopped meanwhile)
		if (!this.#running || !this.enabled) return link.close();
		this.#link?.close();
		this.#link = link;
		this.status = 'connected';
		this.connectedTo = pcId;
		this.connectedAddress = address;
		let synced = false;
		const handlers = this.manager.attach({ peerId: pcId, send: (text) => link.send(text), close: () => link.close() }, false, {
			synced: () => {
				synced = true;
				this.#failures.delete(pcId);
				this.#retry = 0;
				this.problem = null;
			},
		});
		/** Keel answered in the app's place: it gives pairings, then closes (no sync) */
		let keel = false;
		link.onMessage = (text) => {
			// (Keel's message starts so; the sync's messages never do: they start with "type":"hello", "state", …)
			if (text.startsWith('{"type":"keel",')) {
				keel = true;
				void this.#fromKeel(link, pcId, text);
				return;
			}
			handlers.receive(text);
		};
		const name = this.pairings.find((p) => p.pcId === pcId)?.name ?? pcId;
		link.onClose = () => {
			handlers.closed();
			if (keel && this.#link === link) {
				// (an ordinary end: the app itself may answer again soon)
				log.info('sync', `Keel on ${name} closed the connection`);
				this.#link = null;
				this.connectedTo = null;
				this.connectedAddress = null;
				this.status = this.enabled ? 'connecting' : 'off';
				this.#pause = RECONNECT_MS * 5;
				this.#wake?.();
				return;
			}
			const why = `Connection to ${name} closed (${link.closeReason ?? 'unknown reason'}; ${synced ? 'had synced' : 'never synced'})`;
			if (this.#link === link) {
				this.#link = null;
				this.connectedTo = null;
				this.connectedAddress = null;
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

	/**
	 * Keel on a PC answered in its app's place and changes this device: PCs to add (with their
	 * address, key and a token they already accept) and to remove, and (since 2026-12-11) a new
	 * device `name` and data set name (`dataset`: the same id, a newer `renamedAt`), and its Updates
	 * choice (`updates`, with the `settings` option). Applied, saved,
	 * and answered with the pairings there are now, this device and its data set. Keel stays
	 * connected while its user changes things: each change is a message of its own.
	 */
	async #fromKeel(link: PcLink, pcId: string, text: string): Promise<void> {
		const hex = (v: unknown, n: number) => typeof v === 'string' && v.length === n && /^[0-9a-f]+$/.test(v);
		try {
			const m = JSON.parse(text) as { v?: unknown; from?: unknown; add?: unknown; remove?: unknown; name?: unknown; dataset?: unknown; updates?: unknown };
			if (m.v !== 1) throw new Error(`Keel sent version ${String(m.v)}: update the app`);
			// (checked as a scanned code is: the address goes into the connection's handshake; never the
			// PC this connection is with, `pcId`)
			const add = (Array.isArray(m.add) ? m.add : []).filter(
				// (no token: this device asks that PC first)
				(p: Partial<Pairing>) => hex(p.pcId, 16) && p.pcId !== pcId && (p.token === undefined || p.token === null || hex(p.token, 64)) && typeof p.name === 'string' && isPcAddress(p),
			) as Pairing[];
			const remove = (Array.isArray(m.remove) ? m.remove : []).filter((id): id is string => typeof id === 'string' && id !== pcId && this.pairings.some((p) => p.pcId === id));
			const from = typeof m.from === 'string' ? m.from.slice(0, 64) : 'a PC';
			const added = add.map((p) => ({ pcId: p.pcId, name: p.name.slice(0, 64), ip: p.ip, port: p.port, ufrag: p.ufrag, pass: p.pass, fingerprint: p.fingerprint, ...(p.token ? { token: p.token } : {}), pairedAt: Date.now() }));
			// (a PC this device has already, with the same key: its token and addresses stay, Keel's address joins them)
			const kept = added.map((p): Pairing => {
				const old = this.pairings.find((o) => o.pcId === p.pcId);
				if (!old || old.fingerprint !== p.fingerprint) return p;
				const merged: Pairing = {
					...p,
					...(!p.token && old.token ? { token: old.token } : {}),
					addresses: addressesOf(old),
					...(old.waitingAddress ? { waitingAddress: old.waitingAddress } : {}),
					...(old.reachAt !== undefined ? { reachAt: old.reachAt } : {}),
					...(old.gone ? { gone: old.gone } : {}),
				};
				return learned(merged, null, [`${p.ip}:${p.port}`]);
			});
			added.splice(0, added.length, ...kept);
			const gone = new Set([...remove, ...added.map((p) => p.pcId)]);
			this.pairings = [...this.pairings.filter((p) => !gone.has(p.pcId)), ...added];
			await this.#save();
			for (const pcId of remove) {
				this.manager.forgetDevice(pcId);
				await this.#options.workspace.forgetPeer(pcId);
			}
			if (typeof m.name === 'string' && m.name.trim() !== '' && m.name.trim() !== this.device!.name) {
				await this.rename(m.name.slice(0, 64));
				log.info('sync', `Keel on ${from} renamed this device “${this.device!.name}”`);
			}
			const d = m.dataset as Partial<Dataset> | undefined;
			const store = this.#options.workspace;
			if (d && typeof d.id === 'string' && typeof d.name === 'string' && typeof d.renamedAt === 'number' && store.adoptDataset) {
				if (await store.adoptDataset({ id: d.id, name: d.name, renamedAt: d.renamedAt })) log.info('sync', `Keel on ${from} renamed the data set “${d.name}”`);
			}
			const settings = this.#options.settings;
			if ((m.updates === 'auto' || m.updates === 'ask') && settings && m.updates !== settings.updates) {
				await settings.setUpdates(m.updates);
				log.info('sync', `Keel on ${from} set Updates to ${m.updates === 'auto' ? 'automatic' : 'after “Update”'}`);
			}
			// (asked only what this device has: nothing to show)
			if (added.length || remove.length) this.fromKeel = { from, added: added.map((p) => p.name), removed: remove };
			// (asked only what it has: nothing to log; Keel asks now and then)
			if (added.length || remove.length) log.info('sync', `Keel on ${from} gave this device ${added.length} PC${added.length === 1 ? '' : 's'}${remove.length ? ` and removed ${remove.length}` : ''}`);
			link.send(
				JSON.stringify({
					type: 'keel-done',
					v: 1,
					pairings: this.pairings.map((p) => ({ pcId: p.pcId, name: p.name, fingerprint: p.fingerprint })),
					device: { id: this.device!.id, name: this.device!.name },
					dataset: store.dataset ?? null,
					...(settings ? { updates: settings.updates } : {}),
					// (since 2026-12-15: its version and whether it found an update, for Keel's overview)
					...(this.#self().app ? { app: this.#self().app } : {}),
				}),
			);
		} catch (e) {
			log.warn('sync', `Keel’s pairings couldn’t be taken: ${errorMessage(e)}`);
			link.send(JSON.stringify({ type: 'keel-done', v: 1, error: errorMessage(e) }));
		}
	}

	/**
	 * What a PC told of its other PCs (`known`), taken into this device's pairings of them (not the
	 * PC told it: that one told its own addresses)
	 */
	async #learnKnown(fromPcId: string, known: unknown): Promise<void> {
		const entries = readKnown(known);
		if (!entries.length) return;
		const now = nowSeconds();
		let changed = false;
		const next = this.pairings.map((p) => {
			const entry = p.pcId !== fromPcId ? entries.find((e) => e.id === p.pcId) : undefined;
			if (!entry) return p;
			const merged = mergeKnown(addressesOf(p), p.gone ?? [], p.reachAt, entry, p.port, now);
			if (!merged.changed) return p;
			changed = true;
			const { gone: _, reachAt: __, ...rest } = p;
			return { ...rest, addresses: merged.list, ...(merged.reachAt !== undefined ? { reachAt: merged.reachAt } : {}), ...(merged.gone.length ? { gone: merged.gone } : {}) };
		});
		if (!changed) return;
		this.pairings = next;
		await this.#save();
	}

	/** Replaces a pairing as a whole (with the same `pcId`) */
	async #replace(pairing: Pairing): Promise<void> {
		this.pairings = this.pairings.map((p) => (p.pcId === pairing.pcId ? pairing : p));
		await this.#save();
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
			const paired: Pairing = { ...address, pcId: id, name, token, pairedAt: Date.now() };
			const used = link.address ?? `${code.ip}:${code.port}`;
			const pairing = learned(paired, used, link.reply.addresses, link.reply.reach);
			this.pairings = [...this.pairings.filter((p) => p.pcId !== id), pairing];
			try {
				await this.#save();
			} catch (e) {
				link.close();
				throw e;
			}
			// (what it knows of this device's other PCs: a failure here doesn't undo the pairing)
			await this.#learnKnown(id, link.reply.known).catch((e) => log.warn('sync', `What ${name} told of the other PCs couldn’t be saved: ${errorMessage(e)}`));
			this.#retry = 0;
			this.manager.forgetProblem(id);
			log.info('sync', `Paired with ${describePc({ name, ip: code.ip, port: code.port })} in ${Date.now() - started} ms`);
			this.#attach(link, id, used);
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

	/** The user's priority (undefined: the kind's default) and pin of a PC's address */
	async setAddress(pcId: string, address: string, priority: number | undefined, pinned: boolean): Promise<void> {
		this.#mayChange();
		const pairing = this.pairings.find((p) => p.pcId === pcId);
		if (!pairing) throw new Error('That PC isn’t paired any more.');
		if (priority !== undefined && !(Number.isInteger(priority) && priority >= 0 && priority <= 255)) throw new Error('The priority is a whole number from 0 to 255.');
		if (!addressesOf(pairing).some((a) => a.address === address)) throw new Error('That address isn’t known any more.');
		const list = addressesOf(pairing).map((a) => (a.address === address ? (({ priority: _, pinned: __, ...rest }) => ({ ...rest, ...(priority !== undefined ? { priority } : {}), ...(pinned ? { pinned } : {}) }))(a) : a));
		await this.#replace(this.#withRoom({ ...pairing, addresses: list, reachAt: editedReachAt(pairing.reachAt) }));
	}

	/** "Connect now": the next attempt right away, the pauses after failures forgotten */
	retryNow(): void {
		if (!this.enabled) return;
		log.info('sync', 'Connecting now (asked in Settings)');
		this.#retry = 0;
		this.#pause = 0;
		this.#failures.clear();
		this.#wake?.();
	}

	/** The user's address of a PC, by its IP: a new one, or in place of `replacing` (see addresses.ts `put`) */
	async putAddress(pcId: string, ip: string, replacing: string | null = null): Promise<void> {
		this.#mayChange();
		const pairing = this.pairings.find((p) => p.pcId === pcId);
		if (!pairing) throw new Error('That PC isn’t paired any more.');
		const addresses = put(addressesOf(pairing), ip, replacing);
		const added = splitAddress(addresses.find((a) => !addressesOf(pairing).some((o) => o.address === a.address))?.address ?? '')?.ip;
		// (the replaced one counts as removed, an older removal of the new one is undone: the crate's `put_address`)
		const old = replacing ? splitAddress(replacing)?.ip : undefined;
		const gone = (old && old !== added ? addGone(pairing.gone ?? [], old, nowSeconds()) : (pairing.gone ?? [])).filter((g) => g.ip !== added);
		// (the address it connects to first, if that's the one changed)
		const changed = replacing === `${pairing.ip}:${pairing.port}` ? splitAddress(addresses.find((a) => !addressesOf(pairing).some((o) => o.address === a.address))?.address ?? '') : null;
		const { gone: _, ...rest } = pairing;
		await this.#replace(this.#withRoom({ ...rest, addresses, ...(changed ? { ip: changed.ip, port: changed.port } : {}), reachAt: editedReachAt(pairing.reachAt), ...(gone.length ? { gone } : {}) }));
	}

	/** The order a PC's addresses are tried in (the user's) */
	async orderAddresses(pcId: string, addresses: readonly string[]): Promise<void> {
		this.#mayChange();
		const pairing = this.pairings.find((p) => p.pcId === pcId);
		if (!pairing) throw new Error('That PC isn’t paired any more.');
		await this.#replace({ ...pairing, addresses: order(addressesOf(pairing), addresses), reachAt: editedReachAt(pairing.reachAt) });
	}

	/**
	 * Removes a PC's address, on every device (a tombstone that the other devices learn); it comes
	 * back if the PC tells it again: then it really has it
	 */
	async removeAddress(pcId: string, address: string): Promise<void> {
		this.#mayChange();
		const pairing = this.pairings.find((p) => p.pcId === pcId);
		if (!pairing) throw new Error('That PC isn’t paired any more.');
		const ip = splitAddress(address)?.ip;
		const gone = ip ? addGone(pairing.gone ?? [], ip, nowSeconds()) : (pairing.gone ?? []);
		await this.#replace(this.#withRoom({ ...pairing, addresses: addressesOf(pairing).filter((a) => a.address !== address && (!ip || splitAddress(a.address)?.ip !== ip)), ...(gone.length ? { gone } : {}) }));
	}

	/** The address waiting for room takes a place, if there is one now */
	#withRoom(pairing: Pairing): Pairing {
		if (!pairing.waitingAddress) return pairing;
		const { list, learned: result } = learn(addressesOf(pairing), pairing.waitingAddress, nowSeconds());
		const { waitingAddress, ...rest } = pairing;
		return { ...rest, addresses: list, ...(result === 'full' ? { waitingAddress } : {}) };
	}

	/** Asks a PC that refused this device again (the user said so) */
	async askAgain(pcId: string): Promise<void> {
		this.#mayChange();
		this.#unanswered.delete(pcId);
		this.pairings = this.pairings.map((p) => (p.pcId === pcId ? (({ refused: _, ...rest }) => rest)(p) : p));
		await this.#save();
		this.#wake?.();
	}

	async rename(name: string): Promise<void> {
		this.#mayChange();
		const trimmed = name.trim().slice(0, 64);
		if (!trimmed) throw new Error('Enter a name.');
		this.device = { ...this.device!, name: trimmed };
		await this.#save();
	}
}
