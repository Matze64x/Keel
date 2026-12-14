/**
 * Runs the sync (protocol.ts) over the open connections to other devices: one `PeerSession`
 * per connection, changes of the data passed on to all the other connections, and what each sync
 * brought in reported as a notice. The transports (WebRTC to phones, TLS between PCs) only hand it
 * authenticated connections.
 */
import { log } from '../log';
import { errorMessage } from '../ui/errors';
import { checkNames, type SyncOptions, type SyncWorkspace } from './options';
import { PeerSession, type Dataset, type DeviceInfo, type ProfilesInfo, type SyncMessage, type SyncStore } from './protocol';

/** What sync needs of a workspace with profiles (keel/workspace's `Workspace` has it) */
interface ProfilesWorkspace<D> {
	readonly profiles: readonly { readonly pid: string; readonly dataset: Dataset | null; readonly current?: boolean }[];
	readonly deletedProfiles: readonly { readonly id: string; readonly at: number }[];
	onProfilesChange(listener: () => void): () => void;
	profileOf(datasetId: string): string | null;
	ensureProfile(dataset: Dataset, from?: { readonly peer: string; readonly empty: boolean; readonly theirs?: ReadonlySet<string> }): Promise<string | null>;
	profileDeleted(datasetId: string, at: number): Promise<void>;
	profileStore(pid: string): Promise<SyncStore<D> & { onChange(listener: (peer: string | null) => void): () => void }>;
	profileState(pid: string, peer?: string): Promise<{ dataset: Dataset | null; empty: boolean; based?: boolean }>;
}

/** The workspace's profiles, if it has them (an app's keel/workspace does; a test's store may not) */
function profilesOf<D>(workspace: SyncWorkspace<D>): ProfilesWorkspace<D> | null {
	return typeof (workspace as Partial<ProfilesWorkspace<D>>).profileStore === 'function' ? (workspace as unknown as ProfilesWorkspace<D>) : null;
}

/** Gives a profile a data set if it has none (the shown one through the app's workspace, so it knows it at once) */
async function makeDataset<D>(workspace: ProfilesWorkspace<D>, pid: string, deviceName: string): Promise<Dataset | null> {
	const shown = workspace.profiles.find((p) => p.current)?.pid === pid;
	const store = shown ? (workspace as unknown as SyncStore<D>) : await workspace.profileStore(pid).catch(() => null);
	return (await store?.ensureDataset?.(deviceName).catch(() => null)) ?? null;
}

/**
 * This device's profiles as told to device `peer`: one with data but no data set yet gets one, named
 * after the device, unless it keeps a base for `peer` (they synced before data sets existed): that
 * one waits for `peer`'s data set (see `takeProfiles`). `based`: the profile keeps a base for `peer`.
 */
async function profilesInfo<D>(workspace: ProfilesWorkspace<D>, deviceName: string, peer: string): Promise<ProfilesInfo> {
	const list: ProfilesInfo['list'][number][] = [];
	let waiting = false;
	const deleted = new Set(workspace.deletedProfiles.map((d) => d.id));
	for (const p of workspace.profiles) {
		let state = await workspace.profileState(p.pid, peer).catch(() => null);
		if (!state) continue;
		// (the shown one as the app's workspace has it: its own workspace hears an edit a moment later)
		if (p.current) {
			const shown = workspace as unknown as SyncStore<D>;
			state = { ...state, dataset: p.dataset, empty: shown.isEmpty?.(shown.current()) ?? state.empty };
		}
		if (!state.dataset && !p.dataset) {
			// (also an empty one: the merger makes the data set for both)
			if (state.based) {
				waiting = true;
				continue;
			}
			if (state.empty) continue;
			const dataset = await makeDataset(workspace, p.pid, deviceName);
			if (!dataset) continue;
			state = { ...state, dataset };
		}
		// (one just made: its data set may not be saved in its own keys yet; the index has it)
		const dataset = state.dataset ?? p.dataset;
		if (dataset && !deleted.has(dataset.id)) list.push({ dataset, empty: state.empty, ...(state.based ? { based: true as const } : {}) });
	}
	return { list, deleted: workspace.deletedProfiles.map((d) => ({ id: d.id, at: d.at })), ...(waiting ? { waiting: true as const } : {}) };
}

/** An open, authenticated connection to another device, carrying text messages in order */
export interface SyncConnection {
	/** The other device's id, as its key proved it */
	readonly peerId: string;
	send(text: string): void;
	/** Ends the connection (e.g. the sync failed) */
	close(): void;
}

export interface ConnectionState {
	readonly peer: DeviceInfo | null;
	readonly peerId: string;
	/** The last error that ended the sync on this connection */
	readonly error: string | null;
	/** When the last round finished (ms since 1970) */
	readonly lastSync: number | null;
}

/** Which side of a connection merges: the PC for a phone; between two PCs the lower id (both sides agree). */
export function isMerger(self: DeviceInfo, peerId: string, peerIsPhone: boolean): boolean {
	if (self.kind === 'phone') return false;
	return peerIsPhone || self.id < peerId;
}

/** When each device last synced with this one (a per-device convenience: kept in localStorage under `key`) */
function loadLastSynced(key: string): Record<string, number> {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
		return stored && typeof stored === 'object' ? (stored as Record<string, number>) : {};
	} catch {
		return {};
	}
}

function saveLastSynced(key: string, value: Record<string, number>): void {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// (only a convenience)
	}
}

/** What the screens show of a manager (Keel's stand-in sends it to the app's window, its client) */
export interface ManagerState {
	readonly connections: readonly ConnectionState[];
	readonly problems: Readonly<Record<string, string>>;
	readonly lastSynced: Readonly<Record<string, number>>;
	readonly unrelated: Readonly<Record<string, { readonly theirs: Dataset; readonly mine: Dataset }>>;
}

/** The user's choices about a device, done where the sync runs (Keel's stand-in, for its client) */
export type ManagerAction = { readonly t: 'combine' | 'forget-problem' | 'forget-device'; readonly peerId: string };

interface Attached<D extends object, S> {
	readonly connection: SyncConnection;
	/** Replaced when the other side starts the conversation over on the same connection */
	session: PeerSession<D, S>;
	state: ConnectionState;
}

export class SyncManager<D extends object, S> {
	readonly #options: SyncOptions<D, S>;
	readonly #self: () => DeviceInfo;
	readonly #attached = new Set<Attached<D, S>>();
	/** Connections and their state, for the screens */
	connections = $state.raw<readonly ConnectionState[]>([]);
	/** Why syncing with a device failed last, by device id (until a round with it succeeds); kept after it disconnected */
	problems = $state.raw<Readonly<Record<string, string>>>({});
	/** When a round with each device last finished (ms since 1970), by device id */
	lastSynced = $state.raw<Readonly<Record<string, number>>>({});
	/**
	 * Devices whose data set isn't related to this one's, by device id: nothing is synced with them
	 * until the user chooses to combine (`combine`) or removes the device. Also in `problems`.
	 */
	unrelated = $state.raw<Readonly<Record<string, { readonly theirs: Dataset; readonly mine: Dataset }>>>({});
	/** Devices the user chose to combine data sets with (this run) */
	readonly #combining = new Set<string>();
	/**
	 * The sync runs elsewhere (the app's window as Keel's client): this manager only shows its state
	 * (`mirror`), and the user's choices go there
	 */
	remote: ((action: ManagerAction) => void) | null = null;
	#stopListening: () => void;
	#stopListeningToDataset: () => void;

	/**
	 * `self`: this device (read at each new connection, so a renamed device introduces itself by its
	 * new name). `options.report`: called after each round that changed something here.
	 */
	constructor(options: SyncOptions<D, S>, self: () => DeviceInfo) {
		this.#options = { ...options, names: checkNames(options.names) };
		this.#self = self;
		this.lastSynced = loadLastSynced(options.names.lastSyncedKey);
		this.#stopListening = options.workspace.onChange((cause) => {
			for (const a of this.#attached) if (a.connection.peerId !== cause) a.session.localChanged();
		});
		// (a new name, or the data set agreed with one device: the others are told with a round)
		this.#stopListeningToDataset =
			options.workspace.onDatasetChange?.((cause) => {
				for (const a of this.#attached) if (a.connection.peerId !== cause) a.session.localChanged();
			}) ?? (() => {});
	}

	/**
	 * Starts syncing over a new connection. `peerIsPhone`: what the transport knows about the other
	 * side (phones connect over WebRTC). Returns the function to call with each received message,
	 * and the one to call when the connection closed.
	 */
	attach(connection: SyncConnection, peerIsPhone: boolean, hooks: { synced?: () => void } = {}): { receive: (text: string) => void; closed: () => void } {
		const self = this.#self();
		const merger = isMerger(self, connection.peerId, peerIsPhone);
		const { workspace, format, names, report: notify } = this.#options;
		/** Rounds finished on this connection (a round follows every change: only the first, and those that brought changes, are logged) */
		let rounds = 0;
		/** Logs a failure unless it's the device's known problem already (a reconnecting device fails the same way each time) */
		const logFailure = (message: string) => {
			if (this.problems[connection.peerId] !== message) log.warn('sync', `Syncing with ${attached.state.peer?.name ?? connection.peerId} failed: ${message}`);
		};
		const profiled = profilesOf(workspace);
		/** Both sides have profiles: each syncs in its own session (by data set id) */
		let profilesActive = false;
		const profileSessions = new Map<string, { session: PeerSession<D, S>; helloSeen: boolean; stop: () => void }>();
		/** A profile's messages that came before its session (it's being made here) */
		const waiting = new Map<string, SyncMessage[]>();
		/** The profiles the other side told it has */
		const theirIds = new Set<string>();
		/** Telling and taking profiles, one at a time */
		let profilesQueue: Promise<unknown> = Promise.resolve();
		/** The profile with this data set was deleted here (or got another data set id) */
		const profileGone = (id: string): boolean => !!profiled && (profiled.deletedProfiles.some((d) => d.id === id) || profiled.profileOf(id) === null);
		const sendProfile = (id: string) => (message: SyncMessage) => connection.send(JSON.stringify({ type: 'profile', id, message }));
		const newSession = (again = false, profile: { id: string; store: SyncStore<D> } | null = null): PeerSession<D, S> =>
			new PeerSession({
				self,
				again,
				merger,
				store: profile?.store ?? workspace,
				format,
				appName: names.appName,
				peerId: connection.peerId,
				send: profile ? sendProfile(profile.id) : (message) => connection.send(JSON.stringify(message)),
				...(profiled && !profile
					? {
							profiles: () => profilesInfo(profiled, self.name, connection.peerId),
							// (one profile: a base still relates them, as before profiles)
							strictDatasets: () => profiled.profiles.length > 1,
							onProfiles: (theirs: ProfilesInfo) => {
								profilesActive = true;
								takeProfiles(theirs);
								return true;
							},
						}
					: {}),
				allowCombine: () => this.#combining.has(connection.peerId),
				onUnrelated: (theirs, mine) => {
					const name = attached.state.peer?.name ?? attached.session.peer?.name ?? connection.peerId;
					const message = `${name} has another ${names.appName} data set (“${theirs.name}”; this one is “${mine.name}”). Syncing would combine them.`;
					if (this.problems[connection.peerId] === message) return;
					log.warn('sync', `Not synced with ${name}: its data set isn’t related to this one (“${theirs.name}”, here “${mine.name}”)`);
					this.unrelated = { ...this.unrelated, [connection.peerId]: { theirs, mine } };
					this.#problem(connection.peerId, message);
				},
				onSynced: (report) => {
					if (this.unrelated[connection.peerId]) this.#forgetUnrelated(connection.peerId);
					const changes = format.total(report.changes);
					if (rounds++ === 0 || changes > 0) log.info('sync', `Synced with ${report.peer.name}: ${changes === 0 ? 'nothing new here' : `${changes} change${changes === 1 ? '' : 's'} here`}`);
					this.#update(attached, { peer: report.peer, lastSync: Date.now(), error: null });
					this.#problem(connection.peerId, null);
					this.lastSynced = { ...this.lastSynced, [connection.peerId]: Date.now() };
					saveLastSynced(names.lastSyncedKey, this.lastSynced);
					hooks.synced?.();
					if (format.total(report.changes) > 0) notify(report);
				},
				...(profile && profiled ? { gone: () => profileGone(profile.id) || profile.store.gone === true } : {}),
				onFailed: (error) => {
					// (a round still under way in a profile deleted here: its session just ends, the other side hears of the deletion)
					if (profile && (profileGone(profile.id) || profile.store.gone === true)) {
						log.info('sync', `A deleted profile stopped syncing with ${attached.state.peer?.name ?? connection.peerId}`);
						return closeProfile(profile.id);
					}
					logFailure(error.message);
					this.#update(attached, { error: error.message });
					this.#problem(connection.peerId, error.message);
					// (one profile's failure stops that profile only; it starts again with the next connection)
					if (profile) closeProfile(profile.id);
					else connection.close();
				},
			});
		/** A profile's own session on this connection (made once both sides have it) */
		/** Profiles whose session is being made (their messages wait) */
		const creating = new Set<string>();
		let ended = false;
		/** Counts the conversation's starts: work queued for an older one is dropped */
		let generation = 0;
		const profileSession = async (id: string, pid: string, again = false): Promise<void> => {
			if ((profileSessions.has(id) && !again) || creating.has(id)) return;
			const started = generation;
			creating.add(id);
			let store: Awaited<ReturnType<ProfilesWorkspace<D>['profileStore']>>;
			try {
				store = await profiled!.profileStore(pid);
			} catch {
				// (deleted meanwhile)
				return;
			} finally {
				creating.delete(id);
			}
			if (ended || started !== generation) return;
			const old = profileSessions.get(id);
			old?.session.close();
			old?.stop();
			const session = newSession(again, { id, store });
			const stopChange = store.onChange((cause) => {
				if (cause !== connection.peerId) session.localChanged();
			});
			const stopDataset = store.onDatasetChange?.((cause) => {
				if (cause !== connection.peerId) session.localChanged();
			});
			profileSessions.set(id, {
				session,
				helloSeen: false,
				stop: () => {
					stopChange();
					stopDataset?.();
				},
			});
			session.start();
			for (const message of waiting.get(id)?.splice(0) ?? []) deliverProfile(id, message);
			waiting.delete(id);
		};
		const closeProfile = (id: string): void => {
			const entry = profileSessions.get(id);
			entry?.session.close();
			entry?.stop();
			profileSessions.delete(id);
			waiting.delete(id);
		};
		/** The other side's profiles (in its hello, or since): deleted ones go here too, new ones are made, each syncs */
		const takeProfiles = (theirs: ProfilesInfo): void => {
			const started = generation;
			profilesQueue = profilesQueue
				.then(async () => {
					if (started !== generation) return;
					for (const d of theirs.deleted.slice(0, 500)) {
						if (typeof d?.id !== 'string' || typeof d.at !== 'number') continue;
						closeProfile(d.id);
						theirIds.delete(d.id);
						await profiled!.profileDeleted(d.id, d.at);
					}
					/** Their data sets, listed or deleted */
					const theirSets = new Set([...theirs.list.slice(0, 100).flatMap((e) => (typeof e?.dataset?.id === 'string' ? [e.dataset.id] : [])), ...theirs.deleted.slice(0, 500).flatMap((d) => (typeof d?.id === 'string' ? [d.id] : []))]);
					for (const entry of theirs.list.slice(0, 100)) {
						const dataset = entry?.dataset;
						if (!dataset || typeof dataset.id !== 'string' || typeof dataset.name !== 'string' || typeof dataset.renamedAt !== 'number') continue;
						theirIds.add(dataset.id);
						let pid = profiled!.profileOf(dataset.id);
						const based = (entry as { based?: unknown }).based === true;
						// (one that synced with this device before data sets existed: this side's profile from then takes it)
						if (pid === null) pid = await profiled!.ensureProfile(dataset, based ? { peer: connection.peerId, empty: entry.empty === true, theirs: theirSets } : undefined);
						if (pid !== null) await profileSession(dataset.id, pid);
					}
					// a profile here that synced with that device before data sets existed and still has no
					// data set (that side had none to give): the merger gives it one, the other side takes it;
					// if only this side waits and it isn't the merger (that side lost its base), it makes its own
					if (!merger && theirs.waiting === true) return;
					let made = false;
					for (const p of profiled!.profiles) {
						if (p.dataset) continue;
						const state = await profiled!.profileState(p.pid, connection.peerId).catch(() => null);
						if (!state || state.dataset || !state.based) continue;
						const dataset = await makeDataset(profiled!, p.pid, self.name);
						if (!dataset) continue;
						made = true;
						await profileSession(dataset.id, p.pid);
					}
					if (made) tellProfiles();
				})
				.catch((e: unknown) => log.warn('sync', `Can’t take the profiles of ${attached.state.peer?.name ?? connection.peerId}: ${errorMessage(e)}`));
		};
		/** What was told last (the same isn't told again) */
		let told = '';
		/** This side's profiles changed: told to the other side (it makes, deletes or renames them) */
		const tellProfiles = (): void => {
			if (!profilesActive || !profiled) return;
			profilesQueue = profilesQueue
				.then(async () => {
					const info = await profilesInfo(profiled, self.name, connection.peerId);
					// (deleted here, or its data set id changed (both devices agreed on another): its session ends;
					// the other side deletes it as it hears, or ends it too)
					for (const id of [...profileSessions.keys()]) if (profiled.deletedProfiles.some((d) => d.id === id) || profiled.profileOf(id) === null) closeProfile(id);
					const text = JSON.stringify({ type: 'profiles', ...info });
					if (text === told) return;
					told = text;
					connection.send(text);
				})
				.catch(() => undefined);
		};
		const deliverProfile = (id: string, message: SyncMessage): void => {
			const wait = () => {
				const list = waiting.get(id) ?? [];
				if (list.length < 100) list.push(message);
				waiting.set(id, list);
			};
			const entry = profileSessions.get(id);
			if (!entry || creating.has(id)) {
				// (being made, made here meanwhile, or the other side's profile: once it's here too)
				wait();
				const pid = profiled?.profileOf(id) ?? null;
				if (pid !== null && !entry) void profileSession(id, pid);
				return;
			}
			if (message.type === 'hello') {
				if (entry.helloSeen) {
					if (message.again === true) return;
					// (that profile's conversation started over: a new session answers)
					const pid = profiled?.profileOf(id);
					if (pid === null || pid === undefined) return;
					wait();
					void profileSession(id, pid, true);
					return;
				}
				entry.helloSeen = true;
			} else if (!entry.helloSeen) return;
			entry.session.receive(message);
		};
		const stopProfilesChange = profiled?.onProfilesChange(tellProfiles) ?? (() => {});
		// (the shown profile got its first data, or a data set: the other side, which skipped it while it was blank, is told)
		const stopShownChange = profiled
			? workspace.onChange((cause) => {
					const shown = profiled.profiles.find((p) => p.current)?.dataset;
					// (no data set yet, e.g. after the only profile was deleted: telling it gives it one)
					if (cause === null && (!shown || (!theirIds.has(shown.id) && !profileSessions.has(shown.id)))) tellProfiles();
				})
			: () => {};
		const attached: Attached<D, S> = {
			connection,
			state: { peer: null, peerId: connection.peerId, error: null, lastSync: null },
			session: newSession(),
		};
		/** The other side said hello on this connection (a later hello starts the conversation over) */
		let helloSeen = false;
		this.#attached.add(attached);
		this.#publish();
		attached.session.start();
		return {
			receive: (text) => {
				let message;
				try {
					message = JSON.parse(text);
				} catch (e) {
					const message = `Unreadable message from the other device (${errorMessage(e)}).`;
					logFailure(message);
					this.#update(attached, { error: message });
					this.#problem(connection.peerId, message);
					attached.session.close();
					connection.close();
					return;
				}
				const type = (message as { type?: unknown } | null)?.type;
				// (a profile's own session's message, and the other side's profiles: once both have profiles)
				if (type === 'profile' && profilesActive) {
					const { id, message: inner } = message as { id?: unknown; message?: unknown };
					if (typeof id === 'string' && inner && typeof inner === 'object') deliverProfile(id, inner as SyncMessage);
					return;
				}
				if (type === 'profiles' && profilesActive) return takeProfiles(message as ProfilesInfo);
				if (type === 'hello') {
					if (helloSeen) {
						// (the answer of a side that started over for this one: nothing to start over again;
						// this side's session knows that side already)
						if ((message as { again?: unknown }).again === true) return;
						// the other side started the conversation over on this connection (Keel's desktop app
						// handed it to the app, or back): a new session answers, the old one's rounds are void
						log.info('sync', `${attached.session.peer?.name ?? connection.peerId} started syncing anew on this connection`);
						attached.session.close();
						// (the profiles' sessions start over with it: its hello tells them again)
						for (const id of [...profileSessions.keys()]) closeProfile(id);
						profilesActive = false;
						generation++;
						told = '';
						attached.session = newSession(true);
						attached.session.start();
					}
					helloSeen = true;
				} else if (!helloSeen) {
					// (before its hello: what's left of a conversation that was started over)
					return;
				}
				attached.session.receive(message);
			},
			closed: () => {
				ended = true;
				attached.session.close();
				for (const id of [...profileSessions.keys()]) closeProfile(id);
				stopProfilesChange();
				stopShownChange();
				this.#attached.delete(attached);
				this.#publish();
			},
		};
	}

	#update(attached: Attached<D, S>, changes: Partial<ConnectionState>): void {
		attached.state = { ...attached.state, ...changes, peer: changes.peer ?? attached.state.peer ?? attached.session.peer };
		this.#publish();
	}

	#problem(peerId: string, message: string | null): void {
		if ((this.problems[peerId] ?? null) === message) return;
		const { [peerId]: _, ...others } = this.problems;
		this.problems = message === null ? others : { ...others, [peerId]: message };
	}

	/** A problem the transport found (e.g. the other device refused this one) */
	setProblem(peerId: string, message: string): void {
		// (the sync runs elsewhere, which hears it too)
		if (this.remote) return;
		this.#problem(peerId, message);
		this.#forgetUnrelated(peerId);
	}

	/**
	 * The user chose to combine this device's data set with another device's (see `unrelated`): the
	 * next round merges both, and both keep one data set.
	 */
	combine(peerId: string): void {
		if (this.remote) return this.remote({ t: 'combine', peerId });
		this.#combining.add(peerId);
		for (const a of this.#attached) if (a.connection.peerId === peerId) a.session.combine();
	}

	#forgetUnrelated(peerId: string): void {
		const { [peerId]: _, ...others } = this.unrelated;
		this.unrelated = others;
	}

	/** Forgets a device's problem (e.g. it was paired anew) */
	forgetProblem(peerId: string): void {
		if (this.remote) return this.remote({ t: 'forget-problem', peerId });
		this.#problem(peerId, null);
		this.#forgetUnrelated(peerId);
	}

	/** Forgets what's known about a device (it was unpaired) */
	forgetDevice(peerId: string): void {
		// (done where the sync runs; here too, for when this window syncs itself again)
		this.remote?.({ t: 'forget-device', peerId });
		this.#problem(peerId, null);
		this.#forgetUnrelated(peerId);
		this.#combining.delete(peerId);
		const { [peerId]: _, ...others } = this.lastSynced;
		this.lastSynced = others;
		saveLastSynced(this.#options.names.lastSyncedKey, others);
	}

	/** What the screens show (for the app's window, while it's Keel's client) */
	snapshot(): ManagerState {
		return { connections: this.connections, problems: this.problems, lastSynced: this.lastSynced, unrelated: this.unrelated };
	}

	/** Shows another manager's state (the sync runs there: `remote`) */
	mirror(state: ManagerState): void {
		this.connections = state.connections;
		this.problems = state.problems;
		this.unrelated = state.unrelated;
		// (kept: shown as it is once this window syncs itself again)
		if (JSON.stringify(state.lastSynced) !== JSON.stringify(this.lastSynced)) saveLastSynced(this.#options.names.lastSyncedKey, state.lastSynced);
		this.lastSynced = state.lastSynced;
	}

	/** Does a choice the app's window (Keel's client) passed on */
	act(action: ManagerAction): void {
		if (action.t === 'combine') this.combine(action.peerId);
		else if (action.t === 'forget-problem') this.forgetProblem(action.peerId);
		else if (action.t === 'forget-device') this.forgetDevice(action.peerId);
	}

	#publish(): void {
		this.connections = [...this.#attached].map((a) => a.state);
	}

	stop(): void {
		this.#stopListening();
		this.#stopListeningToDataset();
		for (const a of this.#attached) {
			a.session.close();
			a.connection.close();
		}
		this.#attached.clear();
		this.#publish();
	}
}
