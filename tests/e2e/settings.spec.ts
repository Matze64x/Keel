/**
 * The Settings dialog every app shares (keel/settings' SettingsDialog, in the demo at `?sync`): a
 * menu of its sections in their order (the app's own among them), each a pane; Days, and Data.
 */
import { expect, test, type Page } from '@playwright/test';
import { makeProfile } from 'keel/test/playwright';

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
	// (a new install asks for a profile first)
	await makeProfile(page);
});

test('a menu of the sections in their order: Appearance, the app’s sections, Sync, Data, App, with their values; each opens as a pane with a way back; the × closes', async ({ page }) => {
	const settings = await openSettings(page);
	const entries = settings.locator('.settings-entry');
	await expect(entries.locator('.title')).toHaveText(['Appearance', 'Days', 'Notes', 'Sync', 'Data', 'App']);
	// (each row's current value: the theme, the days, sync, the profile shown)
	await expect(entries.nth(0)).toContainText('Automatic');
	await expect(entries.nth(1)).toContainText(/(Mon|Sun) · \d\d:\d\d/);
	await expect(entries.nth(3)).toContainText('Off');
	await expect(settings.getByRole('button', { name: 'Data', exact: true })).toHaveAccessibleDescription('Mine');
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
	await settings.getByRole('button', { name: 'Close', exact: true }).click();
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
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	const again = (await openSettings(page, 'Days')).getByRole('region', { name: 'Days' });
	await expect(again.getByLabel('Week starts on')).toHaveValue('7');
	await expect(again.getByLabel('New day starts at')).toHaveValue('30');
});

test('Data: the shortcuts on Import and Export; deleting the only profile asks first, then there is none (also while syncing): the app asks for one', async ({ page }) => {
	await page.getByLabel('New note').fill('Keep me');
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page)).toHaveCount(1);
	let data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await expect(data.getByRole('button', { name: 'Import' })).toHaveAttribute('title', /^(Ctrl\+o|⌘ o)$/);
	await expect(data.getByRole('button', { name: 'Export' })).toHaveAttribute('title', /^(Ctrl\+s|⌘ s)$/);

	// (Clear data is only for data that can't be read: a profile is deleted, everywhere)
	await expect(data.getByRole('button', { name: 'Clear data…' })).toHaveCount(0);
	await data.getByRole('button', { name: 'Delete…' }).click();
	const ask = page.getByRole('dialog', { name: 'Delete “Mine”?' });
	await expect(ask).toContainText('Deletes it on this device and on every device it syncs with. Export first to keep a copy.');
	await ask.getByRole('button', { name: 'Cancel' }).click();
	await expect(ask).toBeHidden();
	await expect(notes(page)).toHaveCount(1);

	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await page.getByRole('switch', { name: 'Sync' }).click();
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeChecked();
	data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await data.getByRole('button', { name: 'Delete…' }).click();
	await ask.getByRole('button', { name: 'Delete', exact: true }).click();
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(page.getByRole('region', { name: 'New profile' })).toBeVisible();
	await expect(page.getByLabel('New note')).toHaveCount(0);
	// (a new one: the app is back, empty)
	await makeProfile(page, 'Again');
	await expect(notes(page)).toHaveCount(0);
	await expect(page.getByLabel('New note')).toBeVisible();
});

test('Data: profiles are made, shown, merged into another and deleted', async ({ page }) => {
	const add = async (text: string) => {
		await page.getByLabel('New note').fill(text);
		await page.getByRole('button', { name: 'Add', exact: true }).click();
	};
	await add('Mine');
	let data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await data.getByRole('button', { name: 'New profile…' }).click();
	await data.getByLabel('New profile').fill('Ours');
	await data.getByRole('button', { name: 'Make' }).click();
	// (made and shown: the new one is empty)
	await expect(data.getByRole('textbox', { name: 'Profile', exact: true })).toHaveValue('Ours');
	const list = data.getByRole('list', { name: 'Profiles' });
	await expect(list.getByRole('listitem')).toHaveCount(2);
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(notes(page)).toHaveCount(0);
	await add('Ours');
	await expect(notes(page)).toHaveCount(1);

	// the first one again: its own data
	data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await data.getByRole('list', { name: 'Profiles' }).getByRole('button', { name: 'Show Mine' }).click();
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(notes(page).filter({ hasText: 'Mine' })).toBeVisible();
	await expect(notes(page)).toHaveCount(1);

	// "Ours" merged into the shown one: its notes join, and it's gone
	data = (await openSettings(page, 'Data')).getByRole('region', { name: 'Data' });
	await data.getByRole('list', { name: 'Profiles' }).getByRole('button', { name: 'Merge Ours into…' }).click();
	await page.getByRole('dialog', { name: 'Merge “Ours” into…' }).getByRole('button', { name: 'Mine', exact: true }).click();
	await expect(data.getByRole('list', { name: 'Profiles' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(notes(page)).toHaveCount(2);
});

test('a pane opened by a click focuses its way back without a ring (until a key is pressed); opened by the keyboard, with one', async ({ page }) => {
	const settings = await openSettings(page, 'Appearance');
	const back = settings.getByRole('button', { name: 'Settings', exact: true });
	await expect(back).toBeFocused();
	await expect(back).toHaveCSS('outline-style', 'none');
	await back.click();
	const entry = settings.getByRole('button', { name: 'Appearance' });
	await expect(entry).toBeFocused();
	await expect(entry).toHaveCSS('outline-style', 'none');
	await page.keyboard.press('Enter');
	await expect(back).toBeFocused();
	await expect(back).toHaveCSS('outline-style', 'solid');
});
