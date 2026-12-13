/**
 * The app's sync through Keel's desktop app (Keel syncs for the app: it holds the app's ports and
 * identity): the window's sync commands go to Keel over the local link and are answered there, and
 * the networking's events come from Keel. The messages (lines of JSON over keel::sync::local):
 *   to Keel:    { t: 'call', id, command, args }   a sync_* command, as the window would invoke it
 *               { t: 'attach' }                      the window runs the sync now (Keel hands it the connections)
 *   from Keel:  { t: 'reply', id, ok, value | error }
 *               { t: 'event', name, payload }        a sync-* event, as Tauri would emit it
 */

/** How long Keel may take to answer a command */
const ANSWER_MS = 30_000;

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
				reject(new Error('Keel didn’t answer.'));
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
		const set = this.#handlers.get(event) ?? new Set<Handler>();
		this.#handlers.set(event, set);
		set.add(handler as Handler);
		return Promise.resolve(() => void set.delete(handler as Handler));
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
			pending.reject(new Error('Keel’s desktop app closed.'));
			this.#pending.delete(id);
		}
	}
}
