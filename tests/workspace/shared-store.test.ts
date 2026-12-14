/**
 * Two writers on one store (the client-server switch: the app's window and Keel's desktop app, which
 * syncs the data, both work on the files Keel holds): the backend tells each about the other's
 * commits (`StorageBackend.watch`), so each reloads; edits made at the same time both stay (the
 * revision check makes the later one reload and run its edit again).
 */
import { describe, expect, it } from 'vitest';
import { StaleWorkspaceError, type StorageBackend, type StoreCheck, type StoreOp, type StoreRead } from 'keel/workspace';
import { addNote } from '../../demo/src/notes';
import { started, until, workspace, type App } from './helpers';

/** One store in memory; `client()` is a backend on it that hears the other clients' commits */
function sharedStore() {
	const values = new Map<string, unknown>();
	const listeners = new Set<{ from: object; onChange: () => void }>();
	let commits = 0;
	const client = (): StorageBackend => {
		const self = {};
		return {
			async read(keys: readonly string[], prefixes: readonly string[] = []): Promise<StoreRead> {
				const sorted = [...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
				return {
					values: new Map(keys.flatMap((k) => (values.has(k) ? [[k, structuredClone(values.get(k))] as const] : []))),
					ranges: new Map(prefixes.map((p) => [p, sorted.filter(([k]) => k.startsWith(p)).map(([, v]) => structuredClone(v))])),
				};
			},
			async commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void> {
				if (((values.get(check.key) as { revision?: number } | undefined)?.revision ?? 0) !== check.revision) throw new StaleWorkspaceError();
				for (const op of ops) {
					if ('put' in op) values.set(op.put, structuredClone(op.value));
					else if ('delete' in op) values.delete(op.delete);
					else for (const k of [...values.keys()]) if (k.startsWith(op.deletePrefix)) values.delete(k);
				}
				commits++;
				// (told after the commit, as Keel's link would: asynchronously)
				for (const l of listeners) if (l.from !== self) queueMicrotask(l.onChange);
			},
			watch(onChange: () => void): () => void {
				const entry = { from: self, onChange };
				listeners.add(entry);
				return () => listeners.delete(entry);
			},
		};
	};
	return { client, commits: () => commits, listeners: () => listeners.size };
}

describe.each(['Discipline', 'Cogito'] satisfies App[])('%s: two writers on one store', (app) => {
	// (different channels: only the backend tells them about each other, no BroadcastChannel)
	const writer = (store: ReturnType<typeof sharedStore>, channel: string) => workspace(app, { channel, backend: () => store.client() });

	it('a commit of one reloads the other; edits at the same time both stay', async () => {
		const store = sharedStore();
		const window = await started(writer(store, `${app}-window`));
		const keel = await started(writer(store, `${app}-keel`));
		const seen: (string | null)[] = [];
		keel.onChange((peer) => seen.push(peer));

		await window.edit('Add', (d, now) => addNote(d, 'in the window', now));
		// (the change is told right after it's shown)
		await until(() => keel.data.notes.length === 1 && seen.length === 1);
		expect(seen).toEqual([null]);

		// (a sync result in Keel and an edit in the window, at once)
		await Promise.all([keel.edit('Sync', (d, now) => addNote(d, 'from a phone', now)), window.edit('Add', (d, now) => addNote(d, 'again in the window', now))]);
		const texts = ['again in the window', 'from a phone', 'in the window'];
		await until(() => window.data.notes.length === 3 && keel.data.notes.length === 3);
		expect(window.data.notes.map((n) => n.text).sort()).toEqual(texts);
		expect(keel.data.notes.map((n) => n.text).sort()).toEqual(texts);
	});

	it('a stopped workspace stops listening', async () => {
		const store = sharedStore();
		const w = writer(store, `${app}-a`);
		const stop = await w.start();
		expect(store.listeners()).toBe(1);
		stop();
		expect(store.listeners()).toBe(0);
	});
});
