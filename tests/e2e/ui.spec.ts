/**
 * `keel/ui` in the demo app (dev server): shortcuts and their help, notices, the modal dialog and
 * the segmented choice.
 */
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await expect(page.getByRole('heading', { name: 'UI' })).toBeVisible();
});

test('a shortcut opens the dialog; Escape closes it and the focus returns', async ({ page }) => {
	const opener = page.getByRole('button', { name: 'New thing' });
	await opener.focus();
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	// (the accent passed in as style)
	expect(await dialog.evaluate((d) => getComputedStyle(d).getPropertyValue('--accent').trim())).toBe('#c33');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(opener).toBeFocused();
});

test('while a dialog is open only its shortcuts apply; Enter in a dropdown submits the form', async ({ page }) => {
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	// (no field is marked autofocus: the dialog itself has the focus, so a key isn't typing)
	await expect(dialog).toBeFocused();
	// "i" belongs to the page behind: nothing happens ("?" opening nothing either, checked after "i")
	await page.keyboard.press('i');
	await page.keyboard.press('?');
	await page.waitForTimeout(200);
	await expect(page.getByRole('status')).toHaveCount(0);
	await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0);
	await dialog.getByLabel('Fruit').selectOption('pear');
	await dialog.getByLabel('Fruit').press('Enter');
	await expect(dialog).toHaveCount(0);
	await expect(page.getByText('Saved: pear')).toBeVisible();
	// (closed by the app after saving, not by the user: `onclose` didn't fire)
	await expect(page.getByText('Closed: 0')).toBeVisible();
	// the dialog's own shortcut (Mod+Enter) saves too, also from inside the dropdown
	await page.keyboard.press('n');
	await dialog.getByLabel('Fruit').selectOption('apple');
	await dialog.getByLabel('Fruit').press('ControlOrMeta+Enter');
	await expect(page.getByText('Saved: apple')).toBeVisible();
});

test('? shows the shortcuts that apply, by group', async ({ page }) => {
	await page.keyboard.press('?');
	const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
	await expect(help).toBeVisible();
	await expect(help.getByRole('heading', { name: 'Things' })).toBeVisible();
	await expect(help).toContainText('New thing');
	await expect(help).toContainText('g then e');
	// (the dialog's shortcut only applies while its dialog is open)
	await expect(help).not.toContainText('Save the thing');
	await help.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(help).toHaveCount(0);
});

test('notices: a new info replaces the last, errors stay (each text once) until dismissed', async ({ page }) => {
	await page.keyboard.press('i');
	await expect(page.getByRole('status')).toHaveText(/Info 1/);
	await page.keyboard.press('i');
	await expect(page.getByRole('status')).toHaveCount(1);
	await expect(page.getByRole('status')).toHaveText(/Info 2/);
	// a sequence: g, then e
	await page.keyboard.press('g');
	await page.keyboard.press('e');
	await page.keyboard.press('g');
	await page.keyboard.press('e');
	await expect(page.getByRole('alert')).toHaveCount(1);
	await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();
	await expect(page.getByRole('alert')).toHaveCount(0);
	await expect(page.getByRole('status')).toHaveCount(1);
});

test('the segmented choice: a radio group, arrow keys choose', async ({ page }) => {
	const group = page.getByRole('radiogroup', { name: 'Size' });
	await group.getByText('Small').click();
	await expect(page.getByText('Size: s')).toBeVisible();
	await page.keyboard.press('ArrowRight');
	await expect(page.getByText('Size: m')).toBeVisible();
	await expect(group.getByRole('radio', { name: 'Medium' })).toBeChecked();
});

test('a held Enter submits once', async ({ page }) => {
	await page.keyboard.press('n');
	const select = page.getByRole('dialog', { name: 'New thing' }).getByLabel('Fruit');
	// a repeated Enter (the key held down) does nothing; the first one submits
	// (dispatched in the page: Playwright's dispatchEvent crashed Firefox with a keydown)
	await select.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })));
	await page.waitForTimeout(200);
	await expect(page.getByRole('dialog', { name: 'New thing' })).toBeVisible();
	await select.press('Enter');
	await expect(page.getByText('Saved: apple')).toBeVisible();
});

test('closing by the user calls onclose; the close button of a long dialog', async ({ page }) => {
	await page.keyboard.press('n');
	await page.keyboard.press('Escape');
	await expect(page.getByText('Closed: 1')).toBeVisible();
	await page.getByRole('button', { name: 'Long dialog' }).click();
	const dialog = page.getByRole('dialog', { name: 'Long dialog' });
	await dialog.getByRole('button', { name: 'Close' }).click();
	await expect(dialog).toHaveCount(0);
});

test('keys in a text field are typing; Enter on a button presses the button', async ({ page }) => {
	const name = page.getByLabel('Name');
	await name.click();
	await page.keyboard.type('ni');
	await expect(name).toHaveValue('ni');
	await page.keyboard.press('Enter');
	await expect(page.getByRole('dialog')).toHaveCount(0);
	await expect(page.getByRole('status')).toHaveCount(0);
	// the focused button, not the "Enter" shortcut
	await page.getByRole('button', { name: 'New thing' }).focus();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('dialog', { name: 'New thing' })).toBeVisible();
	await expect(page.getByRole('status')).toHaveCount(0);
	await page.keyboard.press('Escape');
	// nothing focused: the shortcut
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await page.keyboard.press('Enter');
	await expect(page.getByRole('status')).toHaveText(/Confirmed/);
});

test('a sequence: g then a key that continues none runs that key', async ({ page }) => {
	await page.keyboard.press('g');
	await page.keyboard.press('i');
	await expect(page.getByRole('status')).toHaveText(/Info 1/);
});

test('notices go away by themselves: info after 6 s, one offering undo after 30 s', async ({ page }) => {
	await page.clock.install();
	await page.goto('/');
	await page.keyboard.press('i');
	await expect(page.getByRole('status')).toBeVisible();
	await page.clock.runFor(6100);
	await expect(page.getByRole('status')).toHaveCount(0);
	await page.keyboard.press('u');
	await page.clock.runFor(6100);
	await expect(page.getByRole('status')).toHaveText(/Deleted/);
	await page.clock.runFor(24_000);
	await expect(page.getByRole('status')).toHaveCount(0);
	// cleared at once
	await page.keyboard.press('i');
	await page.keyboard.press('c');
	await expect(page.getByRole('status')).toHaveCount(0);
});
