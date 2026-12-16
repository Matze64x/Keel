/**
 * Keel syncing a closed app's data in its place: while Keel answers phones for an app (PhoneHub),
 * it loads the app's Keel module (keel/module: its data format, merge, keys and names, which the
 * app writes into its data folder at every start) and runs the same keel/workspace and keel/sync
 * code the app runs, on the app's own data files (keel/workspace's file store, through Keel's
 * `keel_workspace_*` commands, which hold the app's lock). Phones can't tell Keel from the app.
 *
 * Only a store the app made is used: an app on a version without one is told to update (Keel never
 * makes one: the app would then skip moving its data out of IndexedDB).
 */
import { untrack } from 'svelte';
import { DesktopFiles } from 'keel/desktop';
import { log } from 'keel/log';
import { checkKeelModule, type KeelModule } from 'keel/module';
import { profilesMirror, SyncManager, type DeviceInfo, type ManagerAction } from 'keel/sync';

/** Which connection: a phone's (keel::manager's endpoint) or another PC's (its PcNet) */
export type PeerKind = 'phone' | 'pc';
import { errorMessage } from 'keel/ui';
import { FileBackend, Workspace, type StoreInvoke } from 'keel/workspace';
import type { Dataset } from './apps';
import type { Backend } from './net.svelte';

/** Loads a module's text and gives its default export */
export type ModuleLoader = (text: string) => Promise<unknown>;

/** In the window: a module from its text, through a blob URL (the CSP allows `blob:` scripts) */
export const loadFromBlob: ModuleLoader = async (text) => {
	const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
	try {
		return ((await import(/* @vite-ignore */ url)) as { default?: unknown }).default;
	} finally {
		URL.revokeObjectURL(url);
	}
};

export interface StandInState {
	/** Why Keel can't sync the app's data (null: it does) */
	readonly problem: string | null;
	/** When a round with a device last finished here (ms since 1970) */
	readonly lastSync: number | null;
	/** It runs (Keel can change the app's profiles) */
	readonly running?: boolean;
}

interface Handlers {
	receive(text: string): void;
	closed(): void;
}

/** How a stand-in's messages reach the app's phones and PCs */
export interface StandInTransport {
	send(conn: number, text: string, kind: PeerKind): Promise<unknown>;
	close(conn: number, kind: PeerKind): Promise<unknown>;
}

interface StandIn {
	readonly transport: StandInTransport;
	readonly module: KeelModule;
	/** The module's code it runs (the app's keel-module.js when it started) */
	readonly moduleText: string;
	readonly workspace: Workspace<object, { readonly next: object }, number>;
	readonly manager: SyncManager<object, unknown>;
	/** By kind and connection number (phones and PCs count their connections apart) */
	readonly connections: Map<string, Handlers>;
	/** Mirrors the data set in the app's sync.json (`force`: also if it's the one mirrored last) */
	readonly mirror: (force?: boolean) => void;
	/** Stops mirroring the data set */
	readonly stopMirroring: () => void;
	/** Stops reloading on the app window's commits */
	readonly stopWatching: () => void;
	/** Stops telling the app's window the sync's state */
	readonly stopTelling: () => void;
}

const key = (kind: PeerKind, conn: number) => `${kind}:${conn}`;

/** An app's stand-in: announced before Keel starts serving the app (connections may come before it's loaded), then started */
interface Entry {
	readonly ready: Promise<StandIn | null>;
	resolve(standIn: StandIn | null): void;
	started: boolean;
	/** Stopped: nothing more goes out (sends still queued are dropped: the app may have taken over) */
	stopped: boolean;
	/** Where its messages go, known before it's started (to close a connection it can't sync) */
	transport: StandInTransport | null;
}

function entry(transport: StandInTransport | null = null): Entry {
	let resolve!: (standIn: StandIn | null) => void;
	const ready = new Promise<StandIn | null>((r) => (resolve = r));
	return { ready, resolve, started: false, stopped: false, transport };
}

export interface StandInApp {
	readonly identifier: string;
	readonly name: string;
	/** This PC in that app (its id and name, as phones know it) */
	readonly self: DeviceInfo;
	/** The app's backup file (its keel-settings.json; null: none) */
	backupPath(): string | null;
	/** Where its messages go (default: Keel answering in its place while it's closed, `keel_phone_*`/`keel_pc_*`) */
	readonly transport?: StandInTransport;
}

/** A change of an app's profiles from Keel (by data set id) */
export type ProfileChange =
	| { readonly op: 'create'; readonly name: string }
	| { readonly op: 'rename'; readonly id: string; readonly name: string }
	| { readonly op: 'delete'; readonly id: string }
	| { readonly op: 'merge'; readonly id: string; readonly into: string };

/** A profile change as another Keel sent it (null: not one) */
export function readProfileChange(value: unknown): ProfileChange | null {
	const c = value as Record<string, unknown> | null;
	const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
	if (!c) return null;
	if (c['op'] === 'create' && text(c['name'], 64)) return { op: 'create', name: c['name'] as string };
	if (c['op'] === 'rename' && text(c['id'], 64) && text(c['name'], 64)) return { op: 'rename', id: c['id'] as string, name: c['name'] as string };
	if (c['op'] === 'delete' && text(c['id'], 64)) return { op: 'delete', id: c['id'] as string };
	if (c['op'] === 'merge' && text(c['id'], 64) && text(c['into'], 64)) return { op: 'merge', id: c['id'] as string, into: c['into'] as string };
	return null;
}

export class StandIns {
	/** By identifier, for the apps Keel stands in for */
	states = $state.raw<Readonly<Record<string, StandInState>>>({});
	/** Each app's stand-in (resolves to null if it couldn't start); none: connections are closed */
	readonly #apps = new Map<string, Entry>();
	readonly #backend: Pick<Backend, 'invoke'>;
	readonly #load: ModuleLoader;
	/** Called when a stand-in mirrored a changed data set (Keel shows it anew) */
	ondataset: (() => void) | null = null;
	/** The mirror each app's sync.json had last (Keel shows it anew only when it changed) */
	readonly #shown = new Map<string, string | null>();
	/** By identifier: the stand-in's reload when the app's window (Keel's client) committed */
	readonly #watchers = new Map<string, Set<() => void>>();

	constructor(backend: Pick<Backend, 'invoke'>, load: ModuleLoader = loadFromBlob) {
		this.#backend = backend;
		this.#load = load;
	}

	/**
	 * Keel is about to serve the app: connections that come before `start` wait for it (the other
	 * PCs dial as soon as the app's port is open, before Keel's window hears it's served).
	 */
	prepare(identifier: string, transport: StandInTransport | null = null): void {
		if (!this.#apps.has(identifier)) this.#apps.set(identifier, entry(transport));
	}

	/**
	 * Starts syncing the app's data (Keel now serves it). Never throws: a problem shows in `states`,
	 * and the next `start` tries again.
	 */
	start(app: StandInApp): Promise<StandIn | null> {
		let current = this.#apps.get(app.identifier);
		if (current?.started) return current.ready;
		if (!current) this.#apps.set(app.identifier, (current = entry(app.transport ?? null)));
		current.started = true;
		const starting = current;
		void this.#start(app, starting).then((standIn) => starting.resolve(standIn));
		return starting.ready;
	}

	async #start(app: StandInApp, mine: Entry): Promise<StandIn | null> {
		const { identifier } = app;
		const current = () => this.#apps.get(identifier) === mine;
		try {
			const text = await this.#backend.invoke<string | null>('keel_module_read', { identifier });
			if (text === null) throw new Error(`Update ${app.name} on this PC and open it once: its version doesn’t hand Keel what syncing its data needs.`);
			let loaded: unknown;
			try {
				loaded = await this.#load(text);
			} catch (e) {
				throw new Error(`${app.name}’s Keel module can’t be loaded (${errorMessage(e)}): open ${app.name} once to write it anew.`);
			}
			const module = checkKeelModule(loaded);
			if (typeof module === 'string') throw new Error(`${app.name}’s Keel module: ${module}`);
			const invoke: StoreInvoke = (command, args = {}) => this.#backend.invoke(`keel_${command}`, { identifier, ...args });
			const workspace = new Workspace<object, { readonly next: object }, number>({
				...(module.workspace as KeelModule<object>['workspace']),
				now: () => Date.now(),
				files: new DesktopFiles(module.files),
				backupPath: { get: () => app.backupPath(), set: () => undefined },
				backend: (keys) => new FileBackend(keys, { invoke, fallback: null, watch: (onChange) => this.#watch(identifier, onChange) }),
			});
			// (the app's window, as Keel's client, edits the same files: reloaded after each of its commits,
			// also one that comes while it loads)
			const stopWatching = workspace.watch();
			await workspace.load();
			const manager = new SyncManager<object, unknown>(
				{
					workspace,
					format: module.sync.format as KeelModule<object>['sync']['format'],
					names: module.sync.names,
					report: ({ peer, changes }) => {
						const what = module.describe?.(changes) ?? `${module.sync.format.total(changes)} change(s)`;
						log.info('keel', `${app.name}: synced with ${peer.name} in its place (${what})`);
						if (this.#apps.has(identifier)) this.#set(identifier, { lastSync: Date.now() });
					},
				},
				() => app.self,
			);
			// (stopped meanwhile)
			if (!current()) {
				manager.stop();
				stopWatching();
				return null;
			}
			this.#set(identifier, { problem: null, lastSync: null });
			void this.#send(identifier, 'keel-standin-problem', null);
			// (combining the user chose before a restart still holds)
			for (const peerId of this.#combining.get(identifier) ?? []) manager.combine(peerId);
			log.info('keel', `Syncing ${app.name}’s data in its place`);
			const backend = this.#backend;
			const transport: StandInTransport = app.transport ?? {
				send: (conn, text, kind) => backend.invoke(`keel_${kind}_send`, { identifier, conn, text }),
				close: (conn, kind) => backend.invoke(`keel_${kind}_close`, { identifier, conn }),
			};
			// (a sync may rename the data set, or agree on another one: mirrored in sync.json at once, as
			// the app's window does, so Keel shows it; once now too, for one missed before)
			let mirrored: string | null = null;
			const mirror = (force = false) => {
				const dataset = workspace.dataset;
				const text = dataset && JSON.stringify([dataset.id, dataset.name, dataset.renamedAt]);
				if (!text || (!force && text === mirrored)) return;
				mirrored = text;
				// (failed: the next change or round tries again)
				void this.#mirrorDataset(identifier, mine, workspace).then((ok) => {
					if (!ok && mirrored === text) mirrored = null;
				});
			};
			const stopDataset = workspace.onDatasetChange(() => mirror());
			mirror(true);
			// (every profile's data set too, for the grid)
			let profilesMirrored: string | null = null;
			let profilesQueue: Promise<void> = Promise.resolve();
			const mirrorProfiles = () => {
				const profiles = profilesMirror(workspace);
				const text = JSON.stringify(profiles);
				if (profiles === null || text === profilesMirrored || this.#apps.get(identifier) !== mine || mine.stopped) return;
				profilesMirrored = text;
				// (one after the other: a later list never lands before an earlier one)
				profilesQueue = profilesQueue.then(() =>
					this.#backend.invoke('keel_mirror_profiles', { identifier, profiles }).then(
						() => this.ondataset?.(),
						(e: unknown) => {
							if (profilesMirrored === text) profilesMirrored = null;
							log.info('keel', `Profiles not mirrored: ${errorMessage(e)}`);
						},
					),
				);
			};
			const stopProfiles = workspace.onProfilesChange(mirrorProfiles);
			mirrorProfiles();
			const stopMirroring = () => {
				stopDataset();
				stopProfiles();
			};
			// (the app's window, while it's Keel's client, shows the sync's state: told at each change)
			const stopTelling = $effect.root(() => {
				$effect(() => {
					const state = manager.snapshot();
					untrack(() => void this.#tell(identifier, state));
				});
			});
			this.#set(identifier, { running: true });
			return { transport, module, moduleText: text, workspace, manager, connections: new Map(), mirror, stopMirroring, stopWatching, stopTelling };
		} catch (e) {
			// (stopped meanwhile, e.g. the app started: not a problem to show)
			if (!current()) return null;
			const problem = errorMessage(e);
			if (this.states[identifier]?.problem !== problem) log.warn('keel', `Can’t sync ${app.name}’s data in its place: ${problem}`);
			this.#set(identifier, { problem, lastSync: null, running: false });
			// (the app's window, if it's Keel's client, says so)
			void this.#send(identifier, 'keel-standin-problem', problem);
			// (its connections are closed; the next `start` tries again)
			this.#apps.delete(identifier);
			return null;
		}
	}

	/** By identifier: the last message to the app's window (they go one after the other: separate invokes could overtake each other) */
	readonly #told = new Map<string, Promise<void>>();
	/** By identifier: the devices the user chose to combine data sets with (kept through a stand-in's restart) */
	readonly #combining = new Map<string, Set<string>>();

	/** Tells the app's window an event (nothing if it isn't linked), after the ones before */
	#send(identifier: string, name: string, payload: unknown): Promise<void> {
		const text = JSON.stringify({ t: 'event', name, payload });
		const next = (this.#told.get(identifier) ?? Promise.resolve()).then(() => this.#backend.invoke<void>('keel_link_send', { identifier, text })).catch(() => undefined);
		this.#told.set(identifier, next);
		return next;
	}

	/** Tells the app's window the sync's state */
	#tell(identifier: string, state: ReturnType<SyncManager<object, unknown>['snapshot']>): Promise<void> {
		return this.#send(identifier, 'keel-sync-state', state);
	}

	/** Tells the app's window (it just became Keel's client) the sync's state as it is */
	async tellState(identifier: string): Promise<void> {
		const standIn = await this.#apps.get(identifier)?.ready;
		if (standIn) await this.#tell(identifier, standIn.manager.snapshot());
		await this.#send(identifier, 'keel-standin-problem', this.states[identifier]?.problem ?? null);
	}

	/** A choice the user made in the app's window (Keel's client) about a device */
	async act(identifier: string, action: ManagerAction): Promise<void> {
		const combining = this.#combining.get(identifier) ?? new Set();
		this.#combining.set(identifier, combining);
		if (action.t === 'combine') combining.add(action.peerId);
		else if (action.t === 'forget-device') combining.delete(action.peerId);
		(await this.#apps.get(identifier)?.ready)?.manager.act(action);
	}

	/**
	 * Changes the app's profiles through its stand-in (they go to every device with the sync), by data
	 * set id. Throws why not (no stand-in: Keel doesn't sync for the app on this PC).
	 */
	async changeProfiles(identifier: string, change: ProfileChange): Promise<void> {
		const standIn = await this.#apps.get(identifier)?.ready;
		if (!standIn) throw new Error('Keel doesn’t sync for this app on this PC.');
		const w = standIn.workspace;
		const pidOf = (id: string) => {
			const pid = w.profileOf(id);
			if (pid === null) throw new Error('That profile doesn’t exist any more.');
			return pid;
		};
		if (change.op === 'create') await w.createProfile(change.name);
		else if (change.op === 'rename') {
			// (the shown one through the workspace that shows it, so the profile index gets the new name at once)
			const pid = pidOf(change.id);
			await (w.profiles.find((p) => p.current)?.pid === pid ? w : await w.profileStore(pid)).renameDataset(change.name);
		}
		else if (change.op === 'delete') await w.deleteProfile(pidOf(change.id));
		else await w.mergeProfile(pidOf(change.id), pidOf(change.into));
	}

	/** Another PC refused this one (the networking says so): shown as the device's problem */
	async refused(identifier: string, peerId: string, reason: string): Promise<void> {
		(await this.#apps.get(identifier)?.ready)?.manager.setProblem(peerId, reason);
	}

	/** Writes the app's backup files now (every profile's), in its place; throws if Keel doesn't sync for it */
	async backupAll(identifier: string): Promise<void> {
		const standIn = await this.#apps.get(identifier)?.ready;
		if (!standIn) throw new Error('Keel doesn’t sync for this app on this PC.');
		await standIn.workspace.backupAll();
	}

	/** Whether the app's stand-in runs now (Keel can change its profiles) */
	running(identifier: string): boolean {
		return this.states[identifier]?.running === true;
	}

	/** Whether the app has a stand-in (running, or starting) */
	has(identifier: string): boolean {
		return this.#apps.has(identifier);
	}

	/** Whether the app's stand-in runs, with this module code */
	async runs(identifier: string, moduleText: string | null): Promise<boolean> {
		const standIn = await this.#apps.get(identifier)?.ready;
		return !!standIn && standIn.moduleText === moduleText;
	}

	/** The app's window (Keel's client) committed to its files: its stand-in reloads (`keel-workspace-changed`) */
	changed(identifier: string): void {
		for (const onChange of this.#watchers.get(identifier) ?? []) onChange();
	}

	#watch(identifier: string, onChange: () => void): () => void {
		const set = this.#watchers.get(identifier) ?? new Set();
		this.#watchers.set(identifier, set);
		set.add(onChange);
		return () => void set.delete(onChange);
	}

	/** The data set into the app's sync.json; a newer name Keel left there is taken (as the app's window does) */
	async #mirrorDataset(identifier: string, mine: Entry, workspace: StandIn['workspace']): Promise<boolean> {
		const dataset = workspace.dataset;
		// (this stand-in only, while it runs: the app may have taken over meanwhile)
		const current = () => this.#apps.get(identifier) === mine && !mine.stopped;
		if (!dataset || !current()) return true;
		try {
			const there = await this.#backend.invoke<Dataset | null>('keel_mirror_dataset', { identifier, dataset: { id: dataset.id, name: dataset.name, renamedAt: dataset.renamedAt } });
			if (!current()) return true;
			if (there && there.id === dataset.id && there.renamedAt > dataset.renamedAt) await workspace.adoptDataset(there);
			const shown = there && JSON.stringify([there.id, there.name, there.renamedAt]);
			if (shown !== this.#shown.get(identifier)) {
				this.#shown.set(identifier, shown);
				this.ondataset?.();
			}
			return true;
		} catch (e) {
			log.info('keel', `Data set not mirrored: ${errorMessage(e)}`);
			return false;
		}
	}

	#set(identifier: string, changes: Partial<StandInState>): void {
		const before = this.states[identifier] ?? { problem: null, lastSync: null };
		this.states = { ...this.states, [identifier]: { ...before, ...changes } };
	}

	/**
	 * Stops syncing the app's data: Keel let go of it (the app starts: its lock is the app's now,
	 * nothing more is written) or is about to (Connect off: `flush` writes a backup that's due).
	 */
	async stop(identifier: string, { flush = false } = {}): Promise<void> {
		const running = this.#apps.get(identifier);
		this.#apps.delete(identifier);
		if (running) running.stopped = true;
		const { [identifier]: _, ...rest } = this.states;
		this.states = rest;
		if (!running) return;
		if (!running.started) running.resolve(null);
		const standIn = await running.ready;
		if (!standIn) return;
		for (const c of new Set(standIn.connections.values())) c.closed();
		standIn.connections.clear();
		standIn.stopMirroring();
		standIn.stopWatching();
		standIn.stopTelling();
		standIn.manager.stop();
		// (the app catches up on a backup it missed at its next start)
		if (flush) await standIn.workspace.flushBackup().catch(() => undefined);
	}

	/** A phone or another PC connected to Keel for the app: its sync runs here */
	connected(identifier: string, conn: number, peerId: string, kind: PeerKind = 'phone'): void {
		// (Keel can't sync the app's data: another PC isn't kept waiting for an answer; a phone stays
		// connected for Keel's own messages, its pairings and settings)
		const current = this.#apps.get(identifier);
		const close = () =>
			void (kind === 'pc' && (current?.transport ? current.transport.close(conn, kind) : this.#backend.invoke('keel_pc_close', { identifier, conn })).catch(() => undefined));
		if (!current) return close();
		void current.ready.then((standIn) => {
			if (!standIn) return close();
			// one message after the other: separate invokes could overtake each other
			let chain: Promise<unknown> = Promise.resolve();
			// (a newer connection to the same device replaces an older one: never two sessions with one base)
			const old = standIn.connections.get(`peer:${peerId}`);
			old?.closed();
			const handlers = standIn.manager.attach(
				{
					peerId,
					send: (text) => void (chain = chain.then(() => (current.stopped ? undefined : standIn.transport.send(conn, text, kind))).catch(() => undefined)),
					close: () => void (chain = chain.then(() => (current.stopped ? undefined : standIn.transport.close(conn, kind))).catch(() => undefined)),
				},
				kind === 'phone',
				// (a first sync may have made the data set: `ensureDataset` tells no listener)
				{ synced: () => standIn.mirror() },
			);
			standIn.connections.set(key(kind, conn), handlers);
			standIn.connections.set(`peer:${peerId}`, handlers);
		});
	}

	/** Keel renamed the app's data set in its sync.json: its running stand-in takes the name now */
	remirror(identifier: string): void {
		void this.#apps.get(identifier)?.ready.then((standIn) => standIn?.mirror(true));
	}

	message(identifier: string, conn: number, text: string, kind: PeerKind = 'phone'): void {
		void this.#apps.get(identifier)?.ready.then((standIn) => standIn?.connections.get(key(kind, conn))?.receive(text));
	}

	closed(identifier: string, conn: number, kind: PeerKind = 'phone'): void {
		void this.#apps.get(identifier)?.ready.then((standIn) => {
			const handlers = standIn?.connections.get(key(kind, conn));
			if (!standIn || !handlers) return;
			handlers.closed();
			for (const [k, h] of standIn.connections) if (h === handlers) standIn.connections.delete(k);
		});
	}
}
