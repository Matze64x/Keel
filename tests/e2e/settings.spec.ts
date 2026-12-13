/**
 * The Settings dialog every app shares (keel/settings' SettingsDialog, in the demo at `?sync`): a
 * menu of its sections in their order (the app's own among them), each a pane; Days, and Data.
 */
import { expect, test, type Page } from '@playwright/test';

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');

async function openSettings(page: Page, section?: string) {
	await page.getByRole('button', { name: 'Settings' }).click();
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	if (section) await dialog.getByRole('button', { name: section, exact: true }).click();
	return dialog;
}

test.beforeEach(async ({ page }) => {
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
});

test('a menu of the sections in their order: Appearance, the app’s sections, Sync, Data, App; each opens as a pane with a way back; Done closes', async ({ page }) => {
	const settings = await openSettings(page);
	const entries = settings.locator('.settings-entry');
	await expect(entries).toHaveText(['Appearance›', 'Days›', 'Notes›', 'Sync›', 'Data›', 'App›']);
	await expect(settings.getByRole('heading', { level: 3 })).toHaveCount(0);
	await settings.getByRole('button', { name: 'Appearance' }).click();
	const appearance = settings.getByRole('region', { name: 'Appearance' });
	await expect(appearance.getByRole('radiogroup', { name: 'Theme' })).toBeVisible();
	await expect(appearance.getByLabel('Show dates')).toBeVisible();
	await expect(settings.getByRole('heading', { level: 3 })).toHaveText(['Appearance']);
	await settings.getByRole('button', { name: 'Settings', exact: true }).click();
	await settings.getByRole('button', { name: 'App', exact: true }).click();
	await expect(settings.getByRole('region', { name: 'App', exact: true })).toContainText('Version');
	await settings.getByRole('button', { name: 'Settings', exact: true }).click();
	await settings.getByRole('button', { name: 'Sync' }).click();
	await expect(settings.getByRole('region', { name: 'Sync' })).toContainText('This device');
	await settings.getByRole('button', { name: 'Done' }).click();
	await expect(settings).toBeHidden();
	// reopened: the menu again
	await expect((await openSettings(page)).locator('.settings-entry')).toHaveCount(6);
});

test('Days: the change is the app’s; a failure shows in the section', async ({ page }) => {
	const days = (await openSettings(page, 'Days')).getByRole('region', { name: 'Days' });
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
	const again = (await openSettings(page, 'Days')).getByRole('region', { name: 'Days' });
	await expect(again.getByLabel('Week starts on')).toHaveValue('7');
	await expect(again.getByLabel('New day starts at')).toHaveValue('30');
});

test('Data: the shortcuts on Import and Export; clearing asks first, and not while syncing', async ({ page }) => {
	await page.getByLabel('New note').fill('Keep me');
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page)).toHaveCount(1);
	let data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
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
	data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await expect(data.getByRole('button', { name: 'Clear data…' })).toBeDisabled();
	await expect(data).toContainText('To clear the data, turn off sync first.');
	await page.getByRole('button', { name: 'Done' }).click();
	await page.getByRole('switch', { name: 'Sync' }).click();
	await expect(page.getByRole('switch', { name: 'Sync' })).not.toBeChecked();

	data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await data.getByRole('button', { name: 'Clear data…' }).click();
	await ask.getByRole('button', { name: 'Clear data', exact: true }).click();
	await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden();
	await expect(notes(page)).toHaveCount(0);
});
