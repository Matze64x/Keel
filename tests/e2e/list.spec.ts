/** `SelectableList` in the demo app (dev server): keys, opening, two lists in one view, long lists. */
import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	await page.goto('/');
	await expect(page.getByRole('heading', { name: 'Lists' })).toBeVisible();
});

const rows = (page: import('@playwright/test').Page) => page.getByRole('listbox', { name: 'Rows' });
const fruit = (page: import('@playwright/test').Page) => page.getByRole('listbox', { name: 'Fruit' });

test('only the rows near the screen are rendered; End and Home reach both ends', async ({ page }) => {
	const options = rows(page).getByRole('option');
	expect(await options.count()).toBeLessThan(500);
	await rows(page).focus();
	await page.keyboard.press('End');
	const last = rows(page).getByRole('option', { name: 'Row 5000' });
	await expect(last).toBeInViewport();
	await expect(last).toHaveAttribute('aria-selected', 'true');
	await expect(last).toHaveAttribute('aria-posinset', '5000');
	await page.keyboard.press('Home');
	await expect(rows(page).getByRole('option', { name: 'Row 1', exact: true })).toBeInViewport();
});

test('keys move the selection; only in the list that has the focus', async ({ page }) => {
	// (focused as the app does, without scrolling: WebKit scrolls an element focused otherwise into
	// the middle of the screen, here the middle of 5000 rows)
	await rows(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	// (focused by the keyboard without a selection: the first row on screen gets selected)
	const first = rows(page).getByRole('option', { selected: true });
	await expect(first).toBeInViewport();
	const n = Number(await first.getAttribute('aria-posinset'));
	const selectedIs = (position: number) => expect(rows(page).getByRole('option', { selected: true })).toHaveAttribute('aria-posinset', String(position));
	await page.keyboard.press('j');
	await page.keyboard.press('ArrowDown');
	await selectedIs(n + 2);
	await page.keyboard.press('PageDown');
	await selectedIs(n + 12);
	await page.keyboard.press('k');
	await selectedIs(n + 11);
	// the other list didn't move
	await expect(fruit(page).getByRole('option', { selected: true })).toHaveCount(0);
});

test('open: "click" opens a row on a click', async ({ page }) => {
	await rows(page).getByRole('option', { name: 'Row 2', exact: true }).click();
	await expect(page.getByText('Opened: Row 2')).toBeVisible();
});

test('open: "double-click": a click selects, a double click opens; a tap opens on a touch screen', async ({ page, isMobile }) => {
	const pear = fruit(page).getByRole('option', { name: 'Pear' });
	if (isMobile) {
		await pear.tap();
		await expect(page.getByText('Opened: Pear')).toBeVisible();
		return;
	}
	await pear.click();
	await expect(pear).toHaveAttribute('aria-selected', 'true');
	await expect(page.getByText('Opened: nothing')).toBeVisible();
	await pear.dblclick();
	await expect(page.getByText('Opened: Pear')).toBeVisible();
});

test('the selection stays below the sticky header', async ({ page }) => {
	await rows(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	await page.keyboard.press('End');
	await page.keyboard.press('Home');
	const headerBottom = await page.locator('header').evaluate((h) => h.getBoundingClientRect().bottom);
	const first = rows(page).getByRole('option', { name: 'Row 1', exact: true });
	await expect(first).toBeInViewport();
	expect((await first.boundingBox())!.y).toBeGreaterThanOrEqual(headerBottom - 1);
	// moving down a page and back up again doesn't leave it under the header either
	for (let i = 0; i < 3; i++) await page.keyboard.press('PageDown');
	for (let i = 0; i < 3; i++) await page.keyboard.press('PageUp');
	expect((await first.boundingBox())!.y).toBeGreaterThanOrEqual(headerBottom - 1);
});

test('two lists in a view: the keys go to the one with the focus; the first takes it when the view is shown', async ({ page }) => {
	await fruit(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	await page.keyboard.press('j');
	await expect(fruit(page).getByRole('option', { selected: true })).toHaveAttribute('aria-posinset', '2');
	await expect(rows(page).getByRole('option', { selected: true })).toHaveCount(0);
	// the view hidden and shown again: the first list ('first') takes the focus, not the other one
	await page.getByLabel('Lists active').uncheck();
	await page.getByLabel('Lists active').check();
	await expect(rows(page)).toBeFocused();
});

test('a list shown (the focus put on it) selects its first row on screen without scrolling the page; one created anew doesn’t scroll either', async ({ page }) => {
	// a short screen: the list starts below the fold (as on a phone)
	await page.setViewportSize({ width: 390, height: 500 });
	const scrolled = () => page.evaluate(() => window.scrollY);
	// (clicked in the page: Playwright's check() would scroll the box, below the fold here, into view)
	const toggle = (label: string) => page.getByLabel(label).evaluate((box) => (box as HTMLInputElement).click());
	// the view shown again: the list takes the focus and selects its first row (Space or Enter act on
	// it at once), without scrolling to it
	await toggle('Lists active');
	await page.evaluate(() => window.scrollTo(0, 0));
	await toggle('Lists active');
	await expect(rows(page)).toBeFocused();
	await expect(rows(page).getByRole('option', { selected: true })).toHaveAttribute('aria-posinset', '1');
	await page.waitForTimeout(300);
	expect(await scrolled()).toBe(0);
	// a key moves on, and shows the row
	await page.keyboard.press('j');
	await expect(rows(page).getByRole('option', { selected: true })).toHaveAttribute('aria-posinset', '2');
	// created anew with that selection (a tab rendering its list only while shown): no scrolling
	await toggle('Rows shown');
	await page.evaluate(() => window.scrollTo(0, 0));
	await toggle('Rows shown');
	await expect(rows(page).getByRole('option', { selected: true })).toHaveCount(1);
	await page.waitForTimeout(300);
	expect(await scrolled()).toBe(0);
});

test('showSelection: off, the selected row isn\'t highlighted (but still selected)', async ({ page }) => {
	await fruit(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	await page.keyboard.press('j');
	const option = fruit(page).getByRole('option', { selected: true });
	await expect(option).toHaveClass(/selected/);
	await page.getByLabel('Show the fruit selection').uncheck();
	await expect(option).toHaveAttribute('aria-selected', 'true');
	await expect(option).not.toHaveClass(/selected/);
});

test('selectionBar: off, the selected row has only its background, no bar', async ({ page }) => {
	await rows(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	const option = rows(page).getByRole('option', { selected: true });
	const shadow = () => option.evaluate((e) => getComputedStyle(e).boxShadow);
	const background = () => option.evaluate((e) => getComputedStyle(e).backgroundColor);
	expect(await shadow()).toContain('inset');
	const tinted = await background();
	await page.getByLabel('Selection bar').uncheck();
	await rows(page).evaluate((list) => (list as HTMLElement).focus({ preventScroll: true }));
	expect(await shadow()).toBe('none');
	expect(await background()).toBe(tinted);
});
