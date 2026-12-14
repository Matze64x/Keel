/**
 * Runs the sync (protocol.ts) over the open connections to other devices: one `PeerSession`
 * per connection, changes of the data passed on to all the other connections, and what each sync
 * brought in reported as a notice. The transports (WebRTC to phones, TLS between PCs) only hand it
 * authenticated connections.
 */
import { log } from '../log';
import { errorMessage } from '../ui/errors';
import { checkNames, type SyncOptions } from './options';
import { PeerSession, type Dataset, type DeviceInfo } from './protocol';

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
		const { workspace, format, names, report: notify } = this.#options;
		/** Rounds finished on this connection (a round follows every change: only the first, and those that brought changes, are logged) */
		let rounds = 0;
		/** Logs a failure unless it's the device's known problem already (a reconnecting device fails the same way each time) */
		const logFailure = (message: string) => {
			if (this.problems[connection.peerId] !== message) log.warn('sync', `Syncing with ${attached.state.peer?.name ?? connection.peerId} failed: ${message}`);
		};
		const newSession = (again = false): PeerSession<D, S> =>
			new PeerSession({
				self,
				again,
				merger: isMerger(self, connection.peerId, peerIsPhone),
				store: workspace,
				format,
				appName: names.appName,
				peerId: connection.peerId,
				send: (message) => connection.send(JSON.stringify(message)),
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
				onFailed: (error) => {
					logFailure(error.message);
					this.#update(attached, { error: error.message });
					this.#problem(connection.peerId, error.message);
					connection.close();
				},
			});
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
				if (type === 'hello') {
					if (helloSeen) {
						// (the answer of a side that started over for this one: nothing to start over again;
						// this side's session knows that side already)
						if ((message as { again?: unknown }).again === true) return;
						// the other side started the conversation over on this connection (Keel's desktop app
						// handed it to the app, or back): a new session answers, the old one's rounds are void
						log.info('sync', `${attached.session.peer?.name ?? connection.peerId} started syncing anew on this connection`);
						attached.session.close();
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
				attached.session.close();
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
