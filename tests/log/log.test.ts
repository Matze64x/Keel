/**
 * keel/log: the newest entries are kept, saved (debounced) and loaded again, and the text dump's
 * format. IndexedDB from fake-indexeddb (one database for the file: idb-keyval keeps its connection,
 * so each test uses a key of its own).
 */
import 'fake-indexeddb/auto';
import { get, set } from 'idb-keyval';
import { formatEntry, formatTime, Log, LOG_LIMIT, readStored } from 'keel/log';
import { afterEach, describe, expect, it, vi } from 'vitest';

let keys = 0;
const newKey = () => `test-log-${keys++}`;

afterEach(() => {
	vi.useRealTimers();
});

describe('the ring', () => {
	it(`keeps the newest ${LOG_LIMIT} entries, before and after start`, async () => {
		const log = new Log();
		for (let i = 0; i < LOG_LIMIT + 20; i++) log.info('sync', `line ${i}`);
		expect(log.entries).toHaveLength(LOG_LIMIT);
		expect(log.entries[0]!.message).toBe('line 20');
		expect(log.entries.at(-1)!.message).toBe(`line ${LOG_LIMIT + 19}`);
		await log.start({ storageKey: newKey(), appName: 'Test' });
		log.warn('sync', 'one more');
		expect(log.entries).toHaveLength(LOG_LIMIT);
		expect(log.entries[0]!.message).toBe('line 21');
	});

	it('cuts long messages and areas, and never throws on odd input', () => {
		const log = new Log();
		log.info('a'.repeat(100), 'x'.repeat(5000));
		log.error(undefined as never, { toString: () => 'object' } as never);
		expect(log.entries[0]!.area).toHaveLength(32);
		expect(log.entries[0]!.message).toHaveLength(1000);
		expect(log.entries[1]).toMatchObject({ level: 'error', area: 'undefined', message: 'object' });
	});
});

describe('persistence', () => {
	it('entries from before start are kept after the loaded ones and saved; saved again shortly after a new one', async () => {
		const key = newKey();
		await set(key, { entries: [{ time: 1, level: 'info', area: 'sync', message: 'from last time' }] });
		const log = new Log();
		log.info('updates', 'before start');
		await log.start({ storageKey: key, appName: 'Test' });
		expect(log.entries.map((e) => e.message)).toEqual(['from last time', 'before start']);
		await vi.waitFor(async () => expect(((await get(key)) as { entries: unknown[] }).entries).toHaveLength(2), { timeout: 4000 });

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		log.info('sync', 'later');
		await vi.advanceTimersByTimeAsync(1900);
		expect(((await get(key)) as { entries: unknown[] }).entries).toHaveLength(2);
		log.info('sync', 'and another');
		await vi.advanceTimersByTimeAsync(200);
		vi.useRealTimers();
		await log.flush();
		expect(readStored(await get(key)).map((e) => e.message)).toEqual(['from last time', 'before start', 'later', 'and another']);
	});

	it('a new instance loads what the last one saved; clear forgets it', async () => {
		const key = newKey();
		const first = new Log();
		await first.start({ storageKey: key, appName: 'Test' });
		first.info('sync', 'kept');
		await first.flush();
		const second = new Log();
		await second.start({ storageKey: key, appName: 'Test' });
		expect(second.entries.map((e) => e.message)).toEqual(['kept']);
		await second.clear();
		expect(second.entries).toEqual([]);
		expect(await get(key)).toEqual({ entries: [] });
	});

	it('saving before the stored entries are loaded keeps them; clearing then drops them', async () => {
		const key = newKey();
		const old = { time: 1, level: 'info', area: 'sync', message: 'from last time' };
		await set(key, { entries: [old] });
		const log = new Log();
		const started = log.start({ storageKey: key, appName: 'Test' });
		log.info('sync', 'right away');
		await log.flush();
		expect(readStored(await get(key)).map((e) => e.message)).toEqual(['from last time', 'right away']);
		await started;

		const again = new Log();
		const startedAgain = again.start({ storageKey: key, appName: 'Test' });
		await again.clear();
		await startedAgain;
		expect(again.entries).toEqual([]);
		expect(await get(key)).toEqual({ entries: [] });
	});

	it('flushWithin gives up waiting for a storage that never answers', async () => {
		const hang = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => ({}) as IDBRequest);
		try {
			const log = new Log();
			void log.start({ storageKey: newKey(), appName: 'Test' });
			log.info('sync', 'unsaved');
			let flushed = false;
			void log.flush().then(() => (flushed = true));
			const before = Date.now();
			await log.flushWithin(300);
			expect(Date.now() - before).toBeGreaterThanOrEqual(250);
			expect(flushed).toBe(false);
		} finally {
			hang.mockRestore();
		}
	});

	it('unreadable stored entries are dropped, an unreadable value is an empty log', async () => {
		expect(readStored(null)).toEqual([]);
		expect(readStored('text')).toEqual([]);
		expect(readStored({ entries: 'no' })).toEqual([]);
		const good = { time: 5, level: 'warn', area: 'sync', message: 'ok' };
		expect(readStored({ entries: [good, { ...good, level: 'debug' }, { ...good, time: '5' }, null, { ...good, extra: 1 }] })).toEqual([good, good]);
	});

	it('a failing storage only means nothing is kept', async () => {
		const log = new Log();
		const fail = () => {
			throw new Error('no storage');
		};
		const broken = [vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(fail), vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(fail)];
		try {
			log.info('sync', 'before start');
			await log.start({ storageKey: newKey(), appName: 'Test' });
			log.info('sync', 'still logged');
			await log.flush();
			expect(log.entries.map((e) => e.message)).toEqual(['before start', 'still logged']);
			expect(broken[1]).toHaveBeenCalled();
		} finally {
			for (const spy of broken) spy.mockRestore();
		}
	});
});

describe('text', () => {
	const at = new Date(2026, 11, 1, 14, 3, 12, 345).getTime();

	it('formats local time to the millisecond, the level padded', () => {
		expect(formatTime(at)).toBe('2026-12-01 14:03:12.345');
		expect(formatEntry({ time: at, level: 'info', area: 'sync', message: 'Connected to Desk' })).toBe('2026-12-01 14:03:12.345 info  sync  Connected to Desk');
		expect(formatEntry({ time: at + 7, level: 'error', area: 'updates', message: 'Check failed' })).toBe('2026-12-01 14:03:12.352 error updates  Check failed');
	});

	it('has a header (app, version, where it runs, time zone), then one line per entry', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(at);
		const log = new Log();
		log.info('sync', 'Sync turned on');
		log.warn('sync', 'Can’t connect');
		await log.start({ storageKey: newKey(), appName: 'Discipline', version: '2026-12-01 abc1234' });
		const lines = (await log.text()).split('\n');
		expect(lines.slice(0, 2)).toEqual(['Discipline log, copied 2026-12-01 14:03:12.345', 'Version: 2026-12-01 abc1234']);
		expect(lines).toContain('Running as: unknown');
		expect(lines.find((l) => l.startsWith('Time zone: '))).toMatch(/^Time zone: .+ \(UTC[+-]\d\d:\d\d\)$/);
		expect(lines).toContain(`Entries: 2 (the newest ${LOG_LIMIT} are kept)`);
		expect(lines.slice(-4)).toEqual(['', '2026-12-01 14:03:12.345 info  sync  Sync turned on', '2026-12-01 14:03:12.345 warn  sync  Can’t connect', '']);
	});
});
