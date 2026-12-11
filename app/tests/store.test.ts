/**
 * Keel's device list (src/store.svelte.ts): merged entry by entry with another Keel's (the newer
 * wins, removals stay removed), malformed entries left out, saved through the desktop side.
 */
import { describe, expect, it } from 'vitest';
import { DeviceStore, EMPTY, merged, parsed } from '../src/store.svelte';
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
