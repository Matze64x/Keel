/**
 * Profiles (src/workspace/profiles.ts and the workspace's profile API): several data sets in one
 * app, one shown at a time. The first profile keeps the app's own keys (nothing to migrate); the
 * others' keys have `@<pid>`; deleting one is remembered by its data set id.
 */
import { describe, expect, it } from 'vitest';
import { addNote } from '../../demo/src/notes';
import { backupFileProfile, profileBackupPath, profileKey, profilePrefix, readIndex, takeProfileBlock, withProfileBlock } from '../../src/workspace/profiles';
import type { NotesData } from '../../demo/src/notes';
import { dump, seed, started, text, until, workspace, type App } from './helpers';

const texts = (w: { data: { notes: readonly { text: string }[] } }) => w.data.notes.map((n) => n.text);

describe('profile keys', () => {
	it('keeps the first profile’s keys; another’s never fall under the first one’s prefixes', () => {
		expect(profileKey('discipline-workspace-v1', '')).toBe('discipline-workspace-v1');
		expect(profileKey('discipline-workspace-v1', 'ab12cd34')).toBe('discipline-workspace-v1@ab12cd34');
		expect(profilePrefix('cogito-game-v2:', 'ab12cd34')).toBe('cogito-game-v2@ab12cd34:');
		expect(profilePrefix('cogito-game-v2:', 'ab12cd34').startsWith('cogito-game-v2:')).toBe(false);
		expect(() => profilePrefix('no-colon', 'ab12cd34')).toThrow(/ending in ':'/);
		const id = '3f2a9c1b5e07d4e8a9b0c1d2e3f40516';
		expect(profileBackupPath('/b/notes-backup.json', null)).toBe('/b/notes-backup.json');
		expect(profileBackupPath('/b/notes-backup.json', id)).toBe('/b/notes-backup (3f2a9c1b5e07).json');
		expect(profileBackupPath('C:\\b.c\\backup', id)).toBe('C:\\b.c\\backup (3f2a9c1b5e07)');
		expect(backupFileProfile('notes-backup (3f2a9c1b5e07).json')).toBe('3f2a9c1b5e07');
		expect(backupFileProfile('backup (3f2a9c1b5e07)')).toBe('3f2a9c1b5e07');
		// (an export, a date, an older profile file with a name)
		expect(backupFileProfile('notes.json')).toBeNull();
		expect(backupFileProfile('notes (20261215).json')).toBeNull();
		expect(backupFileProfile('notes-backup (Ours).json')).toBeNull();
		expect(readIndex({ v: 2 })).toBeNull();
		expect(readIndex({ v: 1, current: 'zz', profiles: [{ pid: '' }, { pid: 'ab12cd34' }, { pid: 'bad' }], deleted: [{ id: 'x', at: 1 }, { id: 3 }] })).toEqual({
			v: 1,
			current: '',
			profiles: [{ pid: '' }, { pid: 'ab12cd34' }],
			deleted: [{ id: 'x', at: 1 }],
		});
	});
});

describe('importing a profile’s backup file', () => {
	const file = (w: { data: NotesData }) => text(w.data);
	it('goes into the profile its name points to, shown then; one not here goes into a new profile; any other file into the one shown', async () => {
		const w = workspace('Discipline');
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const mine = await w.ensureDataset('Mine');
		const ours = await w.createProfile('Ours');
		await w.switchProfile(ours);
		await w.edit('Add', (d, now) => addNote(d, 'ours', now));
		const oursId = w.dataset!.id;
		const backup = file(w);
		await w.switchProfile('');

		// (Ours's backup, while Mine is shown)
		const into = await w.planImportFile(`notes-backup (${oursId.slice(0, 12)}).json`, backup);
		expect(into.profile).toEqual({ pid: ours, name: 'Ours' });
		if (!into.ok) throw new Error('not planned');
		await w.applyImport(into);
		expect(w.profiles.find((p) => p.current)?.pid).toBe(ours);
		expect(texts(w)).toEqual(['ours']);

		// (Mine's own, while Mine is shown: into it)
		await w.switchProfile('');
		const own = await w.planImportFile(`notes-backup (${mine.id.slice(0, 12)}).json`, backup);
		expect(own.profile).toEqual({ pid: '', name: 'Mine' });

		// (a profile that isn't here: a new one, which shows the file's data)
		const gone = await w.planImportFile('notes-backup (aaaaaaaaaaaa).json', backup);
		expect(gone.profile).toEqual({ pid: null, name: 'Imported' });
		if (!gone.ok) throw new Error('not planned');
		await w.applyImport(gone);
		expect(w.profiles).toHaveLength(3);
		expect(w.dataset?.name).toBe('Imported');
		expect(texts(w)).toEqual(['ours']);
		await w.undoImport();
		expect(texts(w)).toEqual([]);

		// (an export: the one shown)
		expect((await w.planImportFile('notes.json', backup)).profile).toBeUndefined();

		// (a profile's own file chosen as the backup file: its id isn't kept in the setting)
		const own12 = w.dataset!.id.slice(0, 12);
		await w.setBackupPath(`/b/notes-backup (${own12}).json`);
		expect(w.backupPath).toBe(`/b/notes-backup (${own12}).json`);
		await w.setBackupPath('/b/notes-backup (Ours).json');
		expect(w.backupPath).toBe(`/b/notes-backup (Ours) (${own12}).json`);
	});
});

describe('a file’s profile block', () => {
	const ds = { id: '3f2a9c1b5e07d4e8a9b0c1d2e3f40516', name: 'Mine', renamedAt: 5 };
	const block = '"profile": {"id":"3f2a9c1b5e07d4e8a9b0c1d2e3f40516","name":"Mine","renamedAt":5}';
	it('goes first in the top-level object, the app’s text kept as it is', () => {
		expect(withProfileBlock('{\n\t"version": 1,\n\t"notes": []\n}', ds)).toBe(`{\n\t${block},\n\t"version": 1,\n\t"notes": []\n}`);
		expect(withProfileBlock('{\n  "a": 1\n}\n', ds)).toBe(`{\n  ${block},\n  "a": 1\n}\n`);
		expect(withProfileBlock('{"a":1}', ds)).toBe(`{${block.replace(': ', ':')},"a":1}`);
		expect(JSON.parse(withProfileBlock('{\n}', ds))).toEqual({ profile: ds });
		expect(JSON.parse(withProfileBlock('{}', ds))).toEqual({ profile: ds });
		// (not an object, or the key is taken: as it is)
		for (const t of ['[1]', 'not json', '{"profile": 1}']) expect(withProfileBlock(t, ds)).toBe(t);
	});

	it('is taken off as the app reads it; a missing or broken one leaves the text', () => {
		const taken = takeProfileBlock(withProfileBlock('{\n\t"version": 1,\n\t"notes": []\n}', ds));
		expect(taken.profile).toEqual(ds);
		expect(JSON.parse(taken.text)).toEqual({ version: 1, notes: [] });
		for (const t of ['{"version": 1}', 'not json', '{"profile": {"id": " ", "name": "a", "renamedAt": 1}}', '{"profile": 3}']) expect(takeProfileBlock(t)).toEqual({ text: t, profile: null });
		expect(takeProfileBlock('{"profile": {"id": "abcdef12", "renamedAt": -1}}').profile).toEqual({ id: 'abcdef12', name: '', renamedAt: 0 });
	});
});

describe('importing a file with its profile', () => {
	const withProfile = (w: { data: NotesData; dataset: { id: string; name: string; renamedAt: number } | null }) => withProfileBlock(text(w.data), w.dataset!);

	it('merges into the profile with its data set, either name kept; one not here is made with the file’s data set', async () => {
		const a = workspace('Discipline');
		await a.load();
		await a.edit('Add', (d, now) => addNote(d, 'mine', now));
		await a.renameDataset('Mine');
		const file = withProfile(a);
		const mine = a.dataset!;

		// (the same profile here, named otherwise now)
		await a.renameDataset('Renamed');
		const into = await a.planImportFile('anything.json', file);
		expect(into.profile).toEqual({ pid: '', name: 'Renamed', nameInFile: 'Mine' });
		if (!into.ok) throw new Error('not planned');
		await a.applyImport(into, { name: 'file' });
		expect(a.dataset).toMatchObject({ id: mine.id, name: 'Mine' });

		// (another device without it: a new profile, the same data set)
		const b = workspace('Cogito');
		await b.load();
		await b.edit('Add', (d, now) => addNote(d, 'theirs', now));
		await b.renameDataset('Theirs');
		const fresh = await b.planImportFile('x.json', file);
		expect(fresh.profile).toEqual({ pid: null, name: 'Mine', dataset: mine });
		if (!fresh.ok) throw new Error('not planned');
		await b.applyImport(fresh);
		expect(b.profiles).toHaveLength(2);
		expect(b.dataset).toEqual(mine);
		expect(texts(b)).toEqual(['mine']);
	});

	it('makes the first profile when there’s none; a deleted one comes back with a new data set', async () => {
		const a = workspace('Discipline');
		await a.load();
		await a.edit('Add', (d, now) => addNote(d, 'mine', now));
		await a.renameDataset('Mine');
		const file = withProfile(a);
		const mine = a.dataset!;
		await a.deleteProfile('');
		expect(a.hasProfile).toBe(false);

		const back = await a.planImportFile('x.json', file);
		expect(back.profile).toEqual({ pid: null, name: 'Mine' });
		if (!back.ok) throw new Error('not planned');
		await a.applyImport(back);
		expect(a.hasProfile).toBe(true);
		expect(a.dataset?.name).toBe('Mine');
		expect(a.dataset?.id).not.toBe(mine.id);
		expect(texts(a)).toEqual(['mine']);

		// (no profile, a file of none: a new one)
		const c = workspace('Cogito', { noProfile: true });
		await c.load();
		const plain = await c.planImportFile('x.json', text(a.data));
		expect(plain.profile).toEqual({ pid: null, name: 'Imported' });
	});

	it('is planned anew if its data set came meanwhile', async () => {
		const a = workspace('Discipline');
		await a.load();
		await a.edit('Add', (d, now) => addNote(d, 'mine', now));
		await a.renameDataset('Mine');
		const file = withProfile(a);
		const b = workspace('Cogito');
		await b.load();
		await b.edit('Add', (d, now) => addNote(d, 'theirs', now));
		const planned = await b.planImportFile('x.json', file);
		if (!planned.ok) throw new Error('not planned');
		const first = await b.planImportFile('x.json', file);
		if (!first.ok) throw new Error('not planned');
		await b.applyImport(first);
		await expect(b.applyImport(planned)).rejects.toThrow(/changed in the meantime/);
		expect(b.profiles).toHaveLength(2);
	});
});

describe('a profile that can’t be read', () => {
	it('showing it fails and says so (a profile shown fine doesn’t)', async () => {
		const w = workspace('Discipline');
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const ours = await w.createProfile('Ours');
		await w.switchProfile(ours);
		expect(w.showFailed).toBe(false);
		await w.switchProfile('');
		await seed({ [`discipline-workspace-v1@${ours}`]: { current: { working: 'not json', fileName: null }, beforeImport: null, revision: 3 } });
		await expect(w.switchProfile(ours)).rejects.toThrow();
		expect(w.showFailed).toBe(true);
	});
});

describe.each(['Discipline', 'Cogito'] as App[])('%s: profiles', (app) => {
	it('makes, shows and keeps profiles apart; a reload shows the one shown last', async () => {
		const w = workspace(app);
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		expect(w.profiles).toHaveLength(1);
		const before = Object.keys(await dump()).sort();

		const ours = await w.createProfile('Ours');
		expect(w.profiles.map((p) => [p.dataset?.name ?? null, p.current])).toEqual([
			[null, true],
			['Ours', false],
		]);
		// (the first profile's keys are as they were; the new one's carry its id)
		const after = Object.keys(await dump());
		for (const key of before) expect(after).toContain(key);
		expect(after.filter((k) => !before.includes(k)).every((k) => k.includes(`@${ours}`) || k.endsWith('@profiles'))).toBe(true);

		const changes: (string | null)[] = [];
		w.onChange((peer) => changes.push(peer));
		await w.switchProfile(ours);
		expect(texts(w)).toEqual([]);
		expect(w.dataset?.name).toBe('Ours');
		expect(changes).toEqual([null]);
		expect(w.undoLabel).toBeNull();
		await w.edit('Add', (d, now) => addNote(d, 'ours', now));

		const reloaded = workspace(app);
		await reloaded.load();
		expect(texts(reloaded)).toEqual(['ours']);
		expect(reloaded.profiles.find((p) => p.current)?.pid).toBe(ours);
		await reloaded.switchProfile('');
		expect(texts(reloaded)).toEqual(['mine']);
	});

	it('deletes a profile everywhere it’s told: its keys go, it’s remembered; the shown one is replaced; after the last, there is none', async () => {
		const w = workspace(app);
		await w.load();
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const ours = await w.createProfile('Ours');
		const oursId = w.profiles.find((p) => p.pid === ours)!.dataset!.id;
		await w.switchProfile(ours);
		await w.edit('Add', (d, now) => addNote(d, 'ours', now));

		// the shown one: the other is shown first
		await w.deleteProfile(ours, 42);
		expect(w.profiles.map((p) => p.pid)).toEqual(['']);
		expect(texts(w)).toEqual(['mine']);
		expect(w.deletedProfiles).toEqual([{ id: oursId, at: 42 }]);
		expect(Object.keys(await dump()).filter((k) => k.includes(`@${ours}`))).toEqual([]);
		// (a device that still has it doesn't bring it back)
		expect(await w.ensureProfile({ id: oursId, name: 'Ours', renamedAt: 1 })).toBeNull();

		// the last one: then there's none, nothing can be edited until one is made, even after a restart
		const mineId = (await w.ensureDataset('Desk')).id;
		await w.deleteProfile('');
		expect(texts(w)).toEqual([]);
		expect(w.dataset).toBeNull();
		expect(w.hasProfile).toBe(false);
		expect(w.profiles).toEqual([]);
		expect(w.deletedProfiles.map((d) => d.id)).toEqual([oursId, mineId]);
		await expect(w.edit('Add', (d, now) => addNote(d, 'lost', now))).rejects.toThrow(/Make a profile first/);
		const restarted = workspace(app);
		await restarted.load();
		expect(restarted.hasProfile).toBe(false);
		// a new one: in the app's own keys, shown at once
		expect(await restarted.createProfile('Fresh')).toBe('');
		expect(restarted.hasProfile).toBe(true);
		expect(restarted.dataset?.name).toBe('Fresh');
		await restarted.edit('Add', (d, now) => addNote(d, 'new', now));
		expect(texts(restarted)).toEqual(['new']);
	});

	it('a new install has no profile: nothing is stored until one is made', async () => {
		const w = workspace(app, { noProfile: true });
		await w.load();
		expect(w.hasProfile).toBe(false);
		expect(w.profiles).toEqual([]);
		await expect(w.edit('Add', (d, now) => addNote(d, 'x', now))).rejects.toThrow(/Make a profile first/);
		expect(Object.keys(await dump())).toEqual([]);
		// (data from before profiles is a profile: an older version's install, upgraded)
		const pid = await w.createProfile('Mine');
		expect(pid).toBe('');
		await w.edit('Add', (d, now) => addNote(d, 'x', now));
		const again = workspace(app, { noProfile: true });
		await again.load();
		expect(again.hasProfile).toBe(true);
		expect(texts(again)).toEqual(['x']);
	});

	it('takes a profile another device has: with none here, it’s the first, else a new one; a profile deleted elsewhere goes', async () => {
		const w = workspace(app, { noProfile: true });
		await w.load();
		// (a new install: no profile)
		const theirs = { id: 'a'.repeat(32), name: 'Laptop', renamedAt: 0 };
		expect(await w.ensureProfile(theirs)).toBe('');
		expect(w.dataset).toEqual(theirs);
		expect(w.hasProfile).toBe(true);
		expect(await w.ensureProfile(theirs)).toBe('');
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const shared = { id: 'b'.repeat(32), name: 'Ours', renamedAt: 5 };
		const pid = await w.ensureProfile(shared);
		expect(pid).not.toBe('');
		expect(w.profiles.map((p) => p.dataset?.name)).toEqual(['Laptop', 'Ours']);
		await w.profileDeleted(shared.id, 7);
		expect(w.profiles.map((p) => p.dataset?.name)).toEqual(['Laptop']);
		// (one never seen here: remembered anyway, so it isn't made later)
		await w.profileDeleted('c'.repeat(32), 8);
		expect(await w.ensureProfile({ id: 'c'.repeat(32), name: 'Old', renamedAt: 1 })).toBeNull();
	});

	it('the shown profile deleted in another tab (or by Keel): the other one is shown, not "no profile"; a profile made at once in two tabs: both kept', async () => {
		const a = await started(workspace(app));
		await a.edit('Add', (d, now) => addNote(d, 'mine', now));
		const ours = await a.createProfile('Ours');
		await a.switchProfile(ours);
		const b = await started(workspace(app));
		await until(() => b.profiles.length === 2);
		await b.deleteProfile(ours);
		await until(() => texts(a).includes('mine'));
		expect(a.hasProfile).toBe(true);
		expect(a.profiles.map((p) => p.pid)).toEqual(['']);

		// (none left, then each tab makes one at the same time: neither is lost)
		await b.deleteProfile('');
		await until(() => !a.hasProfile);
		const [pa, pb] = await Promise.all([a.createProfile('From A'), b.createProfile('From B')]);
		await until(() => a.profiles.length === 2 && b.profiles.length === 2);
		expect(new Set([pa, pb]).size).toBe(2);
		expect(a.profiles.map((p) => p.dataset?.name).sort()).toEqual(['From A', 'From B']);
	});

	it('another writer that hasn’t heard yet (Keel, another process): its Make keeps the first profile’s data; an edit of a profile deleted there isn’t done in another one', async () => {
		const a = workspace(app, { noProfile: true });
		await a.load();
		// (no BroadcastChannel between them: B hears nothing)
		const b = workspace(app, { noProfile: true, channel: `${app}-elsewhere` });
		await b.load();
		await a.createProfile('From A');
		await a.edit('Add', (d, now) => addNote(d, 'kept', now));
		expect(b.hasProfile).toBe(false);
		const pb = await b.createProfile('From B');
		expect(pb).not.toBe('');
		const fresh = workspace(app, { noProfile: true });
		await fresh.load();
		expect(texts(fresh)).toEqual(['kept']);
		expect(fresh.profiles.map((p) => p.dataset?.name)).toEqual(['From A', 'From B']);

		// A shows B's profile; B deletes it: A's next edit fails instead of landing in "From A"
		await a.switchProfile(pb);
		await b.switchProfile('');
		await b.deleteProfile(pb);
		await expect(a.edit('Add', (d, now) => addNote(d, 'lost?', now))).rejects.toThrow(/deleted meanwhile/);
		const after = workspace(app, { noProfile: true });
		await after.load();
		expect(texts(after)).toEqual(['kept']);
	});

	it('with no profile, a deleted one’s leftover data isn’t one again; a sync asking for a data set makes exactly one profile', async () => {
		const w = await started(workspace(app));
		await w.edit('Add', (d, now) => addNote(d, 'gone', now));
		const id = (await w.ensureDataset('Desk')).id;
		// (its keys couldn't be removed: as an older version would write it back)
		const leftover = await dump();
		await w.deleteProfile('');
		await seed(Object.fromEntries(Object.entries(leftover).filter(([k]) => !k.endsWith('@profiles'))));
		const again = workspace(app);
		await again.load();
		expect(again.hasProfile).toBe(false);
		expect(again.dataset).toBeNull();
		expect(w.deletedProfiles.map((d) => d.id)).toEqual([id]);
		// (the user makes one while a sync asks for a data set)
		await Promise.all([again.createProfile('Mine'), again.ensureDataset('Desk')]);
		expect(again.profiles).toHaveLength(1);
		expect(again.dataset?.name).toBe('Mine');
		expect(texts(again)).toEqual([]);
	});

	it('syncs each profile through its own workspace; the app’s shows the shown one as a second writer', async () => {
		const w = await started(workspace(app));
		await w.edit('Add', (d, now) => addNote(d, 'mine', now));
		const ours = await w.createProfile('Ours');
		const store = await w.profileStore(ours);
		const changes: (string | null)[] = [];
		store.onChange((peer) => changes.push(peer));
		// a sync's change while it isn't shown: saved in its own keys
		await store.transact('peer-1', (working, base) => ({ working: addNote(working, 'from the phone', 1), base, value: null }));
		expect(changes).toEqual(['peer-1']);
		expect(texts(w)).toEqual(['mine']);
		await w.switchProfile(ours);
		expect(texts(w)).toEqual(['from the phone']);
		// shown now: the store's next change reaches the app's workspace (it hears the save)
		await store.transact('peer-1', (working, base) => ({ working: addNote(working, 'again', 2), base, value: null }));
		await until(() => texts(w).length === 2);
		expect(texts(w)).toEqual(['from the phone', 'again']);
		// an edit reaches the store (sync passes it on), once
		await w.edit('Add', (d, now) => addNote(d, 'edit', now));
		await until(() => changes.length === 3);
		expect(changes).toEqual(['peer-1', 'peer-1', null]);
		await new Promise((r) => setTimeout(r, 50));
		expect(changes).toHaveLength(3);
		// (the first profile, not shown now: unchanged; the same store again for the same profile)
		expect((await w.profileState('')).empty).toBe(false);
		expect(await w.profileStore(ours)).toBe(store);
		// a deleted profile's store saves nothing more
		await w.deleteProfile(ours);
		await expect(store.transact('peer-1', (working, base) => ({ working: addNote(working, 'late', 3), base, value: null }))).rejects.toThrow(/isn’t loaded/);
	});
});
