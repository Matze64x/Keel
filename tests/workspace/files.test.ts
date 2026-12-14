/**
 * The desktop app's file store (keel/workspace's `FileBackend` over the crate's `desktop::store`,
 * faked here with its semantics): the first start moves the app's keys from IndexedDB into it
 * (and leaves IndexedDB as it was), the same keys and shapes are written there, a stale revision is
 * refused, and without the store's commands the data stays in IndexedDB.
 */
import { describe, expect, it } from 'vitest';
import { FileBackend, type StoreInvoke } from 'keel/workspace';
import { hashText } from '../../demo/src/notes';
import { APPS, data, dump, note, seed, text, workspace, type App } from './helpers';

type Op = { put: string; value: string; revision?: number } | { delete: string } | { deletePrefix: string };

/** The crate's store in memory: keys → JSON text, the revisions passed with them, ops in order */
function fakeStore() {
	let store: Map<string, string> | null = null;
	let revisions = new Map<string, number>();
	let failure: string | null = null;
	const calls: string[] = [];
	const invoke = (async (command: string, args: Record<string, unknown> = {}) => {
		calls.push(command);
		if (failure) throw failure;
		if (command === 'workspace_open') return { fresh: store === null };
		if (command === 'workspace_read') {
			const { keys, prefixes } = args as { keys: string[]; prefixes: string[] };
			const s = store ?? new Map<string, string>();
			const sorted = [...s.entries()].sort(([a], [b]) => (Buffer.from(a) < Buffer.from(b) ? -1 : 1));
			return {
				values: Object.fromEntries(keys.flatMap((k) => (s.has(k) ? [[k, s.get(k)!]] : []))),
				ranges: Object.fromEntries(prefixes.map((p) => [p, sorted.filter(([k]) => k.startsWith(p))])),
			};
		}
		if (command === 'workspace_commit') {
			const { check, ops } = args as { check: { key: string; revision: number }; ops: Op[] };
			const next = new Map(store ?? []);
			const nextRevisions = new Map(revisions);
			if ((nextRevisions.get(check.key) ?? 0) !== check.revision) throw 'keel:stale';
			for (const op of ops) {
				if ('put' in op) {
					if (typeof op.value !== 'string') throw 'values travel as JSON text';
					next.set(op.put, op.value);
					if (op.revision === undefined) nextRevisions.delete(op.put);
					else nextRevisions.set(op.put, op.revision);
				} else if ('delete' in op) {
					next.delete(op.delete);
					nextRevisions.delete(op.delete);
				} else for (const k of [...next.keys()]) if (k.startsWith(op.deletePrefix)) (next.delete(k), nextRevisions.delete(k));
			}
			store = next;
			revisions = nextRevisions;
			return null;
		}
		throw `unknown command ${command}`;
	}) as StoreInvoke;
	return {
		invoke,
		calls,
		/** Everything stored, values parsed */
		values: () => Object.fromEntries([...(store ?? [])].map(([k, v]) => [k, JSON.parse(v) as unknown])),
		get fresh() {
			return store === null;
		},
		/** The files went missing */
		lose: () => ((store = null), (revisions = new Map())),
		/** Every command fails so (e.g. the crate's damaged-store error) */
		fail: (message: string | null) => (failure = message),
	};
}

// (`moving`: the files start out moved from IndexedDB, nothing is seeded there first, which would count as files already there)
const files = (app: App, fake: ReturnType<typeof fakeStore>, moving = false) => workspace(app, { noProfile: moving, backend: (keys) => new FileBackend(keys, { invoke: fake.invoke }) });

const NOW = data('Mine', note('a', 'first', 10), note('b', 'second', 20));
const BASE = data('Mine', note('a', 'first', 10));

describe.each(Object.keys(APPS) as App[])('%s', (app) => {
	it('the first start moves the data from IndexedDB into files; IndexedDB stays as it was', async () => {
		// (as stored by the app until now: written through IndexedDB)
		const before = workspace(app);
		await before.load();
		await before.edit('Notes', () => NOW);
		await before.transact('peer-1', (working) => ({ working, base: { data: BASE, hash: hashText(text(BASE)) }, value: null }));
		const other = { 'discipline-update-policy-v1': { auto: true }, 'zz-other-app:1': 'keep' };
		await seed(other);
		const inBrowser = await dump();

		const fake = fakeStore();
		const w = files(app, fake, true);
		await w.load();
		expect(w.data).toEqual(NOW);
		// exactly the app's keys and values, nothing of anyone else's (the profiles' index: the tests'
		// own, made after the move ever happened in a real app, so never in IndexedDB on a desktop)
		const { 'discipline-update-policy-v1': _p, 'zz-other-app:1': _o, ...own } = inBrowser;
		for (const k of Object.keys(own)) if (k.endsWith('@profiles')) delete own[k];
		expect(fake.values()).toEqual(own);
		let base: unknown;
		await w.transact('peer-1', (working, b) => ((base = b?.data), { working, base: b, value: null }));
		expect(base).toEqual(BASE);

		// a change is written to the files only (the browser storage only got the marker)
		await w.edit('Title', (d) => ({ ...d, title: 'New' }));
		const browserNow = await dump();
		const markers = Object.keys(browserNow).filter((k) => k.endsWith(':moved-to-files'));
		expect(markers).toHaveLength(1);
		for (const m of markers) delete browserNow[m];
		expect(browserNow).toEqual(inBrowser);
		const reloaded = files(app, fake, true);
		await reloaded.load();
		expect(reloaded.data).toEqual({ ...NOW, title: 'New' });
		// (moved once: a later start reads the files)
		expect(fake.calls.filter((c) => c === 'workspace_open')).toHaveLength(2);
	});

	it('the same keys and shapes as in IndexedDB', async () => {
		const fake = fakeStore();
		const w = files(app, fake);
		await w.load();
		await w.edit('Notes', () => NOW);
		await w.transact('peer-1', (working) => ({ working, base: { data: BASE, hash: hashText(text(BASE)) }, value: null }));
		const inBrowser = workspace(app);
		await inBrowser.load();
		await inBrowser.edit('Notes', () => NOW);
		await inBrowser.transact('peer-1', (working) => ({ working, base: { data: BASE, hash: hashText(text(BASE)) }, value: null }));
		const { ...inIndexedDb } = await dump();
		for (const k of Object.keys(inIndexedDb)) if (k.endsWith(':moved-to-files')) delete inIndexedDb[k];
		expect(fake.values()).toEqual(inIndexedDb);
	});
});

describe('the file store', () => {
	it('moved once: if the files go missing later, the older browser data doesn’t come back', async () => {
		const before = workspace('Discipline');
		await before.load();
		await before.edit('Notes', () => NOW);
		const fake = fakeStore();
		const w = files('Discipline', fake, true);
		await w.load();
		expect(w.data).toEqual(NOW);
		fake.lose();
		const again = files('Discipline', fake, true);
		await again.load();
		expect(again.data.notes).toEqual([]);
		expect(fake.fresh).toBe(false);
	});

	it('a damaged store is unreadable data (Clear is offered); a newer one’s says to update', async () => {
		const fake = fakeStore();
		fake.fail('keel:damaged /data/workspace/index.json is damaged: EOF');
		const w = files('Discipline', fake, true);
		await expect(w.load()).rejects.toThrow(/can't be read/);
		expect(w.unreadable).toBe(true);
		fake.fail('keel:newer /data/workspace/index.json was written by a newer version: update the app.');
		const newer = files('Discipline', fake, true);
		await expect(newer.load()).rejects.toMatchObject({ newer: true });
		expect(newer.unreadable).toBe(false);
	});

	it('a new device: an empty store is made, nothing is moved', async () => {
		const fake = fakeStore();
		const w = files('Discipline', fake, true);
		await w.load();
		expect(fake.fresh).toBe(false);
		expect(fake.values()).toEqual({});
	});

	it('a save on top of another writer’s is refused and tried again on the reloaded data', async () => {
		const fake = fakeStore();
		const a = files('CashGuard', fake);
		const b = files('CashGuard', fake);
		await a.load();
		await b.load();
		await a.edit('A', (d) => ({ ...d, notes: [note('a', 'from a')] }));
		await b.edit('B', (d) => ({ ...d, notes: [...d.notes, note('b', 'from b')] }));
		const reloaded = files('CashGuard', fake);
		await reloaded.load();
		expect(reloaded.data.notes.map((n) => n.id)).toEqual(['a', 'b']);
	});

	it('forgetting a device deletes its base in the files', async () => {
		const fake = fakeStore();
		const w = files('Discipline', fake);
		await w.load();
		await w.edit('Notes', () => NOW);
		await w.transact('peer-1', (working) => ({ working, base: { data: NOW, hash: hashText(text(NOW)) }, value: null }));
		expect(Object.keys(fake.values())).toContain('discipline-base-v1:peer-1');
		await w.forgetPeer('peer-1');
		expect(Object.keys(fake.values())).not.toContain('discipline-base-v1:peer-1');
	});

	it('records come back in IndexedDB’s key order', async () => {
		const fake = fakeStore();
		const w = files('Cogito', fake);
		await w.load();
		// (UTF-16 order puts U+FF5E before U+1F600; UTF-8 byte order puts it after)
		const notes = [note('\u{1F600}', 'emoji'), note('～', 'wide tilde'), note('a', 'plain')];
		await w.edit('Notes', (d) => ({ ...d, notes }));
		const reloaded = files('Cogito', fake);
		await reloaded.load();
		const inBrowser = workspace('Cogito');
		await inBrowser.load();
		await inBrowser.edit('Notes', (d) => ({ ...d, notes }));
		const fromBrowser = workspace('Cogito');
		await fromBrowser.load();
		expect(reloaded.data).toEqual(fromBrowser.data);
	});

	it('without the store’s commands (an app’s faked Tauri), the data stays in IndexedDB', async () => {
		const w = workspace('Discipline', { backend: (keys) => new FileBackend(keys, { invoke: (async (command: string) => Promise.reject(`unknown command ${command}`)) as StoreInvoke }) });
		await w.load();
		await w.edit('Notes', () => NOW);
		expect(Object.keys(await dump())).toContain('discipline-workspace-v1');
	});

	it('any other failure to open is an error (not a silent switch to IndexedDB)', async () => {
		const w = workspace('Discipline', { backend: (keys) => new FileBackend(keys, { invoke: (async () => Promise.reject('index.json is damaged')) as StoreInvoke }) });
		await expect(w.load()).rejects.toThrow(/damaged/);
	});
});
