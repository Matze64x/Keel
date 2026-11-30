/**
 * The data types keel/workspace and keel/sync share, free of the DOM (an app's `core` may use them:
 * it's type-checked without the DOM).
 */

/** A problem found in a file, e.g. `{ path: 'entries[3].value', message: '…' }` */
export interface Issue {
	/** Location in the file */
	readonly path: string;
	readonly message: string;
}

export type ParseResult<D> =
	| { readonly ok: true; readonly data: D; readonly warnings: readonly Issue[] }
	| { readonly ok: false; readonly errors: readonly Issue[]; readonly warnings?: readonly Issue[] };

/**
 * The data last agreed on with another device (see the app's `core/peer-sync.ts`); kept with the
 * working copy, in the same transaction.
 */
export interface StoredBase<D> {
	readonly data: D;
	/** The `hash` of its file text */
	readonly hash: string;
	/**
	 * Merger only: the base the client named last, kept until the client names this one (it may not
	 * have received the result that made this one)
	 */
	readonly previous?: { readonly data: D; readonly hash: string } | null;
}

/** The working copy and the bases, as sync needs them. */
export interface SyncStore<D> {
	current(): D;
	/**
	 * Runs `change` on the current working copy and this peer's base, atomically with any other
	 * change to the data, and saves what it returns (working copy and base in one go; returning the
	 * same objects saves nothing). Returns `change`'s `value`.
	 */
	transact<T>(peer: string, change: (working: D, base: StoredBase<D> | null) => { working: D; base: StoredBase<D> | null; value: T }): Promise<T>;
}
