/**
 * Keel ↔ Keel (src/net.svelte.ts) with two Keels on two fake PCs: their desktop sides (the keel
 * crate's sync commands and events, and Keel's own commands) are in memory, the connection between
 * them passes the messages through.
 */
import { describe, expect, it } from 'vitest';
import { NoAnswerError, othersOf, pairApp, unpairApp } from '../src/net.svelte';
import { laptopOnDesk, Pc, settle, twoPcs } from './helpers';

describe('Keel ↔ Keel', () => {
	it('connected Keels tell each other their apps', async () => {
		const { desk, laptop } = await twoPcs();
		expect(desk.net.peers['laptop']).toMatchObject({ name: 'laptop', ip: '192.168.1.20', apps: [{ identifier: 'matze64x.discipline', deviceId: 'dev-laptop', fingerprint: 'fp-laptop' }] });
		expect(laptop.net.peers['desk']?.apps[0]?.deviceId).toBe('dev-desk');
		expect(laptopOnDesk(desk)).toMatchObject({ here: false, there: false });
	});

	it('each app’s profiles go along (an older Keel’s inventory has none: not known)', async () => {
		const { desk, laptop } = await twoPcs();
		expect(desk.net.peers['laptop']?.apps[0]?.profiles).toBeNull();
		const profiles = [
			{ id: 'ds1', name: 'Mine', renamedAt: 0 },
			{ id: 'ds2', name: 'Ours', renamedAt: 3 },
		];
		laptop.discipline = { ...laptop.discipline, profiles };
		laptop.net.sendInventory();
		await settle();
		expect(desk.net.peers['laptop']?.apps[0]?.profiles).toEqual(profiles);
	});

	it('an update a Keel found for its PC’s app goes along (an older Keel’s: none)', async () => {
		const { desk, laptop } = await twoPcs();
		expect(desk.net.peers['laptop']?.apps[0]?.newVersion).toBeNull();
		laptop.net.newVersionOf = () => '2026-12-15 bbbbbbb';
		laptop.net.sendInventory();
		await settle();
		expect(desk.net.peers['laptop']?.apps[0]?.newVersion).toBe('2026-12-15 bbbbbbb');
		// (and whether its Keel changes the app's profiles now: its stand-in runs)
		expect(desk.net.peers['laptop']?.apps[0]?.changesProfiles).toBe(false);
		laptop.net.profilesChangeable = () => true;
		laptop.net.sendInventory();
		await settle();
		expect(desk.net.peers['laptop']?.apps[0]?.changesProfiles).toBe(true);
	});

	it('a profile change goes to the other PC’s Keel, which applies it there (its refusal comes back)', async () => {
		const { desk, laptop } = await twoPcs();
		const got: unknown[] = [];
		laptop.net.changeProfiles = async (identifier, change) => void got.push([identifier, change]);
		await desk.net.request('laptop', { t: 'profiles', identifier: 'matze64x.discipline', change: { op: 'rename', id: 'ds1', name: 'Home' } });
		expect(got).toEqual([['matze64x.discipline', { op: 'rename', id: 'ds1', name: 'Home' }]]);
		laptop.net.changeProfiles = () => Promise.reject(new Error('Keel doesn’t sync for this app on that PC.'));
		await expect(desk.net.request('laptop', { t: 'profiles', identifier: 'matze64x.discipline', change: { op: 'delete', id: 'ds1' } })).rejects.toThrow('doesn’t sync');
		// (not a valid change: refused)
		await expect(desk.net.request('laptop', { t: 'profiles', identifier: 'matze64x.discipline', change: { op: 'delete', id: '' } as never })).rejects.toThrow('isn’t valid');
	});

	it('an install goes to the other PC’s Keel, which says in its inventory that it installs', async () => {
		const { desk, laptop } = await twoPcs();
		expect(desk.net.peers['laptop']?.installs).toBe(false);
		laptop.net.installs = true;
		laptop.net.sendInventory();
		await settle();
		expect(desk.net.peers['laptop']?.installs).toBe(true);
		await desk.net.request('laptop', { t: 'install', identifier: 'matze64x.cogito' });
		expect(laptop.calls.filter(([c]) => c === 'keel_app_install')).toEqual([['keel_app_install', { identifier: 'matze64x.cogito' }]]);
	});

	it('pairing an app: both copies know each other (with their keys and addresses)', async () => {
		const { desk, laptop } = await twoPcs();
		await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
		expect(laptop.discipline.pcs).toEqual([{ id: 'dev-desk', name: 'desk', pairedAt: 1, fingerprint: 'fp-desk' }]);
		expect(desk.discipline.pcs).toEqual([{ id: 'dev-laptop', name: 'laptop', pairedAt: 1, fingerprint: 'fp-laptop' }]);
		// (where each app finds the other: the other PC's address and that app's TCP port)
		expect(laptop.addresses.get('dev-desk')).toBe('192.168.1.10:47680');
		expect(desk.addresses.get('dev-laptop')).toBe('192.168.1.20:47680');
		desk.net.sendInventory();
		await settle();
		expect(laptopOnDesk(desk)).toMatchObject({ here: true, there: true });
		expect(othersOf(laptop.discipline, laptop.net.peers)[0]).toMatchObject({ here: true, there: true });
	});

	it('the other PC’s app is open: it refuses, and nothing changes here', async () => {
		const { desk, laptop } = await twoPcs();
		laptop.open = true;
		await expect(pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk))).rejects.toThrow('Discipline is open');
		expect(desk.discipline.pcs).toEqual([]);
		expect(laptop.discipline.pcs).toEqual([]);
	});

	it('this PC’s app is open: what was done on the other PC is undone', async () => {
		const { desk, laptop } = await twoPcs();
		desk.open = true;
		await expect(pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk))).rejects.toThrow('Discipline is open');
		await settle();
		expect(laptop.discipline.pcs).toEqual([]);
	});

	it('paired on one side only: pairing completes the other side', async () => {
		const { desk, laptop } = await twoPcs();
		laptop.link({ id: 'dev-desk', name: 'desk', fingerprint: 'fp-desk', lastAddress: null });
		laptop.net.sendInventory();
		await settle();
		expect(laptopOnDesk(desk)).toMatchObject({ here: false, there: true });
		await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
		expect(laptop.discipline.pcs).toHaveLength(1);
		expect(desk.discipline.pcs.map((p) => p.id)).toEqual(['dev-laptop']);
	});

	it('unpairing removes it on both PCs', async () => {
		const { desk, laptop } = await twoPcs();
		await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
		desk.net.sendInventory();
		await settle();
		await unpairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
		expect(desk.discipline.pcs).toEqual([]);
		expect(laptop.discipline.pcs).toEqual([]);
	});

	it('the connection is lost while waiting for an answer: it fails at once, and this PC changes nothing', async () => {
		const { desk, laptop } = await twoPcs();
		laptop.mute = true;
		const other = laptopOnDesk(desk);
		const pairing = pairApp(desk.net, desk.local, desk.discipline, other);
		await settle();
		desk.emit('sync-closed', 1);
		await expect(pairing).rejects.toThrow(NoAnswerError);
		expect(desk.discipline.pcs).toEqual([]);
		expect(desk.net.connected).toEqual([]);
		expect(desk.net.peers).toEqual({});
	});

	it('a Keel of another version: nothing is exchanged, and it says so', async () => {
		const { desk } = await twoPcs();
		desk.emit('sync-message', { conn: 1, text: JSON.stringify({ t: 'inventory', v: 2, name: 'laptop', ip: null, apps: [] }) });
		expect(desk.net.incompatible).toEqual({ laptop: 2 });
		expect(desk.net.connected).toEqual(['laptop']);
		// (garbage is ignored)
		desk.emit('sync-message', { conn: 1, text: 'not json' });
	});

	it('pairing again changes nothing (one entry per PC)', async () => {
		const { desk, laptop } = await twoPcs();
		await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
		await pairApp(desk.net, desk.local, desk.discipline, { ...laptopOnDesk(desk), here: false, there: false });
		expect(desk.discipline.pcs).toHaveLength(1);
		expect(laptop.discipline.pcs).toHaveLength(1);
	});

	it('phones connecting to Keel are closed (not used yet)', async () => {
		const desk = new Pc('desk', '192.168.1.10');
		await desk.net.start();
		desk.emit('sync-connected', { conn: 9, peerId: 'phone', peerName: 'iPhone', kind: 'phone' });
		await settle();
		expect(desk.calls).toContainEqual(['sync_close', { conn: 9 }]);
		expect(desk.net.connected).toEqual([]);
	});
});
