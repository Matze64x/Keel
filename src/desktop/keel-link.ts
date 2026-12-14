/**
 * The app's window and Keel's desktop app over the local link (keel::sync::local), while Keel syncs
 * for the app ("Let Keel sync"): Keel holds the app's ports and identity and, with a Keel that knows
 * it (client-server, 2026-12-15), the app's data: the window is its client. The window's commands go
 * to Keel and are answered there, and Keel's events come back. The messages (lines of JSON):
 *   to Keel:    { t: 'call', id, command, args }   a sync_* command, as the window would invoke it;
 *                                                    `keel_client` (the window is Keel's client) and
 *                                                    `workspace_open/read/commit` (its data)
 *               { t: 'attach' }                      an older Keel: the window runs the sync now (Keel
 *                                                    hands it the connections)
 *   from Keel:  { t: 'reply', id, ok, value | error }
 *               { t: 'event', name, payload }        a sync-* event, as Tauri would emit it, and
 *                                                    `workspace-changed` (Keel synced the data)
 * One link per window (`keelLink`): the workspace and the sync share it.
 */
import { errorMessage } from '../ui/errors';

/** How long Keel may take to answer a command */
const ANSWER_MS = 30_000;
const NO_ANSWER = 'Keel didn’t answer.';
const LINK_CLOSED = 'Keel’s desktop app closed.';

type Handler = (event: { payload: unknown }) => void;

export class KeelTransport {
	#next = 1;
	readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	readonly #handlers = new Map<string, Set<Handler>>();
	readonly #send: (text: string) => Promise<void>;

	constructor(send: (text: string) => Promise<void>) {
		this.#send = send;
	}

	/** Runs a sync command in Keel (throws its error) */
	call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(NO_ANSWER));
			}, ANSWER_MS);
			this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
			this.#send(JSON.stringify({ t: 'call', id, command, args })).catch((e: unknown) => {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			});
		});
	}

	/** Listens for a networking event from Keel, as Tauri's `listen`; returns the function that stops it */
	listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void> {
		return Promise.resolve(this.on(event, handler));
	}

	/** `listen`, at once */
	on<T>(event: string, handler: (event: { payload: T }) => void): () => void {
		const set = this.#handlers.get(event) ?? new Set<Handler>();
		this.#handlers.set(event, set);
		set.add(handler as Handler);
		return () => void set.delete(handler as Handler);
	}

	/** The window runs the sync now: Keel hands it the connections there are */
	attach(): Promise<void> {
		return this.#send(JSON.stringify({ t: 'attach' }));
	}

	/** A line from Keel: true if it was the transport's (a reply or an event) */
	message(text: string): boolean {
		let m: { t?: unknown; id?: unknown; ok?: unknown; value?: unknown; error?: unknown; name?: unknown; payload?: unknown };
		try {
			m = JSON.parse(text) as typeof m;
		} catch {
			return false;
		}
		if (m.t === 'reply' && typeof m.id === 'number') {
			const pending = this.#pending.get(m.id);
			if (pending) {
				clearTimeout(pending.timer);
				this.#pending.delete(m.id);
				if (m.ok === true) pending.resolve(m.value);
				else pending.reject(new Error(typeof m.error === 'string' ? m.error : 'Keel couldn’t do it.'));
			}
			return true;
		}
		if (m.t === 'event' && typeof m.name === 'string') {
			for (const handler of this.#handlers.get(m.name) ?? []) handler({ payload: m.payload });
			return true;
		}
		return false;
	}

	/** The link closed: commands under way fail */
	closed(): void {
		for (const [id, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(LINK_CLOSED));
			this.#pending.delete(id);
		}
	}
}

type LinkEvent = 'connected' | 'message' | 'closed';

async function tauriInvoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	try {
		return await invoke<T>(command, args);
	} catch (e) {
		throw new Error(errorMessage(e));
	}
}

/** How the window uses Keel: its client (data and sync through Keel), an older Keel's handover (the
 * window runs the sync on Keel's connections, its data its own), or not at all (Keel doesn't sync
 * for the app) */
export type KeelMode = 'client' | 'handover' | 'off';

/** How long the window waits for Keel's link (the app starts Keel if it isn't running) */
export const KEEL_WAIT_MS = 15_000;

/** Keel syncs for the app, but it doesn't answer: not running, and starting it failed */
export class KeelUnavailableError extends Error {
	constructor() {
		super('Keel syncs this app’s data on this PC, but Keel isn’t running. Start Keel, or turn off “Let Keel sync” in Settings.');
	}
}

/** The window's link to Keel: one transport, and the link's other lines and changes for the sync */
export class KeelLink {
	readonly transport = new KeelTransport((text) => tauriInvoke('keel_local_send', { text }));
	readonly #others = new Set<(event: LinkEvent, text?: string) => void>();
	#listening: Promise<void> | null = null;
	#mode: Promise<KeelMode> | null = null;
	/** Keel syncs for the app but didn't answer when the window started: it starts anew once Keel is there */
	#missed = false;

	/** Starts listening to the link (once) */
	start(): Promise<void> {
		return (this.#listening ??= (async () => {
			const { listen } = await import('@tauri-apps/api/event');
			await listen<{ event: LinkEvent; text?: string }>('keel-local', ({ payload }) => {
				// (Keel's answers and events: the transport's)
				if (payload.event === 'message' && this.transport.message(payload.text ?? '')) return;
				if (payload.event === 'closed') this.transport.closed();
				if (payload.event === 'connected') {
					// (the window couldn't load its data without Keel: now it can)
					if (this.#missed) return location.reload();
					void this.#relinked();
				}
				for (const handler of this.#others) handler(payload.event, payload.text);
			});
		})().catch((e: unknown) => {
			this.#listening = null;
			throw e;
		}));
	}

	/** Keel is back (e.g. restarted into an update): a client says so again and reloads its data, which Keel may have synced meanwhile */
	async #relinked(): Promise<void> {
		const mode = await this.#mode?.catch(() => null);
		if (mode !== 'client') return;
		await this.transport.call('keel_client').catch(() => undefined);
		this.transport.message(JSON.stringify({ t: 'event', name: 'workspace-changed', payload: null }));
	}

	/** The link's changes and its lines that aren't the transport's (e.g. Keel's settings for the app) */
	onOther(handler: (event: LinkEvent, text?: string) => void): () => void {
		this.#others.add(handler);
		return () => void this.#others.delete(handler);
	}

	linked(): Promise<boolean> {
		return tauriInvoke<boolean>('keel_local_linked').catch(() => false);
	}

	/** Waits until the app is linked to Keel (it links by itself every few seconds) */
	async waitLinked(ms: number): Promise<boolean> {
		const until = Date.now() + ms;
		for (;;) {
			if (await this.linked()) return true;
			if (Date.now() >= until) return false;
			await new Promise((r) => setTimeout(r, 250));
		}
	}

	/**
	 * How this window uses Keel (asked once): Keel syncs for the app (keel-settings.json's
	 * `keelSyncs`) and answers `keel_client`: its client; an older Keel: the handover. Throws
	 * `KeelUnavailableError` while Keel doesn't answer (asked again next time).
	 */
	mode(): Promise<KeelMode> {
		return (this.#mode ??= this.#decide().catch((e: unknown) => {
			this.#mode = null;
			if (e instanceof KeelUnavailableError) this.#missed = true;
			throw e;
		}));
	}

	async #decide(): Promise<KeelMode> {
		const text = await tauriInvoke<string | null>('keel_settings_read').catch(() => null);
		let keelSyncs = false;
		try {
			keelSyncs = text !== null && (JSON.parse(text) as { keelSyncs?: unknown }).keelSyncs === true;
		} catch {
			// (unreadable: as if Keel didn't sync for the app)
		}
		if (!keelSyncs) return 'off';
		await this.start();
		if (!(await this.waitLinked(KEEL_WAIT_MS))) throw new KeelUnavailableError();
		try {
			await this.transport.call('keel_client');
			return 'client';
		} catch {
			// (an older Keel, which doesn't know it)
			return 'handover';
		}
	}

	/**
	 * A command answered by Keel, for the client: waits for the link first if it's down (Keel
	 * restarting, e.g. into an update). A command that reached Keel is never sent twice.
	 */
	async call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
		if (!(await this.linked()) && !(await this.waitLinked(KEEL_WAIT_MS))) throw new KeelUnavailableError();
		try {
			return await this.transport.call<T>(command, args);
		} catch (e) {
			// (sent, but the answer is lost: Keel may have saved it; once it's back the window shows what's saved)
			if (command === 'workspace_commit' && e instanceof Error && (e.message === LINK_CLOSED || e.message === NO_ANSWER)) {
				throw new Error('The link to Keel broke while saving: the change may have been saved. Check before making it again.');
			}
			throw e;
		}
	}
}

/** This window's link to Keel */
export const keelLink = new KeelLink();
