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

/**
 * Which data set the data is: an id made when it was first needed, the same on every device that
 * syncs it (so two unrelated data sets, e.g. two people's, are never combined without asking), and
 * a name, only for showing (two may have the same).
 */
export interface Dataset {
	readonly id: string;
	readonly name: string;
	/** When the name was last chosen (ms since 1970; 0: the default name): the newer name wins */
	readonly renamedAt: number;
}

/** The working copy and the bases, as sync needs them. */
export interface SyncStore<D> {
	current(): D;
	/**
	 * Runs `change` on the current working copy and this peer's base, atomically with any other
	 * change to the data, and saves what it returns (working copy and base in one go; returning the
	 * same objects saves nothing; a `dataset` is saved with them). Returns `change`'s `value`.
	 */
	transact<T>(
		peer: string,
		/** `dataset`: the stored data set (missing: the store has none) */
		change: (working: D, base: StoredBase<D> | null, dataset?: Dataset | null) => { working: D; base: StoredBase<D> | null; value: T; dataset?: Dataset },
	): Promise<T>;
	/**
	 * The data set, made (named `defaultName`) and saved if there's none yet. A store without it
	 * (e.g. a test's) syncs without the data set check, as versions before it did.
	 */
	ensureDataset?(defaultName: string): Promise<Dataset>;
	/** No data worth keeping (a new device, or just cleared): it joins the other device's data set without asking */
	isEmpty?(data: D): boolean;
	/**
	 * Calls `listener` when the data set changed (a rename here: peer null; a sync: that peer), so
	 * sync passes it on. Returns a function to stop.
	 */
	onDatasetChange?(listener: (peer: string | null) => void): () => void;
	/** The stored data set (null: none yet, or not loaded) */
	readonly dataset?: Dataset | null;
	/**
	 * Takes a newer name of the same data set chosen elsewhere (Keel's desktop app, while this app
	 * was closed): saved and passed on as a rename here is. False if it isn't newer, another data set,
	 * or the data isn't loaded.
	 */
	adoptDataset?(dataset: Dataset): Promise<boolean>;
	/** A profile's own store whose profile was deleted (here, or elsewhere and its data removed): it saves nothing more */
	readonly gone?: boolean;
}
