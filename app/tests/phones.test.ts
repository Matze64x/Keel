/**
 * Giving a phone other PCs (src/phones.svelte.ts): Keel answers the phone in this PC's app's
 * place, asks what it has, has the other PC's Keel accept it (its token's hash) where it's new, and
 * gives the phone those PCs.
 */
import { describe, expect, it } from 'vitest';
import { othersOf, pairApp } from '../src/net.svelte';
import { PhoneHandoff } from '../src/phones.svelte';
import { laptopOnDesk, settle, twoPcs, type Pc } from './helpers';

const PHONE = { id: '0123456789abcdef', name: 'iPhone', pairedAt: 1, fingerprint: null };
const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

type KeelMessage = { type: string; v: number; from: string; add: { pcId: string; name: string; token: string }[]; remove: string[] };

/** A phone (as keel/sync's phone side answers Keel): its pairings, changed by what Keel sends */
function phone(desk: Pc, has: { pcId: string; name: string }[]) {
	const pairings = [...has];
	desk.phoneReply = (m) => {
		const message = m as KeelMessage;
		for (const id of message.remove) pairings.splice(pairings.findIndex((p) => p.pcId === id), 1);
		pairings.push(...message.add.map((p) => ({ pcId: p.pcId, name: p.name })));
		return { type: 'keel-done', v: 1, pairings: [...pairings] };
	};
	return pairings;
}

/** Desk and laptop with Discipline paired between them, the phone paired with the desk's */
async function paired() {
	const pcs = await twoPcs();
	const { desk, laptop } = pcs;
	await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
	desk.discipline = { ...desk.discipline, phones: [PHONE] };
	desk.net.sendInventory();
	laptop.net.sendInventory();
	await settle();
	return pcs;
}

/** The phone connects to the desk's app (answered by Keel) */
function phoneConnects(desk: Pc, phoneId = PHONE.id) {
	desk.emit('keel-phone', { identifier: 'matze64x.discipline', event: 'connected', conn: 3, phoneId, phoneName: 'iPhone' });
}

async function handoff(desk: Pc, give = true) {
	const h = new PhoneHandoff(desk.discipline, PHONE, [{ other: othersOf(desk.discipline, desk.net.peers)[0]!, give }], desk.net, desk.backend);
	await h.start();
	return h;
}

describe('giving a phone other PCs', () => {
	it('asks the phone first; the laptop accepts it (its token’s hash) before the phone gets the laptop with that token', async () => {
		const { desk, laptop } = await paired();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		const h = await handoff(desk);
		expect(desk.serving).toBe(true);
		expect(h.state.step).toBe('waiting');
		phoneConnects(desk);
		await settle();
		const [ask, give] = desk.toPhone as KeelMessage[];
		expect(ask).toEqual({ type: 'keel', v: 1, from: 'desk', add: [], remove: [] });
		expect(give!.add).toEqual([{ pcId: 'dev-laptop', name: 'laptop', ip: '192.168.1.20', port: 47680, ufrag: 'ufrag-laptop', pass: 'pass-laptop', fingerprint: 'fp-laptop', token: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
		expect(laptop.discipline.phones.map((p) => p.id)).toEqual([PHONE.id]);
		expect(laptop.tokenHashes.get(PHONE.id)).toBe(await sha256(give!.add[0]!.token));
		expect(h.state).toEqual({ step: 'done', knows: ['desk', 'laptop'], failed: [] });
		expect(desk.serving).toBe(false);
	});

	it('a PC the phone has already keeps its token (never replaced)', async () => {
		const { desk, laptop } = await paired();
		laptop.linkPhone({ id: PHONE.id, name: 'iPhone', tokenHash: 'a'.repeat(64) });
		laptop.net.sendInventory();
		await settle();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }, { pcId: 'dev-laptop', name: 'laptop' }]);
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		expect(desk.toPhone).toHaveLength(1);
		expect(laptop.tokenHashes.get(PHONE.id)).toBe('a'.repeat(64));
		expect(h.state).toEqual({ step: 'done', knows: ['desk', 'laptop'], failed: [] });
	});

	it('a PC that forgot the phone (the phone still has it) gets a new token for it', async () => {
		const { desk, laptop } = await paired();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }, { pcId: 'dev-laptop', name: 'laptop' }]);
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		const give = desk.toPhone[1] as { add: { pcId: string; token: string }[] };
		expect(give.add.map((p) => p.pcId)).toEqual(['dev-laptop']);
		expect(laptop.tokenHashes.get('0123456789abcdef')).toBe(await sha256(give.add[0]!.token));
		expect(h.state.step).toBe('done');
	});

	it('a PC unticked: taken from the phone, and the phone from that PC', async () => {
		const { desk, laptop } = await paired();
		laptop.linkPhone({ id: PHONE.id, name: 'iPhone', tokenHash: 'a'.repeat(64) });
		laptop.net.sendInventory();
		await settle();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }, { pcId: 'dev-laptop', name: 'laptop' }]);
		const h = await handoff(desk, false);
		phoneConnects(desk);
		await settle();
		expect(desk.toPhone[1]).toMatchObject({ add: [], remove: ['dev-laptop'] });
		expect(laptop.discipline.phones).toEqual([]);
		expect(h.state).toMatchObject({ step: 'done', knows: ['desk'] });
	});

	it('a phone too old for Keel’s message: nothing changes anywhere, and it says to update', async () => {
		const { desk, laptop } = await paired();
		desk.phoneReply = () => ({ type: 'error', message: 'The other device did not introduce itself.' });
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		expect(h.state).toEqual({ step: 'failed', error: 'Update Discipline on iPhone first: its version can’t take PCs from Keel.' });
		expect(laptop.discipline.phones).toEqual([]);
		expect(desk.serving).toBe(false);
	});

	it('the phone goes away while giving: it fails (try again), and Keel stops answering', async () => {
		const { desk } = await paired();
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		desk.emit('keel-phone', { identifier: 'matze64x.discipline', event: 'closed', conn: 3 });
		await settle();
		expect(h.state).toEqual({ step: 'failed', error: 'iPhone closed the connection. Try again.' });
		expect(desk.serving).toBe(false);
	});

	it('another phone connecting meanwhile is closed, not given anything', async () => {
		const { desk } = await paired();
		const h = await handoff(desk);
		phoneConnects(desk, 'fedcba9876543210');
		await settle();
		expect(desk.toPhone).toEqual([]);
		expect(desk.calls).toContainEqual(['keel_phone_close', { identifier: 'matze64x.discipline', conn: 3 }]);
		expect(h.state.step).toBe('waiting');
	});

	it('the laptop’s app is open: the phone gets nothing from it, and it says why', async () => {
		const { desk, laptop } = await paired();
		laptop.open = true;
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		expect(desk.toPhone).toHaveLength(1);
		expect(h.state).toEqual({ step: 'done', knows: ['desk'], failed: ['laptop: Discipline is open. Close it to change its devices here.'] });
	});

	it('the laptop runs an older Keel (no phones in its inventory): it says to update it there', async () => {
		const { desk, laptop } = await paired();
		const { phones: _, udpPort: __, iceUfrag: ___, icePass: ____, ...old } = { ...laptop.discipline, pcs: laptop.discipline.pcs.map((p) => ({ id: p.id, fingerprint: p.fingerprint })) };
		desk.emit('sync-message', { conn: 1, text: JSON.stringify({ t: 'inventory', v: 1, name: 'laptop', ip: '192.168.1.20', apps: [old] }) });
		await settle();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		const h = await handoff(desk);
		phoneConnects(desk);
		await settle();
		expect(h.state).toEqual({ step: 'done', knows: ['desk'], failed: ['laptop: update Keel on laptop first'] });
	});

	it('this PC’s app is open: it can’t start', async () => {
		const { desk } = await paired();
		desk.open = true;
		await expect(handoff(desk)).rejects.toThrow('Discipline is open');
	});
});
