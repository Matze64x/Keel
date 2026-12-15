/**
 * Keel syncing for the apps that let it (src/nets.svelte.ts): it starts the networking of each such
 * app while connected, feeds the networking's events to its stand-in while the app is closed,
 * lets the stand-in go when the app takes over, takes the connections back when it closes, and
 * switches an app on its window's request.
 */
import { describe, expect, it } from 'vitest';
import type { InstalledApp } from '../src/apps';
import { NetHub } from '../src/nets.svelte';
import type { StandIns } from '../src/stand-ins.svelte';
import { settle } from './helpers';

const app = (identifier: string, keelSyncs: boolean) => ({ identifier, name: identifier, state: 'closed', settings: { updates: 'auto', backupPath: null, backupWrittenAt: null, keelSyncs } }) as unknown as InstalledApp;

function setup() {
	const calls: string[] = [];
	const standIn: string[] = [];
	const handlers = new Map<string, (e: { payload: unknown }) => void>();
	let attached = false;
	const backend = {
		invoke: async <T,>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
			calls.push(`${command} ${args['identifier'] as string}${args['command'] ? ` ${args['command'] as string}` : ''}${args['text'] ? ` ${args['text'] as string}` : ''}`);
			if (command === 'keel_net_start') return { deviceId: '00000000000000aa', name: 'Desk' } as T;
			if (command === 'keel_nets') return { 'a.app': attached } as T;
			if (command === 'keel_net_call' && args['command'] === 'sync_pairing_start') return { svg: '<svg></svg>', payload: 'x', seconds: 300 } as T;
			return undefined as T;
		},
		listen: async <T,>(event: string, h: (e: { payload: T }) => void) => {
			handlers.set(event, h as (e: { payload: unknown }) => void);
			return () => handlers.delete(event);
		},
	};
	const standIns = {
		prepare: (id: string) => void standIn.push(`prepare ${id}`),
		start: async (a: { identifier: string; transport?: unknown }) => void standIn.push(`start ${a.identifier}${a.transport ? ' (through Keel)' : ''}`),
		stop: async (id: string, o: { flush?: boolean } = {}) => void standIn.push(`stop ${id}${o.flush ? ' flush' : ''}`),
		connected: (id: string, conn: number, peer: string, kind: string) => void standIn.push(`connected ${id} ${conn} ${peer} ${kind}`),
		message: (id: string, conn: number, text: string, kind: string) => void standIn.push(`message ${id} ${conn} ${text} ${kind}`),
		closed: (id: string, conn: number, kind: string) => void standIn.push(`closed ${id} ${conn} ${kind}`),
	} as unknown as StandIns;
	const emit = (event: string, payload: unknown) => handlers.get(event)?.({ payload });
	return { calls, standIn, emit, backend, standIns, setAttached: (a: boolean) => (attached = a) };
}

describe('Keel syncing for the apps', () => {
	it('starts for the apps that let it while connected, and its stand-in syncs on the networking’s events', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', true), app('b.app', false)], false);
		expect(t.calls).toEqual([]);
		await nets.sync([app('a.app', true), app('b.app', false)], true);
		expect(t.calls).toEqual(['keel_net_start a.app', 'keel_nets undefined']);
		expect(nets.nets).toEqual({ 'a.app': { attached: false } });
		expect(t.standIn).toEqual(['prepare a.app', 'start a.app (through Keel)']);
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-connected', payload: { conn: 7, peerId: 'p1', peerName: 'iPhone', kind: 'phone' } });
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-message', payload: { conn: 7, text: '{"type":"hello"}' } });
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-closed', payload: 7 });
		expect(t.standIn.slice(2)).toEqual(['connected a.app 7 p1 phone', 'message a.app 7 {"type":"hello"} phone', 'closed a.app 7 phone']);
		// Connect off: stopped (a due backup written)
		await nets.sync([app('a.app', true)], false);
		expect(t.standIn.at(-1)).toBe('stop a.app flush');
		expect(t.calls.at(-1)).toBe('keel_net_stop a.app');
		expect(nets.nets).toEqual({});
	});

	it('Keel shows the app’s pairing code for a phone; a phone that scanned it pairs, and the code goes', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', true)], true);
		let paired = '';
		nets.onpaired = (id) => (paired = id);
		await nets.startPairing('a.app');
		expect(t.calls.at(-1)).toBe('keel_net_call a.app sync_pairing_start');
		expect(nets.pairing['a.app']?.svg).toBe('<svg></svg>');
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-paired', payload: { phoneId: 'p1', phoneName: 'iPhone' } });
		expect(nets.pairing).toEqual({});
		expect(paired).toBe('a.app');
		await nets.startPairing('a.app');
		await nets.stopPairing('a.app');
		expect(t.calls.at(-1)).toBe('keel_net_call a.app sync_pairing_stop');
		expect(nets.pairing).toEqual({});
	});

	it('after Keel updated the closed app: a new stand-in, and the connections closed (they connect to it again); nothing while the app runs', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', true)], true);
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-connected', payload: { conn: 7, peerId: 'p1', peerName: 'Laptop', kind: 'pc' } });
		t.standIn.length = 0;
		t.calls.length = 0;
		await nets.restart('a.app');
		expect(t.standIn).toEqual(['stop a.app flush', 'prepare a.app', 'start a.app (through Keel)']);
		expect(t.calls).toEqual(['keel_net_call a.app sync_close']);
		// the app runs: its window syncs, nothing is restarted
		t.emit('keel-net-attached', 'a.app');
		await settle();
		t.standIn.length = 0;
		t.calls.length = 0;
		await nets.restart('a.app');
		expect(t.standIn).toEqual([]);
		expect(t.calls).toEqual([]);
	});

	it('hands a closed app’s phones to Keel’s phone sessions (their settings), not the answers to Keel to the stand-in', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		const phones: string[] = [];
		const sent: string[] = [];
		nets.phones = {
			external: (e, send) => {
				phones.push(`${e.event} ${e.identifier} ${e.conn}${e.phoneId ? ` ${e.phoneId}` : ''}`);
				if (e.event === 'connected') void send(e.conn, '{"type":"keel"}').then(() => sent.push('sent'));
			},
			dropApp: (identifier) => void phones.push(`drop ${identifier}`),
		};
		await nets.start();
		await nets.sync([app('a.app', true)], true);
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-connected', payload: { conn: 7, peerId: 'p1', peerName: 'iPhone', kind: 'phone' } });
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-message', payload: { conn: 7, text: '{"type":"keel-done","pairings":[]}' } });
		t.emit('keel-net', { identifier: 'a.app', name: 'sync-connected', payload: { conn: 8, peerId: 'pc2', peerName: 'Laptop', kind: 'pc' } });
		await settle();
		expect(phones).toEqual(['connected a.app 7 p1', 'message a.app 7']);
		expect(t.calls).toContain('keel_net_call a.app sync_send');
		expect(t.standIn.filter((l) => l.startsWith('message'))).toEqual([]);
		t.emit('keel-net-attached', 'a.app');
		await settle();
		expect(phones.at(-1)).toBe('drop a.app');
	});

	it('goes on for an app whose settings couldn’t be read this time (e.g. being rewritten on Windows)', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', true)], true);
		await nets.sync([{ ...app('a.app', true), settings: null } as InstalledApp], true);
		expect(nets.nets).toEqual({ 'a.app': { attached: false } });
		expect(t.calls).not.toContain('keel_net_stop a.app');
		await nets.sync([app('a.app', false)], true);
		expect(t.calls.at(-1)).toBe('keel_net_stop a.app');
	});

	it('lets the stand-in go when the app takes over, and takes the connections back when it closes', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', true)], true);
		t.emit('keel-net-attached', 'a.app');
		await settle();
		expect(nets.nets['a.app']).toEqual({ attached: true });
		expect(t.standIn.at(-1)).toBe('stop a.app');
		t.emit('keel-net-detached', { identifier: 'a.app', connections: [{ conn: 9, peerId: 'pc2', peerName: 'Laptop', kind: 'pc' }] });
		await settle();
		expect(nets.nets['a.app']).toEqual({ attached: false });
		expect(t.standIn.slice(-3)).toEqual(['prepare a.app', 'start a.app (through Keel)', 'connected a.app 9 pc2 pc']);
	});

	it('switches an app on its window’s request', async () => {
		const t = setup();
		const nets = new NetHub(t.standIns, t.backend);
		await nets.start();
		await nets.sync([app('a.app', false)], true);
		t.emit('keel-link', { identifier: 'a.app', event: 'message', text: JSON.stringify({ t: 'keel-syncs', on: true }) });
		await settle();
		expect(t.calls).toContain('keel_set_keel_syncs a.app');
		expect(t.calls).toContain('keel_net_start a.app');
		expect(t.calls.at(-1)).toBe('keel_link_send a.app {"t":"mode","keel":true}');
	});
});
