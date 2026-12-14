/**
 * How the user's devices reach this PC (src/reach.ts): the list shown from this PC's addresses and
 * what the user set, and each change saved as devices apply it.
 */
import { describe, expect, it } from 'vitest';
import { move, pin, reachList, remove, restore, toReach } from '../src/reach';

describe('how your devices reach this PC', () => {
	it('shows this PC’s addresses until the user orders them; keeps, removes and restores', () => {
		const current = ['192.168.1.10', '100.64.0.9'];
		let list = reachList(current, null);
		expect(list.rows).toEqual([
			{ ip: '192.168.1.10', here: true, pinned: false },
			{ ip: '100.64.0.9', here: true, pinned: false },
		]);
		list = pin(move(list, 1, -1), 0, true);
		expect(toReach(list, 5)).toEqual({ at: 5, addresses: [{ ip: '100.64.0.9', pinned: true }, { ip: '192.168.1.10', pinned: false }], removed: [] });
		// later: the home address is another one; the kept one is listed although it isn't here now
		const later = reachList(['192.168.178.20'], toReach(list, 5));
		expect(later.rows).toEqual([
			{ ip: '100.64.0.9', here: false, pinned: true },
			{ ip: '192.168.1.10', here: false, pinned: false },
			{ ip: '192.168.178.20', here: true, pinned: false },
		]);
		// an address this PC has can't be removed; the old home address: forgotten on every device; then used again (listed only if this PC has it)
		expect(remove(later, 2)).toBe(later);
		const removed = remove(later, 1);
		expect(toReach(removed, 6)).toEqual({ at: 6, addresses: [{ ip: '100.64.0.9', pinned: true }, { ip: '192.168.178.20', pinned: false }], removed: ['192.168.1.10'] });
		// (back on that network: listed again, as devices connect over it)
		expect(reachList(['192.168.1.10'], toReach(removed, 6)).rows.map((r) => r.ip)).toEqual(['100.64.0.9', '192.168.178.20', '192.168.1.10']);
		// (a change is after the last one, whatever the clock says; a duplicate isn't listed twice)
		expect(toReach(removed, 3, toReach(removed, 6)).at).toBe(7);
		expect(reachList([], { at: 1, addresses: [{ ip: '100.64.0.9', pinned: true }, { ip: '100.64.0.9', pinned: false }], removed: [] }).rows).toHaveLength(1);
		expect(restore(removed, '192.168.1.10', ['192.168.178.20']).rows.map((r) => r.ip)).toEqual(['100.64.0.9', '192.168.178.20']);
		expect(restore(removed, '192.168.1.10', ['192.168.1.10']).rows.map((r) => r.ip)).toEqual(['100.64.0.9', '192.168.178.20', '192.168.1.10']);
		// (moving past either end changes nothing)
		expect(move(list, 0, -1)).toBe(list);
	});
});
