/** The board's layout (src/model.ts `buildGrid`): its columns' order */
import { describe, expect, it } from 'vitest';
import type { InstalledApp } from '../src/apps';
import { buildGrid } from '../src/model';
import { EMPTY } from '../src/store.svelte';

const known = [
	{ name: 'Discipline', identifier: 'matze64x.discipline' },
	{ name: 'CashGuard', identifier: 'matze64x.cashguard' },
	{ name: 'Cogito', identifier: 'matze64x.cogito' },
	{ name: 'Clavile', identifier: 'matze64x.clavile' },
	{ name: 'Cartula', identifier: 'matze64x.cartula' },
];
const installed = (name: string, identifier: string) =>
	({ name, identifier, state: 'closed', error: null, deviceName: 'desk', deviceId: 'desk', fingerprint: 'fp', tcpPort: 1, udpPort: 1, iceUfrag: 'u', icePass: 'p', phones: [], pcs: [], dataset: null, profiles: null, served: false, settings: null }) as unknown as InstalledApp;

describe('the board’s columns', () => {
	it('lists the apps by name, those in use first, then the unused ones', () => {
		const grid = buildGrid({ known, thisPc: { id: 'desk', name: 'desk' }, apps: [installed('Cogito', 'matze64x.cogito'), installed('Discipline', 'matze64x.discipline')], peers: {}, sessions: [], store: EMPTY, connected: true, latestOf: () => null });
		expect(grid.columns.map((c) => c.name)).toEqual(['Cogito', 'Discipline', 'Cartula', 'CashGuard', 'Clavile']);
	});
});
