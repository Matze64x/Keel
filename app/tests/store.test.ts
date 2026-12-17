/**
 * Keel's device list (src/store.svelte.ts): merged entry by entry with another Keel's (the newer
 * wins, removals stay removed), malformed entries left out, saved through the desktop side.
 */
import { describe, expect, it } from 'vitest';
import { profileText } from '../src/model';
import { DeviceStore, EMPTY, merged, parsed, SEEN_EVERY_MS } from '../src/store.svelte';
import { settle, twoPcs } from './helpers';

const backend = () => {
	const written: string[] = [];
	return {
		written,
		invoke: async <T>(command: string, args: Record<string, unknown> = {}) => {
			if (command === 'keel_store_write') written.push(args['text'] as string);
			return (command === 'keel_store_read' ? (written.at(-1) ?? null) : null) as T;
		},
	};
};

describe('Keel’s device list', () => {
	it('merges entry by entry: the newer wins, a removed device stays removed', () => {
		const a = { ...EMPTY, devices: { p: { id: 'p', name: 'Old', kind: 'phone' as const, at: 1 }, q: { id: 'q', name: 'Q', kind: 'phone' as const, at: 5, gone: true } } };
		const b = { ...EMPTY, devices: { p: { id: 'p', name: 'New', kind: 'phone' as const, at: 2 }, q: { id: 'q', name: 'Q', kind: 'phone' as const, at: 3 } } };
		const m = merged(a, b);
		expect(m.devices['p']?.name).toBe('New');
		expect(m.devices['q']?.gone).toBe(true);
		expect(merged(b, a)).toEqual(m);
	});

	it('a tie (same time) goes the same way on both sides', () => {
		const a = { ...EMPTY, devices: { pc: { id: 'pc', name: 'Desk', kind: 'pc' as const, at: 1 } } };
		const b = { ...EMPTY, devices: { pc: { id: 'pc', name: 'desk-linux', kind: 'pc' as const, at: 1 } } };
		expect(merged(a, b)).toEqual(merged(b, a));
	});

	it('waiting changes: a list from before has none; done or failed on one Keel, the same on the other', () => {
		expect(parsed({ devices: {}, assignments: {}, seen: {}, pendingNames: {} }).pendingChanges).toEqual({});
		const a = new DeviceStore(backend());
		const id = a.wait('app/phone', { updates: 'ask', add: [{ pcId: 'pc1', name: 'Desk', token: 'secret' }] }, 1000);
		const b = new DeviceStore(backend());
		b.receive(a.data);
		b.settle(id, 'It didn’t answer.', 2000);
		a.receive(b.data);
		expect(a.waiting('app/phone')[0]?.error).toBe('It didn’t answer.');
		a.settle(id, null, 3000);
		b.receive(a.data);
		expect(b.waiting('app/phone')).toEqual([]);
		expect(JSON.stringify(b.data)).not.toContain('secret');
		// two Keels each let a change to the same field wait before they merged: only the later counts
		const c = new DeviceStore(backend());
		c.wait('app/p2', { updates: 'auto' }, 10);
		const d = new DeviceStore(backend());
		d.wait('app/p2', { updates: 'ask' }, 20);
		c.receive(d.data);
		c.compact('app/p2');
		expect(c.waiting('app/p2').map((w) => w.change)).toEqual([{ updates: 'ask' }]);
		// (malformed ones left out)
		expect(Object.keys(parsed({ pendingChanges: { x: { copy: 'c', change: { updates: 'often' }, at: 1, made: 1 }, y: { copy: 'c', change: {}, at: 1 } } }).pendingChanges)).toEqual([]);
	});

	it('a copy still there is recorded as seen again every few minutes, not more often', () => {
		const store = new DeviceStore(backend());
		const copy = { identifier: 'app', copyId: 'c', kind: 'phone' as const, name: 'iPhone', dataset: null, pcs: [], phones: [] };
		store.see(copy, 1000);
		store.see(copy, 1000 + SEEN_EVERY_MS - 1);
		expect(store.data.seen['app/c']?.seenAt).toBe(1000);
		store.see(copy, 1000 + SEEN_EVERY_MS);
		expect(store.data.seen['app/c']?.seenAt).toBe(1000 + SEEN_EVERY_MS);
	});

	it('leaves malformed entries out', () => {
		const data = parsed({ devices: { a: { id: 'a', name: 'A', kind: 'phone', at: 1 }, b: { id: 'b', kind: 'tablet', at: 1 } }, assignments: { x: { device: 7, at: 1 } }, seen: 'no' });
		expect(Object.keys(data.devices)).toEqual(['a']);
		expect(data.assignments).toEqual({});
		expect(data.seen).toEqual({});
	});

	it('saves its changes and reads them back; another Keel’s list merges in', async () => {
		const b = backend();
		const store = new DeviceStore(b);
		store.putDevice({ id: 'p', name: 'iPhone', kind: 'phone' });
		store.assign('matze64x.discipline/abc', 'p');
		await store.flush();
		const again = new DeviceStore(b);
		await again.load();
		expect(again.data.assignments['matze64x.discipline/abc']?.device).toBe('p');
		expect(again.receive({ ...EMPTY, devices: { p: { id: 'p', name: 'Pocket', kind: 'phone', at: Date.now() + 10 } } })).toBe(true);
		expect(again.device('p')?.name).toBe('Pocket');
		// (the same again changes nothing)
		expect(again.receive(again.data)).toBe(false);
	});

	it('travels between connected Keels', async () => {
		const { desk, laptop } = await twoPcs();
		const deskStore = new DeviceStore(backend());
		const laptopStore = new DeviceStore(backend());
		desk.shared = { devices: () => deskStore.data, sessions: () => [], receiveDevices: (d) => void deskStore.receive(d) };
		laptop.shared = { devices: () => laptopStore.data, sessions: () => [], receiveDevices: (d) => void laptopStore.receive(d) };
		deskStore.onChange = () => desk.net.sendDevices();
		deskStore.putDevice({ id: 'p', name: 'iPhone', kind: 'phone' });
		await settle();
		expect(laptopStore.device('p')?.name).toBe('iPhone');
	});
});

describe('profile names in the grid', () => {
	const home = { id: 'a', name: 'Home', renamedAt: 1 };
	const work = { id: 'b', name: 'Work', renamedAt: 1 };
	it('lists every profile, the shown one by its newest name; an out-of-date list names only the shown one', () => {
		expect(profileText({ dataset: home, profiles: [home, work] })).toBe('Home, Work');
		// (renamed in Keel: the shown one's record is newer than the list)
		expect(profileText({ dataset: { ...home, name: 'Family', renamedAt: 2 }, profiles: [home, work] })).toBe('Family, Work');
		// (a list without the shown one: from before the app agreed on another data set, or an older version)
		expect(profileText({ dataset: { id: 'c', name: 'Other', renamedAt: 0 }, profiles: [home, work] })).toBe('Other');
		expect(profileText({ dataset: home, profiles: null })).toBe('Home');
		expect(profileText({ dataset: null, profiles: [] })).toBe('No profile');
		// (the last one deleted: its record stays behind)
		expect(profileText({ dataset: home, profiles: [] })).toBe('No profile');
		expect(profileText({ dataset: null, profiles: null })).toBe('Profile not known');
	});
});
