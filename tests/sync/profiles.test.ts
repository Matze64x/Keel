/**
 * Profiles over the sync (keel/sync's SyncManager with keel/workspace's profiles): two devices on
 * a connection sync every profile, each in its own session; a device's new profile appears on the
 * other, a deleted one goes there too, a new install's blank profile becomes the other's first, and
 * a device on an older version syncs the shown profile only, as before.
 */
import { SyncManager, type DeviceInfo, type SyncFormat, type SyncWorkspace } from 'keel/sync';
import { StaleWorkspaceError, type StorageBackend, type StoreCheck, type StoreOp, type StoreRead } from 'keel/workspace';
import { describe, expect, it, vi } from 'vitest';
import { addNote, EMPTY, FORMAT_VERSION, mergeNotes, parseNotes, serializeNotes, summarizeNotes, totalNoteChanges, type NoteChanges, type NotesData } from '../../demo/src/notes';
import { workspace, type NotesWorkspace } from '../workspace/helpers';

const format: SyncFormat<NotesData, NoteChanges> = { version: FORMAT_VERSION, parse: parseNotes, serialize: serializeNotes, merge: mergeNotes, summarize: summarizeNotes, total: totalNoteChanges };
const names = { appName: 'Demo', codePrefix: 'KD1', channelLabel: 'demo', storageKey: 'profiles-sync-v1', lockName: 'profiles-sync', lastSyncedKey: 'profiles-last-synced-v1' };

/** One device's storage, in memory */
function memoryBackend(): StorageBackend {
	const values = new Map<string, unknown>();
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
		},
	};
}

interface Device {
	readonly self: DeviceInfo;
	readonly workspace: NotesWorkspace;
	readonly manager: SyncManager<NotesData, NoteChanges>;
}

let channels = 0;
async function device(id: string, name: string): Promise<Device> {
	const backend = memoryBackend();
	// (its own channel: devices in one test process mustn't hear each other's saves)
	const w = workspace('Discipline', { backend: () => backend, channel: `profiles-test-${channels++}` });
	await w.load();
	const self: DeviceInfo = { id, name, kind: 'pc' };
	return { self, workspace: w, manager: new SyncManager({ workspace: w, format, names, report: () => {} }, () => self) };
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
		const laptop = await device('0000000000000011', 'Laptop');
		const close = connect(desk, laptop);

		await vi.waitFor(async () => expect(await byName(laptop)).toEqual({ Mine: ['mine'], Ours: ['ours'] }));
		// (the new install's blank profile became the first one: no third, empty one)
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
});
