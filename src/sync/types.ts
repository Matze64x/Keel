/**
 * keel/sync's types, free of the DOM (`keel/sync/types`): for an app's `core`, which is type-checked
 * without the DOM (e.g. its format object `satisfies SyncFormat<Data, ChangeSummary>`).
 */
import type { ParseResult } from '../workspace/data';

export type DeviceKind = 'pc' | 'phone';

export interface DeviceInfo {
	readonly id: string;
	readonly name: string;
	readonly kind: DeviceKind;
}

export type SyncMessage =
	| { readonly type: 'hello'; readonly protocol: number; readonly format: number | string; readonly device: DeviceInfo }
	| { readonly type: 'state'; readonly base: string | null; readonly data: string | null }
	| { readonly type: 'resend' }
	| { readonly type: 'result'; readonly hash: string; readonly data: string | null }
	| { readonly type: 'changed' }
	| { readonly type: 'error'; readonly message: string };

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
