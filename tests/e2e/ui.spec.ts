/**
 * `keel/ui` in the demo app (dev server): shortcuts and their help, notices, the modal dialog and
 * the segmented choice.
 */
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await expect(page.getByRole('heading', { name: 'UI' })).toBeVisible();
	// (the app's own message, for its own test: out of the way of the others)
	if (!test.info().title.startsWith('Notices')) await page.getByRole('status').filter({ hasText: "An app's own message" }).getByRole('button', { name: 'Dismiss' }).click();
});

test('a shortcut opens the dialog; Escape closes it and the focus returns (with a keyboard; not on a touch screen)', async ({ page }) => {
	const opener = page.getByRole('button', { name: 'New thing' });
	await opener.focus();
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	// (the accent passed in as style)
	expect(await dialog.evaluate((d) => getComputedStyle(d).getPropertyValue('--accent').trim())).toBe('#c33');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	// with a keyboard the focus returns to the opener; on a touch screen nothing keeps it (a phone
	// showed a focus highlight on the tapped ⋯ that opened a menu)
	if (test.info().project.name === 'iphone') await expect(opener).not.toBeFocused();
	else await expect(opener).toBeFocused();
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
	await help.getByRole('button', { name: 'OK', exact: true }).click();
	await expect(help).toHaveCount(0);
	// the × as in the apps' other dialogs, the only button named "Close"
	await page.keyboard.press('?');
	await help.getByRole('button', { name: 'Close' }).click();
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

/** Whether the element is what's on screen at its center (not covered, e.g. by a modal dialog) */
const onTop = (locator: import('@playwright/test').Locator) =>
	locator.evaluate((element) => {
		const r = element.getBoundingClientRect();
		const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return hit !== null && element.contains(hit);
	});

test('notices raised while a dialog is open show above it and take clicks there; older ones wait outside', async ({ page }) => {
	await page.keyboard.press('i');
	const info = page.getByRole('status');
	await expect(info).toHaveText(/Info 1/);
	// a dialog opened while a notice shows: that one stays outside
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	expect(await dialog.getByText('Info 1').count()).toBe(0);
	// a notice raised while the dialog is open
	await dialog.getByRole('button', { name: 'Fail here' }).click();
	const error = page.getByRole('alert');
	await expect(error).toHaveText(/Failed in the dialog/);
	await expect.poll(() => onTop(error)).toBe(true);
	// the dialog's content changing leaves them where they are (it once made them move in and out forever)
	const moves = await page.evaluate(async () => {
		const dialog = document.querySelector('dialog[open]')!;
		const notices = document.querySelector('.notices')!;
		let moved = 0;
		new MutationObserver((changes) => (moved += changes.filter((c) => [...c.addedNodes].includes(notices)).length)).observe(document.body, { subtree: true, childList: true });
		for (let i = 0; i < 5; i++) dialog.prepend(document.createElement('span'));
		await new Promise((resolve) => setTimeout(resolve, 200));
		return moved;
	});
	expect(moves).toBe(0);
	await expect.poll(() => onTop(error)).toBe(true);
	await error.getByRole('button', { name: 'Dismiss' }).click();
	await expect(error).toHaveCount(0);
	// the dialog is still open and working
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	// back in their place once the dialog is gone (it took them along when it was removed)
	await expect(info).toBeVisible();
	await expect.poll(() => onTop(info)).toBe(true);
	await page.keyboard.press('i');
	await expect(info).toHaveText(/Info 2/);
	expect(await page.locator('dialog .notices').count()).toBe(0);
});

test('the notices’ place moves into the dialog opened last (not the last one in the page), and leaves no copy behind', async ({ page }) => {
	await page.keyboard.press('g');
	await page.keyboard.press('e');
	const error = page.getByRole('alert');
	await expect(error).toBeVisible();
	// (the error came before the dialogs: it stays outside, behind them, and shows again after)
	// two native dialogs: the one opened second (on top) comes first in the page
	await page.evaluate(() => {
		const make = (label: string) => {
			const d = document.createElement('dialog');
			d.setAttribute('aria-label', label);
			d.textContent = label;
			return d;
		};
		const later = make('Opened first');
		document.body.append(later);
		const earlier = make('Opened second');
		document.body.prepend(earlier);
		later.showModal();
		earlier.showModal();
	});
	expect(await page.locator('dialog[aria-label="Opened second"] .notices').count()).toBe(1);
	expect(await page.locator('dialog').getByRole('alert').count()).toBe(0);
	// the top one closes: into the one below
	await page.evaluate(() => (document.querySelector('dialog[aria-label="Opened second"]') as HTMLDialogElement).close());
	expect(await page.locator('dialog[aria-label="Opened first"] .notices').count()).toBe(1);
	await page.evaluate(() => (document.querySelector('dialog[aria-label="Opened first"]') as HTMLDialogElement).remove());
	await expect.poll(() => onTop(error)).toBe(true);
	// (both lists back in their place: the one for the app's own messages, and the one that moves)
	expect(await page.locator('.notices').count()).toBe(2);
	expect(await page.locator('dialog .notices').count()).toBe(0);
});

test('Notices: the app’s own messages stay outside a dialog (one that stays until acted on would cover its buttons for good)', async ({ page }) => {
	const own = page.getByRole('status').filter({ hasText: "An app's own message" });
	await expect(own).toBeVisible();
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	expect(await dialog.locator('.notices').getByText("An app's own message").count()).toBe(0);
	// the dialog's buttons take clicks
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(dialog).toHaveCount(0);
	// back once it's closed
	await expect.poll(() => onTop(own)).toBe(true);
});

test('a notice from before a dialog opened stays outside it (e.g. one offering Undo for 30 s would only cover its buttons)', async ({ page }) => {
	await page.keyboard.press('u');
	const deleted = page.getByRole('status').filter({ hasText: 'Deleted' });
	await expect(deleted.getByRole('button', { name: /^Undo/ })).toBeVisible();
	await page.keyboard.press('n');
	const dialog = page.getByRole('dialog', { name: 'New thing' });
	await expect(dialog).toBeVisible();
	expect(await dialog.locator('.notices').getByText('Deleted').count()).toBe(0);
	// the dialog's buttons take clicks right away
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(dialog).toHaveCount(0);
	// still there, with its Undo, once the dialog is closed
	await expect(deleted.getByRole('button', { name: /^Undo/ })).toBeVisible();
	await expect.poll(() => onTop(deleted)).toBe(true);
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

test('closing by the user calls onclose; the close button, there by default, left out by closeButton={false}', async ({ page }) => {
	await page.keyboard.press('n');
	await expect(page.getByRole('dialog', { name: 'New thing' }).getByRole('button', { name: 'Close' })).toHaveCount(0);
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
	await page.getByRole('status').filter({ hasText: "An app's own message" }).getByRole('button', { name: 'Dismiss' }).click();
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

test('Notices: the app\'s own messages first, Undo with its keys, at the top on request', async ({ page }) => {
	const own = page.getByRole('status').filter({ hasText: "An app's own message" });
	await own.getByRole('button', { name: 'Act' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Acted' })).toBeVisible();
	await page.locator('body').click({ position: { x: 1, y: 1 } });
	await page.keyboard.press('u');
	const deleted = page.getByRole('status').filter({ hasText: 'Deleted' });
	const undo = deleted.getByRole('button', { name: /^Undo/ });
	await expect(undo).toBeVisible();
	// (the shortcut is shown where there's a keyboard, not on a touch screen)
	if (test.info().project.name === 'iphone') await expect(undo.locator('kbd')).toHaveCount(0);
	else await expect(undo.locator('kbd')).toBeVisible();
	// the app's own messages come first
	await expect(page.locator('.notices').getByRole('status').first()).toContainText("An app's own message");
	// no Undo while there's nothing to undo
	await page.getByLabel('Undo available').uncheck();
	await expect(undo).toHaveCount(0);
	await page.getByLabel('Undo available').check();
	await undo.click();
	await expect(page.getByText('Undone: 1')).toBeVisible();
	// at the bottom, or the top
	const box = async () => (await page.locator('.notices').first().boundingBox())!;
	const height = page.viewportSize()!.height;
	expect((await box()).y).toBeGreaterThan(height / 2);
	await page.getByLabel('Notices on top').check();
	expect((await box()).y).toBeLessThan(height / 2);
	await own.getByRole('button', { name: 'Dismiss' }).click();
	await expect(own).toHaveCount(0);
});

test('the adaptive profile: on a touch screen no zoom gestures; with a mouse zoom stays (only double-tap zoom is off); base styles apply', async ({ page, isMobile }) => {
	expect(await page.evaluate(() => getComputedStyle(document.body).touchAction)).toBe(isMobile ? 'pan-x pan-y' : 'auto');
	expect(await page.evaluate(() => getComputedStyle(document.documentElement).touchAction)).toBe('manipulation');
	expect(await page.evaluate(() => getComputedStyle(document.documentElement).userSelect)).toBe('none');
	expect(await page.getByLabel('Name').evaluate((e) => getComputedStyle(e).userSelect)).toBe('text');
	const tap = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tap').trim());
	expect(tap).toBe(test.info().project.name === 'iphone' ? '2.5rem' : '2.25rem');
});

test('an error notice is an alert, in the negative color', async ({ page }) => {
	await page.keyboard.press('g');
	await page.keyboard.press('e');
	const alert = page.getByRole('alert');
	await expect(alert).toHaveText(/Something failed/);
	const negative = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--negative').trim());
	const [color, expected] = await alert.evaluate((e, n) => {
		const probe = document.createElement('span');
		probe.style.color = n;
		document.body.append(probe);
		const result = [getComputedStyle(e).color, getComputedStyle(probe).color];
		probe.remove();
		return result;
	}, negative);
	expect(color).toBe(expected);
});


test('stopTouchDefaults: a touch on the element starts no default gesture, pointer events still arrive', async ({ page, isMobile }) => {
	test.skip(!isMobile, 'touch events: the iPhone project');
	const pad = page.getByRole('button', { name: /Press pad/ });
	const prevented = await pad.evaluate((element) => {
		const event = new TouchEvent('touchstart', { cancelable: true, bubbles: true });
		element.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(prevented).toBe(true);
	await pad.tap();
	await expect(pad).toHaveText('Press pad (1)');
});

test('on a phone a dialog is full screen; a compact one stays a card (with its ×), centered', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 700 });
	await page.getByRole('button', { name: 'Long dialog' }).click();
	const long = page.getByRole('dialog', { name: 'Long dialog' });
	expect(await long.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 700 });
	await long.getByRole('button', { name: 'Close' }).click();
	await page.getByRole('button', { name: 'Menu', exact: true }).click();
	const menu = page.getByRole('dialog', { name: 'Row menu' });
	const box = (await menu.boundingBox())!;
	expect(box.width).toBeLessThanOrEqual(22 * 16);
	expect(box.height).toBeLessThan(350);
	// centered, both ways
	expect(Math.abs(box.x + box.width / 2 - 195)).toBeLessThan(2);
	expect(Math.abs(box.y + box.height / 2 - 350)).toBeLessThan(2);
	await menu.getByRole('button', { name: 'Close' }).click();
	await expect(menu).toHaveCount(0);
});

test('a focus the app moves on purpose after a dialog closes stays, also on a touch screen', async ({ page }) => {
	await page.getByRole('button', { name: 'Menu' }).click();
	await expect(page.getByRole('dialog', { name: 'Row menu' })).toBeVisible();
	// (Escape: the dialog closes itself, the app's onclose runs after, and focuses the field)
	await page.keyboard.press('Escape');
	await expect(page.getByRole('dialog', { name: 'Row menu' })).toHaveCount(0);
	await expect(page.getByLabel('Name')).toBeFocused();
});
