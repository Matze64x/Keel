/**
 * keel/sync's desktop side (DesktopSync, Devices, SyncSwitch) in the demo app (`/?sync`), in a
 * normal browser against a fake Tauri backend (as the apps' desktop-sync.spec.ts): the Rust side's
 * commands and events are faked with the names the apps' desktop builds have, and a phone's side of
 * the sync runs here in the test (`PeerSession`), connected through the fake's `sync_send` command
 * and `sync-message` events.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { makeProfile } from 'keel/test/playwright';
import { addNote, EMPTY, FORMAT_VERSION, mergeNotes, parseNotes, serializeNotes, summarizeNotes, totalNoteChanges, type NoteChanges, type NotesData } from '../../demo/src/notes';
import type { Dataset, DeviceInfo, StoredBase, SyncFormat, SyncMessage } from 'keel/sync/core';
import { runnerImport } from 'vite';

// (Node doesn't load TypeScript from node_modules: an app's test loads Keel's through Vite, so this one does too)
const { PeerSession } = (await runnerImport<typeof import('keel/sync/core')>('keel/sync/core')).module;

/** The dialog's own status lines and alerts, not the notices (which move into an open dialog, see Notices) */
const own = (locator: Locator) => locator.and(locator.page().locator(':not(.notices *)'));

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');

const format: SyncFormat<NotesData, NoteChanges> = { version: FORMAT_VERSION, parse: parseNotes, serialize: serializeNotes, merge: mergeNotes, summarize: summarizeNotes, total: totalNoteChanges };

const PC_ID = '00000000000000aa';
const PHONE_ID = '0123456789abcdef';
/** Another PC, with a lower id than this one: it merges, this PC is its client */
const LAPTOP_ID = '0000000000000011';

interface Fake {
	phones: { id: string; name: string; pairedAt: number }[];
	pcs: { id: string; name: string; pairedAt: number; refused?: boolean; addresses?: unknown[]; connectedAddress?: string | null; waitingAddress?: string | null }[];
	found: { id: string; name: string }[];
	blocked: { id: string; name: string; kind: string; blockedAt: number }[];
	calls: string[];
	name: string;
	enabled: boolean;
	startup: string;
	lastEnabled: boolean;
	refuseRequests: boolean;
	emit(event: string, payload: unknown): void;
}

async function installFakeTauri(page: Page) {
	await page.addInitScript(
		({ pcId }) => {
			const callbacks: Record<number, (payload: unknown) => void> = {};
			const listeners = new Map<number, string>();
			let nextId = 1;
			/** The app's files as Keel holds them (the crate's store: JSON text, revisions kept per key) */
			const store = { opened: false, values: {} as Record<string, string>, revisions: {} as Record<string, number> };
			const keelStore = (command: string, args: Record<string, unknown>): unknown => {
				fake.calls.push(`keel store ${command}`);
				if (command === 'keel_client') return { v: 1 };
				if (command === 'workspace_open') return { fresh: !store.opened && (store.opened = true) };
				if (command === 'workspace_read') {
					const { keys, prefixes } = args as { keys: string[]; prefixes: string[] };
					const sorted = Object.entries(store.values).sort(([a], [b]) => (a < b ? -1 : 1));
					return { values: Object.fromEntries(keys.filter((k) => k in store.values).map((k) => [k, store.values[k]])), ranges: Object.fromEntries(prefixes.map((p) => [p, sorted.filter(([k]) => k.startsWith(p))])) };
				}
				const { check, ops } = args as { check: { key: string; revision: number }; ops: ({ put: string; value: string; revision?: number } | { delete: string } | { deletePrefix: string })[] };
				if ((store.revisions[check.key] ?? 0) !== check.revision) throw 'keel:stale';
				for (const op of ops) {
					if ('put' in op) {
						store.values[op.put] = op.value;
						if (op.revision === undefined) delete store.revisions[op.put];
						else store.revisions[op.put] = op.revision;
					} else if ('delete' in op) delete store.values[op.delete];
					else for (const k of Object.keys(store.values)) if (k.startsWith(op.deletePrefix)) delete store.values[k];
				}
				return null;
			};
			const fake = {
				store,
				phones: [] as { id: string; name: string; pairedAt: number }[],
				pcs: [] as { id: string; name: string; pairedAt: number; refused?: boolean; addresses?: unknown[] }[],
				found: [] as { id: string; name: string }[],
				blocked: [] as { id: string; name: string; kind: string; blockedAt: number }[],
				calls: [] as string[],
				name: 'Desk',
				enabled: false,
				// (the choice saved on the PC's side: a test sets it before reloading)
				startup: sessionStorage.getItem('fake-startup') ?? 'off',
				lastEnabled: false,
				refuseRequests: false,
				emit: (event: string, payload: unknown) => listeners.forEach((name, id) => name === event && callbacks[id]?.({ event, id, payload })),
			};
			const info = () => ({
				deviceId: pcId,
				name: fake.name,
				enabled: fake.enabled,
				address: fake.enabled ? '10.0.0.2:47680' : null,
				addresses: fake.enabled ? ['10.0.0.2:47680'] : [],
				refuseRequests: fake.refuseRequests,
				startup: fake.startup,
				lastEnabled: fake.lastEnabled,
			});
			const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
				data_location: () => ['/home/me/.local/share/keel.demo', false],
				sync_start: () => (fake.calls.push('start'), info()),
				// (the real bridge hands over a fresh copy each time)
				sync_phones: () => JSON.parse(JSON.stringify(fake.phones)),
				sync_pairing_start: () => ({ payload: `KD1|10.0.0.2|47680|u|p|${'ab'.repeat(32)}|secret|${pcId}`, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', seconds: 300 }),
				sync_pairing_stop: () => void fake.calls.push('pairing_stop'),
				sync_forget: ({ phoneId }) => {
					fake.calls.push(`forget ${phoneId}`);
					fake.phones = fake.phones.filter((p) => p.id !== phoneId);
				},
				sync_rename: ({ name }) => ((fake.name = name as string), info()),
				sync_set_enabled: ({ enabled }) => (fake.calls.push(`enabled ${enabled}`), (fake.enabled = enabled as boolean), info()),
				sync_pcs: () => JSON.parse(JSON.stringify({ paired: fake.pcs, found: fake.found })),
				sync_pc_pair: ({ peerId }) => void fake.calls.push(`pair ${peerId}`),
				sync_pc_pair_confirm: ({ code }) => void fake.calls.push(`confirm ${code}`),
				sync_pc_pairing_allowed: ({ allowed }) => void fake.calls.push(`allowed ${allowed}`),
				sync_pc_pair_cancel: () => void fake.calls.push('cancel'),
				sync_pc_answer: ({ code, answer }) => void fake.calls.push(`answer ${code} ${answer}`),
				sync_pc_address_set: ({ peerId, address, priority, pinned }) => void fake.calls.push(`address ${peerId} ${address} ${priority} ${pinned}`),
				sync_pc_address_remove: ({ peerId, address }) => void fake.calls.push(`remove address ${peerId} ${address}`),
				sync_retry: () => void fake.calls.push('retry'),
				sync_pc_address_put: ({ peerId, ip, replacing }) => void fake.calls.push(`put address ${peerId} ${ip} ${replacing}`),
				sync_pc_addresses_order: ({ peerId, addresses }) => void fake.calls.push(`order ${peerId} ${(addresses as string[]).join(' ')}`),
				sync_blocked: () => JSON.parse(JSON.stringify(fake.blocked)),
				sync_unblock: ({ id }) => {
					fake.calls.push(`unblock ${id}`);
					fake.blocked = fake.blocked.filter((b) => b.id !== id);
				},
				sync_set_refuse_requests: ({ refuse }) => (fake.calls.push(`refuse ${refuse}`), (fake.refuseRequests = refuse as boolean), info()),
				sync_set_startup: ({ startup }) => (fake.calls.push(`startup ${startup}`), (fake.startup = startup as string), info()),
				sync_pc_ask_again: ({ peerId }) => {
					fake.calls.push(`ask again ${peerId}`);
					fake.pcs = fake.pcs.map((p) => (p.id === peerId ? { ...p, refused: false } : p));
				},
				sync_forget_pc: ({ peerId }) => {
					fake.calls.push(`forget pc ${peerId}`);
					fake.pcs = fake.pcs.filter((p) => p.id !== peerId);
				},
				// the phone's side runs in the test
				sync_send: ({ conn, text }) => (window as never as { __toPhone: (conn: number, text: string) => Promise<void> }).__toPhone(conn as number, text as string),
				sync_close: ({ conn }) => void fake.calls.push(`close ${conn}`),
				sync_set_profiles: ({ profiles }) => (fake.calls.push(`profiles ${(profiles as { name: string }[]).map((p) => p.name).join(',')}`), info()),
				// (Keel's desktop app's link; Keel syncing for the app answers its calls as the app's Rust side would)
				keel_local_send: ({ text }) => {
					fake.calls.push(`keel ${text as string}`);
					const m = JSON.parse(text as string) as { t: string; id?: number; command?: string; args?: Record<string, unknown> };
					const reply = (message: unknown) => setTimeout(() => fake.emit('keel-local', { event: 'message', text: JSON.stringify(message) }));
					// (a Keel that knows clients holds the app's data: `fake-keel-client`; an older one doesn't know the commands)
					if (m.t === 'call' && (m.command === 'keel_client' || m.command!.startsWith('workspace_'))) {
						if (!sessionStorage.getItem('fake-keel-client')) return reply({ t: 'reply', id: m.id, ok: false, error: `unknown command ${m.command}` });
						try {
							reply({ t: 'reply', id: m.id, ok: true, value: keelStore(m.command!, m.args ?? {}) });
						} catch (e) {
							reply({ t: 'reply', id: m.id, ok: false, error: String(e) });
						}
						return;
					}
					if (m.t === 'call') {
						const command = commands[m.command === 'sync_start' ? 'sync_start' : m.command!];
						try {
							reply({ t: 'reply', id: m.id, ok: true, value: command ? (command(m.args ?? {}) ?? null) : null });
						} catch (e) {
							reply({ t: 'reply', id: m.id, ok: false, error: String(e) });
						}
					}
				},
				keel_settings_read: () => (sessionStorage.getItem('fake-keel-syncs') ? JSON.stringify({ keelSyncs: true }) : null),
				// (Keel linked before the window listened: set by a test before loading)
				keel_local_linked: () => (window as never as { __keelLinked?: boolean }).__keelLinked === true,
				'plugin:event|listen': ({ event, handler }) => (listeners.set(handler as number, event as string), handler),
				'plugin:event|unlisten': ({ eventId }) => void listeners.delete(eventId as number),
			};
			Object.assign(window, {
				fake,
				__TAURI_INTERNALS__: {
					metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
					invoke: async (cmd: string, args: Record<string, unknown>) => {
						const command = commands[cmd];
						if (!command) throw `unknown command ${cmd}`;
						return command(args);
					},
					transformCallback: (callback: (payload: unknown) => void) => {
						const id = nextId++;
						callbacks[id] = callback;
						return id;
					},
				},
				__TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
			});
		},
		{ pcId: PC_ID },
	);
}

const emit = (page: Page, event: string, payload: unknown) => page.evaluate(([event, payload]) => (window as never as { fake: Fake }).fake.emit(event as string, payload), [event, payload] as const);
/** The header's sync switch, and its text (the sync state) */
const syncSwitch = (page: Page) => page.getByRole('switch', { name: 'Sync' });
const syncState = (page: Page) => page.locator('header .sync');

/** Turns networking on (it's off at every start) */
async function turnOn(page: Page) {
	await syncSwitch(page).check();
	await expect.poll(async () => (await fake(page)).calls).toContain('enabled true');
}

/** Opens Settings, which has the Devices section */
async function openDevices(page: Page) {
	await page.getByRole('button', { name: 'Settings' }).click();
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	await dialog.getByRole('button', { name: 'Sync' }).click();
	return dialog;
}

const fake = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify((window as never as { fake: Fake }).fake)) as Fake);

/** Another device (a phone, or a PC that merges): its side of the sync with an in-memory store */
class Phone {
	working: NotesData = EMPTY;
	bases = new Map<string, StoredBase<NotesData>>();
	session: InstanceType<typeof PeerSession<NotesData, NoteChanges>>;
	errors: string[] = [];
	/** Messages to the PC go one after the other (separate page calls could overtake each other) */
	#chain: Promise<unknown> = Promise.resolve();

	/** Its data set, if it's on a version with data sets (`withDataset`) */
	dataset: Dataset | null = null;

	constructor(page: Page, conn: number, self: DeviceInfo = { id: PHONE_ID, name: 'My iPhone', kind: 'phone' }, { withDataset = false } = {}) {
		this.session = new PeerSession({
			self,
			merger: self.kind === 'pc',
			format,
			appName: 'Demo',
			peerId: PC_ID,
			store: {
				current: () => this.working,
				transact: async (peer, change) => {
					const r = change(this.working, this.bases.get(peer) ?? null);
					this.working = r.working;
					if (r.base) this.bases.set(peer, r.base);
					if (r.dataset) this.dataset = r.dataset;
					return r.value;
				},
				...(withDataset
					? {
							ensureDataset: async (name: string) => (this.dataset ??= { id: 'phone-set', name, renamedAt: 0 }),
							isEmpty: (d: NotesData) => d.notes.length === 0,
						}
					: {}),
			},
			// (a message still on its way when the test ends goes nowhere)
			send: (message) => void (this.#chain = this.#chain.then(() => emit(page, 'sync-message', { conn, text: JSON.stringify(message) })).catch(() => undefined)),
			onFailed: (e) => this.errors.push(e.message),
		});
	}
}

test.beforeEach(async ({ page }) => {
	await installFakeTauri(page);
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeVisible();
	await expect.poll(async () => (await fake(page)).calls).toContain('start');
});

async function add(page: Page, text: string) {
	// (a new install has no profile: the first note needs one, made as the user would)
	await expect(page.getByLabel('New note').or(page.getByRole('region', { name: 'New profile' }))).toBeVisible();
	if (await page.getByRole('region', { name: 'New profile' }).isVisible()) await makeProfile(page);
	await page.getByLabel('New note').fill(text);
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page).filter({ hasText: text })).toBeVisible();
}

/** The PC's notes (as the apps' tests import a fixture) */
async function importFixture(page: Page) {
	for (const text of ['Run', 'Read', 'Write']) await add(page, text);
	await expect(notes(page)).toHaveCount(3);
}

test('pairing a phone: the code shows until the phone paired, then it is listed', async ({ page }) => {
	await turnOn(page);
	const dialog = await openDevices(page);
	await expect(dialog).toContainText('No phones paired.');
	await dialog.getByRole('button', { name: 'Pair a phone' }).click();
	await expect(dialog.getByLabel('Pairing code')).toBeVisible();
	await expect(dialog).toContainText('Valid for');

	await page.evaluate(() => (window as never as { fake: Fake }).fake.phones.push({ id: '0123456789abcdef', name: 'My iPhone', pairedAt: 0 }));
	await emit(page, 'sync-paired', { phoneId: PHONE_ID, phoneName: 'My iPhone' });
	await expect(own(dialog.getByRole('status'))).toContainText('Paired with My iPhone.');
	await expect(dialog.getByLabel('Pairing code')).toBeHidden();
	await expect(dialog.getByText('My iPhone', { exact: true })).toBeVisible();
	await expect(dialog.getByText('not connected')).toBeVisible();

	// removing needs a second click
	await dialog.getByRole('button', { name: 'Remove' }).click();
	await dialog.getByRole('button', { name: 'Remove for good' }).click();
	await expect(dialog).toContainText('No phones paired.');
	expect((await fake(page)).calls).toContain(`forget ${PHONE_ID}`);
});

test('renaming this PC', async ({ page }) => {
	const dialog = await openDevices(page);
	await expect(dialog.getByLabel('Name')).toHaveValue('Desk');
	await dialog.getByLabel('Name').fill('Office PC');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(own(dialog.getByRole('status'))).toContainText('Name saved');
	expect((await fake(page)).name).toBe('Office PC');
});

test('a connected phone syncs with the PC both ways, in order, and the header says so', async ({ page }) => {
	await importFixture(page);
	await turnOn(page);
	const phone = new Phone(page, 7);
	phone.working = addNote(EMPTY, 'Added on the phone', 1_900_000_000_000);
	// messages from the PC go to the phone in the order they were sent
	const received: SyncMessage[] = [];
	await page.exposeBinding('__toPhone', async (_source, conn: number, text: string) => {
		expect(conn).toBe(7);
		const message = JSON.parse(text) as SyncMessage;
		received.push(message);
		phone.session.receive(message);
	});
	await emit(page, 'sync-connected', { conn: 7, peerId: PHONE_ID, peerName: 'My iPhone', kind: 'phone' });
	phone.session.start();

	await expect(notes(page)).toHaveCount(4);
	await expect.poll(() => phone.working.notes.length).toBe(4);
	await expect(syncState(page)).toHaveText('1 connected');
	await expect(page.getByRole('status')).toContainText('Synced with My iPhone. Notes: 1 added.');
	expect(received[0]!.type).toBe('hello');

	// an edit on the PC reaches the phone
	await add(page, 'Added at the desk');
	await expect.poll(() => phone.working.notes.some((h) => h.text === 'Added at the desk')).toBe(true);

	// the phone goes away
	await emit(page, 'sync-closed', 7);
	await expect(syncState(page)).toHaveText('Sync on');
	expect(phone.errors).toEqual([]);
});

test('pairing with another PC: both compare the code, then it is listed', async ({ page }) => {
	await page.evaluate((id) => ((window as never as { fake: Fake }).fake.found = [{ id, name: 'Laptop' }]), LAPTOP_ID);
	await turnOn(page);
	const dialog = await openDevices(page);
	const onNetwork = dialog.getByRole('list', { name: 'PCs on this network' });
	await expect(onNetwork).toContainText('Laptop');
	await onNetwork.getByRole('button', { name: 'Pair' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`pair ${LAPTOP_ID}`);

	await emit(page, 'sync-pc-pairing', { state: 'code', code: '123 456', peerId: LAPTOP_ID, peerName: 'Laptop', incoming: false });
	const pairing = dialog.getByRole('group', { name: 'Pairing with Laptop' });
	await expect(pairing.getByLabel('Code')).toHaveText('123 456');
	await pairing.getByRole('button', { name: 'Same code' }).click();
	await expect(pairing.getByRole('button', { name: 'Waiting for Laptop…' })).toBeDisabled();
	// (with the code seen: it never confirms another pairing's code)
	expect((await fake(page)).calls).toContain('confirm 123 456');

	await page.evaluate((id) => (window as never as { fake: Fake }).fake.pcs.push({ id, name: 'Laptop', pairedAt: 0 }), LAPTOP_ID);
	await emit(page, 'sync-pc-pairing', { state: 'done', peerId: LAPTOP_ID, peerName: 'Laptop' });
	await expect(own(dialog.getByRole('status'))).toContainText('Paired with Laptop.');
	await expect(pairing).toBeHidden();
	// listed as paired, no longer as one to pair with
	await expect(dialog.getByText('not connected')).toBeVisible();
	await expect(onNetwork).toBeHidden();

	// a PC that removed this one says so
	await emit(page, 'sync-pc-refused', { peerId: LAPTOP_ID, reason: 'Laptop removed this PC. Remove it here and pair again.' });
	await expect(dialog).toContainText('Laptop removed this PC.');
	await dialog.getByRole('button', { name: 'Remove' }).click();
	await dialog.getByRole('button', { name: 'Remove for good' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`forget pc ${LAPTOP_ID}`);
	// on the network still, so it can be paired again
	await expect(onNetwork).toContainText('Laptop');
});

test('a PC that knows this one asks to sync: the popup shows its code anywhere; Ignore, Block and Accept answer with that code', async ({ page }) => {
	await turnOn(page);
	await emit(page, 'sync-pc-ask', { state: 'asked', code: '123 4567', peerId: LAPTOP_ID, peerName: 'Laptop' });
	let popup = page.getByRole('dialog', { name: 'Sync with Laptop?' });
	await expect(popup).toContainText('Laptop wants to sync Demo with this PC.');
	await expect(popup.getByLabel('Code')).toHaveText('123 4567');
	await popup.getByRole('button', { name: 'Ignore' }).click();
	await expect(popup).toBeHidden();
	await expect.poll(async () => (await fake(page)).calls).toContain('answer 123 4567 ignore');

	await emit(page, 'sync-pc-ask', { state: 'asked', code: '444 5555', peerId: LAPTOP_ID, peerName: 'Laptop' });
	popup = page.getByRole('dialog', { name: 'Sync with Laptop?' });
	await popup.getByRole('button', { name: 'Block' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('answer 444 5555 block');

	await emit(page, 'sync-pc-ask', { state: 'asked', code: '765 4321', peerId: LAPTOP_ID, peerName: 'Laptop' });
	popup = page.getByRole('dialog', { name: 'Sync with Laptop?' });
	await popup.getByRole('button', { name: 'Accept' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('answer 765 4321 accept');
	await emit(page, 'sync-pc-ask', { state: 'accepted', peerId: LAPTOP_ID, peerName: 'Laptop' });
	await expect(page.getByText('Syncing with Laptop from now on.')).toBeVisible();

	// (closed without an answer: hidden, nothing sent)
	await emit(page, 'sync-pc-ask', { state: 'asked', code: '111 2222', peerId: LAPTOP_ID, peerName: 'Laptop' });
	popup = page.getByRole('dialog', { name: 'Sync with Laptop?' });
	await popup.getByRole('button', { name: 'Close' }).click();
	await expect(popup).toBeHidden();
	expect((await fake(page)).calls.filter((c) => c.startsWith('answer 111'))).toEqual([]);
});

test('this PC asks a PC it was handed: the code shows; a refusal is listed with Ask again', async ({ page }) => {
	await page.evaluate((id) => (window as never as { fake: Fake }).fake.pcs.push({ id, name: 'Laptop', pairedAt: 0 }), LAPTOP_ID);
	await turnOn(page);
	await emit(page, 'sync-pc-ask', { state: 'asking', code: '222 3333', peerId: LAPTOP_ID, peerName: 'Laptop' });
	const popup = page.getByRole('dialog', { name: 'Asking Laptop' });
	await expect(popup.getByLabel('Code')).toHaveText('222 3333');
	await page.evaluate((id) => ((window as never as { fake: Fake }).fake.pcs = [{ id, name: 'Laptop', pairedAt: 0, refused: true }]), LAPTOP_ID);
	await emit(page, 'sync-pc-ask', { state: 'refused', peerId: LAPTOP_ID, peerName: 'Laptop' });
	await expect(popup).toBeHidden();
	await expect(page.getByText('Laptop refused to sync with this PC.')).toBeVisible();
	const dialog = await openDevices(page);
	await expect(dialog).toContainText('Refused this PC');
	await dialog.getByRole('button', { name: 'Ask again' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`ask again ${LAPTOP_ID}`);
	await expect(dialog.getByRole('button', { name: 'Ask again' })).toBeHidden();
});

test('other PCs can pair only while Settings is open; their code shows there, and canceling tells them', async ({ page }) => {
	await turnOn(page);
	const dialog = await openDevices(page);
	await expect.poll(async () => (await fake(page)).calls.filter((c) => c.startsWith('allowed')).at(-1)).toBe('allowed true');
	await emit(page, 'sync-pc-pairing', { state: 'code', code: '654 321', peerId: LAPTOP_ID, peerName: 'Laptop', incoming: true });
	const pairing = dialog.getByRole('group', { name: 'Pairing with Laptop' });
	await expect(pairing.getByLabel('Code')).toHaveText('654 321');
	await pairing.getByRole('button', { name: 'Cancel' }).click();
	await expect(pairing).toBeHidden();
	await expect.poll(async () => (await fake(page)).calls).toContain('cancel');

	// the other side canceling shows why
	await emit(page, 'sync-pc-pairing', { state: 'code', code: '111 222', peerId: LAPTOP_ID, peerName: 'Laptop', incoming: true });
	await expect(pairing).toBeVisible();
	await emit(page, 'sync-pc-pairing', { state: 'failed', reason: 'Canceled on Laptop.' });
	await expect(own(dialog.getByRole('alert'))).toHaveText('Canceled on Laptop.');
});

test('another PC syncs with this one both ways (here as the client: the lower id merges)', async ({ page }) => {
	await importFixture(page);
	await turnOn(page);
	const laptop = new Phone(page, 9, { id: LAPTOP_ID, name: 'Laptop', kind: 'pc' });
	laptop.working = addNote(EMPTY, 'Added on the laptop', 1_900_000_100_000);
	await page.exposeBinding('__toPhone', async (_source, conn: number, text: string) => {
		expect(conn).toBe(9);
		laptop.session.receive(JSON.parse(text) as SyncMessage);
	});
	await emit(page, 'sync-connected', { conn: 9, peerId: LAPTOP_ID, peerName: 'Laptop', kind: 'pc' });
	laptop.session.start();

	await expect(notes(page)).toHaveCount(4);
	await expect.poll(() => laptop.working.notes.length).toBe(4);
	await expect(page.getByRole('status')).toContainText('Synced with Laptop. Notes: 1 added.');

	// an edit here reaches the laptop
	await add(page, 'Added at the desk');
	await expect.poll(() => laptop.working.notes.some((h) => h.text === 'Added at the desk')).toBe(true);
	expect(laptop.errors).toEqual([]);
});

test('closing Settings stops other PCs from pairing and cancels a pairing under way', async ({ page }) => {
	await page.evaluate((id) => ((window as never as { fake: Fake }).fake.found = [{ id, name: 'Laptop' }]), LAPTOP_ID);
	await turnOn(page);
	const dialog = await openDevices(page);
	await dialog.getByRole('list', { name: 'PCs on this network' }).getByRole('button', { name: 'Pair' }).click();
	await expect(dialog.getByRole('button', { name: 'Pairing…' })).toBeDisabled();
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await expect.poll(async () => (await fake(page)).calls).toEqual(expect.arrayContaining(['allowed false', 'cancel']));
	// an attempt nobody saw here isn't reported
	await emit(page, 'sync-pc-pairing', { state: 'failed', reason: 'The connection to Stranger ended.' });
	await openDevices(page);
	await expect(own(dialog.getByRole('alert'))).toHaveCount(0);
	await expect(dialog.getByRole('list', { name: 'PCs on this network' }).getByRole('button', { name: 'Pair' })).toBeEnabled();
});

test('networking is off at every start; the header switch turns it on and off', async ({ page }) => {
	await expect(syncSwitch(page)).not.toBeChecked();
	await expect(syncState(page)).toHaveText('Sync off');
	let dialog = await openDevices(page);
	await expect(dialog).toContainText('Turn on sync at the top to pair.');
	await expect(dialog.getByRole('button', { name: 'Pair a phone' })).toBeDisabled();
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	await syncSwitch(page).check();
	await expect(syncState(page)).toHaveText('Sync on');
	dialog = await openDevices(page);
	await expect(dialog.getByRole('button', { name: 'Pair a phone' })).toBeEnabled();
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	await syncSwitch(page).uncheck();
	await expect.poll(async () => (await fake(page)).calls).toEqual(expect.arrayContaining(['enabled true', 'enabled false']));
	await expect(syncState(page)).toHaveText('Sync off');
});

test('every profile’s name is mirrored in sync.json for Keel’s grid, as profiles come and go', async ({ page }) => {
	await makeProfile(page, 'Mine');
	await expect.poll(async () => (await fake(page)).calls).toContain('profiles Mine');
	await page.getByRole('button', { name: 'Settings' }).click();
	const settings = page.getByRole('dialog', { name: 'Settings' });
	await settings.getByRole('button', { name: 'Data', exact: true }).click();
	const data = settings.getByRole('region', { name: 'Data' });
	await data.getByRole('button', { name: 'New profile…' }).click();
	await data.getByLabel('New profile').fill('Work');
	await data.getByRole('button', { name: 'Make' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('profiles Mine,Work');
	await data.getByRole('button', { name: 'Delete Mine…' }).click();
	await page.getByRole('dialog', { name: 'Delete “Mine”?' }).getByRole('button', { name: 'Delete', exact: true }).click();
	await expect.poll(async () => (await fake(page)).calls.at(-1)).toBe('profiles Work');
});

test('a phone with another data set: nothing merged, Settings says so with both names; Combine merges them', async ({ page }) => {
	await importFixture(page);
	// this PC's data set gets the user's name (in Settings → Data)
	const settings = await openDevices(page);
	await settings.getByRole('button', { name: 'Settings', exact: true }).click();
	await settings.getByRole('button', { name: 'Data', exact: true }).click();
	const data = settings.getByRole('region', { name: 'Data', exact: true });
	await expect(data.getByLabel('Profile')).toHaveValue('Mine');
	await data.getByLabel('Profile').fill('Personal');
	await data.getByRole('button', { name: 'Rename' }).click();
	await expect(data.getByRole('button', { name: 'Rename' })).toBeDisabled();
	await expect(data.getByLabel('Profile')).toHaveValue('Personal');
	await page.keyboard.press('Escape');

	await page.evaluate((id) => (window as never as { fake: Fake }).fake.phones.push({ id, name: 'Her iPhone', pairedAt: 0 }), PHONE_ID);
	await emit(page, 'sync-paired', { phoneId: PHONE_ID, phoneName: 'Her iPhone' });
	await turnOn(page);
	const phone = new Phone(page, 7, { id: PHONE_ID, name: 'Her iPhone', kind: 'phone' }, { withDataset: true });
	phone.working = addNote(EMPTY, 'Hers', 1_900_000_000_000);
	await page.exposeBinding('__toPhone', async (_source, _conn: number, text: string) => phone.session.receive(JSON.parse(text) as SyncMessage));
	await emit(page, 'sync-connected', { conn: 7, peerId: PHONE_ID, peerName: 'Her iPhone', kind: 'phone' });
	phone.session.start();

	const devices = await openDevices(page);
	await expect(devices).toContainText('Her iPhone has another Demo data set (“Her iPhone”; this one is “Personal”). Syncing would combine them.');
	await expect(notes(page)).toHaveCount(3);
	expect(phone.working.notes).toHaveLength(1);

	// asked twice: it can't be undone
	await devices.getByRole('button', { name: 'Combine data sets' }).click();
	expect(phone.working.notes).toHaveLength(1);
	await devices.getByRole('button', { name: 'Combine for good' }).click();
	await expect.poll(() => phone.working.notes.length).toBe(4);
	await expect(notes(page)).toHaveCount(4);
	await expect(devices.getByRole('button', { name: 'Combine data sets' })).toHaveCount(0);
	await expect(devices).not.toContainText('another Demo data set');
	// one data set now, with the newer name (this PC's, chosen by the user)
	expect(phone.dataset?.name).toBe('Personal');
	expect(phone.errors).toEqual([]);
});

test('a failing device shows as a problem in the header, with the reason in Settings', async ({ page }) => {
	await turnOn(page);
	// (paired now: the app reloads its list on this event)
	await page.evaluate((id) => (window as never as { fake: Fake }).fake.pcs.push({ id, name: 'Laptop', pairedAt: 0 }), LAPTOP_ID);
	await emit(page, 'sync-pc-pairing', { state: 'done', peerId: LAPTOP_ID, peerName: 'Laptop' });
	await expect(syncState(page)).toHaveText('Sync on');
	await emit(page, 'sync-pc-refused', { peerId: LAPTOP_ID, reason: 'Laptop removed this PC. Remove it here and pair again.' });
	await expect(syncState(page)).toHaveText('Sync problem');
	await expect(syncState(page)).toHaveAttribute('title', 'Laptop removed this PC. Remove it here and pair again.');
	await expect(await openDevices(page)).toContainText('Laptop removed this PC.');
});

test('a device that synced before shows when', async ({ page }) => {
	await page.evaluate((id) => localStorage.setItem('keel-demo-last-synced-v1', JSON.stringify({ [id]: Date.now() - 5 * 60_000 })), PHONE_ID);
	await page.reload();
	// (paired after the app loaded its list: it reloads it on this event)
	await expect.poll(async () => (await fake(page)).calls).toContain('start');
	await page.evaluate((id) => (window as never as { fake: Fake }).fake.phones.push({ id, name: 'My iPhone', pairedAt: 0 }), PHONE_ID);
	await emit(page, 'sync-paired', { phoneId: PHONE_ID, phoneName: 'My iPhone' });
	await turnOn(page);
	await expect(await openDevices(page)).toContainText('synced 5 min ago');
});

test('Keel’s desktop app on this PC switches sync and sets the backup file; the app tells it its state', async ({ page }) => {
	const calls = async () => (await fake(page)).calls.filter((c) => c.startsWith('keel ')).map((c) => JSON.parse(c.slice(5)) as Record<string, unknown>);
	await emit(page, 'keel-local', { event: 'connected' });
	await expect.poll(calls).toEqual([{ t: 'status', v: 1, enabled: false, updates: 'auto', backupPath: null, backupNow: true }]);
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'connect', on: true }) });
	await expect(syncSwitch(page)).toBeChecked();
	await expect.poll(async () => (await calls()).at(-1)).toMatchObject({ t: 'status', enabled: true });
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'settings', backupPath: '/home/me/Backups/demo.json' }) });
	await expect.poll(async () => (await calls()).at(-1)).toMatchObject({ t: 'status', enabled: true, backupPath: '/home/me/Backups/demo.json' });
	// ("Write now" in Keel: answered with the status, a failure in it)
	const before = (await calls()).length;
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'backup', n: 7 }) });
	await expect.poll(async () => (await calls()).length).toBe(before + 1);
	expect((await calls()).at(-1)).toMatchObject({ t: 'status', backupNow: true, backupDone: 7 });
	// (turned off by the user in the app: Keel hears it)
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'connect', on: false }) });
	await expect(syncSwitch(page)).not.toBeChecked();
	await expect.poll(async () => (await calls()).at(-1)).toMatchObject({ t: 'status', enabled: false });
});

test('Keel linked before the window listened: the app tells it its state once it starts', async ({ page }) => {
	await page.addInitScript(() => Object.assign(window, { __keelLinked: true }));
	await page.reload();
	await expect.poll(async () => (await fake(page)).calls.filter((c) => c.startsWith('keel ')).map((c) => JSON.parse(c.slice(5)) as Record<string, unknown>)).toEqual([{ t: 'status', v: 1, enabled: false, updates: 'auto', backupPath: null, backupNow: true }]);
	// (and takes only a whole path from Keel)
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'settings', backupPath: 'backup.json' }) });
	await expect.poll(async () => (await fake(page)).calls.filter((c) => c.startsWith('keel ')).length).toBe(2);
	expect((await fake(page)).calls.filter((c) => c.startsWith('keel ')).map((c) => JSON.parse(c.slice(5)) as Record<string, unknown>).at(-1)).toMatchObject({ backupPath: null });
});

test('a PC’s details: its addresses in the order they’re tried, moved, changed, added, kept and removed', async ({ page }) => {
	await page.evaluate((id) => {
		(window as never as { fake: Fake }).fake.pcs.push({
			id,
			name: 'Laptop',
			pairedAt: 0,
			connectedAddress: '100.64.0.9:47680',
			waitingAddress: '10.9.9.9:47680',
			addresses: [
				{ address: '100.64.0.9:47680', kind: 'tailscale', priority: 20, customPriority: false, pinned: true, lastUsed: 0, lastSeen: 2000 },
				{ address: '192.168.1.30:47680', kind: 'home', priority: 10, customPriority: false, pinned: false, lastUsed: 5, lastSeen: 5 },
			],
		});
	}, LAPTOP_ID);
	await turnOn(page);
	const dialog = await openDevices(page);
	const row = dialog.getByRole('listitem').filter({ hasText: 'Laptop' }).first();
	await row.getByRole('button', { name: 'Details' }).click();
	const details = dialog.getByRole('group', { name: 'Details of Laptop' });
	// (tried from top to bottom; no ports, no network names)
	await expect(details.getByLabel('Address 1')).toHaveValue('192.168.1.30');
	await expect(details.getByLabel('Address 2')).toHaveValue('100.64.0.9');
	await expect(details).not.toContainText('47680');
	await expect(details).not.toContainText('Tailscale');
	const addresses = details.getByRole('listitem');
	await expect(addresses.nth(0)).toContainText('Last used');
	await expect(addresses.nth(1)).toContainText('In use now');
	await expect(details).toContainText('It also has 10.9.9.9, but all 8 are kept');
	await details.getByRole('button', { name: 'Move 100.64.0.9 up' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`order ${LAPTOP_ID} 100.64.0.9:47680 192.168.1.30:47680`);
	// (a phone's number keyboard may have only `,` for `.`)
	await details.getByLabel('Address 1').clear();
	await details.getByLabel('Address 1').pressSequentially('192,168,1,31');
	await expect(details.getByLabel('Address 1')).toHaveValue('192.168.1.31');
	await details.getByLabel('Address 1').press('Enter');
	await expect.poll(async () => (await fake(page)).calls).toContain(`put address ${LAPTOP_ID} 192.168.1.31 192.168.1.30:47680`);
	await details.getByLabel('New address').pressSequentially('10,0,0,5');
	await expect(details.getByLabel('New address')).toHaveValue('10.0.0.5');
	await details.getByRole('button', { name: 'Add' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`put address ${LAPTOP_ID} 10.0.0.5 null`);
	await addresses.nth(0).getByLabel('Keep').check();
	await expect.poll(async () => (await fake(page)).calls).toContain(`address ${LAPTOP_ID} 192.168.1.30:47680 null true`);
	await addresses.nth(1).getByRole('button', { name: 'Remove' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`remove address ${LAPTOP_ID} 100.64.0.9:47680`);
});

test('“Connect now” dials the paired PCs that aren’t connected', async ({ page }) => {
	await page.evaluate((id) => (window as never as { fake: Fake }).fake.pcs.push({ id, name: 'Laptop', pairedAt: 0 }), LAPTOP_ID);
	await expect((await openDevices(page)).getByRole('button', { name: 'Connect now' })).toHaveCount(0);
	await page.keyboard.press('Escape');
	await turnOn(page);
	await (await openDevices(page)).getByRole('button', { name: 'Connect now' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('retry');
});

test('requests from new devices: turned off here, and a blocked device unblocked', async ({ page }) => {
	await page.evaluate(() => (window as never as { fake: Fake }).fake.blocked.push({ id: '00000000000000c3', name: 'Stranger', kind: 'pc', blockedAt: 1 }));
	await turnOn(page);
	const dialog = await openDevices(page);
	await dialog.getByText('Requests from new devices (1 blocked)').click();
	await dialog.getByLabel('Ask me when an unpaired device wants to sync').uncheck();
	await expect.poll(async () => (await fake(page)).calls).toContain('refuse true');
	const blocked = dialog.getByRole('list', { name: 'Blocked devices' });
	await expect(blocked).toContainText('Stranger');
	await blocked.getByRole('button', { name: 'Unblock' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('unblock 00000000000000c3');
	await expect(dialog.getByText('No device blocked.')).toBeVisible();
});

test('sync when the app starts: the choice is saved, and "on" turns it on at the start', async ({ page }) => {
	const dialog = await openDevices(page);
	await dialog.getByRole('radiogroup', { name: 'Sync when Demo starts' }).getByText('On', { exact: true }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain('startup on');
	// the next start, with that choice saved
	await page.evaluate(() => sessionStorage.setItem('fake-startup', 'on'));
	await page.reload();
	await expect.poll(async () => (await fake(page)).calls).toContain('enabled true');
	await expect(syncSwitch(page)).toBeChecked();
});

test('Keel holds the data and syncs (the window is its client): edits go to Keel, Keel’s commits reload the window, no takeover', async ({ page }) => {
	await page.evaluate(() => {
		sessionStorage.setItem('fake-keel-syncs', '1');
		sessionStorage.setItem('fake-keel-client', '1');
	});
	await page.addInitScript(() => Object.assign(window, { __keelLinked: true }));
	await page.reload();
	await expect(page.getByText('Sync on through Keel')).toBeVisible();
	await add(page, 'First');
	await expect.poll(async () => (await fake(page)).calls).toContain('keel store workspace_commit');
	const calls = (await fake(page)).calls;
	expect(calls).toContain('keel store keel_client');
	expect(calls).not.toContain('keel {"t":"attach"}');
	// (nothing in the browser's storage: the data is Keel's)
	const stored = await page.evaluate(() => (window as never as { fake: { store: { values: Record<string, string>; revisions: Record<string, number> } } }).fake.store);
	// (the workspace's key: the profiles' index is stored next to it)
	const key = Object.keys(stored.revisions).find((k) => !k.endsWith('@profiles'))!;
	await add(page, 'Second');
	await expect(notes(page)).toHaveCount(2);
	// Keel's stand-in commits (a sync result: here, the data as it was after the first note) and tells the window
	await page.evaluate(
		([key, value]) => {
			const store = (window as never as { fake: { store: { values: Record<string, string>; revisions: Record<string, number> } } }).fake.store;
			const revision = store.revisions[key!]! + 1;
			store.values[key!] = JSON.stringify({ ...(JSON.parse(value!) as object), revision });
			store.revisions[key!] = revision;
		},
		[key, stored.values[key]] as const,
	);
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'event', name: 'workspace-changed', payload: null }) });
	await expect(notes(page)).toHaveCount(1);
	await expect(notes(page).filter({ hasText: 'First' })).toBeVisible();
	// an edit builds on Keel's data
	await add(page, 'Third');
	await expect(notes(page)).toHaveCount(2);
});

test('the window as Keel’s client shows Keel’s sync state per device, and Combine goes to Keel', async ({ page }) => {
	await page.evaluate(() => {
		sessionStorage.setItem('fake-keel-syncs', '1');
		sessionStorage.setItem('fake-keel-client', '1');
	});
	await page.addInitScript(() => Object.assign(window, { __keelLinked: true }));
	await page.reload();
	await expect(page.getByText('Sync on through Keel')).toBeVisible();
	// (Keel's events reach a client window over the link)
	const keelEvent = (name: string, payload: unknown) => emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'event', name, payload }) });
	await page.evaluate((id) => (window as never as { fake: Fake }).fake.phones.push({ id, name: 'Her iPhone', pairedAt: 0 }), PHONE_ID);
	await keelEvent('sync-paired', { phoneId: PHONE_ID, phoneName: 'Her iPhone' });
	const peer = { id: PHONE_ID, name: 'Her iPhone', kind: 'phone' };
	const synced = Date.now() - 5 * 60_000;
	await keelEvent('keel-sync-state', { connections: [{ peer, peerId: PHONE_ID, error: null, lastSync: synced }], problems: {}, lastSynced: { [PHONE_ID]: synced }, unrelated: {} });
	const devices = await openDevices(page);
	await expect(devices).toContainText('Her iPhone connected');
	await keelEvent('keel-sync-state', { connections: [], problems: {}, lastSynced: { [PHONE_ID]: synced }, unrelated: {} });
	await expect(devices).toContainText('synced 5 min ago');
	// Keel's stand-in found another data set on the phone: the window says so, and Combine is Keel's to do
	const message = 'Her iPhone has another Demo data set (“Hers”; this one is “Personal”). Syncing would combine them.';
	await keelEvent('keel-sync-state', {
		connections: [{ peer, peerId: PHONE_ID, error: null, lastSync: synced }],
		problems: { [PHONE_ID]: message },
		lastSynced: { [PHONE_ID]: synced },
		unrelated: { [PHONE_ID]: { theirs: { id: 'theirs', name: 'Hers', renamedAt: 0 }, mine: { id: 'mine', name: 'Personal', renamedAt: 0 } } },
	});
	await expect(devices).toContainText(message);
	await devices.getByRole('button', { name: 'Combine data sets' }).click();
	await devices.getByRole('button', { name: 'Combine for good' }).click();
	await expect.poll(async () => (await fake(page)).calls).toContain(`keel {"t":"sync-action","action":"combine","peerId":"${PHONE_ID}"}`);
	// Keel can't sync the data (its stand-in didn't start): the window says why
	await keelEvent('keel-standin-problem', 'Update Demo on this PC and open it once.');
	await expect(devices).toContainText('Update Demo on this PC and open it once.');
	await keelEvent('keel-standin-problem', null);
	await expect(devices).not.toContainText('Update Demo on this PC and open it once.');
	// Keel's Connect goes off: what Keel showed no longer holds
	await keelEvent('keel-sync-state', { connections: [{ peer, peerId: PHONE_ID, error: null, lastSync: synced }], problems: {}, lastSynced: { [PHONE_ID]: synced }, unrelated: {} });
	await expect(devices).toContainText('Her iPhone connected');
	await emit(page, 'keel-local', { event: 'message', text: JSON.stringify({ t: 'paused' }) });
	await expect(devices).not.toContainText('Her iPhone connected');
	await expect(devices).toContainText('synced 5 min ago');
});

test('Keel isn’t running and doesn’t start: the data can’t load, and the app says how to go on', async ({ page }) => {
	await page.clock.install();
	await page.evaluate(() => sessionStorage.setItem('fake-keel-syncs', '1'));
	await page.reload();
	const alert = page.getByRole('alert').filter({ hasText: 'Keel isn’t running. Start Keel, or turn off “Let Keel sync” in Settings.' });
	// (time passes in steps: the page's wait may start only after the first ones, under load)
	await expect
		.poll(async () => {
			await page.clock.runFor(2_000);
			return alert.count();
		})
		.toBe(1);
});

test('Keel syncs for the app: its commands go to Keel, it takes over the connections, and says when Keel is gone', async ({ page }) => {
	await page.evaluate(() => {
		sessionStorage.setItem('fake-keel-syncs', '1');
		(window as never as { __keelLinked?: boolean }).__keelLinked = true;
	});
	await page.addInitScript(() => Object.assign(window, { __keelLinked: true }));
	await page.reload();
	await expect.poll(async () => (await fake(page)).calls).toContain('keel {"t":"attach"}');
	const calls = (await fake(page)).calls;
	expect(calls).toContain('start');
	expect(calls.some((c) => c.startsWith('keel {"t":"call","id":') && c.includes('"command":"sync_start"'))).toBe(true);
	// the switch is Keel's: on, and not switched here
	await expect(syncSwitch(page)).toBeChecked();
	await expect(syncSwitch(page)).toBeDisabled();
	await expect(page.getByText('Sync on through Keel')).toBeVisible();
	// a profile can be deleted (sync can't be turned off here)
	await makeProfile(page);
	await page.getByRole('button', { name: 'Settings' }).click();
	const settings = page.getByRole('dialog', { name: 'Settings' });
	await settings.getByRole('button', { name: 'Data', exact: true }).click();
	const data = settings.getByRole('region', { name: 'Data' });
	await expect(data).not.toContainText('turn off sync first');
	await data.getByRole('button', { name: 'Delete…' }).click();
	await expect(page.getByRole('dialog', { name: 'Delete “Mine”?' })).toContainText('Deletes it on this device and on every device it syncs with.');
	await page.getByRole('dialog', { name: 'Delete “Mine”?' }).getByRole('button', { name: 'Cancel' }).click();
	await settings.getByRole('button', { name: 'Close', exact: true }).click();
	// Keel quits: the app says so, and offers to sync by itself again
	await emit(page, 'keel-local', { event: 'closed' });
	await expect(page.getByText('Waiting for Keel')).toBeVisible();
	await expect(syncSwitch(page)).not.toBeChecked();
	const dialog = await openDevices(page);
	await expect(dialog).toContainText('Keel isn’t running: turn this off to sync without it.');
	await expect(dialog.getByLabel('Let Keel sync')).toBeChecked();
});
