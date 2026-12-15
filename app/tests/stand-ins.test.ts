/**
 * Keel syncing a closed app's data in its place (src/stand-ins.svelte.ts): it loads the app's
 * Keel module and syncs a connected phone with the app's own data files (here the crate's store,
 * faked with its semantics); an app without a module, or without a store, is told to update.
 */
import { describe, expect, it } from 'vitest';
import { PeerSession, type SyncStore } from 'keel/sync/core';
import demoModule from './fixtures/keel-module';
import type { NotesData } from './fixtures/notes';
import { StandIns } from '../src/stand-ins.svelte';
import { settle } from './helpers';

const APP = 'test.keel.demo';
const SELF = { id: '00000000000000aa', name: 'Desk', kind: 'pc' as const };
const PHONE = { id: '0123456789abcdef', name: 'iPhone', kind: 'phone' as const };
const note = (id: string, text: string, edited = 1) => ({ id, text, edited });

type Op = { put: string; value: string; revision?: number } | { delete: string } | { deletePrefix: string };

/** Keel's backend: the app's module and data files (the crate's store, in memory), the phone's connection */
function backend({ module = 'export default …' as string | null, store = true } = {}) {
	const files = new Map<string, string>();
	const revisions = new Map<string, number>();
	const toPhone: string[] = [];
	const sentWith: string[] = [];
	const closed: string[] = [];
	/** The data set mirror in the app's sync.json */
	const mirror: { dataset: { id: string; name: string; renamedAt: number } | null; profiles?: { id: string; name: string; renamedAt: number }[] } = { dataset: null };
	let onSend: (text: string) => void = (text) => toPhone.push(text);
	const invoke = async <T,>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
		expect(args['identifier']).toBe(APP);
		const result = ((): unknown => {
			switch (command) {
				case 'keel_module_read':
					return module;
				case 'keel_workspace_open':
					if (!store) throw 'Update Demo on this PC and open it once: its version keeps its data where Keel can’t sync it.';
					return { fresh: false };
				case 'keel_workspace_read': {
					const { keys, prefixes } = args as { keys: string[]; prefixes: string[] };
					return {
						values: Object.fromEntries(keys.filter((k) => files.has(k)).map((k) => [k, files.get(k)])),
						ranges: Object.fromEntries(prefixes.map((p) => [p, [...files].filter(([k]) => k.startsWith(p))])),
					};
				}
				case 'keel_workspace_commit': {
					const { check, ops } = args as { check: { key: string; revision: number }; ops: Op[] };
					if ((revisions.get(check.key) ?? 0) !== check.revision) throw 'keel:stale';
					for (const op of ops) {
						if ('put' in op) {
							files.set(op.put, op.value);
							if (op.revision === undefined) revisions.delete(op.put);
							else revisions.set(op.put, op.revision);
						} else if ('delete' in op) files.delete(op.delete);
						else for (const k of [...files.keys()]) if (k.startsWith(op.deletePrefix)) files.delete(k);
					}
					return null;
				}
				case 'keel_phone_send':
				case 'keel_pc_send':
					sentWith.push(command);
					onSend(args['text'] as string);
					return null;
				case 'keel_mirror_dataset': {
					const d = args['dataset'] as { id: string; name: string; renamedAt: number };
					const there = mirror.dataset;
					if (!(there && there.id === d.id && there.renamedAt > d.renamedAt)) mirror.dataset = d;
					return mirror.dataset;
				}
				case 'keel_mirror_profiles':
					mirror.profiles = args['profiles'] as typeof mirror.profiles;
					return null;
				case 'keel_phone_close':
				case 'keel_pc_close':
					closed.push(command);
					return null;
			}
			throw `unknown command ${command}`;
		})();
		return result as T;
	};
	return {
		invoke,
		files,
		toPhone,
		sentWith,
		closed,
		mirror,
		set onSend(f: (text: string) => void) {
			onSend = f;
		},
		/** The app's working copy as stored */
		working: () => {
			const stored = files.get('keel-demo-sync-workspace-v1');
			return stored ? (JSON.parse(JSON.parse(stored).current.working) as NotesData) : null;
		},
	};
}

/** The phone's side: its data and bases in memory, keel/sync's protocol (the phone is the client) */
function phoneStore(working: NotesData): SyncStore<NotesData> & { working: NotesData } {
	const bases = new Map<string, Parameters<SyncStore<NotesData>['transact']>[1] extends (w: NotesData, b: infer B) => unknown ? B : never>();
	return {
		working,
		current() {
			return this.working;
		},
		async transact(peer, change) {
			const result = change(this.working, bases.get(peer) ?? null);
			this.working = result.working;
			bases.set(peer, result.base);
			return result.value;
		},
	};
}

const app = (backupPath: string | null = null) => ({ identifier: APP, name: 'Demo', self: SELF, backupPath: () => backupPath });

describe('Keel syncing a closed app’s data in its place', () => {
	it('loads the app’s module and syncs a phone with the app’s data files', async () => {
		const b = backend();
		// (the app stored a note: written as the app writes it)
		const seed = new StandIns(b, async () => demoModule);
		const standIn = await seed.start(app());
		expect(standIn).not.toBeNull();
		// (a new install has no profile: the app's user made one)
		await standIn!.workspace.createProfile('Mine');
		await standIn!.workspace.edit('Note', () => ({ title: '', notes: [note('pc', 'from the PC')] }));
		await seed.stop(APP);

		const standIns = new StandIns(b, async () => demoModule);
		await standIns.start(app());
		expect(standIns.states[APP]).toEqual({ problem: null, lastSync: null, running: true });
		const phone = phoneStore({ title: '', notes: [note('ph', 'from the phone')] });
		const session = new PeerSession({
			self: PHONE,
			merger: false,
			store: phone,
			format: demoModule.sync.format,
			appName: 'Demo',
			peerId: SELF.id,
			send: (message) => standIns.message(APP, 1, JSON.stringify(message)),
		});
		b.onSend = (text) => session.receive(JSON.parse(text));
		standIns.connected(APP, 1, PHONE.id);
		session.start();
		await settle();
		await settle();
		// both have both notes, and the app's files have them
		expect(phone.working.notes.map((n) => n.id).sort()).toEqual(['pc', 'ph']);
		expect(b.working()?.notes.map((n) => n.id).sort()).toEqual(['pc', 'ph']);
		expect(standIns.states[APP]?.lastSync).not.toBeNull();
		// (and a base for the phone: the next round knows what was deleted)
		expect([...b.files.keys()]).toContain(`keel-demo-sync-base-v1:${PHONE.id}`);
	});

	it('a changed data set is mirrored in the app’s sync.json at once, and a newer name Keel left there is taken', async () => {
		const b = backend();
		const standIns = new StandIns(b, async () => demoModule);
		let shown = 0;
		standIns.ondataset = () => shown++;
		const standIn = await standIns.start(app());
		await standIn!.workspace.createProfile('Mine');
		await settle();
		shown = 0;
		// (a rename, as a sync with a newer name does: `onDatasetChange`)
		await standIn!.workspace.renameDataset('Home');
		await settle();
		expect(b.mirror.dataset).toEqual(standIn!.workspace.dataset);
		expect(b.mirror.dataset?.name).toBe('Home');
		expect(shown).toBeGreaterThan(0);
		// (every profile's too, for the grid)
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Home']);
		await standIn!.workspace.createProfile('Work');
		await settle();
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Home', 'Work']);
		shown = 0;
		// Keel renamed it: the running stand-in takes it at once (`remirror`), and a new one at its start
		b.mirror.dataset = { ...b.mirror.dataset!, name: 'Family', renamedAt: Date.now() + 1000 };
		standIns.remirror(APP);
		await settle();
		expect(standIn!.workspace.dataset?.name).toBe('Family');
		b.mirror.dataset = { ...b.mirror.dataset!, name: 'Ours', renamedAt: Date.now() + 2000 };
		await standIns.stop(APP);
		const again = await standIns.start(app());
		await settle();
		expect(again!.workspace.dataset?.name).toBe('Ours');
		// (shown anew only when a mirror changed: the data set's for each name, and the profiles' list
		// for each name too, the new stand-in's first one included)
		expect(shown).toBe(5);
	});

	it('Keel changes the app’s profiles through its stand-in (by data set id): make, rename, merge, delete', async () => {
		const b = backend();
		const standIns = new StandIns(b, async () => demoModule);
		await expect(standIns.changeProfiles(APP, { op: 'create', name: 'Mine' })).rejects.toThrow('Keel doesn’t sync');
		const standIn = await standIns.start(app());
		const w = standIn!.workspace;
		await standIns.changeProfiles(APP, { op: 'create', name: 'Mine' });
		await standIns.changeProfiles(APP, { op: 'create', name: 'Work' });
		await settle();
		const ids = () => b.mirror.profiles?.map((p) => p.id) ?? [];
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Mine', 'Work']);
		const [mine, work] = ids();
		// (the shown one: its new name stays, also in the profile index once another one is shown)
		await standIns.changeProfiles(APP, { op: 'rename', id: mine!, name: 'Home' });
		await settle();
		await w.switchProfile(w.profileOf(work!)!);
		await settle();
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Home', 'Work']);
		await w.switchProfile(w.profileOf(mine!)!);
		await standIns.changeProfiles(APP, { op: 'rename', id: work!, name: 'Job' });
		await settle();
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Home', 'Job']);
		await w.edit('Add', (d) => d);
		await standIns.changeProfiles(APP, { op: 'merge', id: work!, into: mine! });
		await settle();
		expect(b.mirror.profiles?.map((p) => p.name)).toEqual(['Home']);
		expect(w.deletedProfiles.map((d) => d.id)).toEqual([work]);
		await expect(standIns.changeProfiles(APP, { op: 'delete', id: work! })).rejects.toThrow('doesn’t exist');
		await standIns.changeProfiles(APP, { op: 'delete', id: mine! });
		await settle();
		expect(w.hasProfile).toBe(false);
	});

	it('syncs another PC of the app the same way (Keel merges: its id is the lower one)', async () => {
		const b = backend();
		const standIns = new StandIns(b, async () => demoModule);
		await standIns.start(app());
		const LAPTOP = { id: 'ffffffffffffff00', name: 'Laptop', kind: 'pc' as const };
		const laptop = phoneStore({ title: '', notes: [note('lp', 'from the laptop')] });
		const session = new PeerSession({
			self: LAPTOP,
			merger: false,
			store: laptop,
			format: demoModule.sync.format,
			appName: 'Demo',
			peerId: SELF.id,
			send: (message) => standIns.message(APP, 7, JSON.stringify(message), 'pc'),
		});
		b.onSend = (text) => session.receive(JSON.parse(text));
		standIns.connected(APP, 7, LAPTOP.id, 'pc');
		session.start();
		await settle();
		await settle();
		expect(b.working()?.notes.map((n) => n.id)).toEqual(['lp']);
		expect(new Set(b.sentWith)).toEqual(new Set(['keel_pc_send']));
	});

	it('a PC that connects before the stand-in started (it was prepared) is synced once it has', async () => {
		const b = backend();
		const standIns = new StandIns(b, async () => demoModule);
		standIns.prepare(APP);
		const LAPTOP = { id: 'ffffffffffffff00', name: 'Laptop', kind: 'pc' as const };
		const laptop = phoneStore({ title: '', notes: [note('lp', 'early')] });
		const session = new PeerSession({ self: LAPTOP, merger: false, store: laptop, format: demoModule.sync.format, appName: 'Demo', peerId: SELF.id, send: (m) => standIns.message(APP, 3, JSON.stringify(m), 'pc') });
		b.onSend = (text) => session.receive(JSON.parse(text));
		standIns.connected(APP, 3, LAPTOP.id, 'pc');
		session.start();
		await settle();
		await standIns.start(app());
		await settle();
		await settle();
		expect(b.working()?.notes.map((n) => n.id)).toEqual(['lp']);
	});

	it('when Keel can’t sync the app, another PC is disconnected (not kept waiting); a phone stays for Keel’s own messages', async () => {
		const b = backend({ module: null });
		const standIns = new StandIns(b, async () => demoModule);
		standIns.prepare(APP);
		standIns.connected(APP, 4, 'ffffffffffffff00', 'pc');
		standIns.connected(APP, 5, PHONE.id, 'phone');
		await standIns.start(app());
		await settle();
		standIns.connected(APP, 6, 'ffffffffffffff00', 'pc');
		await settle();
		expect(b.closed).toEqual(['keel_pc_close', 'keel_pc_close']);
	});

	it('a start that fails after it was stopped shows no problem (the app started meanwhile)', async () => {
		let fail!: (e: Error) => void;
		const standIns = new StandIns(backend(), () => new Promise((_, reject) => (fail = reject)));
		const starting = standIns.start(app());
		await settle();
		const stopping = standIns.stop(APP);
		fail(new Error('Demo is open.'));
		await stopping;
		expect(await starting).toBeNull();
		expect(standIns.states[APP]).toBeUndefined();
	});

	it('an app without a module, or without the data files, is told to update', async () => {
		const none = new StandIns(backend({ module: null }), async () => demoModule);
		expect(await none.start(app())).toBeNull();
		expect(none.states[APP]?.problem).toMatch(/Update Demo on this PC and open it once/);
		const noStore = new StandIns(backend({ store: false }), async () => demoModule);
		expect(await noStore.start(app())).toBeNull();
		expect(noStore.states[APP]?.problem).toMatch(/keeps its data where Keel can’t sync it/);
	});

	it('a module that doesn’t load or isn’t one is a problem, not a crash', async () => {
		const broken = new StandIns(backend(), async () => {
			throw new SyntaxError('Unexpected token <');
		});
		expect(await broken.start(app())).toBeNull();
		expect(broken.states[APP]?.problem).toMatch(/can’t be loaded.*open Demo once/);
		const newer = new StandIns(backend(), async () => ({ keelModule: 2 }));
		expect(await newer.start(app())).toBeNull();
		expect(newer.states[APP]?.problem).toMatch(/newer Keel/);
	});
});
