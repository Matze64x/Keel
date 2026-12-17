/**
 * Phones connected to Keel (src/phones.svelte.ts) and the changes made to them (src/actions.ts):
 * Keel answers phones for the closed apps, asks a phone that connects what it has, and changes it
 * through that connection: a PC added (that PC's Keel accepts the phone's new token first),
 * removed (on both sides), its name and data set renamed.
 */
import { describe, expect, it } from 'vitest';
import { addPcPairing, backUpAllTo, cancelWaiting, cantSet, makeWaiting, removePairing, renameDataset, renameOne, setBackup, setUpdates, type Context } from '../src/actions';
import { buildGrid, cellStatus, changeableNow, pairingCandidates, type Copy } from '../src/model';
import { pairApp } from '../src/net.svelte';
import { PhoneHub } from '../src/phones.svelte';
import { DeviceStore } from '../src/store.svelte';
import { laptopOnDesk, settle, twoPcs, type Pc } from './helpers';

const PHONE = { id: '0123456789abcdef', name: 'iPhone', pairedAt: 1, fingerprint: null };
const DISCIPLINE = 'matze64x.discipline';
const KNOWN = [{ name: 'Discipline', identifier: DISCIPLINE }];
const DATASET = { id: 'ds1', name: 'Mine', renamedAt: 5 };
const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

type KeelMessage = { type: string; v: number; from: string; add: { pcId: string; name: string; token: string }[]; remove: string[]; name?: string; dataset?: typeof DATASET; updates?: 'auto' | 'ask' };

/** A phone (as keel/sync's phone side answers Keel): its pairings, name and data set, changed by what Keel sends */
function phone(desk: Pc, has: { pcId: string; name: string }[], { renames = true } = {}) {
	const state = { pairings: [...has], name: PHONE.name, dataset: DATASET, updates: 'auto' as 'auto' | 'ask' };
	desk.phoneReply = (m) => {
		const message = m as KeelMessage;
		for (const id of message.remove) state.pairings.splice(state.pairings.findIndex((p) => p.pcId === id), 1);
		state.pairings.push(...message.add.map((p) => ({ pcId: p.pcId, name: p.name })));
		if (renames && message.name) state.name = message.name;
		if (renames && message.dataset) state.dataset = message.dataset;
		if (renames && message.updates) state.updates = message.updates;
		return { type: 'keel-done', v: 1, pairings: [...state.pairings], ...(renames ? { device: { id: PHONE.id, name: state.name }, dataset: state.dataset, updates: state.updates } : {}) };
	};
	return state;
}

/** Desk and laptop with Discipline paired between them, the phone paired with the desk's; Keel on the desk answers phones */
async function connected() {
	const pcs = await twoPcs();
	const { desk, laptop } = pcs;
	await pairApp(desk.net, desk.local, desk.discipline, laptopOnDesk(desk));
	desk.discipline = { ...desk.discipline, phones: [PHONE] };
	desk.net.sendInventory();
	laptop.net.sendInventory();
	const hub = new PhoneHub(desk.backend);
	hub.from = 'desk';
	await hub.start();
	await hub.serve([desk.discipline]);
	await settle();
	const ctx: Context = { net: desk.net, hub, store: new DeviceStore(desk.backend), invoke: desk.backend.invoke, reload: async () => {} };
	return { ...pcs, hub, ctx };
}

/** The phone connects to the desk's app (answered by Keel) */
async function phoneConnects(desk: Pc, phoneId = PHONE.id, conn = 3) {
	desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'connected', conn, phoneId, phoneName: 'iPhone' });
	await settle();
}

/** The grid as the desk's Keel shows it */
const gridOf = (desk: Pc, hub: PhoneHub, ctx: Context, latest: string | null = null) =>
	buildGrid({ known: KNOWN, thisPc: { id: 'desk', name: 'desk' }, apps: [desk.discipline], peers: desk.net.peers, sessions: hub.sessions, store: ctx.store.data, connected: true, latestOf: () => latest });

function copyOf(desk: Pc, hub: PhoneHub, ctx: Context, copyId: string, latest: string | null = null): Copy {
	const grid = gridOf(desk, hub, ctx, latest);
	const copy = [...grid.rows.map((r) => r.cells[DISCIPLINE]), ...(grid.unassigned[DISCIPLINE] ?? [])].find((c) => c?.copyId === copyId);
	if (!copy) throw new Error(`no copy ${copyId}`);
	return copy;
}

describe('phones connected to Keel', () => {
	it('answers phones for a closed app; a phone that connects is asked what it has and shows as changeable', async () => {
		const { desk, hub, ctx } = await connected();
		expect(desk.serving).toBe(true);
		expect(hub.serving).toEqual({ [DISCIPLINE]: '192.168.1.10:47680' });
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		expect(desk.toPhone).toEqual([{ type: 'keel', v: 1, from: 'desk', add: [], remove: [] }]);
		const copy = copyOf(desk, hub, ctx, PHONE.id);
		expect(copy).toMatchObject({ kind: 'phone', name: 'iPhone', locked: '', dataset: DATASET, pcs: [{ id: 'dev-desk', name: 'desk' }], device: null });
		expect(copy.place.at).toBe('phone');
	});

	it('adds the laptop: the laptop accepts the phone’s new token first, then the phone gets the laptop with it', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const copy = copyOf(desk, hub, ctx, PHONE.id);
		const [laptopCopy] = pairingCandidates(gridOf(desk, hub, ctx), copy);
		expect(laptopCopy?.copyId).toBe('dev-laptop');
		await addPcPairing(ctx, copy, laptopCopy!);
		const give = desk.toPhone[1] as KeelMessage;
		expect(give.add).toEqual([{ pcId: 'dev-laptop', name: 'laptop', ip: '192.168.1.20', port: 47680, ufrag: 'ufrag-laptop', pass: 'pass-laptop', fingerprint: 'fp-laptop', token: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
		expect(laptop.discipline.phones.map((p) => p.id)).toEqual([PHONE.id]);
		expect(laptop.tokenHashes.get(PHONE.id)).toBe(await sha256(give.add[0]!.token));
		expect(hub.session(DISCIPLINE, PHONE.id)?.pairings?.map((p) => p.pcId)).toEqual(['dev-desk', 'dev-laptop']);
		// (no longer offered)
		expect(pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, PHONE.id))).toEqual([]);
	});

	it('removes the laptop from the phone, and the phone from the laptop', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.linkPhone({ id: PHONE.id, name: 'iPhone', tokenHash: 'a'.repeat(64) });
		laptop.net.sendInventory();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }, { pcId: 'dev-laptop', name: 'laptop' }]);
		await phoneConnects(desk);
		const note = await removePairing(ctx, copyOf(desk, hub, ctx, PHONE.id), 'pc', 'dev-laptop', copyOf(desk, hub, ctx, 'dev-laptop'));
		expect(note).toBe(null);
		expect(desk.toPhone[1]).toMatchObject({ add: [], remove: ['dev-laptop'] });
		expect(laptop.discipline.phones).toEqual([]);
	});

	it('the laptop’s app is open: it’s offered only as a hand-over, and removing it there waits (said so)', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.linkPhone({ id: PHONE.id, name: 'iPhone', tokenHash: 'a'.repeat(64) });
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const [offered] = pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, PHONE.id));
		expect(offered?.copyId).toBe('dev-laptop');
		expect(changeableNow(offered!)).toBe(false);
		const laptopCopy = copyOf(desk, hub, ctx, 'dev-laptop');
		expect(laptopCopy.locked).toBe('Discipline is open on laptop: close it to change this.');
		// (the phone is connected through the desk's app: that pairing is the connection, the phone keeps it)
		const note = await removePairing(ctx, copyOf(desk, hub, ctx, 'dev-desk'), 'phone', PHONE.id, copyOf(desk, hub, ctx, PHONE.id));
		expect(note).toBe('iPhone still lists this PC: remove it there (its Settings → Devices).');
		expect(desk.discipline.phones).toEqual([]);
		expect(desk.toPhone).toHaveLength(1);
		// (the laptop's side can't be changed now: it waits for it there)
		expect(await removePairing(ctx, laptopCopy, 'phone', PHONE.id, null)).toBeNull();
		expect(ctx.store.waiting(laptopCopy.key).map((w) => w.change)).toEqual([{ unlinkPhone: [PHONE.id] }]);
		// (a Keel there from before doesn't make waiting changes: refused)
		desk.net.peers = { ...desk.net.peers, laptop: { ...desk.net.peers['laptop']!, appliesPending: false } };
		await expect(removePairing(ctx, copyOf(desk, hub, ctx, 'dev-laptop'), 'phone', 'other', null)).rejects.toThrow('Discipline is open on laptop');
	});

	it('renames the phone and its data set through the connection', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		await renameOne(ctx, copyOf(desk, hub, ctx, PHONE.id), 'Pocket');
		await renameDataset(ctx, copyOf(desk, hub, ctx, PHONE.id), 'Home');
		expect(desk.toPhone.slice(1)).toMatchObject([{ name: 'Pocket' }, { dataset: { id: 'ds1', name: 'Home' } }]);
		expect(copyOf(desk, hub, ctx, PHONE.id)).toMatchObject({ name: 'Pocket', dataset: { id: 'ds1', name: 'Home' } });
	});

	it('the phone’s profiles, from its sync’s hello and when they change, show in the grid', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const mine = { id: 'ds1', name: 'Mine', renamedAt: 0 };
		const ours = { id: 'ds2', name: 'Ours', renamedAt: 5 };
		const say = (message: object) => desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'message', conn: 3, text: JSON.stringify(message) });
		say({ type: 'hello', protocol: 1, format: 1, device: PHONE, dataset: mine, profiles: { list: [{ dataset: mine, empty: false }, { dataset: ours, empty: true }, { dataset: { id: 7 } }], deleted: [] } });
		await settle();
		expect(copyOf(desk, hub, ctx, PHONE.id).profiles).toEqual([mine, ours]);
		say({ type: 'profiles', list: [{ dataset: ours, empty: false }], deleted: [{ id: 'ds1', at: 1 }] });
		await settle();
		expect(copyOf(desk, hub, ctx, PHONE.id).profiles).toEqual([ours]);
		// (this PC's app tells its own in sync.json)
		expect(copyOf(desk, hub, ctx, desk.discipline.deviceId!).profiles).toBeNull();
	});

	it('a phone that found an update says so in its hello: the grid shows it (a phone that doesn’t tell: nothing)', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const say = (message: object) => desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'message', conn: 3, text: JSON.stringify(message) });
		say({ type: 'hello', protocol: 1, format: 1, device: PHONE });
		await settle();
		expect(copyOf(desk, hub, ctx, PHONE.id).newer).toBeNull();
		say({ type: 'hello', protocol: 1, format: 1, device: { ...PHONE, app: { version: '2026-12-13 aaaaaaa', update: true, newVersion: '2026-12-15 bbbbbbb' } } });
		await settle();
		expect(copyOf(desk, hub, ctx, PHONE.id).newer).toEqual({ to: '2026-12-15 bbbbbbb' });
		// (this PC's app: what Keel found for it)
		expect(copyOf(desk, hub, ctx, desk.discipline.deviceId!).newer).toBeNull();
	});

	it('a connected phone’s own word counts; while it’s away, a release newer than its last version shows as its update', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const say = (message: object) => desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'message', conn: 3, text: JSON.stringify(message) });
		say({ type: 'hello', protocol: 1, format: 1, device: { ...PHONE, app: { version: '2026-12-13 aaaaaaa', update: false, newVersion: null } } });
		await settle();
		// (it checked the web app itself: Keel's release may be older than what it runs)
		expect(copyOf(desk, hub, ctx, PHONE.id, '2026-12-15 bbbbbbb').newer).toBeNull();
		// (Keel keeps what it saw, App.svelte's `store.see`)
		const live = copyOf(desk, hub, ctx, PHONE.id);
		expect(live.version).toBe('2026-12-13 aaaaaaa');
		ctx.store.see({ identifier: live.identifier, copyId: live.copyId, kind: live.kind, name: live.name, dataset: live.dataset, pcs: live.pcs ?? [], phones: live.phones, version: live.version! });
		desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'closed', conn: 3 });
		await settle();
		const away = copyOf(desk, hub, ctx, PHONE.id, '2026-12-15 bbbbbbb');
		expect(away.place.at).toBe('away');
		expect(away.newer).toEqual({ to: '2026-12-15 bbbbbbb' });
		// (the grid's cell: the update first, then when it was seen)
		expect(cellStatus(away)).toEqual({ text: 'Update available', tone: 'warn', detail: 'Seen today' });
		expect(cellStatus(copyOf(desk, hub, ctx, PHONE.id))).toEqual({ text: 'Away', tone: 'off', detail: 'Seen today' });
		expect(cellStatus(copyOf(desk, hub, ctx, desk.discipline.deviceId!))).toMatchObject({ text: 'Closed', tone: 'ok' });
		expect(copyOf(desk, hub, ctx, PHONE.id, '2026-12-13 aaaaaaa').newer).toBeNull();
		expect(copyOf(desk, hub, ctx, PHONE.id).newer).toBeNull();
	});

	it('a phone from before renames (no `device` in its answer): it says to update the app', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }], { renames: false });
		await phoneConnects(desk);
		await expect(renameOne(ctx, copyOf(desk, hub, ctx, PHONE.id), 'Pocket')).rejects.toThrow('Update the app on iPhone to rename it from Keel.');
	});

	it('a phone too old for Keel’s message: it says to update, and can’t be changed', async () => {
		const { desk, hub, ctx } = await connected();
		desk.phoneReply = () => ({ type: 'error', message: 'The other device did not introduce itself.' });
		await phoneConnects(desk);
		expect(hub.session(DISCIPLINE, PHONE.id)?.outdated).toBe(true);
		expect(copyOf(desk, hub, ctx, PHONE.id).locked).toBe('Update Discipline on iPhone to change it from Keel.');
	});

	it('the app starts on this PC: Keel lets go, and its phones are no longer connected', async () => {
		const { desk, hub } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		desk.emit('keel-phone-released', DISCIPLINE);
		await settle();
		expect(hub.serving).toEqual({});
		expect(hub.sessions).toEqual([]);
	});

	it('Connect turned off while a serve is under way: that serve is stopped, not kept', async () => {
		const pcs = await twoPcs();
		const hub = new PhoneHub(pcs.desk.backend);
		const serving = hub.serve([pcs.desk.discipline]);
		await hub.stopAll();
		await serving;
		expect(hub.serving).toEqual({});
		expect(pcs.desk.serving).toBe(false);
	});

	it('a phone that doesn’t take what it was sent: the change fails', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.linkPhone({ id: PHONE.id, name: 'iPhone', tokenHash: 'a'.repeat(64) });
		laptop.net.sendInventory();
		const state = phone(desk, [{ pcId: 'dev-desk', name: 'desk' }, { pcId: 'dev-laptop', name: 'laptop' }]);
		await phoneConnects(desk);
		const reply = desk.phoneReply!;
		desk.phoneReply = (m) => ({ ...(reply({ ...(m as object), remove: [] }) as object) });
		await expect(removePairing(ctx, copyOf(desk, hub, ctx, PHONE.id), 'pc', 'dev-laptop', copyOf(desk, hub, ctx, 'dev-laptop'))).rejects.toThrow('iPhone kept a PC it was asked to remove.');
		// (the laptop still knows the phone: nothing one-sided)
		expect(laptop.discipline.phones.map((p) => p.id)).toEqual([PHONE.id]);
		expect(state.pairings.map((p) => p.pcId)).toEqual(['dev-desk', 'dev-laptop']);
	});

	it('the phone again on a new connection replaces the old one; a closed one ends its session', async () => {
		const { desk, hub } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		await phoneConnects(desk, PHONE.id, 4);
		expect(hub.sessions.map((s) => s.conn)).toEqual([4]);
		expect(desk.calls).toContainEqual(['keel_phone_close', { identifier: DISCIPLINE, conn: 3 }]);
		desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'closed', conn: 4 });
		await settle();
		expect(hub.sessions).toEqual([]);
	});

	it('this PC’s app is open: Keel doesn’t answer for it, and says why', async () => {
		const pcs = await twoPcs();
		pcs.desk.open = true;
		const hub = new PhoneHub(pcs.desk.backend);
		await hub.serve([pcs.desk.discipline]);
		expect(hub.serving).toEqual({});
		expect(hub.problems[DISCIPLINE]).toContain('Discipline is open');
	});
});

/** The laptop's Keel as one from before waiting changes */
const olderKeel = (desk: Pc) => (desk.net.peers = { ...desk.net.peers, laptop: { ...desk.net.peers['laptop']!, appliesPending: false } });

describe('handing over a PC that can’t be changed now (its Keel from before waiting changes)', () => {
	it('the phone gets the open laptop without a token (it asks there); the laptop isn’t touched', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		olderKeel(desk);
		const target = pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, PHONE.id))[0]!;
		const note = await addPcPairing(ctx, copyOf(desk, hub, ctx, PHONE.id), target);
		expect(note).toBe('laptop asks you to accept iPhone with a code the first time they meet.');
		const give = desk.toPhone[1] as KeelMessage;
		expect(give.add).toEqual([{ pcId: 'dev-laptop', name: 'laptop', ip: '192.168.1.20', port: 47680, ufrag: 'ufrag-laptop', pass: 'pass-laptop', fingerprint: 'fp-laptop' }]);
		expect(laptop.discipline.phones).toEqual([]);
	});

	it('a PC copy gets another PC that can’t be changed now: only this side links it', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		// (unpaired again, then the laptop's app opens)
		desk.unlink('dev-laptop');
		laptop.unlink('dev-desk');
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		await settle();
		olderKeel(desk);
		const target = pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, 'dev-desk')).find((c) => c.copyId === 'dev-laptop')!;
		expect(await addPcPairing(ctx, copyOf(desk, hub, ctx, 'dev-desk'), target)).toContain('asks you to accept');
		expect(desk.discipline.pcs.map((p) => p.id)).toEqual(['dev-laptop']);
		expect(desk.addresses.get('dev-laptop')).toBe('192.168.1.20:47680');
		expect(laptop.discipline.pcs).toEqual([]);
	});
});

describe('a PC that can’t be changed now, its Keel making waiting changes', () => {
	it('a phone pairs with the open laptop: the laptop accepts its token once it can, the phone gets it at once', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		const target = pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, PHONE.id))[0]!;
		expect(await addPcPairing(ctx, copyOf(desk, hub, ctx, PHONE.id), target)).toBe('laptop gets this once Keel can change it there.');
		const give = (desk.toPhone[1] as KeelMessage).add[0]!;
		expect(give).toMatchObject({ pcId: 'dev-laptop', port: 47680, fingerprint: 'fp-laptop' });
		const [w] = ctx.store.waiting(copyOf(desk, hub, ctx, 'dev-laptop').key);
		expect(w?.change.linkPhone).toEqual([{ id: PHONE.id, name: 'iPhone', tokenHash: await sha256(give.token) }]);
		expect(laptop.discipline.phones).toEqual([]);
		// (shown as it will be)
		expect(copyOf(desk, hub, ctx, 'dev-laptop').phones.map((p) => p.id)).toContain(PHONE.id);
	});

	it('two PCs pair while one is open: each side links the other once its Keel can', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		desk.unlink('dev-laptop');
		laptop.unlink('dev-desk');
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		await settle();
		const target = pairingCandidates(gridOf(desk, hub, ctx), copyOf(desk, hub, ctx, 'dev-desk')).find((c) => c.copyId === 'dev-laptop')!;
		expect(await addPcPairing(ctx, copyOf(desk, hub, ctx, 'dev-desk'), target)).toBe('laptop gets this once Keel can change it there.');
		expect(desk.discipline.pcs.map((p) => p.id)).toEqual(['dev-laptop']);
		expect(ctx.store.waiting(target.key).map((w) => w.change.link?.map((p) => p.id))).toEqual([['dev-desk']]);
	});

	it('this PC’s open app gets its waiting changes once it’s closed (settings at once through its link)', async () => {
		const { desk, hub, ctx } = await connected();
		desk.discipline = { ...desk.discipline, state: 'running' };
		desk.open = true;
		const here = copyOf(desk, hub, ctx, 'dev-desk');
		expect(await setUpdates(ctx, here, 'Discipline', 'ask')).toBe('Made once it’s closed on this PC.');
		expect(await removePairing(ctx, here, 'pc', 'dev-laptop', null)).toBeNull();
		// (this PC's shows what it has: the waiting ones are listed in its settings)
		expect(copyOf(desk, hub, ctx, 'dev-desk').pcs).toHaveLength(1);
		const tried = new Map<string, number>();
		await makeWaiting(ctx, copyOf(desk, hub, ctx, 'dev-desk'), tried);
		expect(ctx.store.waiting(here.key)).toHaveLength(2);
		desk.discipline = { ...desk.discipline, state: 'closed' };
		desk.open = false;
		await makeWaiting(ctx, copyOf(desk, hub, ctx, 'dev-desk'), new Map());
		expect(ctx.store.waiting(here.key)).toEqual([]);
		expect(desk.discipline.settings?.updates).toBe('ask');
		expect(desk.discipline.pcs).toEqual([]);
	});
});

describe('waiting changes to PCs: what the review found', () => {
	it('this PC’s open, linked app: its settings now, the rest once closed (not lost to a failed try)', async () => {
		const { desk, hub, ctx } = await connected();
		const set: unknown[] = [];
		(ctx as { links: Context['links'] }).links = { setSettings: async (_id: string, s: unknown) => void set.push(s) } as unknown as Context['links'];
		desk.discipline = { ...desk.discipline, state: 'running' };
		desk.open = true;
		const key = copyOf(desk, hub, ctx, 'dev-desk').key;
		ctx.store.wait(key, { unlink: ['dev-laptop'] });
		ctx.store.wait(key, { updates: 'ask' });
		const linked = { ...copyOf(desk, hub, ctx, 'dev-desk'), place: { ...copyOf(desk, hub, ctx, 'dev-desk').place, linked: true } } as Copy;
		const tried = new Map<string, number>();
		await makeWaiting(ctx, linked, tried);
		expect(set).toEqual([{ updates: 'ask' }]);
		expect(ctx.store.waiting(key).map((w) => [w.change, !!w.error])).toEqual([[{ unlink: ['dev-laptop'] }, false]]);
		desk.discipline = { ...desk.discipline, state: 'closed' };
		desk.open = false;
		await makeWaiting(ctx, copyOf(desk, hub, ctx, 'dev-desk'), tried);
		expect(ctx.store.waiting(key)).toEqual([]);
		expect(desk.discipline.pcs).toEqual([]);
	});

	it('a change made at once replaces a waiting one to a PC; removing a PC still waiting to be paired takes it back', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		const key = copyOf(desk, hub, ctx, 'dev-laptop').key;
		ctx.store.wait(key, { updates: 'auto' });
		await setUpdates(ctx, copyOf(desk, hub, ctx, 'dev-laptop'), 'Discipline', 'ask');
		expect(ctx.store.waiting(key)).toEqual([]);
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.open = true;
		laptop.net.sendInventory();
		await settle();
		ctx.store.wait(key, { link: [{ id: 'dev-other', name: 'other', fingerprint: 'f'.repeat(64), lastAddress: null }] });
		await removePairing(ctx, copyOf(desk, hub, ctx, 'dev-laptop'), 'pc', 'dev-other', null);
		// (taken back, and removed: it may have known it before)
		expect(ctx.store.waiting(key).map((w) => w.change)).toEqual([{ unlink: ['dev-other'] }]);
	});

	it('a phone the open laptop knows already isn’t given a new token while the laptop waits', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		laptop.discipline = { ...laptop.discipline, state: 'running', phones: [PHONE] };
		laptop.open = true;
		laptop.net.sendInventory();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		await expect(addPcPairing(ctx, copyOf(desk, hub, ctx, PHONE.id), copyOf(desk, hub, ctx, 'dev-laptop'))).rejects.toThrow(/knows iPhone already/);
	});
});

describe('Keel settings (Updates, backup)', () => {
	it('this PC’s app, the laptop’s (through its Keel) and the phone (through its connection)', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		const state = phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		await setUpdates(ctx, copyOf(desk, hub, ctx, 'dev-desk'), 'Discipline', 'ask');
		expect(desk.discipline.settings?.updates).toBe('ask');
		await setBackup(ctx, copyOf(desk, hub, ctx, 'dev-laptop'), 'Discipline', '/home/l/b.json');
		expect(laptop.discipline.settings?.backupPath).toBe('/home/l/b.json');
		await setBackup(ctx, copyOf(desk, hub, ctx, 'dev-laptop'), 'Discipline', null);
		expect(laptop.discipline.settings?.backupPath).toBe(null);
		expect(copyOf(desk, hub, ctx, PHONE.id).updates).toBe('auto');
		await setUpdates(ctx, copyOf(desk, hub, ctx, PHONE.id), 'Discipline', 'ask');
		expect(state.updates).toBe('ask');
		expect(copyOf(desk, hub, ctx, PHONE.id).updates).toBe('ask');
	});

	it('an app without keel-settings.json, an old phone, an open app: not changeable, and why', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		desk.discipline = { ...desk.discipline, settings: null };
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }], { renames: false });
		await phoneConnects(desk);
		expect(cantSet(copyOf(desk, hub, ctx, 'dev-desk'), 'Discipline')).toBe('Update Discipline on this PC and open it once to change this here.');
		expect(cantSet(copyOf(desk, hub, ctx, PHONE.id), 'Discipline')).toBe('Update Discipline on iPhone to change this from Keel.');
		laptop.discipline = { ...laptop.discipline, state: 'running' };
		laptop.net.sendInventory();
		await settle();
		// (it waits for it; a Keel there from before doesn't make waiting changes)
		expect(cantSet(copyOf(desk, hub, ctx, 'dev-laptop'), 'Discipline')).toBe('');
		olderKeel(desk);
		expect(cantSet(copyOf(desk, hub, ctx, 'dev-laptop'), 'Discipline')).toBe('Discipline is open on laptop: close it to change this.');
	});

	it('backs up this PC’s apps into one folder, each its own file; one that can’t be changed is said', async () => {
		const { desk, hub, ctx } = await connected();
		const done = await backUpAllTo(ctx, [{ copy: copyOf(desk, hub, ctx, 'dev-desk'), appName: 'Discipline' }], '/backups', async (a, b) => `${a}/${b}`);
		expect(done).toEqual({ skipped: [], waiting: [] });
		expect(desk.discipline.settings?.backupPath).toBe('/backups/discipline-backup.json');
		desk.open = true;
		desk.discipline = { ...desk.discipline, state: 'running' };
		expect(await backUpAllTo(ctx, [{ copy: copyOf(desk, hub, ctx, 'dev-desk'), appName: 'Discipline' }], '/b', async (a, b) => `${a}/${b}`)).toEqual({ skipped: [], waiting: ['Discipline'] });
	});
});

describe('the grid', () => {
	it('this PC’s and the laptop’s copies are on their PCs; a phone is unassigned until it’s assigned, then on its device', async () => {
		const { desk, hub, ctx } = await connected();
		phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		ctx.store.ensurePc('desk', 'desk');
		ctx.store.ensurePc('laptop', 'laptop');
		let grid = gridOf(desk, hub, ctx);
		expect(grid.rows.map((r) => [r.device.name, r.cells[DISCIPLINE]?.copyId])).toEqual([
			['desk', 'dev-desk'],
			['laptop', 'dev-laptop'],
		]);
		expect(grid.unassigned[DISCIPLINE]?.map((c) => c.copyId)).toEqual([PHONE.id]);
		ctx.store.putDevice({ id: 'p1', name: 'iPhone', kind: 'phone' });
		ctx.store.assign(`${DISCIPLINE}/${PHONE.id}`, 'p1');
		grid = gridOf(desk, hub, ctx);
		expect(grid.rows.map((r) => [r.device.name, r.status])).toEqual([
			['desk', 'This PC'],
			['iPhone', 'Connected'],
			['laptop', 'Connected'],
		]);
		// (the apps each PC has: no Install offered for those; this PC installs only if Keel can there)
		expect(grid.rows[0]).toMatchObject({ here: true, installs: false, present: [DISCIPLINE] });
		// (this PC first, whatever the others are named)
		ctx.store.putDevice({ id: 'p1', name: 'Android', kind: 'phone' });
		expect(gridOf(desk, hub, ctx).rows.map((r) => r.device.name)).toEqual(['desk', 'Android', 'laptop']);
		ctx.store.putDevice({ id: 'p1', name: 'iPhone', kind: 'phone' });
		expect(grid.unassigned[DISCIPLINE] ?? []).toEqual([]);
		// the phone gone: shown as seen (from the store); its changes wait for it
		ctx.store.see({ identifier: DISCIPLINE, copyId: PHONE.id, kind: 'phone', name: 'iPhone', dataset: DATASET, pcs: [{ id: 'dev-desk', name: 'desk' }], phones: [] });
		desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'closed', conn: 3 });
		await settle();
		const away = gridOf(desk, hub, ctx).rows.find((r) => r.device.id === 'p1')!.cells[DISCIPLINE]!;
		expect(away.place.at).toBe('away');
		expect(away.locked).toBe('');
	});
});

describe('changes waiting for a phone', () => {
	it('a phone that isn’t connected gets its changes the next time it connects, in the order made', async () => {
		const { desk, hub, ctx } = await connected();
		const state = phone(desk, [{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk);
		ctx.store.see({ identifier: DISCIPLINE, copyId: PHONE.id, kind: 'phone', name: 'iPhone', dataset: DATASET, pcs: [{ id: 'dev-desk', name: 'desk' }], phones: [], updates: 'auto' });
		desk.emit('keel-phone', { identifier: DISCIPLINE, event: 'closed', conn: 3 });
		await settle();
		let away = copyOf(desk, hub, ctx, PHONE.id);
		expect(away.place.at).toBe('away');
		expect(await setUpdates(ctx, away, 'Discipline', 'ask')).toBe('iPhone gets this the next time it connects to Keel.');
		await renameOne(ctx, away, 'Pocket');
		await removePairing(ctx, away, 'pc', 'dev-desk', copyOf(desk, hub, ctx, 'dev-desk'));
		// (a newer Updates choice replaces the one waiting)
		away = copyOf(desk, hub, ctx, PHONE.id);
		await setUpdates(ctx, away, 'Discipline', 'auto');
		expect(ctx.store.waiting(away.key).map((w) => Object.keys(w.change).join())).toEqual(['name', 'remove', 'updates']);
		expect(state.pairings).toEqual([{ pcId: 'dev-desk', name: 'desk' }]);
		await phoneConnects(desk, PHONE.id, 4);
		const tried = new Map<string, number>();
		await makeWaiting(ctx, copyOf(desk, hub, ctx, PHONE.id), tried);
		expect(state).toMatchObject({ name: 'Pocket', pairings: [], updates: 'auto' });
		expect(ctx.store.waiting(away.key)).toEqual([]);
		// (done: nothing of the change is kept)
		expect(Object.values(ctx.store.data.pendingChanges).every((p) => p.done && Object.keys(p.change).length === 0)).toBe(true);
	});

	it('one that fails waits with why until the next connection; the others are made; a newer change replaces it', async () => {
		const { desk, hub, ctx } = await connected();
		const state = phone(desk, [{ pcId: 'dev-desk', name: 'desk' }], { renames: false });
		ctx.store.see({ identifier: DISCIPLINE, copyId: PHONE.id, kind: 'phone', name: 'iPhone', dataset: DATASET, pcs: [{ id: 'dev-desk', name: 'desk' }], phones: [] });
		const away = copyOf(desk, hub, ctx, PHONE.id);
		await renameOne(ctx, away, 'Pocket');
		ctx.store.wait(away.key, { remove: ['dev-desk'] });
		// (shown as it will be)
		expect(copyOf(desk, hub, ctx, PHONE.id)).toMatchObject({ name: 'Pocket', pcs: [] });
		await phoneConnects(desk);
		const tried = new Map<string, number>();
		await makeWaiting(ctx, copyOf(desk, hub, ctx, PHONE.id), tried);
		const waiting = ctx.store.waiting(away.key);
		expect(waiting.map((w) => [Object.keys(w.change).join(), !!w.error])).toEqual([['name', true]]);
		expect(state.pairings).toEqual([]);
		// (not again on the same connection)
		await makeWaiting(ctx, copyOf(desk, hub, ctx, PHONE.id), tried);
		expect(desk.toPhone.filter((m) => (m as KeelMessage).name === 'Pocket')).toHaveLength(1);
		// a change made at once replaces a waiting one of the same field: it can't undo it later
		state.pairings.push({ pcId: 'dev-desk', name: 'desk' });
		ctx.store.wait(away.key, { add: [{ pcId: 'dev-laptop', name: 'laptop' }] });
		ctx.store.wait(away.key, { add: [{ pcId: 'dev-desk', name: 'desk' }] });
		const live = copyOf(desk, hub, ctx, PHONE.id);
		await removePairing(ctx, live, 'pc', 'dev-desk', null);
		await expect(renameOne(ctx, copyOf(desk, hub, ctx, PHONE.id), 'Other')).rejects.toThrow();
		expect(ctx.store.waiting(away.key).map((w) => Object.keys(w.change).join())).toEqual(['name', 'add']);
	});

	it('a done change stays done, whichever Keel tried it later', () => {
		const a = new DeviceStore({ invoke: async () => null as never });
		const id = a.wait('app/phone', { updates: 'ask' }, 1000);
		const b = new DeviceStore({ invoke: async () => null as never });
		b.receive(a.data);
		a.settle(id, null, 2000);
		b.settle(id, 'It didn’t answer.', 5000);
		a.receive(b.data);
		b.receive(a.data);
		expect(a.waiting('app/phone')).toEqual([]);
		expect(b.waiting('app/phone')).toEqual([]);
	});

	it('pairing a phone that isn’t connected: the PC accepts it now, the phone gets it later; cancelled, the PC forgets it again', async () => {
		const { desk, hub, ctx } = await connected();
		desk.discipline = { ...desk.discipline, phones: [] };
		ctx.store.see({ identifier: DISCIPLINE, copyId: PHONE.id, kind: 'phone', name: 'iPhone', dataset: DATASET, pcs: [], phones: [] });
		const away = copyOf(desk, hub, ctx, PHONE.id);
		await addPcPairing(ctx, away, copyOf(desk, hub, ctx, 'dev-desk'));
		expect(desk.discipline.phones.map((p) => p.id)).toEqual([PHONE.id]);
		const [w] = ctx.store.waiting(away.key);
		expect(copyOf(desk, hub, ctx, PHONE.id).pcs).toEqual([{ id: 'dev-desk', name: 'desk' }]);
		const copies = [copyOf(desk, hub, ctx, 'dev-desk')];
		expect(await cancelWaiting(ctx, copyOf(desk, hub, ctx, PHONE.id), w!.id, copies)).toBeNull();
		expect(desk.discipline.phones).toEqual([]);
		// (a PC that knows it already isn't given a new token while the phone is away)
		desk.discipline = { ...desk.discipline, phones: [PHONE] };
		await expect(addPcPairing(ctx, copyOf(desk, hub, ctx, PHONE.id), copyOf(desk, hub, ctx, 'dev-desk'))).rejects.toThrow(/knows iPhone already/);
	});

	it('a phone connected to another Keel: changed through it if that Keel’s version makes waiting changes, else it says to update it', async () => {
		const { desk, laptop, hub, ctx } = await connected();
		const session = { identifier: DISCIPLINE, phoneId: PHONE.id, name: 'iPhone', pairings: [{ pcId: 'dev-desk', name: 'desk' }], dataset: DATASET, updates: 'auto' as const };
		laptop.shared = { ...laptop.shared, sessions: () => [session] };
		laptop.net.sendInventory();
		await settle();
		const there = copyOf(desk, hub, ctx, PHONE.id);
		expect(there.place.at).toBe('peer-phone');
		expect(there.locked).toBe('');
		expect(await setUpdates(ctx, there, 'Discipline', 'ask')).toBeNull();
		expect(ctx.store.waiting(there.key)).toHaveLength(1);
		desk.net.peers = { ...desk.net.peers, laptop: { ...desk.net.peers['laptop']!, appliesPending: false } };
		expect(copyOf(desk, hub, ctx, PHONE.id).locked).toBe('Update Keel on laptop to change it from here.');
	});
});
