/**
 * Keel's kv store reads and writes exactly what idb-keyval (which it replaced) did: users' devices
 * hold data written by idb-keyval. idb-keyval stays a dev dependency only for this check.
 */
import 'fake-indexeddb/auto';
import * as old from 'idb-keyval';
import { describe, expect, it } from 'vitest';
import { createStore, del, get, set, update } from '../../src/kv';

describe('kv is idb-keyval compatible', () => {
	it('reads what idb-keyval wrote, and idb-keyval reads what kv writes', async () => {
		await old.set('compat-a', { device: 'x', pairings: [1, 2] });
		expect(await get('compat-a')).toEqual({ device: 'x', pairings: [1, 2] });
		await set('compat-b', 'text');
		expect(await old.get('compat-b')).toBe('text');
		await update<number>('compat-n', (n) => (n ?? 0) + 1);
		await update<number>('compat-n', (n) => (n ?? 0) + 1);
		expect(await old.get('compat-n')).toBe(2);
		await del('compat-b');
		expect(await old.get('compat-b')).toBeUndefined();
	});

	it("a store of its own sees the same data (keel/workspace's)", async () => {
		const own = createStore();
		await old.set('compat-c', 7);
		expect(await get('compat-c', own)).toBe(7);
		await set('compat-d', [1], own);
		expect(await old.get('compat-d')).toEqual([1]);
	});

	it('an update that throws writes nothing', async () => {
		await set('compat-e', 1);
		await expect(
			update('compat-e', () => {
				throw new Error('no');
			}),
		).rejects.toThrow('no');
		expect(await get('compat-e')).toBe(1);
	});
});
