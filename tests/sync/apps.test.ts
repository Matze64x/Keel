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

		it('pairs: its QR prefix, its data channel, the answer and first message the PC expects, the pairing stored as before', async () => {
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
					pairings: [{ ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: FINGERPRINT, pcId: PC_ID, name: 'Desk', token: 'ab'.repeat(32), pairedAt: NOW }],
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

it("a PC that can't be reached: the message names the app", async () => {
	pc.unreachable = true;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		const { connectToPc } = await import('keel/sync');
		const attempt = connectToPc(parsePairingCode(code('CO1'), 'CO1')!, { t: 'pair', secret: 'x', id: 'y', name: 'z' }, APP_NAMES.Cogito);
		const failed = expect(attempt).rejects.toThrow('The PC can’t be reached. Is Cogito running there, on the same network?');
		await vi.advanceTimersByTimeAsync(15_000);
		await failed;
	} finally {
		vi.useRealTimers();
	}
});
