/**
 * What keel/log stores on users' devices (golden): each app's key and the entries' exact shape. A
 * change here needs a migration of the stored log (CLAUDE.md: stored data needs an upgrade path).
 */
import 'fake-indexeddb/auto';
import { get, set } from 'idb-keyval';
import { Log } from 'keel/log';
import { expect, it, vi } from 'vitest';

/** The keys the apps store their log under */
const KEYS = { Discipline: 'discipline-log-v1', CashGuard: 'cashguard-log-v1', Cogito: 'cogito-log-v1', Clavile: 'clavile-log-v1', Cartula: 'cartula-log-v1' };

const STORED = {
	entries: [
		{ time: 1764594192345, level: 'info', area: 'sync', message: 'Connecting to Desk (192.168.1.20:47680)' },
		{ time: 1764594207350, level: 'warn', area: 'sync', message: 'Can’t connect to Desk (192.168.1.20:47680) after 15005 ms: The PC can’t be reached.' },
		{ time: 1764594210000, level: 'error', area: 'updates', message: 'Check failed: offline' },
	],
};

it.each(Object.entries(KEYS))('%s: loads the stored log and writes it back in the same shape, with a new entry', async (_app, key) => {
	await set(key, structuredClone(STORED));
	const log = new Log();
	await log.start({ storageKey: key, appName: 'App' });
	expect(log.entries).toEqual(STORED.entries);
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(1764594300000);
	log.info('sync', 'Sync turned on (1 PC paired)');
	vi.useRealTimers();
	await log.flush();
	expect(await get(key)).toStrictEqual({ entries: [...STORED.entries, { time: 1764594300000, level: 'info', area: 'sync', message: 'Sync turned on (1 PC paired)' }] });
});
