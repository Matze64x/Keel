/**
 * The Settings dialog every app shares (keel/settings' SettingsDialog, in the demo at `?sync`): its
 * order, the app's own sections in it, Days, and Data.
 */
import { expect, test, type Page } from '@playwright/test';

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');

async function openSettings(page: Page) {
	await page.getByRole('button', { name: 'Settings' }).click();
	return page.getByRole('dialog', { name: 'Settings' });
}

test.beforeEach(async ({ page }) => {
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
});

test('the sections in their order: Appearance (with the app’s own setting), the app’s sections, Devices, Data, App; Done closes', async ({ page }) => {
	const settings = await openSettings(page);
	await expect(settings.getByRole('heading', { level: 3 })).toHaveText(['Appearance', 'Days', 'Notes', 'Devices', 'Data', 'App']);
	const appearance = settings.getByRole('region', { name: 'Appearance' });
	await expect(appearance.getByRole('radiogroup', { name: 'Theme' })).toBeVisible();
	await expect(appearance.getByLabel('Show dates')).toBeVisible();
	await expect(settings.getByRole('region', { name: 'App', exact: true })).toContainText('Version');
	// a line between sections, none above the first
	// (toHaveCSS: evaluateAll over the sections crashed Firefox)
	const sections = settings.locator('.settings > section');
	await expect(sections).toHaveCount(6);
	await expect(sections.first()).toHaveCSS('border-top-style', 'none');
	for (let i = 1; i < 6; i++) await expect(sections.nth(i)).toHaveCSS('border-top-style', 'solid');
	await settings.getByRole('button', { name: 'Done' }).click();
	await expect(settings).toBeHidden();
});

test('Days: the change is the app’s; a failure shows in the section', async ({ page }) => {
	const days = (await openSettings(page)).getByRole('region', { name: 'Days' });
	await expect(days).toContainText('For the demo. For all synced devices.');
	await days.getByLabel('Week starts on').selectOption('7');
	await days.getByLabel('New day starts at').selectOption('00:30');
	await expect(days.getByRole('alert')).toHaveCount(0);
	await days.getByLabel('New day starts at').selectOption('01:00');
	await expect(days.getByRole('alert')).toHaveText("Couldn't save: Not today");
	// the control shows the saved setting again
	await expect(days.getByLabel('New day starts at')).toHaveValue('30');
	// reopened: what was saved
	await page.getByRole('button', { name: 'Done' }).click();
	const again = (await openSettings(page)).getByRole('region', { name: 'Days' });
	await expect(again.getByLabel('Week starts on')).toHaveValue('7');
	await expect(again.getByLabel('New day starts at')).toHaveValue('30');
});

test('Data: the shortcuts on Import and Export; clearing asks first, and not while syncing', async ({ page }) => {
	await page.getByLabel('New note').fill('Keep me');
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page)).toHaveCount(1);
	let data = (await openSettings(page)).getByRole('region', { name: 'Data' });
	await expect(data.getByRole('button', { name: 'Import' })).toHaveAttribute('title', /^(Ctrl\+o|⌘ o)$/);
	await expect(data.getByRole('button', { name: 'Export' })).toHaveAttribute('title', /^(Ctrl\+s|⌘ s)$/);

	await data.getByRole('button', { name: 'Clear data…' }).click();
	const ask = page.getByRole('dialog', { name: 'Clear data?' });
	await expect(ask).toContainText('Deletes all notes on this device. Other devices keep theirs. Export first to keep a copy.');
	await ask.getByRole('button', { name: 'Cancel' }).click();
	await expect(ask).toBeHidden();
	await expect(notes(page)).toHaveCount(1);

	await page.getByRole('button', { name: 'Done' }).click();
	await page.getByRole('switch', { name: 'Sync' }).click();
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeChecked();
	data = (await openSettings(page)).getByRole('region', { name: 'Data' });
	await expect(data.getByRole('button', { name: 'Clear data…' })).toBeDisabled();
	await expect(data).toContainText('To clear the data, turn off sync first.');
	await page.getByRole('button', { name: 'Done' }).click();
	await page.getByRole('switch', { name: 'Sync' }).click();
	await expect(page.getByRole('switch', { name: 'Sync' })).not.toBeChecked();

	data = (await openSettings(page)).getByRole('region', { name: 'Data' });
	await data.getByRole('button', { name: 'Clear data…' }).click();
	await ask.getByRole('button', { name: 'Clear data', exact: true }).click();
	await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden();
	await expect(notes(page)).toHaveCount(0);
});
