/**
 * Each app's sync names, exactly as they are on users' devices and on the wire (golden: an app
 * moving to keel/sync passes these, literally), and that keel/sync uses each one as it is: the
 * phone's identity and pairings under `storageKey` in the apps' shape, the Web Lock, the
 * last-synced times, the QR prefix, the data channel's label, and the first messages to the PC.
 * The phone side runs in Node: IndexedDB from fake-indexeddb, a fake WebRTC (fake-rtc.ts).
 */
import 'fake-indexeddb/auto';
import { clear, entries, get, set } from 'idb-keyval';
import { answerFor, checkNames, parsePairingCode, PhoneSync, SyncManager, type StoredBase, type SyncNames, type SyncWorkspace } from 'keel/sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakePc } from './fake-rtc';
import { itemsFormat } from './helpers';
import { EMPTY, type ItemsData } from './items-format';

/** The apps' names (from their src/lib/sync/*.ts at the commits in fixtures/recorded.json) */
export const APP_NAMES = {
	Discipline: { appName: 'Discipline', codePrefix: 'DS1', channelLabel: 'discipline', storageKey: 'discipline-sync-v1', lockName: 'discipline-sync', lastSyncedKey: 'discipline-last-synced-v1' },
	CashGuard: { appName: 'CashGuard', codePrefix: 'CG1', channelLabel: 'cashguard', storageKey: 'cashguard-sync-v1', lockName: 'cashguard-sync', lastSyncedKey: 'cashguard-last-synced-v1' },
	Cogito: { appName: 'Cogito', codePrefix: 'CO1', channelLabel: 'cogito', storageKey: 'cogito-sync-v1', lockName: 'cogito-sync', lastSyncedKey: 'cogito-last-synced-v1' },
	Clavile: { appName: 'Clavile', codePrefix: 'CL1', channelLabel: 'clavile', storageKey: 'clavile-sync-v1', lockName: 'clavile-sync', lastSyncedKey: 'clavile-last-synced-v1' },
	// (begun on Keel: its names as it passes them)
	Cartula: { appName: 'Cartula', codePrefix: 'CA1', channelLabel: 'cartula', storageKey: 'cartula-sync-v1', lockName: 'cartula-sync', lastSyncedKey: 'cartula-last-synced-v1' },
} as const satisfies Record<string, SyncNames>;
/** Their format versions (`hello.format`) */
const VERSIONS = { Discipline: 3, CashGuard: 'cgt_0.6.0', Cogito: 4, Clavile: 1, Cartula: 1 } as const;

const PC_ID = '00000000000000aa';
const PHONE_ID = '0123456789abcdef';
const FINGERPRINT = 'ab'.repeat(32);
const TOKEN = 'cd'.repeat(32);
const NOW = 1_796_000_000_000;

/** A workspace in memory */
class MemoryWorkspace implements SyncWorkspace<ItemsData> {
	working: ItemsData = EMPTY;
	bases = new Map<string, StoredBase<ItemsData>>();
	forgotten: string[] = [];
	current() {
		return this.working;
	}
	async transact<T>(peer: string, change: (working: ItemsData, base: StoredBase<ItemsData> | null) => { working: ItemsData; base: StoredBase<ItemsData> | null; value: T }) {
		const r = change(this.working, this.bases.get(peer) ?? null);
		this.working = r.working;
		if (r.base) this.bases.set(peer, r.base);
		return r.value;
	}
	onChange() {
		return () => {};
	}
	async forgetPeer(peer: string) {
		this.forgotten.push(peer);
	}
}

let locks: string[];
let storage: Map<string, string>;
let pc: FakePc;
const stops: (() => void)[] = [];

beforeEach(async () => {
	await clear();
	locks = [];
	storage = new Map();
	pc = new FakePc();
	pc.install();
	vi.spyOn(Date, 'now').mockReturnValue(NOW);
	vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone)', locks: { request: (name: string, run: () => Promise<void>) => (locks.push(name), run()) } });
	vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} });
	vi.stubGlobal('addEventListener', () => {});
	vi.stubGlobal('removeEventListener', () => {});
	vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
});

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function phoneOf(app: keyof typeof APP_NAMES) {
	const workspace = new MemoryWorkspace();
	const phone = new PhoneSync({ workspace, format: itemsFormat(VERSIONS[app]), names: APP_NAMES[app], report: () => {} });
	stops.push(await phone.start());
	await vi.waitFor(() => expect(phone.canChange).toBe(true));
	return { phone, workspace };
}

const code = (prefix: string) => `${prefix}|192.168.1.20|47680|pcufrag1|pcpassword0123456789abcd|${FINGERPRINT}|SecretSecret12345678|${PC_ID}`;

/** A stored value as the apps' phone-sync.svelte.ts wrote it */
const storedPairing = { ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: FINGERPRINT, pcId: PC_ID, name: 'Desk', token: TOKEN, pairedAt: 1_700_000_000_000 };

for (const app of Object.keys(APP_NAMES) as (keyof typeof APP_NAMES)[]) {
	const names = APP_NAMES[app];
	describe(app, () => {
		it('the first start makes the device under its key, and takes its lock', async () => {
			const { phone } = await phoneOf(app);
			const stored = await entries();
			expect(stored.map(([key]) => key)).toEqual([names.storageKey]);
			expect(stored[0]![1]).toEqual({ device: { id: expect.stringMatching(/^[0-9a-f]{16}$/), name: 'iPhone' }, pairings: [] });
			expect(phone.device).toEqual((stored[0]![1] as { device: unknown }).device);
			expect(locks).toEqual([names.lockName]);
		});

		it("reads the stored pairings in the apps' shape and writes them back alike", async () => {
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [storedPairing] });
			const { phone, workspace } = await phoneOf(app);
			expect(phone.device).toEqual({ id: PHONE_ID, name: 'My iPhone' });
			expect(phone.pairings).toEqual([storedPairing]);
			await phone.rename('  Renamed  ');
			expect(JSON.stringify(await get(names.storageKey))).toBe(JSON.stringify({ device: { id: PHONE_ID, name: 'Renamed' }, pairings: [storedPairing] }));
			await phone.forget(PC_ID);
			expect(await get(names.storageKey)).toEqual({ device: { id: PHONE_ID, name: 'Renamed' }, pairings: [] });
			expect(workspace.forgotten).toEqual([PC_ID]);
		});

		it('pairs: its QR prefix, its data channel, the answer and first message the PC expects, the pairing stored as before, plus its addresses', async () => {
			const { phone } = await phoneOf(app);
			phone.setEnabled(true);
			const parsed = parsePairingCode(code(names.codePrefix), names.codePrefix)!;
			expect(parsed).not.toBeNull();
			for (const other of Object.values(APP_NAMES)) if (other !== names) expect(parsePairingCode(code(other.codePrefix), names.codePrefix)).toBeNull();
			expect(await phone.pair(parsed)).toBe('Desk');
			const [connection] = pc.connections;
			expect(connection!.channel!.label).toBe(names.channelLabel);
			expect(connection!.channel!.options).toEqual({ negotiated: true, id: 0 });
			expect(connection!.answer).toBe(answerFor(parsed, connection!.offer));
			expect(connection!.frames[0]).toBe(`.{"t":"pair","secret":"SecretSecret12345678","id":"${phone.device!.id}","name":"iPhone"}`);
			const stored = await get(names.storageKey);
			expect(JSON.stringify(stored)).toBe(
				JSON.stringify({
					device: phone.device,
					pairings: [
						{
							...{ ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: FINGERPRINT, pcId: PC_ID, name: 'Desk', token: 'ab'.repeat(32), pairedAt: NOW },
							// (since 2026-12-13: where the PC can be reached)
							addresses: [{ address: '192.168.1.20:47680', lastUsed: NOW / 1000, lastSeen: NOW / 1000 }],
						},
					],
					// (since 2026-12-13: for "sync when the app starts: as last time")
					lastEnabled: true,
				}),
			);
			// then the sync starts: the phone introduces itself with the app's format version
			await vi.waitFor(() => expect(connection!.messages).toHaveLength(2));
			expect(connection!.messages[1]).toBe(JSON.stringify({ type: 'hello', protocol: 1, format: VERSIONS[app], device: { id: phone.device!.id, name: 'iPhone', kind: 'phone' } }));
			expect(phone.status).toBe('connected');
		});

		it('connects to a paired PC with its token', async () => {
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [storedPairing] });
			const { phone } = await phoneOf(app);
			phone.setEnabled(true);
			await vi.waitFor(() => expect(phone.status).toBe('connected'));
			expect(pc.connections[0]!.frames[0]).toBe(`.{"t":"auth","id":"${PHONE_ID}","token":"${TOKEN}","name":"My iPhone"}`);
			expect(phone.connectedTo).toBe(PC_ID);
		});

		it('connects to every address of a pairing stored before at once, and learns the addresses the PC tells', async () => {
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [storedPairing] });
			pc.reply = () => ({ t: 'ok', id: PC_ID, name: 'Desk', addresses: ['192.168.1.20:47680', '100.64.0.7:47680', '8.8.8.8:47680'] });
			const { phone } = await phoneOf(app);
			phone.setEnabled(true);
			await vi.waitFor(() => expect(phone.status).toBe('connected'));
			const pairing = phone.pairings[0]!;
			expect(pairing.addresses!.map((a) => a.address)).toEqual(['192.168.1.20:47680', '100.64.0.7:47680']);
			// next time both are offered, home first
			phone.setEnabled(false);
			phone.setEnabled(true);
			await vi.waitFor(() => expect(pc.connections).toHaveLength(2));
			expect(pc.connections[1]!.answer!.match(/^a=candidate:.*$/gm)).toEqual(['a=candidate:1 1 udp 2130706431 192.168.1.20 47680 typ host', 'a=candidate:2 1 udp 2130706175 100.64.0.7 47680 typ host']);
		});

		it('logs every address it tries at once, and the one it connected over (not the one used before)', async () => {
			const { log } = await import('keel/log');
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [{ ...storedPairing, addresses: [{ address: '192.168.1.20:47680', lastUsed: 5, lastSeen: 5 }, { address: '100.64.0.7:47680', lastUsed: 0, lastSeen: 5 }] }] });
			pc.reply = () => ({ t: 'ok', id: PC_ID, name: 'Desk', via: '100.64.0.7:47680' });
			const { phone } = await phoneOf(app);
			phone.setEnabled(true);
			await vi.waitFor(() => expect(phone.status).toBe('connected'));
			const messages = log.entries.map((e) => e.message);
			expect(messages).toContain('Connecting to Desk (192.168.1.20:47680, 100.64.0.7:47680: all at once)');
			expect(messages.some((m) => /^Connected to Desk \(100\.64\.0\.7:47680\) in \d+ ms$/.test(m))).toBe(true);
		});

		it('the user sets an address’s priority and pin, removes one, and a waiting one takes its place', async () => {
			const full = Array.from({ length: 8 }, (_, i) => ({ address: `192.168.1.${i + 1}:47680`, lastUsed: 0, lastSeen: 1, pinned: true }));
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [{ ...storedPairing, addresses: full, waitingAddress: '100.64.0.7:47680' }] });
			const { phone } = await phoneOf(app);
			await vi.waitFor(() => expect(phone.pairings).toHaveLength(1));
			await expect(phone.setAddress(PC_ID, '192.168.1.1:47680', 1.5, true)).rejects.toThrow('whole number');
			await expect(phone.setAddress(PC_ID, '10.9.9.9:1', 3, true)).rejects.toThrow('isn’t known');
			await phone.setAddress(PC_ID, '192.168.1.1:47680', 3, true);
			expect(phone.pairings[0]!.addresses![0]).toEqual({ address: '192.168.1.1:47680', lastUsed: 0, lastSeen: 1, pinned: true, priority: 3 });
			expect(phone.pairings[0]!.waitingAddress).toBe('100.64.0.7:47680');
			await phone.removeAddress(PC_ID, '192.168.1.2:47680');
			expect(phone.pairings[0]!.addresses!.map((a) => a.address)).toContain('100.64.0.7:47680');
			expect('waitingAddress' in phone.pairings[0]!).toBe(false);
			expect((await get<{ pairings: { addresses: unknown[] }[] }>(names.storageKey))!.pairings[0]!.addresses).toHaveLength(8);
		});

		it('turns sync on at the start if the user chose so (always, or as last time)', async () => {
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [storedPairing], startup: 'last', lastEnabled: true });
			const { phone } = await phoneOf(app);
			await vi.waitFor(() => expect(phone.enabled).toBe(true));
			expect(phone.startup).toBe('last');
			phone.setEnabled(false);
			await vi.waitFor(async () => expect((await get<{ lastEnabled?: boolean }>(names.storageKey))!.lastEnabled).toBeUndefined());
			await phone.setStartup('on');
			expect((await get<{ startup?: string }>(names.storageKey))!.startup).toBe('on');
		});

		it('keeps sync off at the start without a choice (as always)', async () => {
			await set(names.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [storedPairing], lastEnabled: true });
			const { phone } = await phoneOf(app);
			await vi.waitFor(() => expect(phone.canChange).toBe(true));
			expect(phone.enabled).toBe(false);
		});

		it('keeps the last-synced times under its key', async () => {
			storage.set(names.lastSyncedKey, JSON.stringify({ [PC_ID]: 5 }));
			const manager = new SyncManager({ workspace: new MemoryWorkspace(), format: itemsFormat(VERSIONS[app]), names, report: () => {} }, () => ({ id: PHONE_ID, name: 'x', kind: 'phone' }));
			expect(manager.lastSynced).toEqual({ [PC_ID]: 5 });
			manager.forgetDevice(PC_ID);
			expect([...storage]).toEqual([[names.lastSyncedKey, '{}']]);
		});
	});
}

it('refuses empty names (a key shared with other apps)', () => {
	expect(() => checkNames({ ...APP_NAMES.Discipline, storageKey: '' })).toThrow('storageKey');
	expect(() => new PhoneSync({ workspace: new MemoryWorkspace(), format: itemsFormat(3), names: { ...APP_NAMES.Discipline, codePrefix: ' ' }, report: () => {} })).toThrow('codePrefix');
});

it('the paired PCs are tried at once, the one used last first: one that’s off doesn’t hold up the others', async () => {
	const laptop = { ...storedPairing, ip: '192.168.1.21', pcId: '00000000000000bb', name: 'Laptop', token: 'cd'.repeat(32) };
	const desk = { ...storedPairing, addresses: [{ address: '192.168.1.20:47680', lastUsed: NOW - 1000, lastSeen: NOW - 1000 }] };
	pc.idFor = (answer) => (answer.includes(' 192.168.1.21 ') ? '00000000000000bb' : PC_ID);
	// the laptop is off: listed first, but Desk was used last
	pc.unreachableIps.add('192.168.1.21');
	await set(APP_NAMES.Discipline.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [laptop, desk] });
	const { phone } = await phoneOf('Discipline');
	phone.setEnabled(true);
	await vi.waitFor(() => expect(phone.status).toBe('connected'));
	expect(phone.connectedTo).toBe(PC_ID);
	expect(pc.connections.map((c) => c.answer?.includes(' 192.168.1.20 '))).toEqual([true]);
	// neither used before, the first one off: the next one starts a moment later, not after its timeout
	phone.setEnabled(false);
	await set(APP_NAMES.Discipline.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [laptop, storedPairing] });
	const again = await phoneOf('Discipline');
	const started = performance.now();
	again.phone.setEnabled(true);
	await vi.waitFor(() => expect(again.phone.status).toBe('connected'), { timeout: 5000 });
	expect(again.phone.connectedTo).toBe(PC_ID);
	expect(performance.now() - started).toBeLessThan(5000);
});

it('two PCs that both answer: one is kept, the other’s connection is closed', async () => {
	const laptop = { ...storedPairing, ip: '192.168.1.21', pcId: '00000000000000bb', name: 'Laptop', token: 'cd'.repeat(32) };
	pc.idFor = (answer) => (answer.includes(' 192.168.1.21 ') ? '00000000000000bb' : PC_ID);
	await set(APP_NAMES.Discipline.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [laptop, storedPairing] });
	const { phone } = await phoneOf('Discipline');
	phone.setEnabled(true);
	await vi.waitFor(() => expect(phone.status).toBe('connected'));
	await new Promise((r) => setTimeout(r, 2000));
	expect(phone.connectedTo).toBe('00000000000000bb');
	expect(pc.connections.filter((c) => c.connectionState !== 'closed')).toHaveLength(1);
});

it("a PC that can't be reached: the message names the app", async () => {
	pc.unreachable = true;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		const { connectToPc } = await import('keel/sync');
		const attempt = connectToPc(parsePairingCode(code('CO1'), 'CO1')!, { t: 'pair', secret: 'x', id: 'y', name: 'z' }, APP_NAMES.Cogito);
		const failed = expect(attempt).rejects.toThrow('The PC can’t be reached. Is Cogito running there, and is this device on the same network?');
		await vi.advanceTimersByTimeAsync(15_000);
		await failed;
	} finally {
		vi.useRealTimers();
	}
});

it('tells a PC what it knows of its other PCs, learns what that PC knows of them, and a removal travels too', async () => {
	const LAPTOP = '00000000000000bb';
	const laptop = { ...storedPairing, ip: '192.168.1.21', pcId: LAPTOP, name: 'Laptop', token: 'cd'.repeat(32), addresses: [{ address: '192.168.1.21:47690', lastUsed: 5, lastSeen: 5 }, { address: '192.168.1.99:47690', lastUsed: 0, lastSeen: 3 }], port: 47690 };
	pc.idFor = (answer) => (answer.includes(' 192.168.1.21 ') ? LAPTOP : PC_ID);
	pc.unreachableIps.add('192.168.1.21');
	pc.unreachableIps.add('192.168.1.99');
	pc.unreachableIps.add('100.64.0.8');
	pc.reply = () => ({ t: 'ok', id: PC_ID, name: 'Desk', known: [{ id: LAPTOP, ips: [{ ip: '100.64.0.8', seen: 9 }, { ip: '192.168.1.99', seen: 0, gone: 4 }] }, { id: PC_ID, ips: [{ ip: '10.9.9.9', seen: 9 }] }] });
	await set(APP_NAMES.Discipline.storageKey, { device: { id: PHONE_ID, name: 'My iPhone' }, pairings: [laptop, storedPairing] });
	const { phone } = await phoneOf('Discipline');
	// the user removed an address of the laptop here: a tombstone, told to the PCs
	await phone.removeAddress(LAPTOP, '192.168.1.21:47690');
	expect(phone.pairings[0]!.gone).toEqual([{ ip: '192.168.1.21', at: NOW / 1000 }]);
	phone.setEnabled(true);
	await vi.waitFor(() => expect(phone.connectedTo).toBe(PC_ID), { timeout: 5000 });
	const first = JSON.parse(pc.connections.find((c) => c.answer?.includes(' 192.168.1.20 '))!.messages[0]!) as { known: unknown };
	expect(first.known).toEqual([
		{
			id: LAPTOP,
			ips: [
				{ ip: '192.168.1.99', seen: 3 },
				{ ip: '192.168.1.21', seen: 0, gone: NOW / 1000 },
			],
		},
	]);
	// Desk knew the laptop's Tailscale address (on the laptop's port here) and that one was removed; what it says of itself is ignored
	await vi.waitFor(() => expect(phone.pairings[0]!.addresses!.map((a) => a.address)).toEqual(['100.64.0.8:47690']));
	expect(phone.pairings[0]!.gone).toEqual([
		{ ip: '192.168.1.21', at: NOW / 1000 },
		{ ip: '192.168.1.99', at: 4 },
	]);
	expect(phone.pairings[1]!.addresses!.map((a) => a.address)).toEqual(['192.168.1.20:47680']);
	// a user's order here is newer than anything before: told with the knowledge
	await phone.orderAddresses(LAPTOP, ['100.64.0.8:47690']);
	expect(phone.pairings[0]!.reachAt).toBe(NOW);
});
