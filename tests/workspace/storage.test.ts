/**
 * What each app has stored on users' devices loads through keel/workspace and is written back in
 * the same shape (golden fixtures: the keys and values the apps write, as their e2e tests seed
 * them); deleting never touches another app's keys (all apps on one origin share the store).
 */
import { describe, expect, it } from 'vitest';
import { hashText, noteToJson, textWithoutNotes, type NotesData } from '../../demo/src/notes';
import { SingleStorage, StaleWorkspaceError } from 'keel/workspace';
import { APPS, data, dump, note, seed, text, workspace, type App } from './helpers';

const BEFORE = data('Mine', note('a', 'first', 10));
const NOW = data('Mine', note('a', 'first', 10), note('b', 'second', 20), note('c', 'third "quoted"\nline', 30));
const BASE = data('Mine', note('a', 'first', 10), note('b', 'second', 20));

/** Exactly what the app stores for NOW (with BEFORE to undo an import, and a peer's base) */
function stored(app: App): Record<string, unknown> {
	const base = { [`${APPS[app].basePrefix}peer-1`]: { text: text(BASE), hash: hashText(text(BASE)), previous: null } };
	const storage = APPS[app].storage;
	if (storage.layout === 'single') {
		return { [storage.key]: { current: { working: text(NOW), fileName: 'mine.json' }, beforeImport: { working: text(BEFORE), fileName: null }, revision: 5 }, ...base };
	}
	return {
		[storage.headKey]: { [storage.headTextField]: textWithoutNotes(NOW), fileName: 'mine.json', revision: 5 },
		...Object.fromEntries(NOW.notes.map((n) => [`${storage.recordPrefix}${n.id}`, noteToJson(n)])),
		[storage.beforeImportKey]: { working: text(BEFORE), fileName: null },
		...base,
	};
}

/** Keys of everyone else on the origin: the other apps, keel/updates' policy, look-alike prefixes */
function others(app: App): Record<string, unknown> {
	const all = Object.fromEntries((Object.keys(APPS) as App[]).filter((a) => a !== app).flatMap((a) => Object.entries(stored(a))));
	return {
		...all,
		'discipline-update-policy-v1': { auto: true, approved: false, stored: 1 },
		[`${app.toLowerCase()}-settings-v1`]: 'not the workspace',
		// (a key that only starts like the base prefix, without its colon)
		[APPS[app].basePrefix.replace(':', '-other')]: 'keep',
		'cogito-game-v2': 'keep (no colon)',
	};
}

describe.each(Object.keys(APPS) as App[])('%s', (app) => {
	it('loads what the app stored, and writes it back in the same shape', async () => {
		await seed({ ...stored(app), ...others(app) });
		const w = workspace(app, { noProfile: true });
		await w.load();
		expect(w.data).toEqual(NOW);
		expect(w.fileName).toBe('mine.json');
		expect(w.canUndoImport).toBe(true);
		// the base is read (and checked against its hash); a change of only the base keeps the rest
		let base: NotesData | undefined;
		await w.transact('peer-1', (working, b) => {
			base = b?.data;
			return { working, base: { data: NOW, hash: hashText(text(NOW)) }, value: null };
		});
		expect(base).toEqual(BASE);

		const expected = { ...stored(app), ...others(app), [`${APPS[app].basePrefix}peer-1`]: { text: text(NOW), hash: hashText(text(NOW)), previous: null } };
		const storage = APPS[app].storage;
		const key = storage.layout === 'single' ? storage.key : storage.headKey;
		expected[key] = { ...(expected[key] as object), revision: 6 };
		expect(await dump()).toEqual(expected);

		// and undoing the import restores it as the app did
		await w.undoImport();
		const reloaded = workspace(app, { noProfile: true });
		await reloaded.load();
		expect(reloaded.data).toEqual(BEFORE);
		expect(reloaded.canUndoImport).toBe(false);
		expect(reloaded.fileName).toBe(null);
	});

	it('clearing deletes only its own keys (and keeps what the format keeps)', async () => {
		await seed({ ...stored(app), ...others(app) });
		const w = workspace(app, { noProfile: true });
		await w.load();
		await w.clear();
		expect(w.data).toEqual(data('Mine'));
		const after = await dump();
		// everyone else's keys are untouched
		for (const [key, value] of Object.entries(others(app))) expect(after[key], key).toEqual(value);
		// its own: the bases are gone, the working copy is the cleared data
		const own = Object.keys(after).filter((k) => !(k in others(app)));
		const storage = APPS[app].storage;
		if (storage.layout === 'single') {
			expect(own).toEqual([storage.key]);
			expect(after[storage.key]).toEqual({ current: { working: text(data('Mine')), fileName: null }, beforeImport: null, revision: 6 });
		} else {
			expect(own).toEqual([storage.headKey]);
			expect(after[storage.headKey]).toEqual({ [storage.headTextField]: textWithoutNotes(data('Mine')), fileName: null, revision: 6 });
		}
	});
});

describe.each(Object.keys(APPS) as App[])('%s: the data set', (app) => {
	const storage = APPS[app].storage;
	const key = storage.layout === 'single' ? storage.key : storage.headKey;
	const head = async () => (await dump())[key] as Record<string, unknown>;

	it('stored with the workspace once there is one (a field older versions never wrote), and kept by every save', async () => {
		await seed({ ...stored(app), ...others(app) });
		const w = workspace(app, { noProfile: true });
		await w.load();
		expect(w.dataset).toBe(null);

		const made = await w.ensureDataset('Desk PC');
		expect(made).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Desk PC', renamedAt: 0 });
		expect(await w.ensureDataset('other')).toEqual(made);
		// only the new field (and the revision): the rest as the app stored it
		const expected = stored(app)[key] as Record<string, unknown>;
		expect(await head()).toEqual({ ...expected, revision: 6, dataset: made });

		// an edit, a sync's change and a reload keep it
		await w.edit('Edit', (d) => ({ ...d, title: 'Edited' }));
		await w.transact('peer-1', (working, base) => ({ working: { ...working, title: 'Synced' }, base, value: null }));
		const reloaded = workspace(app, { noProfile: true });
		await reloaded.load();
		expect(reloaded.dataset).toEqual(made);
		expect(reloaded.data.title).toBe('Synced');

		// a sync can change it in the same transaction
		const theirs = { id: 'f'.repeat(32), name: 'Phone', renamedAt: 0 };
		const told: (string | null)[] = [];
		reloaded.onDatasetChange((peer) => told.push(peer));
		let seen: unknown;
		await reloaded.transact('peer-1', (working, base, dataset) => ((seen = dataset), { working, base, value: null, dataset: theirs }));
		expect(seen).toEqual(made);
		expect(reloaded.dataset).toEqual(theirs);
		expect(told).toEqual(['peer-1']);
		expect((await head())['dataset']).toEqual(theirs);
	});

	it('renaming saves the name with its time and tells sync (a change); clearing forgets the data set', async () => {
		await seed({ ...stored(app), ...others(app) });
		const w = workspace(app, { noProfile: true });
		await w.load();
		const changes: (string | null)[] = [];
		const datasetChanges: (string | null)[] = [];
		w.onChange((peer) => changes.push(peer));
		w.onDatasetChange((peer) => datasetChanges.push(peer));
		await w.renameDataset('  Personal ');
		expect(w.dataset).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Personal', renamedAt: expect.any(Number) });
		expect(w.dataset!.renamedAt).toBeGreaterThan(0);
		// (sync is told, as for an edit; the data itself didn't change)
		expect(datasetChanges).toEqual([null]);
		expect(changes).toEqual([]);
		await expect(w.renameDataset('  ')).rejects.toThrow('empty');
		const id = w.dataset!.id;
		await w.renameDataset('Work');
		expect(w.dataset?.id).toBe(id);

		// a newer name chosen in Keel's desktop app is taken (and passed on); an older one, or another data set's, isn't
		const at = w.dataset!.renamedAt;
		expect(await w.adoptDataset({ id, name: 'Old', renamedAt: at })).toBe(false);
		expect(await w.adoptDataset({ id: 'other', name: 'Theirs', renamedAt: at + 10 })).toBe(false);
		expect(await w.adoptDataset({ id, name: ' Home ', renamedAt: at + 10 })).toBe(true);
		expect(w.dataset).toEqual({ id, name: 'Home', renamedAt: at + 10 });
		expect(datasetChanges.at(-1)).toBe(null);

		await w.clear();
		expect(w.dataset).toBe(null);
		expect(await head()).not.toHaveProperty('dataset');
	});

	it('a damaged data set reads as none (a new one is made when needed)', async () => {
		const values = stored(app);
		values[key] = { ...(values[key] as object), dataset: { id: 7, name: 'x' } };
		await seed({ ...values, ...others(app) });
		const w = workspace(app, { noProfile: true });
		await w.load();
		expect(w.data).toEqual(NOW);
		expect(w.dataset).toBe(null);
	});

	it('isn’t made before the data is loaded (saving then would replace it)', async () => {
		await seed({ ...stored(app), ...others(app) });
		const w = workspace(app, { noProfile: true });
		await expect(w.ensureDataset('PC')).rejects.toThrow('loaded');
		expect(await head()).not.toHaveProperty('dataset');
	});
});

describe('records layout', () => {
	it("a change writes only the records that changed (others keep their stored text)", async () => {
		const s = APPS.Clavile.storage;
		// stored lines not in the form the app writes them now: rewriting one would show
		await seed({
			[s.headKey]: { [s.headTextField]: textWithoutNotes(NOW), fileName: null, revision: 1 },
			'clavile-round-v1:a': '{"id":"a","text":"first","edited":10}',
			'clavile-round-v1:b': '{"id":"b","text":"second","edited":20}',
		});
		const w = workspace('Clavile', { noProfile: true });
		await w.load();
		await w.edit('Change b', (d) => ({ ...d, notes: d.notes.map((n) => (n.id === 'b' ? { ...n, text: 'changed' } : n)) }));
		await w.edit('Delete a', (d) => ({ ...d, notes: d.notes.filter((n) => n.id !== 'a') }));
		const after = await dump();
		expect(after['clavile-round-v1:a']).toBeUndefined();
		expect(after['clavile-round-v1:b']).toBe('{"id": "b", "text": "changed", "edited": 20}');
		expect(after[s.headKey]).toEqual({ withoutRounds: textWithoutNotes(NOW), fileName: null, revision: 3 });
	});

	it('stored data of an older format is written anew in full on the first change', async () => {
		const storage = { ...APPS.Clavile.storage, isCurrentFormat: () => false };
		await seed({
			'clavile-workspace-v1': { withoutRounds: textWithoutNotes(NOW), fileName: null, revision: 1 },
			'clavile-round-v1:a': '{"id":"a","text":"first","edited":10}',
			'clavile-round-v1:b': '{"id":"b","text":"second","edited":20}',
		});
		const w = workspace('Clavile', { noProfile: true, storage });
		await w.load();
		await w.edit('Title', (d) => ({ ...d, title: 'New' }));
		const after = await dump();
		expect(after['clavile-round-v1:a']).toBe('{"id": "a", "text": "first", "edited": 10}');
		expect(after['clavile-round-v1:b']).toBe('{"id": "b", "text": "second", "edited": 20}');
	});

	it("Cogito's legacy single value is read once, and replaced by the first save", async () => {
		await seed({ 'cogito-workspace-v1': { current: { working: text(NOW), fileName: 'old.json' }, beforeImport: null, revision: 7 }, ...others('Cogito') });
		const w = workspace('Cogito', { noProfile: true });
		await w.load();
		expect(w.data).toEqual(NOW);
		expect(w.fileName).toBe('old.json');
		await w.edit('Title', (d) => ({ ...d, title: 'New' }));
		const after = await dump();
		expect(after['cogito-workspace-v1']).toBeUndefined();
		// (its revision counted under the old key: the new one starts over)
		expect(after['cogito-workspace-v2']).toEqual({ withoutGames: textWithoutNotes({ ...NOW, title: 'New' }), fileName: 'old.json', revision: 1 });
		expect(Object.keys(after).filter((k) => k.startsWith('cogito-game-v2:')).sort()).toEqual(['cogito-game-v2:a', 'cogito-game-v2:b', 'cogito-game-v2:c']);
		for (const [key, value] of Object.entries(others('Cogito'))) expect(after[key], key).toEqual(value);
		const reloaded = workspace('Cogito', { noProfile: true });
		await reloaded.load();
		expect(reloaded.data).toEqual({ ...NOW, title: 'New' });
	});

	it('as the apps seed it in their e2e tests: the whole text in the head, a stray record; clearing removes the record', async () => {
		await seed({ 'cogito-workspace-v2': { withoutGames: text(data('Old', note('x', 'x'))).replace('"version": 1', '"version": 0'), fileName: null, revision: 5 }, 'cogito-game-v2:999': '{"id": "999"}', ...others('Cogito') });
		const w = workspace('Cogito', { noProfile: true });
		await expect(w.load()).rejects.toThrow("The data stored in this browser can't be read (version: An old format (0) the demo no longer reads.).");
		expect(w.unreadable).toBe(true);
		await w.clear();
		expect(w.unreadable).toBe(false);
		const after = await dump();
		expect(after['cogito-game-v2:999']).toBeUndefined();
		for (const [key, value] of Object.entries(others('Cogito'))) expect(after[key], key).toEqual(value);
	});

	it('a damaged undo-import snapshot drops undo import, not the data', async () => {
		const s = APPS.Clavile.storage;
		await seed({
			[s.headKey]: { [s.headTextField]: textWithoutNotes(NOW), fileName: null, revision: 1 },
			'clavile-round-v1:a': noteToJson(NOW.notes[0]!),
			[s.beforeImportKey]: { working: 'damaged', fileName: null },
		});
		const w = workspace('Clavile', { noProfile: true });
		await w.load();
		expect(w.data.notes).toHaveLength(1);
		expect(w.canUndoImport).toBe(false);
		// the next save deletes it (what's stored there isn't known)
		await w.edit('Title', (d) => ({ ...d, title: 'New' }));
		expect((await dump())[s.beforeImportKey]).toBeUndefined();
	});
});

describe('keys', () => {
	it('must be the app’s own: an empty key or prefix is refused', () => {
		expect(() => workspace('Discipline', { noProfile: true, basePrefix: '' })).toThrow('basePrefix');
		expect(() => workspace('Discipline', { noProfile: true, storage: { layout: 'single', key: ' ' } })).toThrow('workspace key');
		expect(() => workspace('Cogito', { noProfile: true, storage: { ...APPS.Cogito.storage, recordPrefix: '' } })).toThrow('recordPrefix');
	});
});

describe('saves', () => {
	it('a save on top of another tab\'s writes nothing, not even the base it carries', async () => {
		const stored = { current: { working: 'a', fileName: null }, beforeImport: null, revision: 3 };
		await seed({ 'discipline-workspace-v1': stored });
		const storage = new SingleStorage('discipline-workspace-v1', 'discipline-base-v1:', 'test-channel');
		const save = storage.save({ current: { working: 'b', fileName: null }, beforeImport: null }, 2, { peer: 'p', value: { text: 't', hash: 'h' } });
		await expect(save).rejects.toBeInstanceOf(StaleWorkspaceError);
		expect(await dump()).toEqual({ 'discipline-workspace-v1': stored });
	});

	it('a wrong headTextField in the options is an error, not unreadable data (which would offer to clear it)', async () => {
		const s = APPS.Cogito.storage;
		const seeded = { [s.headKey]: { [s.headTextField]: textWithoutNotes(data('Mine')), fileName: null, revision: 1 } };
		await seed(seeded);
		const w = workspace('Cogito', { noProfile: true, storage: { ...s, headTextField: 'withoutRounds' } });
		await expect(w.load()).rejects.toThrow(/withoutRounds/);
		expect(w.unreadable).toBe(false);
		expect(await dump()).toEqual(seeded);
	});
});
