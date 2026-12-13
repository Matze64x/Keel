/**
 * Syncing two devices with keel/workspace's real storage (the demo app at `/?sync`, as the apps'
 * sync.spec.ts): two browser contexts (each its own IndexedDB, like two devices) whose sync managers
 * are connected through the test runner instead of the network, via `window.__keelSync`.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

interface Device {
	page: Page;
	id: string;
	kind: 'pc' | 'phone';
}

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');
const note = (page: Page, text: string) => notes(page).filter({ has: page.getByText(text, { exact: true }) });

async function openDevice(context: BrowserContext, id: string, kind: 'pc' | 'phone'): Promise<Device> {
	const page = await context.newPage();
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
	return { page, id, kind };
}

async function add(page: Page, text: string) {
	await page.getByLabel('New note').fill(text);
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(note(page, text)).toBeVisible();
}

/** Bridges already set up (they survive reloads) */
const bridged = new WeakSet<Page>();

/** Connects two devices' sync managers; messages go through the test runner (in order). */
async function connect(a: Device, b: Device) {
	const links: [Device, Device][] = [
		[a, b],
		[b, a],
	];
	for (const [from, to] of links) {
		if (bridged.has(from.page)) continue;
		bridged.add(from.page);
		await from.page.exposeBinding(`__sendTo_${to.id}`, async (_source, text: string) => {
			await to.page.evaluate(([peer, text]) => (window as never as { __receive: Record<string, (t: string) => void> }).__receive[peer]!(text), [from.id, text] as const);
		});
	}
	// a mailbox per connection first: messages arriving before the session is attached wait there
	for (const [self, peer] of links) {
		await self.page.evaluate((peer) => {
			const w = window as never as { __receive?: Record<string, (t: string) => void>; __inbox?: Record<string, string[]> };
			const inbox: string[] = ((w.__inbox ??= {})[peer] = []);
			(w.__receive ??= {})[peer] = (text) => void inbox.push(text);
		}, peer.id);
	}
	for (const [self, peer] of links) {
		await self.page.evaluate(
			({ self, peer }) => {
				const w = window as never as {
					__keelSync: { workspace: unknown; format: unknown; names: unknown; reportSync: unknown; SyncManager: new (...args: unknown[]) => { attach(c: unknown, phone: boolean): { receive(t: string): void; closed(): void } } };
					__receive?: Record<string, (t: string) => void>;
					__inbox?: Record<string, string[]>;
					__managers?: unknown[];
				} & Record<string, (t: string) => Promise<void>>;
				const { workspace, format, names, reportSync, SyncManager } = w.__keelSync;
				const manager = new SyncManager({ workspace, format, names, report: reportSync }, () => ({ id: self.id, name: self.id, kind: self.kind }));
				// messages are passed on one after the other, in order
				let chain = Promise.resolve();
				const connection = {
					peerId: peer.id,
					send: (text: string) => void (chain = chain.then(() => w[`__sendTo_${peer.id}`]!(text))),
					close: () => undefined,
				};
				(w.__managers ??= []).push(manager);
				const handlers = manager.attach(connection, peer.kind === 'phone');
				(w.__receive ??= {})[peer.id] = handlers.receive;
				for (const text of w.__inbox![peer.id]!.splice(0)) handlers.receive(text);
			},
			{ self: { id: self.id, kind: self.kind }, peer: { id: peer.id, kind: peer.kind } },
		);
	}
}

test('two devices sync additions and deletions both ways, and keep their base across restarts', async ({ browser }) => {
	const pcContext = await browser.newContext();
	const phoneContext = await browser.newContext();
	const pc = await openDevice(pcContext, 'pc-1', 'pc');
	const phone = await openDevice(phoneContext, 'phone-1', 'phone');

	for (const text of ['Run', 'Read', 'Write']) await add(pc.page, text);
	await add(phone.page, 'Added on the phone');
	await connect(pc, phone);

	// both have data and never synced: their data sets aren't related, nothing is merged until the
	// user chooses to combine them (on either device; here the phone)
	const unrelated = (page: Page, peer: string) =>
		page.evaluate((peer) => (window as never as { __managers: { unrelated: Record<string, { theirs: { name: string }; mine: { name: string } }> }[] }).__managers.at(-1)!.unrelated[peer] ?? null, peer);
	await expect.poll(() => unrelated(pc.page, 'phone-1')).toEqual({ theirs: { id: expect.any(String), name: 'phone-1', renamedAt: 0 }, mine: { id: expect.any(String), name: 'pc-1', renamedAt: 0 } });
	await expect.poll(() => unrelated(phone.page, 'pc-1')).not.toBe(null);
	await expect(notes(pc.page)).toHaveCount(3);
	await expect(notes(phone.page)).toHaveCount(1);
	await phone.page.evaluate(() => (window as never as { __managers: { combine(id: string): void }[] }).__managers.at(-1)!.combine('pc-1'));

	// combined: both sides have everything, and the app's report
	await expect(notes(pc.page)).toHaveCount(4);
	await expect(notes(phone.page)).toHaveCount(4);
	await expect(phone.page.getByRole('status')).toContainText('Synced with pc-1. Notes: 3 added.');

	// an addition on the phone reaches the PC; a deletion on the PC reaches the phone
	await add(phone.page, 'Second on the phone');
	await expect(note(pc.page, 'Second on the phone')).toBeVisible();
	await pc.page.getByRole('button', { name: 'Delete Run' }).click();
	await expect(notes(phone.page)).toHaveCount(4);
	await expect(note(phone.page, 'Run')).toHaveCount(0);

	// after a restart (apart meanwhile), a deletion on the phone still carries over: the base was stored
	await phone.page.reload();
	await pc.page.reload();
	await expect(notes(phone.page)).toHaveCount(4);
	await phone.page.getByRole('button', { name: 'Delete Read' }).click();
	await expect(notes(phone.page)).toHaveCount(3);
	await add(pc.page, 'Added on the PC while apart');
	await connect(pc, phone);
	await expect(notes(pc.page)).toHaveCount(4);
	await expect(notes(phone.page)).toHaveCount(4);
	await expect(note(phone.page, 'Added on the PC while apart')).toBeVisible();
	await expect(note(pc.page, 'Read')).toHaveCount(0);

	await pcContext.close();
	await phoneContext.close();
});

test('clearing the data on one device deletes nothing elsewhere: the next sync brings it back', async ({ browser }) => {
	const pcContext = await browser.newContext();
	const phoneContext = await browser.newContext();
	const pc = await openDevice(pcContext, 'pc-1', 'pc');
	const phone = await openDevice(phoneContext, 'phone-1', 'phone');
	for (const text of ['Run', 'Read', 'Write']) await add(pc.page, text);
	await connect(pc, phone);
	await expect(notes(phone.page)).toHaveCount(3);

	// apart (restarted), the phone clears its data; its base for the PC goes with it
	await phone.page.reload();
	await pc.page.reload();
	await expect(notes(phone.page)).toHaveCount(3);
	await phone.page.getByRole('button', { name: 'Settings' }).click();
	await phone.page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Data', exact: true }).click();
	await phone.page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Clear data…' }).click();
	await phone.page.getByRole('dialog', { name: 'Clear data?' }).getByRole('button', { name: 'Clear data' }).click();
	await expect(notes(phone.page)).toHaveCount(0);

	await connect(pc, phone);
	await expect(notes(phone.page)).toHaveCount(3);
	await expect(notes(pc.page)).toHaveCount(3);

	await pcContext.close();
	await phoneContext.close();
});
