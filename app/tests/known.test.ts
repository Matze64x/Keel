/**
 * The PCs' addresses as Keel's data (src/known.ts, store `addresses`): gathered from this PC's apps
 * and from this PC itself, merged between Keels, and given to every app's copy here.
 */
import { describe, expect, it } from 'vitest';
import type { InstalledApp } from '../src/apps';
import { addAddress, addressRows, editedAddresses, syncAddresses, toTell } from '../src/known';
import { DeviceStore, merged, mergedAddresses, EMPTY } from '../src/store.svelte';

const store = () => new DeviceStore({ invoke: async () => null as never });
const DAY = 86_400;
const NOW = 100 * DAY;

const app = (identifier: string, pcs: string[]): InstalledApp => ({ identifier, name: identifier, pcs: pcs.map((id) => ({ id, name: 'laptop', pairedAt: 1, fingerprint: 'f' })) }) as unknown as InstalledApp;

describe('the PCs’ addresses as Keel’s data', () => {
	it('an address one app knows of the laptop reaches another app paired with the laptop; this PC’s own addresses too', async () => {
		const s = store();
		s.assign('a.discipline/dl', 'laptop');
		s.assign('a.cashguard/cl', 'laptop');
		const merges: Record<string, unknown> = {};
		const backend = {
			invoke: async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
				if (command === 'keel_reach') return { current: ['192.168.1.10'], reach: null } as T;
				if (command === 'keel_known_read') {
					if (args['identifier'] === 'a.running') throw new Error('Running is open');
					return (args['identifier'] === 'a.discipline' ? [{ id: 'dl', ips: [{ ip: '100.64.0.7', seen: NOW - 60 }] }] : []) as T;
				}
				if (command === 'keel_known_merge') {
					merges[args['identifier'] as string] = args['known'];
					return true as T;
				}
				throw new Error(command);
			},
		};
		const changed = await syncAddresses(backend, s, [app('a.discipline', ['dl']), app('a.cashguard', ['cl']), app('a.running', ['rl'])], 'desk', NOW);
		expect(s.data.addresses['laptop']?.ips).toEqual([{ ip: '100.64.0.7', seen: NOW - 60 }]);
		expect(s.data.addresses['desk']?.ips).toEqual([{ ip: '192.168.1.10', seen: NOW }]);
		expect(merges['a.cashguard']).toEqual([{ id: 'cl', ips: [{ ip: '100.64.0.7', seen: NOW - 60 }] }]);
		expect(changed).toEqual(['a.discipline', 'a.cashguard']);
		// (a running app isn't read nor written)
		expect(merges['a.running']).toBeUndefined();
	});

	it('merged between Keels the same in any order: the later seen and removal per IP, the newer order, stale ones dropped', () => {
		const a = { ips: [{ ip: '192.168.1.5', seen: NOW - 10 }, { ip: '192.168.1.6', seen: NOW - 40 * DAY }], reach: { at: 1000, addresses: [], removed: [] } };
		const b = { ips: [{ ip: '192.168.1.5', seen: NOW - 20, gone: NOW - 5 }, { ip: '100.64.0.7', seen: NOW }], reach: { at: 2000, addresses: [{ ip: '100.64.0.7', pinned: true }], removed: [] } };
		const m = mergedAddresses(a, b);
		expect(m).toEqual(mergedAddresses(b, a));
		expect(m.ips).toEqual([
			{ ip: '100.64.0.7', seen: NOW },
			{ ip: '192.168.1.5', seen: NOW - 10, gone: NOW - 5 },
		]);
		expect(m.reach?.at).toBe(2000);
		const x = { ...EMPTY, addresses: { laptop: a } };
		const y = { ...EMPTY, addresses: { laptop: b } };
		expect(merged(x, y)).toEqual(merged(y, x));
	});

	it('the Keel app’s list: the order first, then the latest seen; edits are the newest order and a removal; one added by hand is kept', () => {
		const s = store();
		s.learnAddresses('laptop', { ips: [{ ip: '192.168.1.5', seen: NOW - 10 }, { ip: '100.64.0.7', seen: NOW - 5 }, { ip: '10.0.0.3', seen: NOW - 50 }], reach: { at: 1000, addresses: [{ ip: '192.168.1.5', pinned: false }], removed: [] } });
		let rows = addressRows(s.data.addresses['laptop']);
		expect(rows.map((r) => r.ip)).toEqual(['192.168.1.5', '100.64.0.7', '10.0.0.3']);
		s.learnAddresses('laptop', editedAddresses(s.data.addresses['laptop'], [rows[1]!, { ...rows[0]!, pinned: true }, rows[2]!], '10.0.0.3', NOW * 1000));
		rows = addressRows(s.data.addresses['laptop']);
		expect(rows.map((r) => [r.ip, r.pinned])).toEqual([
			['100.64.0.7', false],
			['192.168.1.5', true],
		]);
		expect(() => addAddress(rows, '8.8.8.8')).toThrow('own networks');
		expect(() => addAddress(rows, '100.64.0.7')).toThrow('already');
		expect(() => addAddress(rows, '100,64,0,7')).toThrow('already');
		s.learnAddresses('laptop', editedAddresses(s.data.addresses['laptop'], addAddress(rows, '10.0.0.3'), null, NOW * 1000 + 5));
		// (added again by hand after its removal: listed, kept, not seen since)
		expect(addressRows(s.data.addresses['laptop']).at(-1)).toEqual({ ip: '10.0.0.3', seen: 0, pinned: true });
	});

	it('a stale address not kept leaves the list and isn’t told; one added again by hand is told as never seen', () => {
		const entry = {
			ips: [{ ip: '192.168.1.5', seen: NOW }, { ip: '10.0.0.3', seen: NOW - 50 * DAY, gone: NOW - 40 * DAY }],
			reach: { at: NOW * 1000, addresses: [{ ip: '192.168.1.5', pinned: false }, { ip: '192.168.1.9', pinned: false }, { ip: '10.0.0.3', pinned: true }], removed: [] },
		};
		expect(addressRows(entry).map((r) => r.ip)).toEqual(['192.168.1.5', '10.0.0.3']);
		const told = toTell(entry);
		expect(told.reach?.addresses.map((a) => a.ip)).toEqual(['192.168.1.5', '10.0.0.3']);
		expect(told.ips.map((x) => x.ip)).toEqual(['192.168.1.5']);
	});

	it('an app is given a PC’s addresses again only once they changed', async () => {
		const s = store();
		s.assign('a.discipline/dl', 'laptop');
		s.learnAddresses('laptop', { ips: [{ ip: '100.64.0.7', seen: NOW }] });
		let merges = 0;
		const backend = {
			invoke: async <T>(command: string): Promise<T> => {
				if (command === 'keel_known_read') return [] as T;
				if (command === 'keel_known_merge') merges++;
				return false as T;
			},
		};
		const given = new Map<string, string>();
		const apps = [app('a.discipline', ['dl'])];
		await syncAddresses(backend, s, apps, null, NOW, given);
		await syncAddresses(backend, s, apps, null, NOW, given);
		expect(merges).toBe(1);
		s.learnAddresses('laptop', { ips: [{ ip: '100.64.0.8', seen: NOW }] });
		await syncAddresses(backend, s, apps, null, NOW, given);
		expect(merges).toBe(2);
	});
});
