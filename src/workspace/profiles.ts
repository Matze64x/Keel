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
