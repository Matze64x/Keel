import { describe, expect, it } from 'vitest';
import { addressesOf, addressKind, answerFor, applyReach, dialOrder, learnAddress, MAX_ADDRESSES, orderAddresses, priorityOf, putAddress, readReach, type KnownAddress } from 'keel/sync';

describe('a PC’s addresses on the phone (the same rules as the crate’s net.rs)', () => {
	it('knows home network and Tailscale addresses only', () => {
		for (const ip of ['192.168.1.2', '10.0.0.1', '172.16.5.4', '169.254.1.1']) expect(addressKind(ip), ip).toBe('home');
		for (const ip of ['100.64.0.1', '100.100.100.100', '100.127.255.255']) expect(addressKind(ip), ip).toBe('tailscale');
		for (const ip of ['8.8.8.8', '172.32.0.1', '100.63.255.255', '100.128.0.1', '127.0.0.1', '1.2.3', 'fd00::1']) expect(addressKind(ip), ip).toBeNull();
	});

	it('learns up to eight, then replaces the least recently used unpinned one', () => {
		let list: KnownAddress[] = [];
		expect(learnAddress(list, '8.8.8.8:1', 1).learned).toBe('ignored');
		expect(learnAddress(list, '192.168.1.2:0', 1).learned).toBe('ignored');
		for (let i = 0; i < MAX_ADDRESSES; i++) {
			const r = learnAddress(list, `192.168.1.${i}:47680`, 10 + i);
			expect(r.learned).toBe('added');
			list = r.list;
		}
		expect(learnAddress(list, '192.168.1.3:47680', 30).learned).toBe('known');
		list = learnAddress(list, '192.168.1.0:47680', 40, true).list;
		const replaced = learnAddress(list, '100.64.0.1:47680', 50);
		expect(replaced.learned).toBe('replaced');
		expect(replaced.list.map((a) => a.address)).not.toContain('192.168.1.1:47680');
		const pinned = replaced.list.map((a) => ({ ...a, pinned: true }));
		expect(learnAddress(pinned, '100.64.0.2:47680', 60).learned).toBe('full');
	});

	it('tries them by priority, the most recently used first within one', () => {
		const list: KnownAddress[] = [
			{ address: '100.64.0.1:47680', lastUsed: 0, lastSeen: 1 },
			{ address: '192.168.1.2:47680', lastUsed: 0, lastSeen: 1 },
			{ address: '192.168.1.3:47680', lastUsed: 5, lastSeen: 5 },
			{ address: '8.8.8.8:47680', lastUsed: 9, lastSeen: 9 },
		];
		expect(dialOrder(list).map((a) => [a.address, a.priority])).toEqual([
			['192.168.1.3:47680', 10],
			['192.168.1.2:47680', 10],
			['100.64.0.1:47680', 20],
		]);
		expect(dialOrder([{ ...list[0]!, priority: 5 }, list[1]!])[0]!.address).toBe('100.64.0.1:47680');
	});

	it('a pairing stored before has its one address', () => {
		expect(addressesOf({ ip: '192.168.1.20', port: 47680 })).toEqual([{ address: '192.168.1.20:47680', lastUsed: 0, lastSeen: 0 }]);
	});

	it('offers every address, best first, the first as always', () => {
		const pc = { ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: 'ab'.repeat(32) };
		const offer = 'v=0\r\na=mid:0\r\n';
		const one = answerFor(pc, offer);
		expect(answerFor(pc, offer, [{ ip: '192.168.1.20', port: 47680 }])).toBe(one);
		const both = answerFor(pc, offer, [
			{ ip: '192.168.1.20', port: 47680 },
			{ ip: '100.64.0.7', port: 47680 },
		]);
		expect(both.match(/^a=candidate:.*$/gm)).toEqual(['a=candidate:1 1 udp 2130706431 192.168.1.20 47680 typ host', 'a=candidate:2 1 udp 2130706175 100.64.0.7 47680 typ host']);
	});
});

describe('the user’s addresses (as the crate’s Addresses::put and order)', () => {
	const used: KnownAddress = { address: '192.168.1.10:47680', lastUsed: 5, lastSeen: 5 };
	it('adds and changes an address by its IP, on the port it knows', () => {
		expect(() => putAddress([], '192.168.1.20', null)).toThrow('let it connect once first');
		const added = putAddress([used], '100.101.1.2', null);
		expect(added[1]).toEqual({ address: '100.101.1.2:47680', pinned: true, lastUsed: 0, lastSeen: 0 });
		expect(() => putAddress([used], '8.8.8.8', null)).toThrow('own networks');
		expect(() => putAddress([used], 'laptop', null)).toThrow('isn’t an IP address');
		// (a phone's number keyboard may have only `,` for `.`)
		expect(putAddress([used], ' 100,101,1,2 ', null)[1]?.address).toBe('100.101.1.2:47680');
		expect(() => putAddress(added, '100.101.1.2', null)).toThrow('in the list already');
		const changed = putAddress([{ ...used, priority: 30, pinned: true }], '192.168.1.11', used.address);
		expect(changed).toEqual([{ address: '192.168.1.11:47680', priority: 30, pinned: true, lastUsed: 0, lastSeen: 0 }]);
	});
	it('orders them: tried one after the other', () => {
		const list = orderAddresses(putAddress([used], '100.101.1.2', null), ['100.101.1.2:47680', used.address]);
		expect(dialOrder(list).map((a) => a.address)).toEqual(['100.101.1.2:47680', used.address]);
		// (once ordered, new ones go last)
		expect(learnAddress(list, '192.168.1.12:47680', 9).list.at(-1)?.priority).toBe(30);
		expect(putAddress(list, '10.0.0.9', null).at(-1)?.priority).toBe(30);
	});
});

describe('spelling', () => {
	it('takes an address in one spelling only (as the PCs write it)', () => {
		expect(learnAddress([], '192.168.01.2:47680', 1).learned).toBe('ignored');
		expect(learnAddress([], '192.168.1.2:04768', 1).learned).toBe('ignored');
		expect(learnAddress([], '192.168.1.2:4768', 1).learned).toBe('added');
	});
});

describe('how a PC wants to be reached (set in Keel)', () => {
	it('lists its addresses first in its order, pinned as it says, the others after; forgets the removed ones', () => {
		let list: KnownAddress[] = [];
		for (const [ip, used] of [['192.168.1.10', 5], ['192.168.178.20', 9], ['100.64.0.9', 0]] as const) list = learnAddress(list, `${ip}:47680`, 1, used > 0).list;
		const reach = readReach({
			at: 1000,
			addresses: [{ ip: '100.64.0.9', pinned: true }, { ip: '192.168.1.10' }, { ip: '100.70.1.2', pinned: true }, { ip: '8.8.8.8', pinned: true }],
			removed: ['192.168.178.20'],
		})!;
		const next = applyReach(list, reach, 47680, 50);
		expect(next.map((a) => [a.address, priorityOf(a), a.pinned === true])).toEqual([
			['192.168.1.10:47680', 20, false],
			['100.64.0.9:47680', 10, true],
			['100.70.1.2:47680', 30, true],
		]);
		// one the PC told later, not listed: tried after the listed ones
		const later = applyReach(learnAddress(next, '192.168.1.11:47680', 70).list, reach, 47680, 80);
		expect(priorityOf(later.find((a) => a.address === '192.168.1.11:47680')!)).toBe(50);
		// the address it's connected over is never forgotten, removed or not
		expect(applyReach(learnAddress([], '192.168.178.20:47680', 1, true).list, reach, 47680, 2, '192.168.178.20:47680').some((a) => a.address === '192.168.178.20:47680')).toBe(true);
		expect(readReach(null)).toBeNull();
		expect(readReach({ addresses: [] })).toBeNull();
	});
});
