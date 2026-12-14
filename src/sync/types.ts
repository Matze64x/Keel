/**
 * keel/sync's types, free of the DOM (`keel/sync/types`): for an app's `core`, which is type-checked
 * without the DOM (e.g. its format object `satisfies SyncFormat<Data, ChangeSummary>`).
 */
import type { Dataset, ParseResult } from '../workspace/data';

export type { Dataset };

export type DeviceKind = 'pc' | 'phone';

export interface DeviceInfo {
	readonly id: string;
	readonly name: string;
	readonly kind: DeviceKind;
	/**
	 * A phone's app version, and whether its update check found a newer one (`newVersion` null: not
	 * known which), for Keel's overview (since 2026-12-15; older devices ignore it)
	 */
	readonly app?: { readonly version: string; readonly update: boolean; readonly newVersion: string | null };
}

/**
 * `dataset` (and `combine`, `unrelated`) came later (2026-12): an older version doesn't send them
 * and ignores them, and then syncs without the data set check, as it always did.
 */
export type SyncMessage =
	/** `again` (since 2026-12-13): the answer of a side that started over because the other did (it starts nothing over itself) */
	/** `profiles` (since 2026-12-15): this side's profiles (`ProfilesInfo`); both sides sending it sync each profile in its own session (`profile`) */
	| { readonly type: 'hello'; readonly protocol: number; readonly format: number | string; readonly device: DeviceInfo; readonly dataset?: Dataset; readonly again?: true; readonly profiles?: ProfilesInfo }
	/** `combine`: the user chose to combine the two data sets (after `unrelated`) */
	| { readonly type: 'state'; readonly base: string | null; readonly data: string | null; readonly dataset?: Dataset; readonly combine?: true }
	| { readonly type: 'resend' }
	/** `dataset`: the data set both sides have from now on */
	| { readonly type: 'result'; readonly hash: string; readonly data: string | null; readonly dataset?: Dataset }
	/** Merger: not merged, the data sets aren't related (`dataset`: the merger's); a `state` with `combine` merges them */
	| { readonly type: 'unrelated'; readonly dataset: Dataset }
	| { readonly type: 'changed' }
	| { readonly type: 'error'; readonly message: string }
	/** One profile's message, in that profile's own session (by its data set id; since 2026-12-15) */
	| { readonly type: 'profile'; readonly id: string; readonly message: SyncMessage }
	/** This side's profiles changed (one made, deleted, renamed, or now with data) */
	| ({ readonly type: 'profiles' } & ProfilesInfo);

/** A device's profiles, as it tells them (each a data set; the deleted ones by id, never brought back) */
export interface ProfilesInfo {
	/** `based` (optional): the profile keeps a base for the device it's told to (they synced before) */
	readonly list: readonly { readonly dataset: Dataset; readonly empty: boolean; readonly based?: true }[];
	readonly deleted: readonly { readonly id: string; readonly at: number }[];
	/** A profile here synced with the device told before data sets existed and waits for a data set (it takes that device's) */
	readonly waiting?: true;
}

/**
 * The app's data as sync needs it (its `core`: format, merge, change summary). The data is
 * immutable (a change makes new objects), as keel/workspace needs it too.
 */
export interface SyncFormat<D extends object, S> {
	/**
	 * The app's file format version (its `FORMAT_VERSION`, a number or a string), sent in `hello`:
	 * both devices must have the same, exactly
	 */
	readonly version: number | string;
	/** Reads the app's file format (what the other device sent) */
	parse(text: string): ParseResult<D>;
	/**
	 * Writes the app's file format. Its text is what devices send and hash (`hashText`) to tell
	 * whether they have the same base: equal data must give equal text, on every version of the app.
	 */
	serialize(data: D): string;
	/**
	 * The three-way merge (record by record; `base` null: nothing counts as deleted), and how many
	 * conflicts it decided
	 */
	merge(base: D | null, ours: D, theirs: D): { readonly data: D; readonly conflicts: number };
	/** What changed from `before` to `after`, for the report (the app's `ChangeSummary`) */
	summarize(before: D, after: D): S;
	/** How many changes a summary counts (0: nothing to report) */
	total(summary: S): number;
}

/** What a finished round changed in this device's data, and the conflicts the merge decided. */
export interface SyncReport<S> {
	readonly peer: DeviceInfo;
	readonly changes: S;
	readonly conflicts: number;
}
