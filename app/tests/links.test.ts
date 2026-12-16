/**
 * Keel linked to the apps running on this PC (src/links.svelte.ts): it links to each running app,
 * passes its Connect switch on (also to an app opened while connected), sends settings, keeps
 * what each app tells, and drops the link of an app that closed.
 */
import { describe, expect, it } from 'vitest';
import type { InstalledApp } from '../src/apps';
import { Links } from '../src/links.svelte';
import { settle } from './helpers';

const app = (identifier: string, state: InstalledApp['state']) => ({ identifier, name: identifier, state }) as InstalledApp;

function backend() {
	const sent: { identifier: string; message: Record<string, unknown> }[] = [];
	const calls: string[] = [];
	let handler: ((e: { payload: unknown }) => void) | null = null;
	let next = 1;
	const opened = new Map<string, number>();
	return {
		sent,
		calls,
		opened,
		/** The app tells Keel something */
		tell: (identifier: string, message: Record<string, unknown>) => handler?.({ payload: { identifier, link: opened.get(identifier), event: 'message', text: JSON.stringify(message) } }),
		closed: (identifier: string) => handler?.({ payload: { identifier, link: opened.get(identifier), event: 'closed' } }),
		backend: {
			invoke: async <T,>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
				calls.push(`${command} ${args['identifier'] as string}`);
				if (command === 'keel_link_open') {
					if (args['identifier'] === 'old.app') throw 'Can’t read keel-local.json';
					const n = next++;
					opened.set(args['identifier'] as string, n);
					return n as T;
				}
				if (command === 'keel_link_send') sent.push({ identifier: args['identifier'] as string, message: JSON.parse(args['text'] as string) as Record<string, unknown> });
				return undefined as T;
			},
			listen: async <T,>(_event: string, h: (e: { payload: T }) => void) => {
				handler = h as (e: { payload: unknown }) => void;
				return () => (handler = null);
			},
		},
	};
}

describe('Keel linked to the running apps', () => {
	it('links to running apps, turns their sync on once they told their state, and off only where Keel turned it on', async () => {
		const b = backend();
		const links = new Links(b.backend);
		await links.start();
		await links.sync([app('a.app', 'running'), app('b.app', 'closed'), app('old.app', 'running')]);
		expect(Object.keys(links.linked)).toEqual(['a.app']);
		await links.setConnect(true);
		// (a.app hasn't told its state yet: it may not listen yet)
		expect(b.sent).toEqual([]);
		b.tell('a.app', { t: 'status', v: 1, enabled: false, updates: 'ask', backupPath: '/b.json' });
		await settle();
		expect(b.sent).toEqual([{ identifier: 'a.app', message: { t: 'connect', on: true } }]);
		expect(links.linked['a.app']).toEqual({ enabled: false, updates: 'ask', backupPath: '/b.json', backupNow: false });
		// (an app the user switched on already: left as it is, also when Connect goes off)
		await links.sync([app('a.app', 'running'), app('b.app', 'running')]);
		b.tell('b.app', { t: 'status', v: 1, enabled: true, updates: 'auto', backupPath: null });
		await settle();
		expect(b.sent).toHaveLength(1);
		await links.setSettings('a.app', { backupPath: null });
		expect(b.sent.at(-1)).toEqual({ identifier: 'a.app', message: { t: 'settings', backupPath: null } });
		await expect(links.setSettings('a.app', { backupPath: 'backup.json' })).rejects.toThrow(/whole path/);
		await links.setConnect(false);
		expect(b.sent.at(-1)).toEqual({ identifier: 'a.app', message: { t: 'connect', on: false } });
		expect(b.sent.filter((s) => s.identifier === 'b.app')).toEqual([]);
	});

	it('asks a running app to write its backup files and waits for its answer; an older version can’t', async () => {
		const b = backend();
		const links = new Links(b.backend);
		await links.start();
		await links.sync([app('a.app', 'running'), app('old.b', 'running')]);
		b.tell('old.b', { t: 'status', v: 1, enabled: true, updates: 'auto', backupPath: '/b.json' });
		b.tell('a.app', { t: 'status', v: 1, enabled: true, updates: 'auto', backupPath: '/a.json', backupNow: true });
		await settle();
		await expect(links.writeBackup('old.b', 'B')).rejects.toThrow(/Update B/);
		const status = { t: 'status', v: 1, enabled: true, updates: 'auto', backupPath: '/a.json', backupNow: true };
		let answered = false;
		const written = links.writeBackup('a.app', 'A').then(() => (answered = true));
		await settle();
		const n = b.sent.at(-1)!.message['n'];
		expect(b.sent.at(-1)).toEqual({ identifier: 'a.app', message: { t: 'backup', n } });
		// (a status for something else meanwhile isn't the answer)
		b.tell('a.app', status);
		await settle();
		expect(answered).toBe(false);
		b.tell('a.app', { ...status, backupDone: n });
		await written;
		const failed = links.writeBackup('a.app', 'A');
		await settle();
		b.tell('a.app', { ...status, backupDone: b.sent.at(-1)!.message['n'], backupError: 'Permission denied' });
		await expect(failed).rejects.toThrow('Permission denied');
		const gone = links.writeBackup('a.app', 'A');
		await settle();
		b.closed('a.app');
		await expect(gone).rejects.toThrow(/didn’t answer/);
	});

	it('drops the link of an app that closed (or whose link ended)', async () => {
		const b = backend();
		const links = new Links(b.backend);
		await links.start();
		await links.sync([app('a.app', 'running'), app('b.app', 'running')]);
		await links.sync([app('a.app', 'closed'), app('b.app', 'running')]);
		expect(Object.keys(links.linked)).toEqual(['b.app']);
		expect(b.calls).toContain('keel_link_close a.app');
		b.closed('b.app');
		await settle();
		expect(links.linked).toEqual({});
		expect(links.isLinked('b.app')).toBe(false);
	});
});
