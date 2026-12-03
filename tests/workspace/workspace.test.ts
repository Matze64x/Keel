/** keel/workspace's behavior: editing and undo, import, unreadable data, other tabs, sync's bases. */
import { describe, expect, it } from 'vitest';
import { addNote, hashText, setTitle, type NotesData } from '../../demo/src/notes';
import { format } from '../../demo/src/workspace.svelte';
import { APPS, data, dump, note, seed, started, text, until, workspace, type App } from './helpers';

const FILE = text(data('From a file', note('f1', 'one'), note('f2', 'two')));

describe.each(['Discipline', 'Cogito'] as App[])('%s layout', (app) => {
	it('saves an edit before showing it; undo and redo by identity', async () => {
		const w = workspace(app);
		await w.load();
		await w.edit('Add one', (d, now) => addNote(d, 'one', now));
		await w.edit('Add two', (d, now) => addNote(d, 'two', now));
		expect(w.undoLabel).toBe('Add two');
		expect(w.redoLabel).toBe(null);

		expect(await w.undo()).toBe('Add two');
		expect(w.data.notes.map((n) => n.text)).toEqual(['one']);
		expect(w.redoLabel).toBe('Add two');
		expect(await w.redo()).toBe('Add two');
		expect(w.data.notes.map((n) => n.text)).toEqual(['one', 'two']);

		const reloaded = workspace(app);
		await reloaded.load();
		expect(reloaded.data).toEqual(w.data);

		// an edit that changes nothing isn't one
		await w.edit('Nothing', (d) => d);
		expect(w.undoLabel).toBe('Add two');
		// a change the app makes by itself isn't offered for undo, and invalidates the stack
		await w.edit('By itself', (d) => setTitle(d, 'Auto'), { undoable: false });
		expect(w.undoLabel).toBe(null);
		expect(await w.undo()).toBe(null);
		await w.edit('Title', (d) => setTitle(d, 'Mine'));
		expect(await w.undo()).toBe('Title');
		// (the stack was cleared: "Add two" is gone)
		expect(await w.undo()).toBe(null);
	});

	it('an import is planned, applied, and can be undone until the next change; an edit drops that', async () => {
		const w = workspace(app);
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const broken = w.planImport('x.json', '{');
		expect(broken).toMatchObject({ ok: false, fileName: 'x.json', errors: [{ path: '', message: 'Not a JSON file' }] });
		const candidate = w.planImport('file.json', FILE);
		if (!candidate.ok) throw new Error('not ok');
		expect(candidate.plan.added).toBe(2);
		await w.applyImport(candidate);
		expect(w.data.notes).toHaveLength(3);
		expect(w.fileName).toBe('file.json');
		expect(w.canUndoImport).toBe(true);
		// the import invalidates undo (it would revert the import too)
		expect(w.undoLabel).toBe(null);
		// applying a plan made before a change is refused
		await expect(w.applyImport(candidate)).rejects.toThrow('Your data changed in the meantime. Please try again.');

		// kept across a restart
		const reloaded = workspace(app);
		await reloaded.load();
		expect(reloaded.canUndoImport).toBe(true);
		await reloaded.undoImport();
		expect(reloaded.data.notes.map((n) => n.text)).toEqual(['mine']);
		expect(reloaded.canUndoImport).toBe(false);

		await w.load();
		const again = w.planImport('file.json', FILE);
		if (!again.ok) throw new Error('not ok');
		await w.applyImport(again);
		await w.edit('Add', (d, now) => addNote(d, 'after', now));
		expect(w.canUndoImport).toBe(false);

		// kept: no longer undoable, the data stays, also after a restart
		const third = w.planImport('file.json', FILE);
		if (!third.ok) throw new Error('not ok');
		await w.applyImport(third);
		const imported = w.data;
		await w.keepImport();
		expect(w.canUndoImport).toBe(false);
		expect(w.data).toBe(imported);
		const restarted = workspace(app);
		await restarted.load();
		expect(restarted.canUndoImport).toBe(false);
		// (a records layout may load them in another order)
		const ids = (d: typeof imported) => d.notes.map((n) => n.id).sort();
		expect(ids(restarted.data)).toEqual(ids(imported));
	});

	it('clearing: no undo, every base forgotten, the format keeps what it keeps', async () => {
		const w = workspace(app);
		await w.load();
		await w.edit('Title', (d) => setTitle(d, 'Kept'));
		await w.edit('Add', (d, now) => addNote(d, 'gone', now));
		await w.transact('peer', (working) => ({ working, base: { data: working, hash: hashText(text(working)) }, value: null }));
		await seed({ 'other-app-base-v1:peer': 'keep' });
		const changes: (string | null)[] = [];
		w.onChange((peer) => changes.push(peer));
		await w.clear();
		expect(w.data).toEqual(data('Kept'));
		expect(w.undoLabel).toBe(null);
		expect(changes).toEqual([null]);
		const keys = Object.keys(await dump());
		expect(keys.filter((k) => k.startsWith(APPS[app].basePrefix))).toEqual([]);
		expect(keys).toContain('other-app-base-v1:peer');
		// (the base is gone from the cache too)
		await w.transact('peer', (working, base) => {
			expect(base).toBe(null);
			return { working, base, value: null };
		});
	});

	it('data the app can no longer read: unreadable, and clearing is the way out; newer data: not unreadable', async () => {
		const storage = APPS[app].storage;
		const store = (working: string) =>
			seed(
				storage.layout === 'single'
					? { [storage.key]: { current: { working, fileName: null }, beforeImport: null, revision: 3 } }
					: { [storage.headKey]: { [storage.headTextField]: working, fileName: null, revision: 3 } },
			);
		await store(text(data('Old', note('a', 'a'))).replace('"version": 1', '"version": 99'));
		const newer = workspace(app);
		await expect(newer.load()).rejects.toThrow('newer version');
		expect(newer.unreadable).toBe(false);
		expect(newer.ready).toBe(false);

		await store(text(data('Old', note('a', 'a'))).replace('"version": 1', '"version": 0'));
		const old = workspace(app);
		await expect(old.load()).rejects.toThrow("can't be read");
		expect(old.unreadable).toBe(true);
		await old.clear();
		expect(old.unreadable).toBe(false);
		// (unreadable: nothing of it is kept)
		expect(old.data).toEqual(data(''));
		const reloaded = workspace(app);
		await reloaded.load();
		expect(reloaded.data).toEqual(data(''));
	});

	it('another tab sees a save; two tabs saving at the same time both keep their change', async () => {
		const first = await started(workspace(app));
		const second = await started(workspace(app));
		const seen: (string | null)[] = [];
		second.onChange((peer) => seen.push(peer));
		await first.edit('Add', (d, now) => addNote(d, 'in the first tab', now));
		await until(() => second.data.notes.length === 1);
		expect(second.revision).toBe(1);
		expect(seen).toEqual([null]);

		// a third tab that missed the messages (not watching): its save notices and builds on theirs
		const third = workspace(app);
		await third.load();
		await first.edit('Add', (d, now) => addNote(d, 'again in the first', now));
		await third.edit('Add', (d, now) => addNote(d, 'in the third tab', now));
		expect(third.data.notes.map((n) => n.text).sort()).toEqual(['again in the first', 'in the first tab', 'in the third tab']);
		await until(() => first.data.notes.length === 3);
	});

	it('sync: the working copy and the base in one transaction; a damaged base is none', async () => {
		const w = workspace(app);
		await w.load();
		const changes: (string | null)[] = [];
		w.onChange((peer) => changes.push(peer));
		const theirs: NotesData = data('Synced', note('s', 'from the peer'));
		const value = await w.transact('peer-1', (working, base) => {
			expect(base).toBe(null);
			return { working: theirs, base: { data: theirs, hash: hashText(text(theirs)), previous: { data: working, hash: hashText(text(working)) } }, value: 42 };
		});
		expect(value).toBe(42);
		expect(changes).toEqual(['peer-1']);
		expect((await dump())[`${APPS[app].basePrefix}peer-1`]).toEqual({
			text: text(theirs),
			hash: hashText(text(theirs)),
			previous: { text: text(data('')), hash: hashText(text(data(''))) },
		});
		// a new tab reads it back
		const other = workspace(app);
		await other.load();
		await other.transact('peer-1', (working, base) => {
			expect(working).toEqual(theirs);
			expect(base?.data).toEqual(theirs);
			expect(base?.previous?.data).toEqual(data(''));
			return { working, base, value: null };
		});
		// a base whose hash doesn't match is merged without
		await seed({ [`${APPS[app].basePrefix}peer-2`]: { text: text(theirs), hash: 'wrong', previous: null } });
		await other.transact('peer-2', (working, base) => {
			expect(base).toBe(null);
			return { working, base, value: null };
		});
		// unpaired: forgotten
		await w.forgetPeer('peer-1');
		expect((await dump())[`${APPS[app].basePrefix}peer-1`]).toBeUndefined();
	});
});

describe('undo depth', () => {
	it('keeps the last `undoDepth` edits', async () => {
		const w = workspace('Discipline', { undoDepth: 3 });
		await w.load();
		for (const t of ['1', '2', '3', '4']) await w.edit(t, (d, now) => addNote(d, t, now));
		expect(await w.undo()).toBe('4');
		expect(await w.undo()).toBe('3');
		expect(await w.undo()).toBe('2');
		expect(await w.undo()).toBe(null);
		expect(w.data.notes.map((n) => n.text)).toEqual(['1']);
	});
});

describe('settled', () => {
	it('waits until every queued change is saved', async () => {
		const w = workspace('CashGuard');
		await w.load();
		void w.edit('1', (d, now) => addNote(d, '1', now));
		void w.edit('2', (d, now) => addNote(d, '2', now));
		await w.settled();
		expect(w.data.notes).toHaveLength(2);
		const reloaded = workspace('CashGuard');
		await reloaded.load();
		expect(reloaded.data.notes).toHaveLength(2);
	});

	it('runs the work the app holds back first (holdPending), until it stops holding; a failing one doesn’t stop the rest', async () => {
		const w = workspace('CashGuard');
		await w.load();
		let held: string | null = 'held';
		const flush = () => {
			const text = held;
			held = null;
			return text ? w.edit('Held', (d, now) => addNote(d, text, now)) : undefined;
		};
		const stop = w.holdPending(flush);
		w.holdPending(() => Promise.reject(new Error('failed')));
		await w.settled();
		expect(w.data.notes.map((n) => n.text)).toEqual(['held']);
		const reloaded = workspace('CashGuard');
		await reloaded.load();
		expect(reloaded.data.notes).toHaveLength(1);
		stop();
		held = 'not any more';
		await w.settled();
		expect(w.data.notes).toHaveLength(1);
	});

	it('a failed edit changes nothing and does not stop the queue', async () => {
		const w = workspace('CashGuard');
		await w.load();
		await expect(
			w.edit('Bad', () => {
				throw new Error('invalid');
			}),
		).rejects.toThrow('invalid');
		await w.edit('Good', (d, now) => addNote(d, 'good', now));
		expect(w.data.notes).toHaveLength(1);
	});
});

describe('files', () => {
	it("a file is never handed out if it wouldn't read back", async () => {
		const strict = { ...format, parse: (t: string) => (t.includes('unreadable') ? ({ ok: false, errors: [{ path: '', message: 'no' }] } as const) : format.parse(t)) };
		const w = workspace('Discipline', { format: strict });
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'unreadable', now));
		await expect(w.exportFile()).rejects.toThrow("The file wasn't written: it wouldn't read back correctly. Please report this.");
	});
});
