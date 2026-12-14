/**
 * KeelSettings (src/settings/keel-settings.svelte.ts): the app's own settings stay the mirror; on
 * desktop the first start writes keel-settings.json from them, a later start takes the file's
 * values (changed by Keel's desktop app meanwhile) into them; unknown fields are kept.
 */
import { describe, expect, it } from 'vitest';
import { KeelSettings, type KeelSettingValues } from '../../src/settings/keel-settings.svelte';

function setup(own: KeelSettingValues, fileText: string | null) {
	const state = { own, file: fileText, writes: 0 };
	const settings = new KeelSettings({
		own: { get: () => state.own, set: (v) => (state.own = v) },
		file: {
			read: async () => state.file,
			write: async (text) => {
				state.file = text;
				state.writes++;
			},
		},
	});
	return { settings, state };
}

describe('KeelSettings', () => {
	it('starts from the app’s own settings; the first desktop start writes the file from them (the upgrade)', async () => {
		const { settings, state } = setup({ updates: 'ask', backupPath: '/b.json' }, null);
		expect(settings.updates).toBe('ask');
		await settings.load();
		expect(JSON.parse(state.file!)).toEqual({ updates: 'ask', backupPath: '/b.json' });
	});

	it('a file Keel changed while the app was closed wins, and goes into the app’s own settings', async () => {
		const { settings, state } = setup({ updates: 'auto', backupPath: null }, JSON.stringify({ updates: 'ask', backupPath: '/k.json', future: 7 }));
		await settings.load();
		expect([settings.updates, settings.backupPath]).toEqual(['ask', '/k.json']);
		expect(state.own).toEqual({ updates: 'ask', backupPath: '/k.json' });
		expect(state.writes).toBe(0);
		// a change writes both, keeping the field it doesn't know
		await settings.setBackupPath(null);
		expect(JSON.parse(state.file!)).toEqual({ updates: 'ask', backupPath: null, future: 7, backupSetAt: expect.any(Number) });
		expect(state.own.backupPath).toBe(null);
	});

	it('a damaged file: the app’s own settings are used, and the file is written anew from them', async () => {
		const { settings, state } = setup({ updates: 'ask', backupPath: null }, '{');
		await settings.load();
		expect(settings.updates).toBe('ask');
		expect(JSON.parse(state.file!)).toEqual({ updates: 'ask', backupPath: null });
	});

	it('Keel changing a phone’s choice goes through the app’s Updates', async () => {
		const { settings } = setup({ updates: 'auto', backupPath: null }, null);
		const calls: boolean[] = [];
		const adapter = settings.forSync({ setAutomatic: async (auto) => void calls.push(auto) });
		expect(adapter.updates).toBe('auto');
		await adapter.setUpdates('ask');
		expect(calls).toEqual([false]);
	});

	it('a failed write is tried again until it’s written (else the next start would take the older file)', async () => {
		let fail = 2;
		let written: string | null = null;
		const settings = new KeelSettings({
			own: { get: () => ({ updates: 'auto', backupPath: null }), set: () => {} },
			file: {
				read: async () => JSON.stringify({ updates: 'auto', backupPath: null }),
				write: async (text) => {
					if (fail-- > 0) throw new Error('disk full');
					written = text;
				},
			},
			retryMs: [1, 1],
		});
		await settings.load();
		await settings.setUpdates('ask');
		expect(settings.problem).toContain('disk full');
		await expect.poll(() => written).not.toBe(null);
		expect(JSON.parse(written!)).toMatchObject({ updates: 'ask' });
		expect(settings.problem).toBe(null);
	});

	it('in a browser (no file): only the app’s own settings', async () => {
		const own = { updates: 'auto' as const, backupPath: null };
		let stored = own as KeelSettingValues;
		const settings = new KeelSettings({ own: { get: () => stored, set: (v) => (stored = v) }, file: null });
		await settings.load();
		await settings.setUpdates('ask');
		expect(stored.updates).toBe('ask');
	});

	it('a change keeps what Keel wrote while the app ran (e.g. “Let Keel sync”, how devices reach this PC)', async () => {
		const { settings, state } = setup({ updates: 'auto', backupPath: null }, JSON.stringify({ updates: 'auto', backupPath: null, backupSetAt: 5 }));
		await settings.load();
		// Keel writes its own fields meanwhile
		state.file = JSON.stringify({ ...(JSON.parse(state.file!) as object), keelSyncs: true, reach: { at: 9, addresses: [], removed: [] } });
		await settings.setUpdates('ask');
		expect(JSON.parse(state.file)).toEqual({ updates: 'ask', backupPath: null, backupSetAt: 5, keelSyncs: true, reach: { at: 9, addresses: [], removed: [] } });
	});
});
