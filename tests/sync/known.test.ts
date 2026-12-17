import { describe, expect, it } from 'vitest';
import { addGone, authMessage, editedReachAt, expireAddresses as expire, learnAddress as learn, putAddress as put, MAX_GONE, MAX_KNOWN_DEVICES, mergeKnown, readKnown, tellKnown, type Gone, type KnownAddress, type KnownEntry } from 'keel/sync';

const PORT = 47680;
const NOW = 1_000_000;
const at = (ip: string, lastSeen: number, extra: Partial<KnownAddress> = {}): KnownAddress => ({ address: `${ip}:${PORT}`, lastUsed: 0, lastSeen, ...extra });
const ips = (list: readonly KnownAddress[]) => list.map((a) => a.address.split(':')[0]).sort();

/** A device's knowledge of one PC */
interface State {
	list: KnownAddress[];
	gone: Gone[];
	reachAt?: number;
}
const merge = (s: State, e: KnownEntry, keep: string | null = null): State => {
	const r = mergeKnown(s.list, s.gone, s.reachAt, e, PORT, NOW, keep);
	return { list: r.list, gone: r.gone, ...(r.reachAt !== undefined ? { reachAt: r.reachAt } : {}) };
};
const tell = (s: State) => tellKnown('pc-b', s.list, s.gone, s.reachAt);

describe('shared knowledge of the PCs’ addresses', () => {
	it('reads only valid entries, within the caps', () => {
		expect(readKnown(null)).toEqual([]);
		expect(readKnown([{ id: '' }, { id: 5 }, 'x', { id: 'a', ips: [{ ip: '8.8.8.8', seen: 5 }, { ip: '192.168.1.2', seen: 'x' }, { ip: '192.168.1.3', seen: 7 }] }, { id: 'a' }])).toEqual([
			{ id: 'a', ips: [{ ip: '192.168.1.3', seen: 7 }] },
		]);
		const many = Array.from({ length: 40 }, (_, i) => ({ id: `pc${i}`, ips: [] }));
		expect(readKnown(many)).toHaveLength(MAX_KNOWN_DEVICES);
		const present = Array.from({ length: 12 }, (_, i) => ({ ip: `192.168.1.${i + 1}`, seen: 5 }));
		const gone = Array.from({ length: 20 }, (_, i) => ({ ip: `10.0.0.${i + 1}`, seen: 0, gone: 5 }));
		const [entry] = readKnown([{ id: 'a', ips: [...present, ...gone] }]);
		expect(entry!.ips.filter((a) => a.gone === undefined)).toHaveLength(8);
		expect(entry!.ips.filter((a) => a.gone !== undefined)).toHaveLength(MAX_GONE);
	});

	it('tells IPs with when they were seen, the removed ones, and the order only once someone set it', () => {
		const list = [at('100.64.0.7', 30, { pinned: true, priority: 10 }), at('192.168.1.20', 50, { priority: 20 })];
		expect(tellKnown('pc-b', list, [{ ip: '192.168.1.9', at: 40 }])).toEqual({
			id: 'pc-b',
			ips: [
				{ ip: '100.64.0.7', seen: 30 },
				{ ip: '192.168.1.20', seen: 50 },
				{ ip: '192.168.1.9', seen: 0, gone: 40 },
			],
		});
		expect(tellKnown('pc-b', list, [], 123).reach).toEqual({ at: 123, addresses: [{ ip: '100.64.0.7', pinned: true }, { ip: '192.168.1.20', pinned: false }], removed: [] });
	});

	it('learns a PC’s address from another device, on the port it knows that PC by', () => {
		const s = merge({ list: [at('192.168.1.20', 10, { lastUsed: 10 })], gone: [] }, { id: 'pc-b', ips: [{ ip: '100.64.0.7', seen: 20 }, { ip: '192.168.1.20', seen: 30 }] });
		expect(s.list).toEqual([at('192.168.1.20', 30, { lastUsed: 10 }), at('100.64.0.7', 20)]);
		// (a time more than a day ahead is a wrong clock: not taken; within a day it is, as told)
		expect(merge({ list: [], gone: [] }, { id: 'pc-b', ips: [{ ip: '100.64.0.7', seen: NOW + 86_401 }] }).list).toEqual([]);
		expect(merge({ list: [], gone: [] }, { id: 'pc-b', ips: [{ ip: '100.64.0.7', seen: NOW + 86_400 }] }).list[0]!.lastSeen).toBe(NOW + 86_400);
	});

	it('a removal beats an older sighting, a newer sighting beats the removal', () => {
		const removed = { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 0, gone: 50 }] };
		expect(merge({ list: [at('192.168.1.9', 40), at('192.168.1.20', 40)], gone: [] }, removed)).toEqual({ list: [at('192.168.1.20', 40)], gone: [{ ip: '192.168.1.9', at: 50 }] });
		expect(ips(merge({ list: [at('192.168.1.9', 60)], gone: [] }, removed).list)).toEqual(['192.168.1.9']);
		// a sighting older than the removal doesn't bring it back; a newer one does
		const s = merge({ list: [], gone: [] }, removed);
		expect(merge(s, { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 45 }] }).list).toEqual([]);
		expect(ips(merge(s, { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 55 }] }).list)).toEqual(['192.168.1.9']);
	});

	it('never forgets the address a connection runs over', () => {
		const s = merge({ list: [at('192.168.1.9', 40)], gone: [] }, { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 0, gone: 50 }] }, `192.168.1.9:${PORT}`);
		expect(ips(s.list)).toEqual(['192.168.1.9']);
	});

	it('ends up the same whatever order the news arrives in', () => {
		const news: KnownEntry[] = [
			{ id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 30 }, { ip: '100.64.0.7', seen: 35 }] },
			{ id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 0, gone: 40 }] },
			{ id: 'pc-b', ips: [{ ip: '192.168.1.20', seen: 45 }], reach: { at: 2000, addresses: [{ ip: '100.64.0.7', pinned: true }], removed: [] } },
			{ id: 'pc-b', ips: [], reach: { at: 1000, addresses: [{ ip: '192.168.1.20', pinned: false }], removed: [] } },
		];
		const orders = [
			[0, 1, 2, 3],
			[3, 2, 1, 0],
			[1, 3, 0, 2],
			[2, 0, 3, 1],
		];
		const results = orders.map((o) => {
			const s = o.reduce((acc, i) => merge(acc, news[i]!), { list: [], gone: [] } as State);
			return { ips: ips(s.list), gone: s.gone, reachAt: s.reachAt, first: [...s.list].sort((x, y) => (x.priority ?? 99) - (y.priority ?? 99))[0]!.address };
		});
		for (const r of results) expect(r).toEqual(results[0]);
		expect(results[0]).toEqual({ ips: ['100.64.0.7', '192.168.1.20'], gone: [{ ip: '192.168.1.9', at: 40 }], reachAt: 2000, first: `100.64.0.7:${PORT}` });
	});

	it('the newest order and pins win, from anywhere; telling and merging back changes nothing', () => {
		let a: State = { list: [at('192.168.1.20', 10), at('100.64.0.7', 10)], gone: [] };
		a = { ...a, list: a.list.map((x, i) => ({ ...x, priority: (2 - i) * 10, pinned: i === 1 })), reachAt: editedReachAt(undefined, 5000) };
		let b = merge({ list: [at('192.168.1.20', 10)], gone: [] }, tell(a));
		expect(b.reachAt).toBe(5000);
		expect([...b.list].sort((x, y) => x.priority! - y.priority!).map((x) => [x.address, x.pinned])).toEqual([
			[`100.64.0.7:${PORT}`, true],
			[`192.168.1.20:${PORT}`, false],
		]);
		// an older one isn't applied
		expect(merge(b, { id: 'pc-b', ips: [], reach: { at: 4000, addresses: [{ ip: '192.168.1.20', pinned: true }], removed: [] } })).toEqual(b);
		// back to the first: nothing changes
		expect(mergeKnown(a.list, a.gone, a.reachAt, tell(b), PORT, NOW).changed).toBe(false);
		b = merge(b, tell(a));
		expect(mergeKnown(b.list, b.gone, b.reachAt, tell(b), PORT, NOW).changed).toBe(false);
		expect(editedReachAt(9000, 5000)).toBe(9001);
	});

	it('an order listing an address removed later doesn’t bring it back; one set after the removal does', () => {
		const s: State = { list: [], gone: [{ ip: '100.64.0.7', at: 10 }] };
		expect(merge(s, { id: 'pc-b', ips: [], reach: { at: 5000, addresses: [{ ip: '100.64.0.7', pinned: true }], removed: [] } }).list).toEqual([]);
		const after = merge(s, { id: 'pc-b', ips: [], reach: { at: 20_000, addresses: [{ ip: '100.64.0.7', pinned: true }], removed: [] } });
		expect(ips(after.list)).toEqual(['100.64.0.7']);
		expect(after.gone).toEqual([]);
	});

	it('a gossiped address fills a full list only in place of a less fresh unpinned one', () => {
		const full = Array.from({ length: 8 }, (_, i) => at(`192.168.1.${i + 1}`, 50 + i));
		expect(ips(merge({ list: full, gone: [] }, { id: 'pc-b', ips: [{ ip: '100.64.0.7', seen: 10 }] }).list)).not.toContain('100.64.0.7');
		const s = merge({ list: full, gone: [] }, { id: 'pc-b', ips: [{ ip: '100.64.0.7', seen: 60 }] });
		expect(ips(s.list)).toContain('100.64.0.7');
		expect(ips(s.list)).not.toContain('192.168.1.1');
	});

	it('keeps the newest tombstones, one per IP', () => {
		let gone: Gone[] = [];
		for (let i = 0; i < 20; i++) gone = addGone(gone, `10.0.0.${i}`, i);
		expect(gone).toHaveLength(MAX_GONE);
		expect(gone.some((g) => g.ip === '10.0.0.0')).toBe(false);
		expect(addGone([{ ip: '10.0.0.1', at: 9 }], '10.0.0.1', 5)).toEqual([{ ip: '10.0.0.1', at: 9 }]);
	});
});

describe('the first message with known', () => {
	it('stays readable by every PC version (4 KB), removals going first', () => {
		const entry = (i: number) => ({
			id: i.toString(16).padStart(16, '0'),
			ips: Array.from({ length: 24 }, (_, j) => (j < 8 ? { ip: `192.168.${i}.${j}`, seen: 100 } : { ip: `192.168.${i}.${j}`, seen: 0, gone: j })),
		});
		const message = authMessage('0123456789abcdef', 'ab'.repeat(32), 'My iPhone', Array.from({ length: 32 }, (_, i) => entry(i)));
		expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThanOrEqual(4096);
		const known = (message as { known?: { ips: { gone?: number }[] }[] }).known!;
		expect(known.length).toBeGreaterThan(0);
		expect(known.every((e) => e.ips.every((ip) => ip.gone === undefined))).toBe(true);
		// a small one is sent whole
		const small = authMessage('0123456789abcdef', 'ab'.repeat(32), 'My iPhone', [entry(1)]);
		expect((small as { known?: unknown[] }).known).toEqual([entry(1)]);
	});
});

describe('shared knowledge: the same rules as the crate', () => {
	const state = (list: KnownAddress[], gone: Gone[] = [], reachAt?: number) => ({ list, gone, reachAt });
	type S = ReturnType<typeof state>;
	const apply = (s: S, entry: KnownEntry): S => {
		const r = mergeKnown(s.list, s.gone, s.reachAt, entry, PORT, NOW);
		return { list: r.list, gone: r.gone, reachAt: r.reachAt };
	};

	it('an order listing a removed address doesn’t bring it back, whatever the order', () => {
		// X's order (from before) lists I; Y's user removed I later
		const tx = tellKnown('pc-b', [at('192.168.1.5', 100), at('192.168.1.9', 100)], [], 150_000);
		const ty = tellKnown('pc-b', [at('192.168.1.5', 100)], [{ ip: '192.168.1.9', at: 200 }]);
		const first = apply(apply(state([at('192.168.1.5', 100)]), tx), ty);
		const second = apply(apply(state([at('192.168.1.5', 100)]), ty), tx);
		expect(ips(first.list)).toEqual(['192.168.1.5']);
		expect(ips(second.list)).toEqual(ips(first.list));
		// (listed, it counts as seen when X saw it, not now)
		expect(apply(state([at('192.168.1.5', 100)]), tx).list.find((a) => a.address.startsWith('192.168.1.9'))!.lastSeen).toBe(100);
	});

	it('a removal at the very time of a sighting wins; a too old removal still forgets', () => {
		expect(apply(state([at('192.168.1.9', 50)]), { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 0, gone: 50 }] }).list).toEqual([]);
		const full: Gone[] = Array.from({ length: MAX_GONE }, (_, i) => ({ ip: `10.0.0.${i}`, at: 500 + i }));
		const s = apply(state([at('192.168.1.9', 40)], full), { id: 'pc-b', ips: [{ ip: '192.168.1.9', seen: 0, gone: 50 }] });
		expect(s.list).toEqual([]);
		expect(s.gone).toHaveLength(MAX_GONE);
	});

	it('an address known on another port is the same address', () => {
		const s = apply(state([at('192.168.1.5', 10), { address: '192.168.1.5:5000', lastUsed: 0, lastSeen: 5 }]), { id: 'pc-b', ips: [{ ip: '192.168.1.5', seen: 30 }] });
		expect(s.list.map((a) => [a.address, a.lastSeen])).toEqual([
			[`192.168.1.5:${PORT}`, 30],
			['192.168.1.5:5000', 30],
		]);
	});

	it('tells no address nobody saw (a user’s own, spread by the order instead)', () => {
		const told = tellKnown('pc-b', [at('192.168.1.5', 10), at('192.168.1.77', 0, { pinned: true })], [], 5);
		expect(told.ips).toEqual([{ ip: '192.168.1.5', seen: 10 }]);
		expect(told.reach?.addresses.map((a) => a.ip)).toContain('192.168.1.77');
	});

	it('an address added back by hand survives the older removal arriving later', () => {
		const tx = tellKnown('pc-b', [at('192.168.1.5', 100)], [{ ip: '192.168.1.77', at: 100 }]);
		let y = apply(state([at('192.168.1.5', 100)]), tx);
		y = { list: [...y.list, at('192.168.1.77', 0, { pinned: true })], gone: y.gone.filter((g) => g.ip !== '192.168.1.77'), reachAt: 200_000 };
		const after = mergeKnown(y.list, y.gone, y.reachAt, tx, PORT, NOW);
		expect(after.changed).toBe(false);
		expect(ips(after.list)).toEqual(['192.168.1.5', '192.168.1.77']);
	});
});

describe('expire', () => {
	const day = 86_400;
	it('forgets unpinned addresses not seen for a month before the freshest one', () => {
		let list = learn([], '192.168.1.2:47680', 100).list;
		list = learn(list, '192.168.1.3:47680', 100).list.map((a) => (a.address === '192.168.1.3:47680' ? { ...a, pinned: true } : a));
		list = [...list, { address: '192.168.1.4:47680', lastUsed: 0, lastSeen: 0 }];
		expect(expire(list, 200)).toEqual(list);
		list = learn(list, '100.64.0.1:47680', 100 + 30 * day).list;
		expect(list).toHaveLength(4);
		list = learn(list, '100.64.0.1:47680', 101 + 30 * day).list;
		expect(list.map((a) => a.address)).toEqual(['192.168.1.3:47680', '192.168.1.4:47680', '100.64.0.1:47680']);
	});
	it('a stale address told by another device comes and goes; a fresh one stays', () => {
		const list = learn([], '192.168.1.2:47680', 100 + 40 * day).list;
		const stale = mergeKnown(list, [], undefined, { id: 'pc', ips: [{ ip: '192.168.1.9', seen: 100 }] }, 47680, 100 + 40 * day);
		expect(stale.list.map((a) => a.address)).toEqual(['192.168.1.2:47680']);
		const fresh = mergeKnown(list, [], undefined, { id: 'pc', ips: [{ ip: '192.168.1.9', seen: 100 + 39 * day }] }, 47680, 100 + 40 * day);
		expect(fresh.list.map((a) => a.address)).toEqual(['192.168.1.2:47680', '192.168.1.9:47680']);
	});
});

describe('expire, edge cases', () => {
	const day = 86_400;
	const T = 100 + 40 * day;
	it('a stale told address doesn’t take the place of a typed one', () => {
		const list: KnownAddress[] = [...Array.from({ length: 7 }, (_, i) => at(`192.168.1.${i + 1}`, T)), at('192.168.1.50', 0)];
		const merged = mergeKnown(list, [], undefined, { id: 'pc', ips: [{ ip: '192.168.1.99', seen: T - 40 * day }] }, PORT, T);
		expect(merged.list).toEqual(list);
	});
	it('the address a connection runs over stays, however old', () => {
		const list = [at('192.168.1.2', 100)];
		const told = { id: 'pc', ips: [{ ip: '100.64.0.1', seen: T }] };
		expect(ips(mergeKnown(list, [], undefined, told, PORT, T, `192.168.1.2:${PORT}`).list)).toEqual(['100.64.0.1', '192.168.1.2']);
		expect(ips(mergeKnown(list, [], undefined, told, PORT, T).list)).toEqual(['100.64.0.1']);
	});
	it('an address a user typed (no time) reaches the others through the order, also when the PC was seen long after', () => {
		const typed = tellKnown('pc', put([at('192.168.1.2', T)], '192.168.1.77', null), [], T * 1000);
		const merged = mergeKnown([at('192.168.1.2', T)], [], undefined, typed, PORT, T);
		expect(merged.list.find((a) => a.address === `192.168.1.77:${PORT}`)).toMatchObject({ pinned: true, lastSeen: 0 });
	});
	it('a time from a wrong clock far ahead doesn’t stop learning', () => {
		const list = [at('192.168.1.2', T + 365 * day)];
		expect(ips(learn(list, `192.168.1.3:${PORT}`, T).list)).toEqual(['192.168.1.2', '192.168.1.3']);
	});
});
