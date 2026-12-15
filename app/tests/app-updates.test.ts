/**
 * Keel updating this PC's closed apps (src/app-updates.svelte.ts): it checks only the apps it can
 * update, installs at once only for a closed app set to Automatic, and forgets an installed update.
 */
import { describe, expect, it } from 'vitest';
import { AppUpdates, isNewer } from '../src/app-updates.svelte';
import type { InstalledApp } from '../src/apps';
import { isBehind } from '../src/versions';

const app = (identifier: string, extra: Partial<InstalledApp> = {}): InstalledApp => ({
	name: identifier,
	identifier,
	state: 'closed',
	error: null,
	deviceName: null,
	deviceId: null,
	fingerprint: null,
	tcpPort: null,
	udpPort: null,
	iceUfrag: null,
	icePass: null,
	phones: [],
	pcs: [],
	dataset: null,
	profiles: null,
	served: false,
	settings: { updates: 'auto', backupPath: null, backupWrittenAt: null },
	update: { version: '2026.1130.7', problem: null },
	...extra,
});

function backend() {
	const calls: string[] = [];
	let reloads = 0;
	const invoke = async <T,>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
		calls.push(`${command} ${String(args['identifier'])}`);
		if (command === 'keel_app_update_check') return { version: '2026.1201.3', display: '2026-12-01 abc1234' } as T;
		if (command === 'keel_app_update_install') return '2026.1201.3' as T;
		throw new Error(`unknown ${command}`);
	};
	return { calls, invoke, reload: async () => void reloads++, reloads: () => reloads };
}

describe('Keel updating the closed apps', () => {
	it('checks only the apps it can update', async () => {
		const b = backend();
		const updates = new AppUpdates(b.invoke, b.reload);
		await updates.check([app('a'), app('old', { update: null }), app('portable', { update: { version: '1', problem: 'portable' } })]);
		expect(b.calls).toEqual(['keel_app_update_check a']);
		expect(updates.found['a']?.version).toBe('2026.1201.3');
	});

	it('installs at once only for a closed app set to Automatic, then forgets the update', async () => {
		const b = backend();
		const updates = new AppUpdates(b.invoke, b.reload);
		const apps = [app('auto'), app('manual', { settings: { updates: 'ask', backupPath: null, backupWrittenAt: null } }), app('open', { state: 'running' })];
		await updates.check(apps);
		await updates.auto(apps);
		expect(b.calls.filter((c) => c.startsWith('keel_app_update_install'))).toEqual(['keel_app_update_install auto']);
		expect(Object.keys(updates.found).sort()).toEqual(['manual', 'open']);
		expect(updates.installing.size).toBe(0);
		expect(b.reloads()).toBe(1);
		// Manual: installed when the user says so
		await updates.install(apps[1]!);
		expect(Object.keys(updates.found)).toEqual(['open']);
	});

	it('offers only a version newer than the installed one; a failed automatic update waits for the next check', async () => {
		expect(isNewer('2026.1201.3', '2026.1130.7')).toBe(true);
		expect(isNewer('2026.1130.10', '2026.1130.9')).toBe(true);
		expect(isNewer('2026.1130.7', '2026.1130.7')).toBe(false);
		expect(isNewer('x', '2026.1130.7')).toBe(false);
		const calls: string[] = [];
		const invoke = async <T,>(command: string): Promise<T> => {
			calls.push(command);
			if (command === 'keel_app_update_check') return { version: '2026.1201.3', display: null } as T;
			throw new Error('The installer failed.');
		};
		const updates = new AppUpdates(invoke, async () => undefined);
		const a = app('a');
		await updates.check([a]);
		// (it updated itself meanwhile: nothing to offer)
		expect(updates.newerFor({ ...a, update: { version: '2026.1201.3', problem: null } })).toBeNull();
		await updates.auto([a]);
		await updates.auto([a]);
		expect(calls.filter((c) => c === 'keel_app_update_install')).toHaveLength(1);
		await updates.check([a]);
		await updates.auto([a]);
		expect(calls.filter((c) => c === 'keel_app_update_install')).toHaveLength(2);
	});

	it('starts no automatic update while Keel installs its own', async () => {
		const b = backend();
		const updates = new AppUpdates(b.invoke, b.reload);
		let keelUpdating = true;
		updates.paused = () => keelUpdating;
		await updates.check([app('a')]);
		await updates.auto([app('a')]);
		expect(b.calls.filter((c) => c.startsWith('keel_app_update_install'))).toEqual([]);
		keelUpdating = false;
		await updates.auto([app('a')]);
		expect(b.calls.filter((c) => c.startsWith('keel_app_update_install'))).toEqual(['keel_app_update_install a']);
	});
});

describe('checkLatest', () => {
	it('keeps each app’s latest release as the apps show their version; a failing check keeps what was known', async () => {
		let fail = false;
		const updates = new AppUpdates(async <T,>(command: string, args?: Record<string, unknown>) => {
			if (fail) throw new Error('offline');
			if (command === 'keel_app_latest') return { version: '2026.1215.3', display: `2026-12-15 ${args?.identifier === 'a' ? 'aaaaaaa' : 'bbbbbbb'}` } as T;
			throw new Error(command);
		}, async () => undefined);
		await updates.checkLatest(['a', 'b']);
		expect(updates.latest).toEqual({ a: '2026-12-15 aaaaaaa', b: '2026-12-15 bbbbbbb' });
		// (asked again only if not asked since)
		fail = true;
		expect(await updates.checkLatest(['a'], Date.now() - 60_000)).toBe(true);
		expect(await updates.checkLatest(['a'])).toBe(false);
		expect(updates.latest.a).toBe('2026-12-15 aaaaaaa');
	});
});

describe('isBehind', () => {
	it('a copy is behind a release of another commit from its day or later; unreadable versions never are', () => {
		expect(isBehind('2026-12-13 aaaaaaa', '2026-12-15 bbbbbbb')).toBe(true);
		expect(isBehind('2026-12-15 aaaaaaa', '2026-12-15 bbbbbbb')).toBe(true);
		expect(isBehind('2026-12-15 bbbbbbb', '2026-12-15 bbbbbbb')).toBe(false);
		expect(isBehind('2026-12-15 bbbbbbb e2e', '2026-12-15 bbbbbbbcc')).toBe(false);
		// (a phone already on a newer page than the release being built)
		expect(isBehind('2026-12-16 ccccccc', '2026-12-15 bbbbbbb')).toBe(false);
		expect(isBehind('unknown', '2026-12-15 bbbbbbb')).toBe(false);
		expect(isBehind('2026-12-13 aaaaaaa', 'v2')).toBe(false);
	});
});
