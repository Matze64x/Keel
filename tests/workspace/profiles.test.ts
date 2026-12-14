/**
 * Profiles (src/workspace/profiles.ts and the workspace's profile API): several data sets in one
 * app, one shown at a time. The first profile keeps the app's own keys (nothing to migrate); the
 * others' keys have `@<pid>`; deleting one is remembered by its data set id.
 */
import { describe, expect, it } from 'vitest';
import { addNote } from '../../demo/src/notes';
import { profileBackupPath, profileKey, profilePrefix, readIndex } from '../../src/workspace/profiles';
import { dump, started, until, workspace, type App } from './helpers';

const texts = (w: { data: { notes: readonly { text: string }[] } }) => w.data.notes.map((n) => n.text);

describe('profile keys', () => {
	it('keeps the first profile’s keys; another’s never fall under the first one’s prefixes', () => {
		expect(profileKey('discipline-workspace-v1', '')).toBe('discipline-workspace-v1');
		expect(profileKey('discipline-workspace-v1', 'ab12cd34')).toBe('discipline-workspace-v1@ab12cd34');
		expect(profilePrefix('cogito-game-v2:', 'ab12cd34')).toBe('cogito-game-v2@ab12cd34:');
		expect(profilePrefix('cogito-game-v2:', 'ab12cd34').startsWith('cogito-game-v2:')).toBe(false);
		expect(() => profilePrefix('no-colon', 'ab12cd34')).toThrow(/ending in ':'/);
		expect(profileBackupPath('/b/notes-backup.json', '', 'Mine')).toBe('/b/notes-backup.json');
		expect(profileBackupPath('/b/notes-backup.json', 'ab12cd34', 'Ours')).toBe('/b/notes-backup (Ours).json');
		expect(profileBackupPath('C:\\b.c\\backup', 'ab12cd34', 'A/B')).toBe('C:\\b.c\\backup (A B)');
		expect(readIndex({ v: 2 })).toBeNull();
		expect(readIndex({ v: 1, current: 'zz', profiles: [{ pid: '' }, { pid: 'ab12cd34' }, { pid: 'bad' }], deleted: [{ id: 'x', at: 1 }, { id: 3 }] })).toEqual({
			v: 1,
			current: '',
			profiles: [{ pid: '' }, { pid: 'ab12cd34' }],
			deleted: [{ id: 'x', at: 1 }],
		});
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

	it('deletes a profile everywhere it’s told: its keys go, it’s remembered; the shown one is replaced; the only one is cleared', async () => {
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

		// the only one: cleared, a new start
		const mineId = (await w.ensureDataset('Desk')).id;
		await w.deleteProfile('');
		expect(texts(w)).toEqual([]);
		expect(w.dataset).toBeNull();
		expect(w.deletedProfiles.map((d) => d.id)).toEqual([oursId, mineId]);
	});

	it('takes a profile another device has: the blank one shown becomes it, else a new one; a profile deleted elsewhere goes', async () => {
		const w = workspace(app);
		await w.load();
		// (a new install: no data, never named)
		const theirs = { id: 'a'.repeat(32), name: 'Laptop', renamedAt: 0 };
		expect(await w.ensureProfile(theirs)).toBe('');
		expect(w.dataset).toEqual(theirs);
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
