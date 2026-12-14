/**
 * The sync conversation started over on the same connection: Keel's desktop app keeps an app's
 * connections while the app opens or closes and hands each to whichever of them syncs; that one
 * sends a new hello, and the other device (a phone, another PC) starts a new session for it.
 */
import { SyncManager, type StoredBase, type SyncConnection, type SyncWorkspace } from 'keel/sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itemsFormat } from './helpers';
import { addItem, EMPTY, type ItemChanges, type ItemsData } from './items-format';

class MemoryWorkspace implements SyncWorkspace<ItemsData> {
	working: ItemsData = EMPTY;
	bases = new Map<string, StoredBase<ItemsData>>();
	#listeners = new Set<(peer: string | null) => void>();
	current() {
		return this.working;
	}
	async transact<T>(peer: string, change: (working: ItemsData, base: StoredBase<ItemsData> | null) => { working: ItemsData; base: StoredBase<ItemsData> | null; value: T }) {
		const r = change(this.working, this.bases.get(peer) ?? null);
		const changed = r.working !== this.working;
		this.working = r.working;
		if (r.base) this.bases.set(peer, r.base);
		if (changed) for (const l of this.#listeners) l(peer);
		return r.value;
	}
	onChange(listener: (peer: string | null) => void) {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	}
	async forgetPeer() {}
	edit(change: (d: ItemsData) => ItemsData) {
		this.working = change(this.working);
		for (const l of this.#listeners) l(null);
	}
}

const names = { appName: 'Demo', codePrefix: 'KD1', channelLabel: 'demo', storageKey: 'restart-sync-v1', lockName: 'restart-sync', lastSyncedKey: 'restart-last-synced-v1' };
const format = itemsFormat(1);
const PC = { id: '00000000000000aa', name: 'Desk', kind: 'pc' as const };
const PHONE = { id: '0123456789abcdef', name: 'iPhone', kind: 'phone' as const };

beforeEach(() => {
	vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
});
afterEach(() => vi.unstubAllGlobals());

/** One connection between the phone and the PC's side, which may be handed from one manager to another */
function wire(phone: SyncManager<ItemsData, ItemChanges>) {
	let pcSide: ((text: string) => void) | null = null;
	let previous: { receive: (text: string) => void; closed: () => void } | null = null;
	const toPhone: SyncConnection = { peerId: PHONE.id, send: (text) => queueMicrotask(() => phoneSide.receive(text)), close: () => {} };
	const phoneSide = phone.attach({ peerId: PC.id, send: (text) => queueMicrotask(() => pcSide?.(text)), close: () => {} }, false);
	return {
		/** The PC's side of the connection is now this manager's (as Keel hands it to the app, or back); the one before lets go */
		handTo(pc: SyncManager<ItemsData, ItemChanges>) {
			previous?.closed();
			previous = pc.attach(toPhone, true);
			pcSide = previous.receive;
		},
		/** The PC's side hears this from the phone (e.g. what it sent the side before, still on its way) */
		toPc: (message: unknown) => pcSide?.(JSON.stringify(message)),
	};
}

describe('a conversation started over on the same connection', () => {
	it('syncs with the new side at once, and goes on syncing', async () => {
		const phoneData = new MemoryWorkspace();
		phoneData.edit((d) => addItem(d, 'a', 'On the phone'));
		const keelData = new MemoryWorkspace();
		const appData = new MemoryWorkspace();
		const manager = (workspace: MemoryWorkspace, self: typeof PC | typeof PHONE) => new SyncManager({ workspace, format, names, report: () => {} }, () => self);
		const phone = manager(phoneData, PHONE);
		const connection = wire(phone);
		// Keel syncs while the app is closed
		connection.handTo(manager(keelData, PC));
		await vi.waitFor(() => expect(keelData.working.items.map((i) => i.text)).toEqual(['On the phone']));
		// the app opens: Keel hands it the connection; it says hello, the phone starts over with it
		appData.working = keelData.working;
		appData.edit((d) => addItem(d, 'b', 'In the app'));
		connection.handTo(manager(appData, PC));
		await vi.waitFor(() => expect(phoneData.working.items.map((i) => i.text).sort()).toEqual(['In the app', 'On the phone']));
		expect(phone.problems).toEqual({});
		// and later changes go on
		phoneData.edit((d) => addItem(d, 'c', 'Later'));
		await vi.waitFor(() => expect(appData.working.items.map((i) => i.text)).toContain('Later'));
		expect(phone.problems).toEqual({});
	});

	it('takes two hand-overs right after each other without failing', async () => {
		const phoneData = new MemoryWorkspace();
		phoneData.edit((d) => addItem(d, 'a', 'On the phone'));
		const manager = (workspace: MemoryWorkspace, self: typeof PC | typeof PHONE) => new SyncManager({ workspace, format, names, report: () => {} }, () => self);
		const phone = manager(phoneData, PHONE);
		const connection = wire(phone);
		const keelData = new MemoryWorkspace();
		const appData = new MemoryWorkspace();
		connection.handTo(manager(keelData, PC));
		connection.handTo(manager(appData, PC));
		// (the phone's state for the side before, still on its way: dropped before the phone's new hello)
		connection.toPc({ type: 'state', base: null, data: null });
		await vi.waitFor(() => expect(appData.working.items.map((i) => i.text)).toEqual(['On the phone']));
		phoneData.edit((d) => addItem(d, 'b', 'Later'));
		await vi.waitFor(() => expect(appData.working.items.map((i) => i.text)).toContain('Later'));
		expect(phone.problems).toEqual({});
	});
});

describe('the app’s window as Keel’s client', () => {
	it('shows the state of Keel’s manager and passes the user’s choices to it, which does them', () => {
		const keel = new SyncManager({ workspace: new MemoryWorkspace(), format, names, report: () => {} }, () => PC);
		const window = new SyncManager({ workspace: new MemoryWorkspace(), format, names, report: () => {} }, () => PC);
		const actions: unknown[] = [];
		window.remote = (action) => {
			actions.push(action);
			keel.act(action);
		};
		keel.setProblem(PHONE.id, 'It refused.');
		window.mirror(keel.snapshot());
		expect(window.problems).toEqual({ [PHONE.id]: 'It refused.' });
		// (the window's own state stays as Keel's says: the choice is done there, then mirrored)
		window.forgetProblem(PHONE.id);
		window.combine(PHONE.id);
		window.setProblem(PHONE.id, 'Ignored here: Keel hears it itself.');
		expect(actions).toEqual([
			{ t: 'forget-problem', peerId: PHONE.id },
			{ t: 'combine', peerId: PHONE.id },
		]);
		expect(window.problems).toEqual({ [PHONE.id]: 'It refused.' });
		expect(keel.problems).toEqual({});
		window.mirror(keel.snapshot());
		expect(window.problems).toEqual({});
		keel.stop();
		window.stop();
	});
});
