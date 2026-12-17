/**
 * Updates of the installed web app (`keel/updates`), against published builds of the demo app (with
 * their service worker): the update server (src/updates/update-server.mjs) serves the "next" build
 * once it's published, as GitHub Pages would. One server per project; the tests here run one after
 * the other (they switch it).
 */
import { expect, test, type Page } from '@playwright/test';
import { e2eUrls } from 'keel/test/playwright';

// (serial: they switch the server; slow: they wait for downloads and installs on purpose)
test.describe.configure({ mode: 'serial', timeout: 90_000 });

let server = '';
let PUBLISHED = '';
test.beforeEach(async ({ request }, testInfo) => {
	const urls = e2eUrls(testInfo);
	server = urls.updateServer;
	PUBLISHED = `${server}${urls.base}`;
	await request.get(`${server}/publish/first`);
});

const waitForApp = (page: Page) => expect(page.getByRole('heading', { name: 'Keel demo' })).toBeVisible();

/** Opens the app as on every start after the first: served by its service worker */
async function openPublished(page: Page) {
	await page.goto(PUBLISHED);
	await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
	// (on the very first visit the page isn't controlled yet, and a new version would take over at once)
	await page.reload();
	await waitForApp(page);
	expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
	// (the app checks for a new version when it starts: let that be done before one is published)
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(page.getByText('Up to date.')).toBeVisible();
}

/** From now on the server offers the next version */
const publishNext = async (page: Page) => void (await page.request.get(`${server}/publish/next`));

/** The version the app runs */
async function runningVersion(page: Page): Promise<string> {
	const text = (await page.getByText(/^Version /).textContent()) ?? '';
	return text.endsWith(' next') ? 'next' : 'first';
}

const updateNotice = (page: Page) => page.getByRole('status').filter({ hasText: 'New version available.' });

/** Whether the page marked before the update is still there (while it reloads: yes, ask again) */
const stillOld = (page: Page) => page.evaluate(() => 'beforeUpdate' in window).catch(() => true);

test('the app shows its version and checks for updates', async ({ page }) => {
	await openPublished(page);
	// (never "unknown": then version.json always matches, and no update is ever seen)
	await expect(page.getByText(/^Version /)).toHaveText(/^Version \d{4}-\d{2}-\d{2} [0-9a-f]+$/);
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(page.getByText('Up to date.')).toBeVisible();
});

test('manual updates: a new version waits until Update, then takes over', async ({ context }) => {
	let page = await context.newPage();
	await openPublished(page);
	await page.getByLabel('Manual').check();
	await publishNext(page);
	// (the app may notice the new version by itself first: the button then says Update)
	await page
		.getByRole('button', { name: 'Check for updates' })
		.click({ timeout: 5000 })
		.catch(() => undefined);
	await expect(updateNotice(page)).toBeVisible();

	// the browser looks for it too, several times (a restart would then use it), but the service
	// worker refuses it each time
	const held = await page.evaluate(async () => {
		const registration = await navigator.serviceWorker.ready;
		for (let i = 0; i < 3; i++) {
			await registration.update().catch(() => undefined);
			await new Promise((r) => setTimeout(r, 500));
		}
		return registration.waiting === null && registration.installing === null;
	});
	expect(held).toBe(true);
	// closed and started again: still the version it had
	await page.close();
	page = await context.newPage();
	await page.goto(PUBLISHED);
	await waitForApp(page);
	expect(await runningVersion(page)).toBe('first');

	// Update: installs it, and the app reloads with it (with its setting)
	await page.evaluate(() => Object.assign(window, { beforeUpdate: true }));
	await updateNotice(page).getByRole('button', { name: 'Update' }).click();
	await expect.poll(() => stillOld(page), { timeout: 30_000 }).toBe(false);
	await waitForApp(page);
	expect(await runningVersion(page)).toBe('next');
	await expect(updateNotice(page)).toHaveCount(0);
	await expect(page.getByLabel('Manual')).toBeChecked();
	// the log tells what the service worker did (where an update stops, if it does)
	const logged = () => page.evaluate(() => (window as never as { __keelLog: { entries: { message: string }[] } }).__keelLog.entries.map((e) => e.message).join('\n'));
	await expect.poll(logged).toContain('Service worker: The update setting allows it: downloading the app');
	await expect.poll(logged).toContain('Service worker: Downloaded: the new version is installed');
});

test('manual: Update tapped while the server still has the old service worker (just published): it keeps trying', async ({ page }) => {
	await openPublished(page);
	await page.getByLabel('Manual').check();
	// version.json is new at once, sw.js only 4 s later: the first try (at most ~2.5 s in, after the
	// Check guard below) still gets the old one, so only a retry brings the new version (code that
	// tried once and then waited 60 s, as before the retries, fails the poll below)
	await page.request.get(`${server}/publish/next/lag/4000`);
	// (the app may notice the new version by itself first: the button then says Update)
	await page
		.getByRole('button', { name: 'Check for updates' })
		.click({ timeout: 2000 })
		.catch(() => undefined);
	await expect(updateNotice(page)).toBeVisible();
	await page.evaluate(() => Object.assign(window, { beforeUpdate: true }));
	await updateNotice(page).getByRole('button', { name: 'Update' }).click();
	await expect.poll(() => stillOld(page), { timeout: 30_000 }).toBe(false);
	await waitForApp(page);
	expect(await runningVersion(page)).toBe('next');
});

test('manual: Update never stays stuck when the download hangs: it says so and can be tapped again', async ({ page }) => {
	test.setTimeout(150_000);
	await openPublished(page);
	await page.getByLabel('Manual').check();
	// the new service worker's download never answers (as seen on phones: only a restart helped)
	await page.request.get(`${server}/publish/next/stall`);
	// (the app may notice the new version by itself first: the button then says Update)
	await page
		.getByRole('button', { name: 'Check for updates' })
		.click({ timeout: 2000 })
		.catch(() => undefined);
	await expect(updateNotice(page)).toBeVisible();
	await updateNotice(page).getByRole('button', { name: 'Update' }).click();
	// not "Updating…" for ever: after the install timeout it says why (in the notice too), and Update works again
	const notice = page.getByRole('alert').filter({ hasText: 'New version available.' });
	await expect(notice).toContainText('Can’t update', { timeout: 90_000 });
	await expect(notice.getByRole('button', { name: 'Update' })).toBeEnabled();
});

test('automatic: a new version installs in the background and takes over when the app is hidden', async ({ page }) => {
	await openPublished(page);
	await publishNext(page);
	await page.getByRole('button', { name: 'Check for updates' }).click();
	// downloaded and waiting, while the app is in use; no notice
	await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.ready).waiting !== null), { timeout: 30_000 }).toBe(true);
	await expect(updateNotice(page)).toHaveCount(0);
	expect(await runningVersion(page)).toBe('first');

	const hide = () =>
		page.evaluate(() => {
			Object.assign(window, { beforeUpdate: true });
			Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
			document.dispatchEvent(new Event('visibilitychange'));
		});
	// not while something is being edited: a dialog is open
	await page.getByRole('button', { name: 'Open a dialog' }).click();
	await expect(page.getByRole('dialog', { name: 'A dialog' })).toBeVisible();
	await hide();
	await page.waitForTimeout(1500);
	expect(await page.evaluate(() => 'beforeUpdate' in window)).toBe(true);
	await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }));
	await page.keyboard.press('Escape');

	// the app goes to the background: it switches
	await hide();
	await expect.poll(() => stillOld(page), { timeout: 30_000 }).toBe(false);
	await waitForApp(page);
	expect(await runningVersion(page)).toBe('next');
});
