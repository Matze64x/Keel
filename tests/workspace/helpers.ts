/**
 * keel/workspace in Node: IndexedDB from fake-indexeddb (a new, empty database for each test),
 * BroadcastChannel from Node (two workspaces with the same channel name are two tabs).
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { DesktopFiles } from 'keel/desktop';
import { Workspace, type WorkspaceOptions, type WorkspaceStorage } from 'keel/workspace';
import { afterEach, beforeEach } from 'vitest';
import { hashText, serializeNotes, type ImportPlan, type Note, type NotesData } from '../../demo/src/notes';
import { format, recordsStorage } from '../../demo/src/workspace.svelte';

export type NotesWorkspace = Workspace<NotesData, ImportPlan, number>;

/** How each app stores its workspace (its keys, as on users' devices) */
export const APPS = {
	Discipline: { storage: { layout: 'single', key: 'discipline-workspace-v1' }, basePrefix: 'discipline-base-v1:', channel: 'discipline-workspace' },
	CashGuard: { storage: { layout: 'single', key: 'cashguard-workspace-v2' }, basePrefix: 'cashguard-base-v1:', channel: 'cashguard-workspace' },
	Cogito: {
		storage: recordsStorage({
			headKey: 'cogito-workspace-v2',
			headTextField: 'withoutGames',
			recordPrefix: 'cogito-game-v2:',
			beforeImportKey: 'cogito-before-import-v2',
			legacyKey: 'cogito-workspace-v1',
		}),
		basePrefix: 'cogito-base-v1:',
		channel: 'cogito-workspace',
	},
	Clavile: {
		storage: recordsStorage({ headKey: 'clavile-workspace-v1', headTextField: 'withoutRounds', recordPrefix: 'clavile-round-v1:', beforeImportKey: 'clavile-before-import-v1' }),
		basePrefix: 'clavile-base-v1:',
		channel: 'clavile-workspace',
	},
} satisfies Record<string, { storage: WorkspaceStorage<NotesData>; basePrefix: string; channel: string }>;
export type App = keyof typeof APPS;

const stops: (() => void)[] = [];
let now = 1_000;

beforeEach(() => {
	globalThis.indexedDB = new IDBFactory();
	now = 1_000;
});

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

export function workspace(app: App, options: Partial<WorkspaceOptions<NotesData, ImportPlan, number>> = {}): NotesWorkspace {
	let backupPath: string | null = null;
	return new Workspace<NotesData, ImportPlan, number>({
		format,
		...APPS[app],
		hash: hashText,
		now: () => now++,
		defaultFileName: 'notes.json',
		files: new DesktopFiles({ fileTypeName: 'Notes file', backupFileName: 'notes-backup.json' }),
		backupPath: { get: () => backupPath, set: (p) => (backupPath = p) },
		...options,
	});
}

/** Starts a workspace (a tab watching the others); stopped after the test */
export async function started(w: NotesWorkspace): Promise<NotesWorkspace> {
	stops.push(await w.start());
	return w;
}

export const note = (id: string, text: string, edited = 1): Note => ({ id, text, edited });
export const data = (title: string, ...notes: Note[]): NotesData => ({ title, notes });
export const text = (d: NotesData) => serializeNotes(d);

function db(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open('keyval-store');
		// (as idb-keyval creates it)
		request.onupgradeneeded = () => request.result.createObjectStore('keyval');
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

/** Writes values straight into the storage, by key (as the apps' e2e tests do) */
export async function seed(values: Record<string, unknown>): Promise<void> {
	const d = await db();
	const t = d.transaction('keyval', 'readwrite');
	for (const [key, value] of Object.entries(values)) t.objectStore('keyval').put(value, key);
	await new Promise((resolve) => (t.oncomplete = resolve));
	d.close();
}

/** Everything stored, by key */
export async function dump(): Promise<Record<string, unknown>> {
	const d = await db();
	const store = d.transaction('keyval').objectStore('keyval');
	const [keys, values] = await Promise.all(
		[store.getAllKeys(), store.getAll()].map((r) => new Promise<unknown[]>((resolve) => (r.onsuccess = () => resolve(r.result as unknown[])))),
	);
	d.close();
	return Object.fromEntries(keys!.map((k, i) => [k as string, values![i]]));
}

/** Resolves once `check` passes (e.g. another tab's reload arrived) */
export async function until(check: () => boolean, ms = 2000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error('timed out');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
