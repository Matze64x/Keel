/**
 * Keel ↔ Keel (src/net.svelte.ts) with two Keels on two fake PCs: their desktop sides (the keel
 * crate's sync commands and events, and Keel's own commands) are in memory, the connection between
 * them passes the messages through.
 */
import { describe, expect, it } from 'vitest';
import type { InstalledApp } from '../src/apps';
import { KeelNet, NoAnswerError, othersOf, pairApp, unpairApp, type Backend, type LocalApps, type OtherPc } from '../src/net.svelte';

const settle = async () => {
	for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
};

/** One PC: its Discipline (in memory), its Keel and a fake desktop side */
class Pc {
	discipline: InstalledApp;
	readonly listeners = new Map<string, ((e: { payload: unknown }) => void)[]>();
	other: Pc | null = null;
	/** Makes this PC's app refuse changes (open) */
	open = false;
	readonly net: KeelNet;

	constructor(
		readonly id: string,
		readonly ip: string,
	) {
		this.discipline = {
			name: 'Discipline',
			identifier: 'matze64x.discipline',
			state: 'closed',
			error: null,
			deviceName: id,
			deviceId: `dev-${id}`,
			fingerprint: `fp-${id}`,
			tcpPort: 47680,
			phones: [],
			pcs: [],
		};
		const backend: Backend = {
			invoke: async <T>(command: string, args: Record<string, unknown> = {}) => this.#invoke(command, args) as T,
			listen: async <T>(event: string, handler: (e: { payload: T }) => void) => {
				const list = this.listeners.get(event) ?? [];
				list.push(handler as (e: { payload: unknown }) => void);
				this.listeners.set(event, list);
				return () => undefined;
			},
		};
		this.net = new KeelNet(
			() => [this.discipline],
			async () => this.net.sendInventory(),
			backend,
		);
	}

	emit(event: string, payload: unknown) {
		for (const handler of this.listeners.get(event) ?? []) handler({ payload });
	}

	/** This PC's own changes (what App.svelte passes as `local`) */
	readonly local: LocalApps = {
		linkPc: async (_identifier, pc) => this.link(pc),
		forgetPc: async (_identifier, pcId) => this.unlink(pcId),
	};

	/** The PC entries' addresses (InstalledApp doesn't show them) */
	addresses = new Map<string, string | null>();
	/** Drops what this PC's Keel would send (the other PC never gets an answer) */
	mute = false;

	link(pc: OtherPc) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		// (as keel_link_pc: one entry per PC id)
		this.discipline = { ...this.discipline, pcs: [...this.discipline.pcs.filter((p) => p.id !== pc.id), { id: pc.id, name: pc.name, pairedAt: 1, fingerprint: pc.fingerprint }] };
		this.addresses.set(pc.id, pc.lastAddress);
	}

	unlink(pcId: string) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		this.discipline = { ...this.discipline, pcs: this.discipline.pcs.filter((p) => p.id !== pcId) };
	}

	/** The desktop side's commands called, in order */
	readonly calls: [string, Record<string, unknown>][] = [];

	#invoke(command: string, args: Record<string, unknown>): unknown {
		this.calls.push([command, args]);
		switch (command) {
			case 'sync_start':
			case 'sync_set_enabled':
				return { deviceId: this.id, name: this.id, enabled: true, address: `${this.ip}:47600` };
			case 'sync_pcs':
				return { paired: this.other ? [{ id: this.other.id, name: this.other.id }] : [], found: [] };
			case 'sync_send':
				// (to the other PC's connection 1, after this call returned)
				if (!this.mute) setTimeout(() => this.other?.emit('sync-message', { conn: 1, text: args['text'] }), 0);
				return null;
			case 'keel_link_pc':
				this.link(args['pc'] as OtherPc);
				return null;
			case 'keel_forget':
				this.unlink(args['id'] as string);
				return null;
			default:
				return null;
		}
	}
}

async function twoPcs() {
	const desk = new Pc('desk', '192.168.1.10');
	const laptop = new Pc('laptop', '192.168.1.20');
	desk.other = laptop;
	laptop.other = desk;
	await desk.net.start();
	await laptop.net.start();
	desk.emit('sync-connected', { conn: 1, peerId: 'laptop', peerName: 'laptop', kind: 'pc' });
	laptop.emit('sync-connected', { conn: 1, peerId: 'desk', peerName: 'desk', kind: 'pc' });
	await settle();
	return { desk, laptop };
}

/** The laptop as the desk sees it, for Discipline */
const laptopOnDesk = (desk: Pc) => othersOf(desk.discipline, desk.net.peers)[0]!;

describe('Keel ↔ Keel', () => {
	it('connected Keels tell each other their apps', async () => {
		const { desk, laptop } = await twoPcs();
		expect(desk.net.peers['laptop']).toMatchObject({ name: 'laptop', ip: '192.168.1.20', apps: [{ identifier: 'matze64x.discipline', deviceId: 'dev-laptop', fingerprint: 'fp-laptop' }] });
		expect(laptop.net.peers['desk']?.apps[0]?.deviceId).toBe('dev-desk');
		expect(laptopOnDesk(desk)).toMatchObject({ here: false, there: false });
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
