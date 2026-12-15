/**
 * keel/sync's phone side (PhoneSync, the WebRTC link, Devices, SyncSwitch) in the demo app
 * (`/?sync`). The browser's `RTCPeerConnection` is replaced by a fake whose other end is the PC,
 * played here in the test: it answers the first message (pairing secret or token) as the desktop
 * app's Rust side does, then runs the PC's side of the sync (`PeerSession`). What the phone puts on
 * the wire (data channel label, the answer it made from the QR code, frames, first messages) is
 * checked as it is. The real thing (the apps' Rust endpoint over real WebRTC) is each app's own
 * phone-sync.spec.ts.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { makeProfile } from 'keel/test/playwright';
import { addNote, EMPTY, FORMAT_VERSION, mergeNotes, parseNotes, serializeNotes, summarizeNotes, totalNoteChanges, type NoteChanges, type NotesData } from '../../demo/src/notes';
import { createHash } from 'node:crypto';
import type { StoredBase, SyncFormat, SyncMessage } from 'keel/sync/core';
import { runnerImport } from 'vite';

// (Node doesn't load TypeScript from node_modules: an app's test loads Keel's through Vite, so this one does too)
const { answerFor, parsePairingCode, PeerSession, Reassembler, splitFrames } = (await runnerImport<typeof import('keel/sync/core')>('keel/sync/core')).module;

/** The dialog's own status lines and alerts, not the notices (which move into an open dialog, see Notices) */
const own = (locator: Locator) => locator.and(locator.page().locator(':not(.notices *)'));


const format: SyncFormat<NotesData, NoteChanges> = { version: FORMAT_VERSION, parse: parseNotes, serialize: serializeNotes, merge: mergeNotes, summarize: summarizeNotes, total: totalNoteChanges };

const PC_ID = '00000000000000aa';
const TOKEN = 'ab'.repeat(32);
const CODE = `KD1|192.168.1.20|47680|pcufrag1|pcpassword0123456789abcd|${'0c'.repeat(32)}|SecretSecret12345678|${PC_ID}`;
/** The offer the fake browser makes */
const OFFER = 'v=0\r\no=- 4 2 IN IP4 127.0.0.1\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n';

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');
const note = (page: Page, text: string) => notes(page).filter({ has: page.getByText(text, { exact: true }) });
const syncState = (page: Page) => page.locator('header .sync');

/** The PC: answers the phone's connections as the desktop app does, and syncs with it */
class Pc {
	working: NotesData = EMPTY;
	readonly bases = new Map<string, StoredBase<NotesData>>();
	/** Each connection: its data channel's label, the phone's answer, and the messages it sent */
	readonly connections = new Map<number, { label: string; answer: string; messages: string[]; session: InstanceType<typeof PeerSession<NotesData, NoteChanges>> | null; reassembler: InstanceType<typeof Reassembler> }>();
	/** The answer to the phone's first message */
	reply: (first: { t: string; id: string; name: string }) => Record<string, unknown> = (first) => ({ t: 'ok', id: PC_ID, name: 'Desk', ...(first.t === 'pair' ? { token: TOKEN } : {}) });
	errors: string[] = [];
	/** Answer as Keel does with this message (instead of syncing) */
	keel: Record<string, unknown> | null = null;
	/** Plays a PC that's asked (every message of every connection goes here instead) */
	asks: ((conn: number, message: Record<string, unknown>) => void) | null = null;
	#out: Promise<unknown> = Promise.resolve();

	constructor(readonly page: Page) {}

	async install() {
		await this.page.exposeBinding('__pcConnect', (_source, conn: number, label: string, answer: string) => {
			this.connections.set(conn, { label, answer, messages: [], session: null, reassembler: new Reassembler(Infinity) });
		});
		await this.page.exposeBinding('__pcFrame', (_source, conn: number, frame: string | null) => this.#frame(conn, frame));
		await this.page.addInitScript(
			({ offer }) => {
				let nextConn = 1;
				const channels: Record<number, { onmessage: ((e: { data: string }) => void) | null; close(): void }> = {};
				const w = window as never as Record<string, (...args: unknown[]) => Promise<void>>;
				Object.assign(window, { __pcDeliver: (conn: number, frame: string) => channels[conn]?.onmessage?.({ data: frame }), __pcDrop: (conn: number) => channels[conn]?.close() });
				class FakeChannel {
					readyState = 'connecting';
					bufferedAmount = 0;
					bufferedAmountLowThreshold = 0;
					onopen: (() => void) | null = null;
					onclose: (() => void) | null = null;
					onerror: (() => void) | null = null;
					onmessage: ((e: { data: string }) => void) | null = null;
					onbufferedamountlow: (() => void) | null = null;
					constructor(
						readonly label: string,
						readonly conn: number,
					) {}
					send(frame: string) {
						void w['__pcFrame']!(this.conn, frame);
					}
					close() {
						if (this.readyState === 'closed') return;
						this.readyState = 'closed';
						void w['__pcFrame']!(this.conn, null);
						this.onclose?.();
					}
				}
				class FakePeerConnection {
					connectionState = 'new';
					onconnectionstatechange: (() => void) | null = null;
					channel: FakeChannel | null = null;
					createDataChannel(label: string, options: { negotiated: boolean; id: number }) {
						if (!options.negotiated || options.id !== 0) throw new Error('not the negotiated channel 0');
						const conn = nextConn++;
						return (this.channel = channels[conn] = new FakeChannel(label, conn));
					}
					async createOffer() {
						return { type: 'offer', sdp: offer };
					}
					async setLocalDescription() {}
					async setRemoteDescription(description: { sdp: string }) {
						const channel = this.channel!;
						await w['__pcConnect']!(channel.conn, channel.label, description.sdp);
						setTimeout(() => {
							channel.readyState = 'open';
							this.connectionState = 'connected';
							channel.onopen?.();
						}, 10);
					}
					close() {
						this.connectionState = 'closed';
						this.channel?.close();
					}
				}
				Object.assign(window, { RTCPeerConnection: FakePeerConnection });
			},
			{ offer: OFFER },
		);
	}

	/** Sends this connection a message (a test playing the PC's side by hand) */
	sendTo(conn: number, message: unknown) {
		this.#send(conn, JSON.stringify(message));
	}

	#send(conn: number, text: string) {
		for (const frame of splitFrames(text)) this.#out = this.#out.then(() => this.page.evaluate(([conn, frame]) => (window as never as { __pcDeliver: (c: number, f: string) => void }).__pcDeliver(conn, frame), [conn, frame] as const)).catch(() => undefined);
	}

	#frame(conn: number, frame: string | null) {
		const c = this.connections.get(conn)!;
		if (frame === null) return c.session?.close();
		const message = c.reassembler.push(frame);
		if (message === null) return;
		c.messages.push(message);
		if (c.session) return c.session.receive(JSON.parse(message) as SyncMessage);
		// (Keel answered this connection: the phone's later messages are only recorded)
		if (c.messages.length > 1 && this.keel) return;
		// (asking: the test plays the PC's side)
		if (this.asks) return this.asks(conn, JSON.parse(message) as Record<string, unknown>);
		const first = JSON.parse(message) as { t: string; id: string; name: string };
		const reply = this.reply(first);
		this.#send(conn, JSON.stringify(reply));
		if (reply['t'] !== 'ok') return;
		// Keel answering in the app's place: it gives pairings instead of syncing, then closes
		if (this.keel) {
			this.#send(conn, JSON.stringify(this.keel));
			return;
		}
		c.session = new PeerSession({
			self: { id: PC_ID, name: 'Desk', kind: 'pc' },
			merger: true,
			format,
			appName: 'Demo',
			peerId: first.id,
			store: {
				current: () => this.working,
				transact: async (peer, change) => {
					const r = change(this.working, this.bases.get(peer) ?? null);
					this.working = r.working;
					if (r.base) this.bases.set(peer, r.base);
					return r.value;
				},
			},
			send: (m) => this.#send(conn, JSON.stringify(m)),
			onFailed: (e) => this.errors.push(e.message),
		});
		c.session.start();
	}

	/** An edit on the PC, passed on to the phone */
	edit(change: (data: NotesData) => NotesData) {
		this.working = change(this.working);
		for (const c of this.connections.values()) c.session?.localChanged();
	}

	texts() {
		return this.working.notes.map((n) => n.text).sort();
	}
}

async function openSettings(page: Page) {
	await page.getByRole('button', { name: 'Settings' }).click();
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	await dialog.getByRole('button', { name: 'Sync' }).click();
	return dialog;
}

async function add(page: Page, text: string) {
	// (a new install has no profile: the first note needs one, made as the user would)
	await expect(page.getByLabel('New note').or(page.getByRole('region', { name: 'New profile' }))).toBeVisible();
	if (await page.getByRole('region', { name: 'New profile' }).isVisible()) await makeProfile(page);
	await page.getByLabel('New note').fill(text);
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(note(page, text)).toBeVisible();
}

async function typeCode(page: Page, text: string) {
	const dialog = await openSettings(page);
	await dialog.getByText('Enter the code instead').click();
	await dialog.getByLabel('Pairing code').fill(text);
	await dialog.getByRole('button', { name: 'Pair', exact: true }).click();
	return dialog;
}

/** What the phone stores under the demo's `storageKey` */
const stored = (page: Page) =>
	page.evaluate(async () => {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open('keyval-store');
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		return new Promise<unknown>((resolve) => {
			const request = db.transaction('keyval').objectStore('keyval').get('keel-demo-sync-v1');
			request.onsuccess = () => resolve(request.result);
		});
	});

async function open(page: Page) {
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
}

test('pairing with a PC by its code, then syncing both ways; after a restart it connects with its token', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	pc.working = addNote(addNote(EMPTY, 'On the PC', 1), 'Also on the PC', 2);
	await open(page);
	await add(page, 'On the phone');
	await expect(syncState(page)).toHaveText('Sync off');
	await page.getByRole('switch', { name: 'Sync' }).check();
	await expect(syncState(page)).toHaveText('Not paired');

	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await expect(dialog.getByText('Desk', { exact: true })).toBeVisible();
	await expect(dialog.getByText('connected', { exact: true })).toBeVisible();
	// its details: the address it's connected over
	await dialog.getByRole('button', { name: 'Details' }).click();
	const details = dialog.getByRole('group', { name: 'Details of Desk' });
	await expect(details.getByLabel('Address 1')).toHaveValue('192.168.1.20');
	await expect(details.getByRole('listitem').first()).toContainText('In use now');
	// the report shows above the open dialog (it floats over the dialog's bottom, as over a page:
	// dismissed first, so it doesn't cover Done on a phone)
	const report = page.getByRole('status').filter({ hasText: 'Synced with Desk. Notes: 2 added.' });
	await expect(report).toBeVisible();
	await report.getByRole('button', { name: 'Dismiss' }).click();
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	// on the wire as the desktop app expects it
	const [first] = [...pc.connections.values()];
	expect(first!.label).toBe('keel-demo');
	expect(first!.answer).toBe(answerFor(parsePairingCode(CODE, 'KD1')!, OFFER));
	const device = ((await stored(page)) as { device: { id: string; name: string } }).device;
	expect(first!.messages[0]).toBe(JSON.stringify({ t: 'pair', secret: 'SecretSecret12345678', id: device.id, name: device.name }));
	// (the hello as always, and since 2026-12 the data set: an additive field older PCs ignore)
	expect(first!.messages[1]).toMatch(/^\{"type":"hello","protocol":1,"format":/);
	expect(JSON.parse(first!.messages[1]!)).toEqual({
		type: 'hello',
		protocol: 1,
		format: FORMAT_VERSION,
		// (since 2026-12-15 its version and whether it found an update, for Keel's overview)
		device: { id: device.id, name: device.name, kind: 'phone', app: { version: expect.any(String), update: false, newVersion: null } },
		// (the profile the phone's user made for the first note)
		dataset: { id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Mine', renamedAt: expect.any(Number) },
		// (since 2026-12-15 the profiles: an additive field older PCs ignore)
		profiles: { list: [{ dataset: { id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Mine', renamedAt: expect.any(Number) }, empty: false }], deleted: [] },
	});

	// both sides combined, and reported
	await expect(notes(page)).toHaveCount(3);
	await expect.poll(() => pc.texts()).toEqual(['Also on the PC', 'On the PC', 'On the phone']);
	await expect(syncState(page)).toHaveText('1 connected');

	// edits travel both ways
	await add(page, 'Later on the phone');
	await expect.poll(() => pc.texts()).toContain('Later on the phone');
	pc.edit((d) => addNote(d, 'Later on the PC', 3));
	await expect(note(page, 'Later on the PC')).toBeVisible();

	// stored in the apps' shape
	const saved = (await stored(page)) as { pairings: { pairedAt: number; addresses: { lastUsed: number }[] }[] };
	expect(saved.pairings[0]!.pairedAt).toBeGreaterThan(Date.now() - 60_000);
	expect(JSON.stringify(saved)).toBe(
		JSON.stringify({
			device,
			pairings: [
				{
					...{ ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: '0c'.repeat(32), pcId: PC_ID, name: 'Desk', token: TOKEN, pairedAt: saved.pairings[0]!.pairedAt },
					// (since 2026-12-13: where the PC can be reached)
					addresses: [{ address: '192.168.1.20:47680', lastUsed: saved.pairings[0]!.addresses[0]!.lastUsed, lastSeen: saved.pairings[0]!.addresses[0]!.lastUsed }],
				},
			],
			// (since 2026-12-13: for "sync when the app starts: as last time")
			lastEnabled: true,
		}),
	);

	// restarted: off at every start; turned on, it connects with its token
	await page.reload();
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
	await expect(syncState(page)).toHaveText('Sync off');
	await page.getByRole('switch', { name: 'Sync' }).check();
	await expect(syncState(page)).toHaveText('1 connected');
	const again = [...pc.connections.values()].at(-1)!;
	expect(again.messages[0]).toBe(JSON.stringify({ t: 'auth', id: device.id, token: TOKEN, name: device.name }));
	expect(pc.errors).toEqual([]);
});

test('a code of another app, or a PC that refuses: the reason shows', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE.replace('KD1', 'DS1'));
	await expect(own(dialog.getByRole('alert'))).toHaveText('That’s not a Demo pairing code.');
	pc.reply = () => ({ t: 'denied', reason: 'The pairing code expired. Show a new one.' });
	await dialog.getByLabel('Pairing code').fill(CODE);
	await dialog.getByRole('button', { name: 'Pair', exact: true }).click();
	await expect(own(dialog.getByRole('alert'))).toHaveText('The pairing code expired. Show a new one.');
	await expect(dialog).toContainText('No PCs paired.');
});

test('a PC that doesn’t answer yet is tried again soon: the pauses grow to 10 s at most', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await page.clock.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	// restarted while the PC isn't ready: it refuses the first four tries
	let refused = 0;
	pc.reply = (first) => (first.t === 'auth' && refused++ < 4 ? { t: 'denied', reason: 'Not ready.' } : { t: 'ok', id: PC_ID, name: 'Desk' });
	await page.reload();
	await page.getByRole('switch', { name: 'Sync' }).check();
	await expect.poll(() => refused).toBe(1);
	// 40 s later it's connected (with pauses of 5, 10, 20 and 30 s it wouldn't be: the fifth try came after 65 s)
	for (let s = 0; s < 40 && refused <= 4; s++) {
		await page.clock.fastForward(1_000);
		await page.waitForTimeout(30);
	}
	await expect(syncState(page)).toHaveText('1 connected');
	expect(refused).toBe(5);
});

test('“Connect now” tries again right away instead of after the pause', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await page.clock.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	// the PC refuses until it's ready; the pause after the second try is 5 s (the clock stands still)
	let refused = 0;
	let ready = false;
	pc.reply = (first) => (first.t === 'auth' && !ready ? (refused++, { t: 'denied', reason: 'Not ready.' }) : { t: 'ok', id: PC_ID, name: 'Desk' });
	await page.reload();
	await page.getByRole('switch', { name: 'Sync' }).check();
	await expect.poll(() => refused).toBe(1);
	await page.clock.fastForward(2_000);
	await expect.poll(() => refused).toBe(2);
	ready = true;
	const settings = await openSettings(page);
	await settings.getByRole('button', { name: 'Connect now' }).click();
	await expect(syncState(page)).toHaveText('1 connected');
});

test('the log says why a connection attempt failed, and when the next one comes', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	pc.reply = (first) => (first.t === 'auth' ? { t: 'denied', reason: 'Not ready.' } : { t: 'ok', id: PC_ID, name: 'Desk' });
	// (saved 2 s after a line, or when the app goes to the background; a reload right away doesn't wait for it)
	await page.evaluate(() => (window as never as { __keelLog: { flush(): Promise<void> } }).__keelLog.flush());
	await page.reload();
	await page.getByRole('switch', { name: 'Sync' }).check();
	const text = () => page.evaluate(() => (window as never as { __keelLog: { text(): Promise<string> } }).__keelLog.text());
	await expect.poll(text).toMatch(/ info  sync  Connecting to Desk \(192\.168\.1\.20:47680\)\n.* warn  sync  Can’t connect to Desk \(192\.168\.1\.20:47680\) after \d+ ms: Not ready\. \(the same failure isn’t logged again until it syncs\)\n.* info  sync  No PC reached: next try in 2 s\n/);
	// the pairing before the reload is there too (kept), never the token or the secret
	const log = await text();
	expect(log).toMatch(/ info  sync  Paired with Desk \(192\.168\.1\.20:47680\) in \d+ ms\n/);
	expect(log).toContain(' info  sync  Sync turned on (1 PC paired)\n');
	expect(log).not.toContain(TOKEN);
	expect(log).not.toContain('SecretSecret12345678');
});

test('a PC that keeps refusing gives a few log lines, not some for every try; connecting is logged again', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await page.clock.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();

	let refused = 0;
	let ready = false;
	pc.reply = (first) => {
		if (first.t !== 'auth' || ready) return { t: 'ok', id: PC_ID, name: 'Desk' };
		refused++;
		return { t: 'denied', reason: 'Not ready.' };
	};
	await page.getByRole('switch', { name: 'Sync' }).uncheck();
	const messages = () => page.evaluate(() => (window as never as { __keelLog: { entries: { message: string }[] } }).__keelLog.entries.map((e) => e.message));
	const before = (await messages()).length;
	await page.getByRole('switch', { name: 'Sync' }).check();
	// two minutes of tries
	for (let s = 0; s < 120; s++) {
		await page.clock.fastForward(1_000);
		await page.waitForTimeout(15);
	}
	expect(refused).toBeGreaterThan(10);
	expect((await messages()).slice(before)).toEqual([
		'Sync turned on (1 PC paired)',
		'Connecting to Desk (192.168.1.20:47680)',
		expect.stringMatching(/^Can’t connect to Desk .* Not ready\. \(the same failure isn’t logged again until it syncs\)$/),
		'No PC reached: next try in 2 s',
	]);

	ready = true;
	await page.clock.fastForward(10_000);
	await expect(syncState(page)).toHaveText('1 connected');
	await expect.poll(async () => (await messages()).slice(before)).toEqual(expect.arrayContaining([expect.stringMatching(/^Connected to Desk \(192\.168\.1\.20:47680\) in \d+ ms$/), 'Synced with Desk: nothing new here']));
	// (a round follows every change: one that brought nothing here isn't logged)
	const connected = (await messages()).length;
	await add(page, 'After connecting');
	await expect.poll(() => pc.texts()).toContain('After connecting');
	await page.clock.fastForward(1_000);
	expect((await messages()).slice(connected).filter((m) => m.startsWith('Synced'))).toEqual([]);
});

test('the stored pairings (as the apps store them) are listed; renaming and removing write them back', async ({ page }) => {
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
	const pairing = { ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: '0c'.repeat(32), pcId: PC_ID, name: 'Office PC', token: TOKEN, pairedAt: 1_700_000_000_000 };
	await page.evaluate(
		async ({ pairing }) => {
			const db = await new Promise<IDBDatabase>((resolve) => {
				const request = indexedDB.open('keyval-store');
				request.onsuccess = () => resolve(request.result);
			});
			const transaction = db.transaction('keyval', 'readwrite');
			transaction.objectStore('keyval').put({ device: { id: '0123456789abcdef', name: 'My iPhone' }, pairings: [pairing] }, 'keel-demo-sync-v1');
			localStorage.setItem('keel-demo-last-synced-v1', JSON.stringify({ [pairing.pcId]: Date.UTC(2026, 0, 15, 12) }));
			await new Promise((resolve) => (transaction.oncomplete = resolve));
		},
		{ pairing },
	);
	await page.reload();
	const dialog = await openSettings(page);
	await expect(dialog.getByText('Office PC', { exact: true })).toBeVisible();
	// (the demo's date format)
	await expect(dialog.getByText('synced on 2026-01-15')).toBeVisible();
	await expect(dialog.getByLabel('Name')).toHaveValue('My iPhone');
	await dialog.getByLabel('Name').fill('Pocket');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(own(dialog.getByRole('status'))).toHaveText('Name saved.');
	expect(await stored(page)).toEqual({ device: { id: '0123456789abcdef', name: 'Pocket' }, pairings: [pairing] });

	await dialog.getByRole('button', { name: 'Remove' }).click();
	await dialog.getByRole('button', { name: 'Remove for good' }).click();
	await expect(dialog).toContainText('No PCs paired.');
	expect(await stored(page)).toEqual({ device: { id: '0123456789abcdef', name: 'Pocket' }, pairings: [] });
	expect(await page.evaluate(() => localStorage.getItem('keel-demo-last-synced-v1'))).toBe('{}');
});

test('one tab syncs: another one says so and changes nothing', async ({ page, context }) => {
	await open(page);
	const other = await context.newPage();
	await other.goto('/?sync');
	await expect(syncState(other)).toHaveText('Other tab syncs');
	await expect(other.getByRole('switch', { name: 'Sync' })).toBeDisabled();
	const dialog = await openSettings(other);
	await expect(dialog).toContainText('Change devices in the tab that syncs.');
	await expect(dialog.getByLabel('Name')).toBeDisabled();
	// the tab that synced closes: the other takes over
	await page.close();
	await expect(other.getByRole('switch', { name: 'Sync' })).toBeEnabled();
});

test('Keel answering in the PC app’s place gives the phone another PC; the phone answers with its pairings', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(syncState(page)).toHaveText('1 connected');

	// next time Keel answers on the PC (the app there is closed)
	const LAPTOP = { pcId: '00000000000000bb', name: 'Laptop', ip: '192.168.1.21', port: 47680, ufrag: 'lapufrag', pass: 'lappassword0123456789abc', fingerprint: '0d'.repeat(32), token: 'cd'.repeat(32) };
	// (invalid ones are left out: a bad id, an address that isn't local, ICE text that would break the
	// handshake, and the PC this connection is with)
	pc.keel = {
		type: 'keel',
		v: 1,
		from: 'Desk',
		add: [
			LAPTOP,
			{ ...LAPTOP, pcId: 'bad' },
			{ ...LAPTOP, pcId: '00000000000000cc', ip: '8.8.8.8' },
			{ ...LAPTOP, pcId: '00000000000000dd', ufrag: 'x\r\na=candidate' },
			{ ...LAPTOP, pcId: PC_ID, ip: '192.168.1.99' },
		],
		remove: ['00000000000000ee'],
	};
	await page.evaluate(() => (window as never as { __pcDrop: (c: number) => void }).__pcDrop(1));
	await expect.poll(() => [...pc.connections.values()].at(-1)?.messages.some((m) => m.startsWith('{"type":"keel-done"'))).toBe(true);
	const done = JSON.parse([...pc.connections.values()].at(-1)!.messages.find((m) => m.startsWith('{"type":"keel-done"'))!) as { pairings: { pcId: string }[] };
	expect(done.pairings.map((p) => p.pcId)).toEqual([PC_ID, LAPTOP.pcId]);

	// stored as a pairing of its own (the invalid one left out), and the Devices screen says so
	const saved = (await stored(page)) as { pairings: { pcId: string; token: string; ip: string }[] };
	expect(saved.pairings.map((p) => [p.pcId, p.ip, p.token])).toEqual([
		[PC_ID, '192.168.1.20', TOKEN],
		[LAPTOP.pcId, LAPTOP.ip, LAPTOP.token],
	]);
	const settings = await openSettings(page);
	await expect(own(settings.getByRole('status')).filter({ hasText: 'Keel on Desk' })).toHaveText('Keel on Desk added Laptop.');
	await expect(settings.getByText('Laptop', { exact: true })).toBeVisible();
	await settings.getByRole('button', { name: 'Close', exact: true }).click();
});

test('Keel renames the phone and its data set and sets its Updates choice while connected; the phone answers with all three', async ({ page }) => {
	const pc = new Pc(page);
	await pc.install();
	await open(page);
	await makeProfile(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(syncState(page)).toHaveText('1 connected');
	// (the phone's data set, from its hello)
	const hello = () => [...pc.connections.values()].at(-1)?.messages.find((m) => m.startsWith('{"type":"hello"'));
	await expect.poll(hello).toBeTruthy();
	const dataset = (JSON.parse(hello()!) as { dataset?: { id: string; renamedAt: number } }).dataset;
	expect(dataset).toBeTruthy();

	pc.keel = { type: 'keel', v: 1, from: 'Desk', add: [], remove: [], name: 'Pocket', dataset: { id: dataset!.id, name: 'Home', renamedAt: dataset!.renamedAt + 1 }, updates: 'ask' };
	await page.evaluate(() => (window as never as { __pcDrop: (c: number) => void }).__pcDrop(1));
	const reply = () => [...pc.connections.values()].at(-1)?.messages.find((m) => m.startsWith('{"type":"keel-done"'));
	await expect.poll(reply).toBeTruthy();
	const done = JSON.parse(reply()!) as { device: { name: string }; dataset: { id: string; name: string }; updates: string; app: unknown };
	expect(done.device.name).toBe('Pocket');
	// (since 2026-12-15 its version and whether it found an update: Keel asks now and then)
	expect(done.app).toEqual({ version: expect.any(String), update: false, newVersion: null });
	// (its Updates choice too, kept in the app's own settings)
	expect(done.updates).toBe('ask');
	expect(await page.evaluate(() => JSON.parse(localStorage.getItem('keel-demo-sync-settings-v1') ?? '{}').updates)).toBe('ask');
	expect(done.dataset).toMatchObject({ id: dataset!.id, name: 'Home' });
	const settings = await openSettings(page);
	await expect(settings.getByLabel('Name')).toHaveValue('Pocket');
	await settings.getByRole('button', { name: 'Settings', exact: true }).click();
	await settings.getByRole('button', { name: 'Data', exact: true }).click();
	await expect(settings.getByLabel('Profile')).toHaveValue('Home');
});


/** The phone pairs with Desk, then Keel hands it Laptop (without a token: the phone has to ask) */
async function handedLaptop(page: Page, pc: Pc) {
	await pc.install();
	await open(page);
	await page.getByRole('switch', { name: 'Sync' }).check();
	const dialog = await typeCode(page, CODE);
	await expect(own(dialog.getByRole('status'))).toHaveText('Paired with Desk.');
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(syncState(page)).toHaveText('1 connected');
	const { token: _, ...laptop } = { pcId: '00000000000000bb', name: 'Laptop', ip: '192.168.1.21', port: 47680, ufrag: 'lapufrag', pass: 'lappassword0123456789abc', fingerprint: '0d'.repeat(32), token: '' };
	pc.keel = { type: 'keel', v: 1, from: 'Desk', add: [laptop], remove: [] };
	await page.evaluate(() => (window as never as { __pcDrop: (c: number) => void }).__pcDrop(1));
	await expect.poll(() => [...pc.connections.values()].at(-1)?.messages.some((m) => m.startsWith('{"type":"keel-done"'))).toBe(true);
	pc.keel = null;
	return laptop;
}

/** A PC that's asked: Desk refuses the old token (as if the phone were removed there), Laptop plays the asking */
function asked(pc: Pc, nonce: string) {
	const seen: { conn: number; phoneNonce?: string } = { conn: 0 };
	pc.asks = (conn, m) => {
		if (m['t'] === 'auth') return pc.sendTo(conn, { t: 'denied', reason: 'This phone isn’t paired with this PC (any more). Pair it again.' });
		if (m['t'] === 'ask') {
			seen.conn = conn;
			return pc.sendTo(conn, { t: 'ask', id: '00000000000000bb', name: 'Laptop', commit: createHash('sha256').update(nonce).digest('hex') });
		}
		if (m['t'] === 'nonce') {
			seen.phoneNonce = m['nonce'] as string;
			pc.sendTo(conn, { t: 'reveal', nonce });
		}
	};
	return seen;
}

test('a phone handed a PC without a token asks it with a code; accepted, it keeps the token it got', async ({ page }) => {
	const pc = new Pc(page);
	await handedLaptop(page, pc);
	const nonce = 'cd'.repeat(32);
	const seen = asked(pc, nonce);
	await page.evaluate(() => (window as never as { __pcDrop: (c: number) => void }).__pcDrop(2));
	const popup = page.getByRole('dialog', { name: 'Asking Laptop' });
	// (after Keel's connection the phone pauses 5 s before connecting again)
	await expect(popup).toBeVisible({ timeout: 20_000 });
	// the code both show: from the ids, the PC's key and both numbers
	const phoneId = (JSON.parse([...pc.connections.get(seen.conn)!.messages][0]!) as { id: string }).id;
	const hash = createHash('sha256').update(`keel-demo-ask-v1|${phoneId}|00000000000000bb|${'0d'.repeat(32)}|${seen.phoneNonce}|${nonce}`).digest('hex');
	const n = parseInt(hash.slice(0, 8), 16) % 1_000_000;
	await expect(popup.getByLabel('Code')).toHaveText(`${String(Math.floor(n / 1000)).padStart(3, '0')} ${String(n % 1000).padStart(3, '0')}`);
	pc.sendTo(seen.conn, { t: 'ok', id: '00000000000000bb', name: 'Laptop', token: 'ef'.repeat(32) });
	await expect(popup).toBeHidden();
	await expect.poll(async () => ((await stored(page)) as { pairings: { pcId: string; token?: string }[] }).pairings.find((p) => p.pcId === '00000000000000bb')?.token).toBe('ef'.repeat(32));
});

test('a refused phone remembers it and asks again only after “Ask again”', async ({ page }) => {
	const pc = new Pc(page);
	await handedLaptop(page, pc);
	const seen = asked(pc, 'cd'.repeat(32));
	await page.evaluate(() => (window as never as { __pcDrop: (c: number) => void }).__pcDrop(2));
	await expect(page.getByRole('dialog', { name: 'Asking Laptop' })).toBeVisible({ timeout: 20_000 });
	pc.sendTo(seen.conn, { t: 'denied', reason: 'This PC refused to sync with this phone.', refusal: 'refused' });
	await expect(page.getByRole('dialog', { name: 'Asking Laptop' })).toBeHidden();
	await expect.poll(async () => ((await stored(page)) as { pairings: { pcId: string; refused?: boolean }[] }).pairings.find((p) => p.pcId === '00000000000000bb')?.refused).toBe(true);
	const settings = await openSettings(page);
	await expect(settings).toContainText('Refused this device');
	const asksBefore = [...pc.connections.values()].filter((c) => c.messages[0]?.startsWith('{"t":"ask"')).length;
	await settings.getByRole('button', { name: 'Ask again' }).click();
	await expect.poll(() => [...pc.connections.values()].filter((c) => c.messages[0]?.startsWith('{"t":"ask"')).length, { timeout: 20_000 }).toBeGreaterThan(asksBefore);
});
