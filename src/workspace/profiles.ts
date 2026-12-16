/**
 * Profiles: several data sets in one app (e.g. "Mine" and "Ours"), each with its own working copy,
 * bases and undo, one shown at a time (2026-12-15).
 *
 * Stored data: the first profile (`''`) keeps the app's own keys, as before profiles (nothing to
 * migrate). Another profile's keys have `@<pid>` inserted: key `k` -> `k@<pid>`, prefix `p:` ->
 * `p@<pid>:`, so a prefix of the first profile never covers them. The index (`<main key>@profiles`)
 * lists them, the one shown, and the deleted ones (by data set id, kept for good: a device that
 * still has one deletes it when it hears so, and it never comes back).
 */
import type { Dataset } from './data';
import type { WorkspaceStorage } from './types';

/** A profile's storage id: '' for the first (the app's own keys), else 8 hex digits */
export type ProfileId = string;

export interface ProfileEntry {
	readonly pid: ProfileId;
	/** Its data set (none yet: a first profile that never synced or was named) */
	readonly dataset?: Dataset;
}

export interface DeletedProfile {
	/** The data set id */
	readonly id: string;
	/** When it was deleted (ms) */
	readonly at: number;
}

export interface ProfileIndex {
	readonly v: 1;
	readonly current: ProfileId;
	readonly profiles: readonly ProfileEntry[];
	readonly deleted: readonly DeletedProfile[];
	/** Counts the index's saves (the revision check, as the workspace's) */
	readonly revision?: number;
}

/** A profile as the app shows it */
export interface Profile {
	readonly pid: ProfileId;
	readonly dataset: Dataset | null;
	readonly current: boolean;
}

/** At most this many deleted profiles are remembered (the newest) */
export const MAX_DELETED = 200;

const isPid = (v: unknown): v is string => typeof v === 'string' && (v === '' || /^[0-9a-f]{8}$/.test(v));

function readDatasetValue(value: unknown): Dataset | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const { id, name, renamedAt } = value as Record<string, unknown>;
	return typeof id === 'string' && id !== '' && typeof name === 'string' && typeof renamedAt === 'number' ? { id, name, renamedAt } : undefined;
}

/** A stored index, or null if there's none (or it's damaged: then only the first profile is known) */
export function readIndex(value: unknown): ProfileIndex | null {
	if (!value || typeof value !== 'object') return null;
	const v = value as Record<string, unknown>;
	if (v['v'] !== 1 || !Array.isArray(v['profiles'])) return null;
	const profiles: ProfileEntry[] = [];
	for (const p of v['profiles'] as unknown[]) {
		const pid = (p as { pid?: unknown } | null)?.pid;
		if (!isPid(pid) || profiles.some((q) => q.pid === pid)) continue;
		const dataset = readDatasetValue((p as { dataset?: unknown }).dataset);
		profiles.push(dataset ? { pid, dataset } : { pid });
	}
	const deleted = (Array.isArray(v['deleted']) ? (v['deleted'] as unknown[]) : []).flatMap((d) => {
		const { id, at } = (d ?? {}) as { id?: unknown; at?: unknown };
		return typeof id === 'string' && id !== '' && typeof at === 'number' ? [{ id, at }] : [];
	});
	const current = isPid(v['current']) && profiles.some((p) => p.pid === v['current']) ? (v['current'] as string) : (profiles[0]?.pid ?? '');
	return { v: 1, current, profiles, deleted, ...(typeof v['revision'] === 'number' ? { revision: v['revision'] } : {}) };
}

/** A new profile's id */
export function newProfileId(): ProfileId {
	return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A key of a profile (`k` -> `k@<pid>`; the first profile's is the key itself) */
export function profileKey(key: string, pid: ProfileId): string {
	return pid === '' ? key : `${key}@${pid}`;
}

/** A prefix of a profile (`p:` -> `p@<pid>:`): never covered by the first profile's prefix */
export function profilePrefix(prefix: string, pid: ProfileId): string {
	if (pid === '') return prefix;
	if (!prefix.endsWith(':')) throw new Error(`keel/workspace: profiles need prefixes ending in ':' (${prefix})`);
	return `${prefix.slice(0, -1)}@${pid}:`;
}

/** The app's storage options for a profile */
export function profileStorage<D>(storage: WorkspaceStorage<D>, pid: ProfileId): WorkspaceStorage<D> {
	if (pid === '') return storage;
	if (storage.layout === 'single') return { ...storage, key: profileKey(storage.key, pid) };
	return {
		...storage,
		headKey: profileKey(storage.headKey, pid),
		recordPrefix: profilePrefix(storage.recordPrefix, pid),
		beforeImportKey: profileKey(storage.beforeImportKey, pid),
		// (a legacy value belongs to the first profile only)
		legacyKey: undefined,
	};
}

/** The index's key: next to the app's main key */
export function indexKey<D>(storage: WorkspaceStorage<D>): string {
	return `${storage.layout === 'single' ? storage.key : storage.headKey}@profiles`;
}

/** How many characters of a profile's data set id its backup file's name carries */
const BACKUP_ID_LENGTH = 12;

/**
 * A profile's backup file: next to the backup path, with the start of its data set id (the same on
 * every device; e.g. `notes-backup (3f2a9c1b5e07).json`), so renaming the profile keeps its file and
 * two profiles of one name never share one. A profile without a data set (never synced or named): the
 * backup path itself. (Until 2026-12-15 the first profile wrote the backup path and another one a
 * file with its name; those files stay as they are.)
 */
export function profileBackupPath(path: string, datasetId: string | null): string {
	if (!datasetId) return path;
	const id = datasetId.slice(0, BACKUP_ID_LENGTH);
	const dot = path.lastIndexOf('.');
	const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
	return dot > slash ? `${path.slice(0, dot)} (${id})${path.slice(dot)}` : `${path} (${id})`;
}

/** The start of the data set id a profile's backup file's name carries (null: none, another file) */
export function backupFileProfile(fileName: string): string | null {
	return new RegExp(`\\(([0-9a-f]{${BACKUP_ID_LENGTH}})\\)(\\.[^.]*)?$`).exec(fileName)?.[1] ?? null;
}

/**
 * The key Keel adds to a file's top-level JSON object: the profile it belongs to (2026-12-16), so a
 * backup or export is self-contained (importing it goes into that profile, or makes it). The app's
 * own data stays as it is; its format must never use this key. Older app versions warn about it and
 * drop it ("Unknown key").
 */
export const PROFILE_KEY = 'profile';

/**
 * The file text with the profile block put first in its top-level object, inserted as text so the
 * app's own text stays byte for byte (its indentation is followed). Text that isn't a JSON object,
 * or already has the key, is returned as it is.
 */
export function withProfileBlock(text: string, dataset: Dataset): string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return text;
	}
	if (!value || typeof value !== 'object' || Array.isArray(value) || PROFILE_KEY in value) return text;
	const open = text.indexOf('{');
	const rest = text.slice(open + 1);
	const space = /^\s*/.exec(rest)![0];
	const block = `${JSON.stringify(PROFILE_KEY)}:${space ? ' ' : ''}${JSON.stringify({ id: dataset.id, name: dataset.name, renamedAt: dataset.renamedAt })}`;
	const empty = rest.trimStart().startsWith('}');
	// (an empty object: its closing brace on the line the block's indentation came from)
	return `${text.slice(0, open + 1)}${space}${block}${empty ? '' : ','}${empty ? space.replace(/[^\n]*$/, '') : space}${rest.slice(space.length)}`;
}

/**
 * A file's profile block, and the text without it (as the app reads it: re-serialized without the
 * key; values are what JSON.parse gives either way). No valid block: the text as it is, profile null.
 */
export function takeProfileBlock(text: string): { readonly text: string; readonly profile: Dataset | null } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { text, profile: null };
	}
	if (!value || typeof value !== 'object' || Array.isArray(value) || !(PROFILE_KEY in value)) return { text, profile: null };
	const { [PROFILE_KEY]: block, ...rest } = value as Record<string, unknown>;
	const b = block && typeof block === 'object' ? (block as Record<string, unknown>) : null;
	const id = b?.['id'];
	if (typeof id !== 'string' || id.trim() === '' || id.length > 128) return { text, profile: null };
	const name = typeof b?.['name'] === 'string' ? b['name'].trim().slice(0, 64) : '';
	const renamedAt = typeof b?.['renamedAt'] === 'number' && Number.isFinite(b['renamedAt']) && b['renamedAt'] >= 0 ? b['renamedAt'] : 0;
	return { text: JSON.stringify(rest, null, '\t'), profile: { id, name, renamedAt } };
}
