/**
 * Profiles over the sync (keel/sync's SyncManager with keel/workspace's profiles): two devices on
 * a connection sync every profile, each in its own session; a device's new profile appears on the
 * other, a deleted one goes there too, a new install's blank profile becomes the other's first, and
 * a device on an older version syncs the shown profile only, as before.
 */
import { hashText, profilesMirror, SyncManager, type DeviceInfo, type SyncFormat, type SyncWorkspace } from 'keel/sync';
import { StaleWorkspaceError, type StorageBackend, type StoreCheck, type StoreOp, type StoreRead } from 'keel/workspace';
import { describe, expect, it, vi } from 'vitest';
import { addNote, deleteNote, EMPTY, FORMAT_VERSION, mergeNotes, parseNotes, serializeNotes, summarizeNotes, totalNoteChanges, type NoteChanges, type NotesData } from '../../demo/src/notes';
import { started, workspace, type NotesWorkspace } from '../workspace/helpers';

const format: SyncFormat<NotesData, NoteChanges> = { version: FORMAT_VERSION, parse: parseNotes, serialize: serializeNotes, merge: mergeNotes, summarize: summarizeNotes, total: totalNoteChanges };
const names = { appName: 'Demo', codePrefix: 'KD1', channelLabel: 'demo', storageKey: 'profiles-sync-v1', lockName: 'profiles-sync', lastSyncedKey: 'profiles-last-synced-v1' };

/** One device's storage, in memory */
function memoryBackend(): StorageBackend & { keys(): string[] } {
	const values = new Map<string, unknown>();
	return {
		async read(keys: readonly string[], prefixes: readonly string[] = []): Promise<StoreRead> {
			const sorted = [...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			return {
				values: new Map(keys.flatMap((k) => (values.has(k) ? [[k, structuredClone(values.get(k))] as const] : []))),
				ranges: new Map(prefixes.map((p) => [p, sorted.filter(([k]) => k.startsWith(p)).map(([, v]) => structuredClone(v))])),
			};
		},
		keys: () => [...values.keys()],
		async commit(check: StoreCheck, ops: readonly StoreOp[]): Promise<void> {
			if (((values.get(check.key) as { revision?: number } | undefined)?.revision ?? 0) !== check.revision) throw new StaleWorkspaceError();
			for (const op of ops) {
				if ('put' in op) values.set(op.put, structuredClone(op.value));
				else if ('delete' in op) values.delete(op.delete);
				else for (const k of [...values.keys()]) if (k.startsWith(op.deletePrefix)) values.delete(k);
			}
		},
	};
}

interface Device {
	readonly self: DeviceInfo;
	readonly backend: StorageBackend;
	readonly workspace: NotesWorkspace;
	readonly manager: SyncManager<NotesData, NoteChanges>;
}

let channels = 0;
/** A device (`fresh`: a new install, no profile; else one from before profiles, its first profile unnamed) */
async function device(id: string, name: string, backend = memoryBackend(), fresh = false): Promise<Device> {
	// (its own channel: devices in one test process mustn't hear each other's saves)
	// (the sync's hash, as the apps pass it: the bases it saves are checked with it)
	const w = await started(workspace('Discipline', { backend: () => backend, channel: `profiles-test-${channels++}`, hash: hashText, noProfile: fresh }));
	const self: DeviceInfo = { id, name, kind: 'pc' };
	return { self, backend, workspace: w, manager: new SyncManager({ workspace: w, format, names, report: () => {} }, () => self) };
}

/** Connects two managers (messages delivered asynchronously, in order) */
function connect(a: { manager: SyncManager<NotesData, NoteChanges>; self: DeviceInfo }, b: { manager: SyncManager<NotesData, NoteChanges>; self: DeviceInfo }) {
	let toB: (text: string) => void = () => {};
	let toA: (text: string) => void = () => {};
	let open = true;
	const deliver = (to: () => (text: string) => void) => (text: string) => void Promise.resolve().then(() => open && to()(text));
	const ha = a.manager.attach({ peerId: b.self.id, send: deliver(() => toB), close: () => (open = false) }, false);
	const hb = b.manager.attach({ peerId: a.self.id, send: deliver(() => toA), close: () => (open = false) }, false);
	toB = hb.receive;
	toA = ha.receive;
	return () => {
		open = false;
		ha.closed();
		hb.closed();
	};
}

/** The device's stored data as a version before data sets wrote it (no `dataset` anywhere, no profiles); its bases stay */
async function withoutDatasets(backend: StorageBackend): Promise<void> {
	const keys = (backend as StorageBackend & { keys(): string[] }).keys();
	for (const key of keys) {
		if (key.endsWith('@profiles')) {
			const value = (await backend.read([key])).values.get(key) as { revision?: number };
			await backend.commit({ key, revision: value.revision ?? 0 }, [{ delete: key }]);
			continue;
		}
		const value = (await backend.read([key])).values.get(key) as { dataset?: unknown; revision?: number } | undefined;
		if (!value || typeof value !== 'object' || !('dataset' in value)) continue;
		const { dataset: _, ...rest } = value;
		await backend.commit({ key, revision: value.revision ?? 0 }, [{ put: key, value: rest }]);
	}
}

const texts = (data: NotesData) => data.notes.map((n) => n.text).sort();
const byName = async (d: Device) => {
	const out: Record<string, string[]> = {};
	for (const p of d.workspace.profiles) out[p.dataset?.name ?? '(none)'] = texts((await (await d.workspace.profileStore(p.pid)).transact('x', (w, b) => ({ working: w, base: b, value: w }))) as NotesData);
	return out;
};

describe('profiles over the sync', () => {
	it('a new install gets every profile; edits and new profiles travel both ways; a deleted one goes everywhere', async () => {
		const desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'mine', now));
		await desk.workspace.renameDataset('Mine');
		const ours = await desk.workspace.createProfile('Ours');
		await (await desk.workspace.profileStore(ours)).transact('setup', (w, b) => ({ working: addNote(w, 'ours', 1), base: b, value: null }));
		const laptop = await device('0000000000000011', 'Laptop', memoryBackend(), true);
		const close = connect(desk, laptop);

		await vi.waitFor(async () => expect(await byName(laptop)).toEqual({ Mine: ['mine'], Ours: ['ours'] }));
		// (the new install had none: the first one came in its own keys, no third, empty one)
		expect(laptop.workspace.profiles).toHaveLength(2);

		// an edit in a profile that isn't shown on the other side
		const laptopOurs = laptop.workspace.profileOf(desk.workspace.profiles.find((p) => p.pid === ours)!.dataset!.id)!;
		await laptop.workspace.switchProfile(laptopOurs);
		await laptop.workspace.edit('Add', (d, now) => addNote(d, 'from the laptop', now));
		await vi.waitFor(async () => expect((await byName(desk))['Ours']).toEqual(['from the laptop', 'ours']), { timeout: 5000 });

		// a profile made while connected
		const work = await laptop.workspace.createProfile('Work');
		await (await laptop.workspace.profileStore(work)).transact('setup', (w, b) => ({ working: addNote(w, 'work', 2), base: b, value: null }));
		await vi.waitFor(async () => expect((await byName(desk))['Work']).toEqual(['work']));

		// deleted on one device: gone on the other, and it never comes back
		await desk.workspace.deleteProfile(ours);
		await vi.waitFor(() => expect(laptop.workspace.profiles.map((p) => p.dataset?.name).sort()).toEqual(['Mine', 'Work']));
		close();
		const again = connect(desk, laptop);
		await new Promise((r) => setTimeout(r, 50));
		expect(desk.workspace.profiles.map((p) => p.dataset?.name).sort()).toEqual(['Mine', 'Work']);
		again();
	});

	it('the only profile deleted on one device: deleted on the other too (none left), and a new one syncs on the same connection', async () => {
		const desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'old', now));
		const laptop = await device('0000000000000011', 'Laptop', memoryBackend(), true);
		let close = connect(desk, laptop);
		await vi.waitFor(() => expect(texts(laptop.workspace.current())).toEqual(['old']));
		await new Promise((r) => setTimeout(r, 50));
		close();
		await laptop.workspace.deleteProfile('');
		close = connect(desk, laptop);
		await vi.waitFor(() => expect(texts(desk.workspace.current())).toEqual([]));
		await vi.waitFor(() => expect(desk.workspace.hasProfile).toBe(false));
		// (no profile on either: a new one, made on one, comes to the other on the same connection)
		await desk.workspace.createProfile('New');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'new', now));
		await vi.waitFor(() => expect(texts(laptop.workspace.current())).toEqual(['new']));
		expect(laptop.workspace.dataset?.name).toBe('New');
		expect(desk.workspace.profiles).toHaveLength(1);
		expect(laptop.workspace.profiles).toHaveLength(1);
		close();
	});

	it('the window deletes the profile it shows while Keel’s stand-in syncs it: no sync error on either side', async () => {
		// (the window and the stand-in on the same files, each told of the other's commits, with an IPC's delays: the
		// deleted profile's session used to fail a round under way, "The data isn’t loaded.", shown until the next round)
		for (let run = 0; run < 12; run++) {
			const files = memoryBackend();
			const listeners = { keel: new Set<() => void>(), window: new Set<() => void>() };
			const delay = () => new Promise((r) => setTimeout(r, Math.random() * 6));
			const side = (me: 'keel' | 'window'): StorageBackend => ({
				// (every other run, Keel reads the profile index late: it then sees the deleted profile's data gone before the index says so)
				read: async (keys, prefixes) => {
					await delay();
					if (run % 4 >= 2 && me === 'keel' && keys.some((k) => k.endsWith('@profiles'))) await new Promise((r) => setTimeout(r, 25));
					return files.read(keys, prefixes);
				},
				commit: async (check, ops) => {
					await delay();
					await files.commit(check, ops);
					setTimeout(() => listeners[me === 'keel' ? 'window' : 'keel'].forEach((l) => l()), 1);
				},
				watch: (l) => (listeners[me].add(l), () => void listeners[me].delete(l)),
			});
			const keel = await started(workspace('Discipline', { backend: () => side('keel'), channel: `profiles-test-${channels++}`, hash: hashText }));
			await keel.edit('Add', (d, now) => addNote(d, 'mine', now));
			const self: DeviceInfo = { id: '00000000000000aa', name: 'Desk', kind: 'pc' };
			const desk: Device = { self, backend: files, workspace: keel, manager: new SyncManager({ workspace: keel, format, names, report: () => {} }, () => self) };
			const phone = await device('0000000000000011', 'Phone');
			await phone.workspace.edit('Add', (d, now) => addNote(d, 'phone', now));
			const close = connect(desk, phone);
			await vi.waitFor(async () => expect(Object.keys(await byName(desk)).sort()).toEqual(['Desk', 'Phone']));
			await vi.waitFor(async () => expect(Object.keys(await byName(phone)).sort()).toEqual(['Desk', 'Phone']));
			const window = await started(workspace('Discipline', { backend: () => side('window'), channel: `profiles-test-${channels++}`, hash: hashText }));
			if (run % 2 === 1) await window.switchProfile(window.profiles.find((p) => !p.current)!.pid);
			const seen = new Set<string>();
			const watch = setInterval(() => [desk, phone].forEach((d) => Object.values(d.manager.problems).forEach((p) => p && seen.add(p))), 1);
			const keptPid = window.profiles.find((p) => !p.current)!.pid;
			// (as Keel has it: the index doesn't keep the first profile's data set while another one is shown)
			const kept = (await keel.profileState(keptPid)).dataset!.id;
			await window.deleteProfile(window.profiles.find((p) => p.current)!.pid);
			await vi.waitFor(() => expect(phone.workspace.profiles).toHaveLength(1));
			await new Promise((r) => setTimeout(r, 100));
			clearInterval(watch);
			expect([...seen]).toEqual([]);
			// (the other profile is kept everywhere, and nothing brought the deleted one back)
			for (const w of [window, keel, phone.workspace]) expect(w.profiles.map((p) => p.dataset?.id)).toEqual([kept]);
			await window.edit('Add', (d, now) => addNote(d, 'after', now));
			await vi.waitFor(() => expect(texts(phone.workspace.current())).toContain('after'));
			close();
		}
	}, 30_000);

	it('an index read that finishes after a newer one (IPC) doesn’t bring a profile deleted meanwhile back', async () => {
		const files = memoryBackend();
		const listeners = { keel: new Set<() => void>(), window: new Set<() => void>() };
		let holding = false;
		const held: (() => void)[] = [];
		const side = (me: 'keel' | 'window'): StorageBackend => ({
			read: async (keys, prefixes) => {
				const read = await files.read(keys, prefixes);
				if (me === 'keel' && holding && keys.some((k) => k.endsWith('@profiles'))) await new Promise<void>((r) => held.push(r));
				return read;
			},
			commit: async (check, ops) => {
				await files.commit(check, ops);
				setTimeout(() => listeners[me === 'keel' ? 'window' : 'keel'].forEach((l) => l()), 1);
			},
			watch: (l) => (listeners[me].add(l), () => void listeners[me].delete(l)),
		});
		const keel = await started(workspace('Discipline', { backend: () => side('keel'), channel: `profiles-test-${channels++}`, hash: hashText }));
		await keel.edit('Add', (d, now) => addNote(d, 'mine', now));
		await keel.renameDataset('First');
		await keel.switchProfile(await keel.createProfile('Other'));
		const window = await started(workspace('Discipline', { backend: () => side('window'), channel: `profiles-test-${channels++}`, hash: hashText }));
		expect((await keel.profileStore('')).dataset?.name).toBe('First');
		// Keel reads the index (it lists the first profile), the window deletes it, Keel reads again: the first read finishes last
		holding = true;
		listeners.keel.forEach((l) => l());
		await new Promise((r) => setTimeout(r, 5));
		await window.deleteProfile('');
		await new Promise((r) => setTimeout(r, 20));
		holding = false;
		for (const release of held.slice(1)) release();
		await new Promise((r) => setTimeout(r, 10));
		held[0]?.();
		await new Promise((r) => setTimeout(r, 20));
		expect(keel.profiles.map((p) => p.dataset?.name)).toEqual(['Other']);
		await expect(keel.profileStore('')).rejects.toThrow('doesn’t exist');
		expect(files.keys().filter((k) => k.startsWith('discipline') && !k.includes('@'))).toEqual([]);
	});

	it('another device’s unrelated data becomes a profile of its own; nothing is merged', async () => {
		const desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'mine', now));
		const phone = await device('0000000000000011', 'Hers');
		await phone.workspace.edit('Add', (d, now) => addNote(d, 'hers', now));
		const close = connect(desk, phone);
		await vi.waitFor(async () => expect(await byName(desk)).toEqual({ Desk: ['mine'], Hers: ['hers'] }));
		await vi.waitFor(async () => expect(await byName(phone)).toEqual({ Desk: ['mine'], Hers: ['hers'] }));
		expect(desk.manager.unrelated).toEqual({});
		close();
	});

	it('a device on an older version (no profiles) syncs the shown profile only, once its data set is the same or combined', async () => {
		const desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'mine', now));
		await desk.workspace.createProfile('Ours');
		// (an older device: its workspace has no profiles)
		const old = await device('0000000000000011', 'Old');
		const plain: SyncWorkspace<NotesData> = {
			current: () => old.workspace.current(),
			transact: (peer, change) => old.workspace.transact(peer, change),
			ensureDataset: (n) => old.workspace.ensureDataset(n),
			isEmpty: (d) => old.workspace.isEmpty(d),
			onChange: (l) => old.workspace.onChange(l),
			onDatasetChange: (l) => old.workspace.onDatasetChange(l),
			forgetPeer: (p) => old.workspace.forgetPeer(p),
		};
		const oldManager = new SyncManager({ workspace: plain, format, names, report: () => {} }, () => old.self);
		const close = connect(desk, { manager: oldManager, self: old.self });
		// (its data set isn't the shown one: with profiles here, its base can't vouch for it; the user combines once)
		await vi.waitFor(() => expect(desk.manager.unrelated[old.self.id]).toBeTruthy());
		expect(texts(old.workspace.current())).toEqual([]);
		desk.manager.combine(old.self.id);
		await vi.waitFor(() => expect(texts(old.workspace.current())).toEqual(['mine']));
		expect(old.workspace.profiles).toHaveLength(1);
		close();
		expect(EMPTY.notes).toEqual([]);
	});

	it('a new install (no profile) and a device on an older version: its data comes in a profile made for it', async () => {
		const desk = await device('00000000000000aa', 'Desk', memoryBackend(), true);
		const old = await device('0000000000000011', 'Old');
		await old.workspace.edit('Add', (d, now) => addNote(d, 'old', now));
		const plain: SyncWorkspace<NotesData> = {
			current: () => old.workspace.current(),
			transact: (peer, change) => old.workspace.transact(peer, change),
			ensureDataset: (n) => old.workspace.ensureDataset(n),
			isEmpty: (d) => old.workspace.isEmpty(d),
			onChange: (l) => old.workspace.onChange(l),
			onDatasetChange: (l) => old.workspace.onDatasetChange(l),
			forgetPeer: (p) => old.workspace.forgetPeer(p),
		};
		const oldManager = new SyncManager({ workspace: plain, format, names, report: () => {} }, () => old.self);
		expect(desk.workspace.hasProfile).toBe(false);
		const close = connect(desk, { manager: oldManager, self: old.self });
		await vi.waitFor(() => expect(texts(desk.workspace.current())).toEqual(['old']));
		expect(desk.workspace.hasProfile).toBe(true);
		expect(desk.workspace.profiles).toHaveLength(1);
		await vi.waitFor(() => expect(desk.workspace.dataset?.id).toBe(old.workspace.dataset?.id));
		close();
	});

	it('two devices that synced before data sets existed keep syncing, as one data set, without asking', async () => {
		let desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'shared', now));
		let laptop = await device('0000000000000011', 'Laptop', memoryBackend(), true);
		let close = connect(desk, laptop);
		await vi.waitFor(() => expect(texts(laptop.workspace.current())).toEqual(['shared']));
		await new Promise((r) => setTimeout(r, 50));
		close();
		// (as a version before data sets stored it: no data set; each keeps its base for the other)
		await withoutDatasets(desk.backend);
		await withoutDatasets(laptop.backend);
		desk = await device(desk.self.id, 'Desk', desk.backend as ReturnType<typeof memoryBackend>, true);
		laptop = await device(laptop.self.id, 'Laptop', laptop.backend as ReturnType<typeof memoryBackend>, true);
		expect(desk.workspace.dataset).toBeNull();
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'desk', now));
		// (a deletion on one side: only their shared base makes it count)
		await laptop.workspace.edit('Delete', (d) => deleteNote(d, d.notes[0]!.id));
		close = connect(desk, laptop);
		for (const d of [desk, laptop]) await vi.waitFor(() => expect(texts(d.workspace.current())).toEqual(['desk']));
		await new Promise((r) => setTimeout(r, 50));
		expect(desk.workspace.profiles).toHaveLength(1);
		expect(laptop.workspace.profiles).toHaveLength(1);
		expect(desk.workspace.dataset?.id).toBeTruthy();
		expect(laptop.workspace.dataset?.id).toBe(desk.workspace.dataset?.id);
		expect(desk.manager.unrelated).toEqual({});
		close();
	});

	it('three devices that synced before data sets existed, connected at once: one data set everywhere, no second profile', async () => {
		const ids = ['00000000000000a1', '00000000000000a2', 'ffffffffffffff01'];
		let [pc1, pc2, phone] = await Promise.all(ids.map((id, i) => device(id, ['PC1', 'PC2', 'Phone'][i]!, memoryBackend(), i > 0)));
		await pc1!.workspace.edit('Add', (d, now) => addNote(d, 'shared', now));
		for (const [a, b] of [[pc1!, pc2!], [pc1!, phone!], [pc2!, phone!]] as const) {
			const close = connect(a, b);
			await vi.waitFor(() => expect(texts(b.workspace.current())).toEqual(['shared']));
			await new Promise((r) => setTimeout(r, 50));
			close();
		}
		for (const d of [pc1!, pc2!, phone!]) await withoutDatasets(d.backend);
		[pc1, pc2, phone] = await Promise.all([pc1!, pc2!, phone!].map((d) => device(d.self.id, d.self.name, d.backend as ReturnType<typeof memoryBackend>, true)));
		await phone!.workspace.edit('Add', (d, now) => addNote(d, 'phone', now));
		// (the phone with both PCs at once: each PC merges toward it)
		const closes = [connect(pc1!, phone!), connect(pc2!, phone!)];
		await new Promise((r) => setTimeout(r, 300));
		closes.push(connect(pc1!, pc2!));
		for (const d of [pc1!, pc2!, phone!]) await vi.waitFor(() => expect(texts(d.workspace.current())).toEqual(['phone', 'shared']), { timeout: 5000 });
		await vi.waitFor(() => {
			const sets = [pc1!, pc2!, phone!].map((d) => d.workspace.profiles.map((p) => p.dataset?.id ?? null));
			expect(sets.map((s) => s.length)).toEqual([1, 1, 1]);
			expect(new Set(sets.flat()).size).toBe(1);
		}, { timeout: 5000 });
		for (const close of closes) close();
	});

	it('only one side kept its base (the other lost its data): its data reaches the other device', async () => {
		let desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'shared', now));
		let phone = await device('ffffffffffffff01', 'Phone', memoryBackend(), true);
		let close = connect(desk, phone);
		await vi.waitFor(() => expect(texts(phone.workspace.current())).toEqual(['shared']));
		await new Promise((r) => setTimeout(r, 50));
		close();
		await withoutDatasets(phone.backend);
		phone = await device(phone.self.id, 'Phone', phone.backend as ReturnType<typeof memoryBackend>, true);
		// (the PC, the merger, starts over: a new install, no base)
		desk = await device(desk.self.id, 'Desk', memoryBackend(), true);
		close = connect(desk, phone);
		await vi.waitFor(() => expect(texts(desk.workspace.current())).toEqual(['shared']));
		expect(desk.workspace.profiles).toHaveLength(1);
		expect(phone.workspace.profiles).toHaveLength(1);
		close();
	});

	it('the same with one side on an older version (no profiles): its base still vouches while there is one profile', async () => {
		let desk = await device('00000000000000aa', 'Desk');
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'shared', now));
		let old = await device('0000000000000011', 'Old', memoryBackend(), true);
		let close = connect(desk, old);
		await vi.waitFor(() => expect(texts(old.workspace.current())).toEqual(['shared']));
		await new Promise((r) => setTimeout(r, 50));
		close();
		await withoutDatasets(desk.backend);
		await withoutDatasets(old.backend);
		desk = await device(desk.self.id, 'Desk', desk.backend as ReturnType<typeof memoryBackend>, true);
		old = await device(old.self.id, 'Old', old.backend as ReturnType<typeof memoryBackend>, true);
		await desk.workspace.edit('Add', (d, now) => addNote(d, 'desk', now));
		await old.workspace.edit('Delete', (d) => deleteNote(d, d.notes[0]!.id));
		const plain: SyncWorkspace<NotesData> = {
			current: () => old.workspace.current(),
			transact: (peer, change) => old.workspace.transact(peer, change),
			ensureDataset: (n) => old.workspace.ensureDataset(n),
			isEmpty: (d) => old.workspace.isEmpty(d),
			onChange: (l) => old.workspace.onChange(l),
			onDatasetChange: (l) => old.workspace.onDatasetChange(l),
			forgetPeer: (p) => old.workspace.forgetPeer(p),
		};
		const oldManager = new SyncManager({ workspace: plain, format, names, report: () => {} }, () => old.self);
		close = connect(desk, { manager: oldManager, self: old.self });
		for (const w of [desk.workspace, old.workspace]) await vi.waitFor(() => expect(texts(w.current())).toEqual(['desk']));
		expect(desk.manager.unrelated).toEqual({});
		expect(old.workspace.dataset?.id).toBe(desk.workspace.dataset?.id);
		close();
	});
});

describe('the profiles’ mirror for Keel’s grid', () => {
	it('every profile’s data set, each once; none while one has no data set yet (it would read as fewer)', () => {
		const view = (datasets: ({ id: string; name: string; renamedAt: number } | null)[]) => ({ profiles: datasets.map((dataset) => ({ dataset })), onProfilesChange: () => () => {} });
		const a = { id: 'a', name: 'A', renamedAt: 0 };
		expect(profilesMirror(view([a, { id: 'b', name: 'B', renamedAt: 1 }, a]))).toEqual([a, { id: 'b', name: 'B', renamedAt: 1 }]);
		expect(profilesMirror(view([]))).toEqual([]);
		expect(profilesMirror(view([a, null]))).toBeNull();
	});
});
