/**
 * The desktop app's updates (`keel/updates` on keel::updater), in a normal browser against a fake
 * Tauri backend: the Rust side's `updater_*` commands, faked with what they answer for each way the
 * copy was installed. What the commands do themselves (latest.json, download, signature, the Linux
 * installer) is tested in the crate (crates/keel/tests/updater.rs).
 */
import { expect, test, type Page } from '@playwright/test';

interface Fake {
	mode: 'installed' | 'portable' | 'other' | 'development' | 'unsupported';
	/** Why updates are off (status) */
	problem?: string | null;
	/** It can uninstall itself (status) */
	uninstalls?: boolean;
	/** What `updater_check` finds (null: up to date) */
	found: { version: string; display: string | null; notes: string | null; date: string | null; page: string | null } | null;
	/** What fails, by command name, with the Rust side's message */
	failures: Record<string, string>;
	/** The commands called, in order (with `updater_install_on_exit`'s argument), and the app's `settled` */
	calls: string[];
}

const NEW = { version: '2026.1201.8', display: '2026-12-01 abc1234', notes: 'Built from abc1234', date: '2026-12-01T10:00:00Z', page: 'https://github.com/Matze64x/Demo/releases/tag/v2026.1201.8' };

async function installFakeTauri(page: Page, fake: Omit<Fake, 'calls' | 'failures'> & { failures?: Record<string, string> }) {
	await page.addInitScript((initial) => {
		const fake: Fake = { ...initial, failures: initial.failures ?? {}, calls: [] };
		const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
			updater_status: () => ({ mode: fake.mode, version: '2026.1130.7', problem: fake.problem ?? null, name: 'Demo', uninstalls: fake.uninstalls ?? false }),
			updater_check: () => fake.found,
			updater_download: () => undefined,
			// (the real one restarts the app: never answers)
			updater_install: () => new Promise(() => undefined),
			updater_install_on_exit: () => undefined,
			updater_open_page: () => undefined,
			// (the real one exits the app: never answers)
			updater_uninstall: () => new Promise(() => undefined),
		};
		addEventListener('keel-demo-settled', () => fake.calls.push('settled'));
		Object.assign(window, {
			fake,
			__TAURI_INTERNALS__: {
				metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
				invoke: async (cmd: string, args: Record<string, unknown>) => {
					fake.calls.push(cmd === 'updater_install_on_exit' ? `${cmd}(${String(args['enabled'])})` : cmd === 'updater_uninstall' ? `${cmd}(${String(args['deleteData'])})` : cmd === 'updater_install' && args['hidden'] ? `${cmd}(hidden)` : cmd);
					const failure = fake.failures[cmd];
					if (failure) throw failure;
					const command = commands[cmd];
					if (!command) throw `unknown command ${cmd}`;
					return command(args);
				},
				transformCallback: () => 0,
			},
		});
	}, fake as Fake);
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { fake: Fake }).fake.calls);
const setFake = (page: Page, change: Partial<Fake>) => page.evaluate((change) => Object.assign((window as unknown as { fake: Fake }).fake, change), change);
const updateNotice = (page: Page) => page.getByRole('status').filter({ hasText: 'New version available.' });

async function open(page: Page, automatic: boolean, query = '') {
	await page.addInitScript((automatic) => localStorage.setItem('keel-demo-updates', automatic ? 'auto' : 'ask'), automatic);
	await page.goto(`/${query}`);
	await expect(page.getByRole('heading', { name: 'Keel demo' })).toBeVisible();
}

test('installed, manual updates: a new version waits for Update, which installs it and restarts', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: NEW });
	await open(page, false);
	await expect(page.getByText('Desktop release 2026.1130.7')).toBeVisible();
	// checked by itself at the start; nothing downloaded or installed unasked
	await expect(updateNotice(page)).toBeVisible();
	expect(await calls(page)).toEqual(['updater_status', 'updater_check']);

	await updateNotice(page).getByRole('button', { name: 'Update' }).click();
	await expect(page.getByRole('main').getByRole('button', { name: 'Updating…' })).toBeDisabled();
	// (all saved first, the backup too: the restart doesn't close the window as the user would)
	expect(await calls(page)).toEqual(['updater_status', 'updater_check', 'settled', 'updater_install']);
});

test('Update installs even when the storage never answers (the log can’t be saved)', async ({ page }) => {
	// (WebKit's IndexedDB can stop answering: then keel/log's saving never settles)
	await page.addInitScript(() => {
		indexedDB.open = () => ({}) as IDBOpenDBRequest;
	});
	await installFakeTauri(page, { mode: 'installed', found: NEW });
	await open(page, false);
	await updateNotice(page).getByRole('button', { name: 'Update' }).click();
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check', 'settled', 'updater_install']);
});

test('installed, automatic updates: downloaded in the background, installed when the app exits; no notice', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: NEW });
	await open(page, true);
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check', 'updater_download', 'updater_install_on_exit(true)']);
	await expect(page.getByRole('main').getByRole('button', { name: 'Update' })).toBeVisible();
	await expect(updateNotice(page)).toHaveCount(0);

	// switched to manual: not at exit any more, the notice instead; and back
	await page.getByLabel('Manual').check();
	await expect(updateNotice(page)).toBeVisible();
	await page.getByLabel('Automatic').check();
	await expect.poll(async () => (await calls(page)).slice(4)).toEqual(['updater_install_on_exit(false)', 'updater_download', 'updater_install_on_exit(true)']);
});

test('an app that runs on hidden (Keel): checks while hidden, installs a downloaded update once it may restart, restarting hidden', async ({ page }) => {
	await page.clock.install();
	await installFakeTauri(page, { mode: 'installed', found: null });
	await open(page, true, '?background');
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check']);
	// (hidden: the regular check still runs; it finds the new version and downloads it)
	await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' }));
	await setFake(page, { found: NEW });
	await page.clock.runFor(60 * 60_000);
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check', 'updater_check', 'updater_download', 'updater_install_on_exit(true)']);
	// not yet: the app says it may not restart now (e.g. its window is shown)
	await page.clock.runFor(2 * 60_000);
	expect(await calls(page)).toHaveLength(5);
	await page.evaluate(() => Object.assign(window, { keelDemoMayRestart: true }));
	await page.clock.runFor(60_000);
	await expect.poll(async () => (await calls(page)).slice(5)).toEqual(['settled', 'updater_install(hidden)']);
});

test('installed, automatic updates, an app without the background: never installs before it exits', async ({ page }) => {
	await page.clock.install();
	await installFakeTauri(page, { mode: 'installed', found: NEW });
	await page.addInitScript(() => Object.assign(window, { keelDemoMayRestart: true }));
	await open(page, true);
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check', 'updater_download', 'updater_install_on_exit(true)']);
	await page.clock.runFor(5 * 60_000);
	expect(await calls(page)).toHaveLength(4);
});

test('installed: up to date, and checking again', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: null });
	await open(page, false);
	await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check']);
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(page.getByText('Up to date.')).toBeVisible();
	await setFake(page, { found: NEW });
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(updateNotice(page)).toBeVisible();
});

test('failures are shown: a background download, an install', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: NEW, failures: { updater_download: 'Can’t download the update: signature mismatch' } });
	await open(page, true);
	await expect(page.getByRole('alert')).toHaveText('Can’t download the update: signature mismatch');
	expect(await calls(page)).not.toContain('updater_install_on_exit(true)');

	await setFake(page, { failures: { updater_install: 'The installer failed (exit status: 1): no space left' } });
	await page.getByRole('main').getByRole('button', { name: 'Update' }).click();
	await expect(page.getByRole('alert')).toHaveText('The installer failed (exit status: 1): no space left');
	// (can try again)
	await expect(page.getByRole('main').getByRole('button', { name: 'Update' })).toBeEnabled();
});

test('a failed check is shown', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: NEW, failures: { updater_check: 'Can’t check for updates: the server answered 404' } });
	await open(page, false);
	await expect(page.getByRole('alert')).toHaveText('Can’t check for updates: the server answered 404');
	await setFake(page, { failures: {} });
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(page.getByRole('alert')).toHaveCount(0);
	await expect(updateNotice(page)).toBeVisible();
});

for (const mode of ['portable', 'other'] as const) {
	test(`${mode}: never checks by itself; on request it tells the new version and opens its page`, async ({ page }) => {
		await installFakeTauri(page, { mode, found: NEW });
		await open(page, true);
		await expect(page.getByText('Desktop release 2026.1130.7')).toBeVisible();
		await page.waitForTimeout(500);
		expect(await calls(page)).toEqual(['updater_status']);
		// no setting: it never updates itself
		await expect(page.getByLabel('Automatic')).toBeHidden();

		await page.getByRole('button', { name: 'Check for updates' }).click();
		// (named as the web app names its versions)
		await expect(page.getByText('Version 2026-12-01 abc1234 available.')).toBeVisible();
		await expect(updateNotice(page)).toHaveCount(0);
		await page.getByRole('button', { name: 'Download' }).click();
		await expect.poll(() => calls(page)).toEqual(['updater_status', 'updater_check', 'updater_open_page']);
		// the log too, by the name, once (the Rust side doesn't log the check again)
		const text = await page.evaluate(() => (window as never as { __keelLog: { text(): Promise<string> } }).__keelLog.text());
		expect(text).toContain('New version found: 2026-12-01 abc1234');
		expect(text).not.toContain('2026.1201.8');
	});
}

test('a release without a display name (before Keel had it) is named by its number', async ({ page }) => {
	await installFakeTauri(page, { mode: 'portable', found: { ...NEW, display: null } });
	await open(page, true);
	await page.getByRole('button', { name: 'Check for updates' }).click();
	await expect(page.getByText('Version 2026.1201.8 available.')).toBeVisible();
});

for (const mode of ['development', 'unsupported'] as const) {
	test(`${mode}: no updates`, async ({ page }) => {
		await installFakeTauri(page, { mode, found: NEW });
		await open(page, true);
		await page.waitForTimeout(500);
		await expect(page.getByRole('button', { name: 'Check for updates' })).toHaveCount(0);
		expect(await calls(page)).toEqual(['updater_status']);
	});
}

test('an app built without the updater: no updates', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: NEW, failures: { updater_status: 'Command updater_status not found' } });
	await open(page, true);
	await page.waitForTimeout(500);
	await expect(page.getByRole('button', { name: 'Check for updates' })).toHaveCount(0);
	expect(await calls(page)).toEqual(['updater_status']);
});

test('a tauri.conf.json without a sound plugins.updater: shown, nothing checked', async ({ page }) => {
	const problem = 'Updates are switched off: tauri.conf.json’s plugins.updater needs "requireSignedVersion": true.';
	await installFakeTauri(page, { mode: 'installed', found: NEW, problem });
	await open(page, true);
	await expect(page.getByRole('alert')).toHaveText(problem);
	await page.waitForTimeout(500);
	expect(await calls(page)).toEqual(['updater_status']);
});

test('Uninstall… asks first, saves, and deletes the data unless told to keep it', async ({ page }) => {
	await installFakeTauri(page, { mode: 'installed', found: null, uninstalls: true, failures: { updater_uninstall: 'Can’t remove /home/me/.local/bin/demo: denied' } });
	await open(page, false);
	const ask = page.getByRole('button', { name: 'Uninstall…' });
	const dialog = page.getByRole('dialog', { name: 'Uninstall Demo?' });
	const uninstalls = async () => (await calls(page)).filter((c) => c === 'settled' || c.startsWith('updater_uninstall'));
	await ask.click();
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(dialog).toHaveCount(0);
	expect(await uninstalls()).toEqual([]);
	// a failure is shown, and the app goes on
	await ask.click();
	await expect(dialog.getByText('Other devices and backup files keep theirs.')).toBeVisible();
	await dialog.getByRole('button', { name: 'Uninstall', exact: true }).click();
	await expect(dialog.getByRole('alert')).toContainText('Can’t remove');
	// (saved also then: the backup file stays)
	expect(await uninstalls()).toEqual(['settled', 'updater_uninstall(true)']);
	await setFake(page, { failures: {} });
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await ask.click();
	await dialog.getByLabel('Also delete its data on this PC').uncheck();
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	// (each time anew: the data goes unless it's unchecked)
	await ask.click();
	await expect(dialog.getByLabel('Also delete its data on this PC')).toBeChecked();
	await dialog.getByLabel('Also delete its data on this PC').uncheck();
	await dialog.getByRole('button', { name: 'Uninstall', exact: true }).click();
	await expect(dialog.getByRole('button', { name: 'Uninstalling…' })).toBeDisabled();
	await expect.poll(uninstalls).toEqual(['settled', 'updater_uninstall(true)', 'settled', 'updater_uninstall(false)']);
	// (closed meanwhile: not a second time)
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(ask).toBeDisabled();
});

test('a copy its installer didn’t put there has no Uninstall…', async ({ page }) => {
	await installFakeTauri(page, { mode: 'portable', found: null });
	await open(page, false);
	await expect(page.getByRole('button', { name: 'Check for updates' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Uninstall…' })).toHaveCount(0);
});
