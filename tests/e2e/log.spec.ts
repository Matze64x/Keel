/**
 * keel/log in the demo app (it starts the log as the apps do; `window.__keelLog` is the log): entries
 * are kept across a reload (IndexedDB), only the newest 500, and "Copy log" in Settings puts the text
 * on the clipboard (Chromium: log-chromium.spec.ts). The sync's lines are tested with its fake PC
 * (sync-phone.spec.ts).
 */
import { expect, test, type Page } from '@playwright/test';

interface TestLog {
	info(area: string, message: string): void;
	flush(): Promise<void>;
	text(): Promise<string>;
	readonly entries: readonly { level: string; area: string; message: string }[];
}

const logOf = (page: Page) => ({
	info: (area: string, message: string) => page.evaluate(([area, message]) => (window as never as { __keelLog: TestLog }).__keelLog.info(area, message), [area, message] as const),
	flush: () => page.evaluate(() => (window as never as { __keelLog: TestLog }).__keelLog.flush()),
	text: () => page.evaluate(() => (window as never as { __keelLog: TestLog }).__keelLog.text()),
	messages: () => page.evaluate(() => (window as never as { __keelLog: TestLog }).__keelLog.entries.map((e) => e.message)),
});

async function open(page: Page) {
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
}

test('entries show in the text, with a header, and are still there after a reload', async ({ page }) => {
	await open(page);
	const log = logOf(page);
	await log.info('test', 'Something happened');
	const text = await log.text();
	expect(text).toMatch(/^Keel demo log, copied \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\nVersion: \S+/);
	expect(text).toContain('\nRunning as: browser\n');
	expect(text).toMatch(/\nTime zone: .+ \(UTC[+-]\d\d:\d\d\)\n/);
	expect(text).toMatch(/\n\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} info  test  Something happened\n/);
	// saved shortly after (no flush): the reload finds it
	await page.waitForTimeout(2500);
	await page.reload();
	await expect.poll(() => logOf(page).messages()).toContain('Something happened');
});

test('only the newest 500 entries are kept', async ({ page }) => {
	await open(page);
	const log = logOf(page);
	await page.evaluate(() => {
		for (let i = 0; i < 520; i++) (window as never as { __keelLog: TestLog }).__keelLog.info('test', `line ${i}`);
	});
	await log.flush();
	await page.reload();
	await expect.poll(() => logOf(page).messages()).toContain('line 519');
	const messages = await logOf(page).messages();
	expect(messages).toHaveLength(500);
	// the newest lines, in order (the page's own lines, e.g. the sync's, may have pushed out a few more)
	const kept = messages.filter((m) => m.startsWith('line '));
	expect(kept.length).toBeGreaterThan(450);
	expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => `line ${520 - kept.length + i}`));
});

test('"Copy log" in Settings puts the text on the clipboard and says so', async ({ page }, testInfo) => {
	await open(page);
	await logOf(page).info('test', 'On the clipboard');
	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'App', exact: true }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Copy log' }).click();
	// (WebKit, as Safari and the Linux desktop app's WebKitGTK, takes it)
	await expect(page.getByText('Log copied. Paste it into a message.')).toBeVisible();
	// (WebKit doesn't let a page read the clipboard: what it writes is checked in the next test)
	if (testInfo.project.name === 'iphone') return;
	const clipboard = await page.evaluate(() => navigator.clipboard.readText());
	expect(clipboard).toMatch(/^Keel demo log, copied /);
	expect(clipboard).toContain(' info  test  On the clipboard\n');
});

test('"Copy log" hands the text over as a ClipboardItem (written in the tap, as Safari wants it)', async ({ page }) => {
	// (a stand-in clipboard catches what the page writes)
	await page.addInitScript(() => {
		const copied: string[] = [];
		Object.assign(window, { __copied: copied });
		Object.defineProperty(navigator, 'clipboard', {
			value: {
				write: async (items: ClipboardItem[]) => {
					const blob = await items[0]!.getType('text/plain');
					copied.push(await blob.text());
				},
				writeText: async (text: string) => void copied.push(text),
			},
		});
	});
	await open(page);
	await logOf(page).info('test', 'Before copying');
	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'App', exact: true }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Copy log' }).click();
	await expect(page.getByText('Log copied. Paste it into a message.')).toBeVisible();
	const copied = await page.evaluate(() => (window as never as { __copied: string[] }).__copied);
	expect(copied).toHaveLength(1);
	expect(copied[0]).toMatch(/^Keel demo log, copied /);
	expect(copied[0]).toContain(' info  test  Before copying\n');
});

test('the log can be read in Settings: newest first, only problems, a search, and cleared', async ({ page }) => {
	await open(page);
	const log = logOf(page);
	await log.info('test', 'An ordinary line');
	await page.evaluate(() => (window as never as { __keelLog: { warn(a: string, m: string): void } }).__keelLog.warn('test', 'Something went wrong'));
	await page.getByRole('button', { name: 'Settings' }).click();
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	await dialog.getByRole('button', { name: 'App', exact: true }).click();
	await dialog.getByText('Log', { exact: true }).click();
	const lines = dialog.getByRole('list', { name: 'Log lines, newest first' });
	await expect(lines.getByRole('listitem').first()).toContainText('Something went wrong');
	await expect(lines).toContainText('An ordinary line');
	await dialog.getByRole('radiogroup', { name: 'Lines' }).getByText('Problems').click();
	await expect(lines).not.toContainText('An ordinary line');
	await expect(lines).toContainText('Something went wrong');
	await dialog.getByRole('radiogroup', { name: 'Lines' }).getByText('All').click();
	await dialog.getByLabel('Search the log').fill('ordinary');
	await expect(lines.getByRole('listitem')).toHaveCount(1);
	await dialog.getByLabel('Search the log').fill('');
	await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
	await dialog.getByRole('button', { name: 'Clear for good' }).click();
	await expect(dialog.getByText('The log is empty.')).toBeVisible();
});
