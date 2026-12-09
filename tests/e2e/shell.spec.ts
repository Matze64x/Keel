/**
 * The app shell every app shares (`keel/ui` in the demo at `?shell`): the top bar (AppHeader), the
 * back bar of a screen below a tab (PageBar), the empty state, and the theme (followTheme +
 * ThemeSetting).
 */
import { expect, test, type Page } from '@playwright/test';

/** The page's color (--bg), as the browser computes it */
const bg = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

test.beforeEach(async ({ page }) => {
	await page.goto('/?shell');
	await expect(page.getByRole('banner')).toBeVisible();
});

test('the top bar: the name, the tabs (the current one marked, a count), the tools, then ? and the gear at the far right', async ({ page, isMobile }) => {
	const header = page.getByRole('banner');
	await expect(header.getByRole('heading', { level: 1, name: 'Keel' })).toBeVisible();
	const today = header.getByRole('button', { name: 'Today' });
	await expect(today).toHaveAttribute('aria-current', 'page');
	await header.getByRole('button', { name: 'Stats' }).click();
	await expect(header.getByRole('button', { name: 'Stats' })).toHaveAttribute('aria-current', 'page');
	await expect(today).not.toHaveAttribute('aria-current', 'page');
	await expect(page.getByText('Stats.')).toBeVisible();

	// the tools come before ? and the gear, which is last
	const buttons = header.locator('.tools > button');
	await expect(buttons.last()).toHaveAccessibleName('Settings');
	await expect(buttons.first()).toHaveText('Edit');
	// the help is for keyboards: not on a touch screen
	await expect(header.getByRole('button', { name: 'Keyboard shortcuts' })).toHaveCount(isMobile ? 0 : 1);
	if (!isMobile) {
		await header.getByRole('button', { name: 'Keyboard shortcuts' }).click();
		await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
		await page.keyboard.press('Escape');
	}
	await header.getByRole('button', { name: 'Settings' }).click();
	await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
});

test('the empty state adds the first one; a screen below a tab has ‹ back, and on a phone hides the tabs', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 700 });
	const header = page.getByRole('banner');
	await expect(page.getByText('No things yet.')).toBeVisible();
	await page.getByRole('button', { name: 'Add a thing' }).click();
	// the count on the tab
	await expect(header.getByRole('button', { name: 'Things, 1 things', exact: true })).toBeVisible();
	// a text badge ('1+')
	await expect(header.getByRole('button', { name: 'Stats, 1+', exact: true })).toBeVisible();

	// phones: the tabs on a row of their own, below the name
	const nav = header.getByRole('navigation', { name: 'Sections' });
	const title = header.getByRole('heading', { level: 1 });
	expect((await nav.boundingBox())!.y).toBeGreaterThan((await title.boundingBox())!.y + 10);

	await page.getByRole('button', { name: 'Thing 1' }).click();
	await expect(page.getByRole('heading', { level: 2, name: 'Thing 1' })).toBeVisible();
	await expect(nav).toBeHidden();
	await page.getByRole('button', { name: 'Back' }).click();
	await expect(nav).toBeVisible();
	await expect(page.getByRole('button', { name: 'Thing 1' })).toBeVisible();
});

test('a phone held sideways: a screen below a tab hides the whole bar (height 0), ‹ back brings it back; not on a desktop', async ({ page, isMobile }) => {
	await page.setViewportSize({ width: 844, height: 390 });
	const header = page.getByRole('banner');
	await page.getByRole('button', { name: 'Add a thing' }).click();
	await page.getByRole('button', { name: 'Thing 1' }).click();
	await expect(page.getByRole('heading', { level: 2, name: 'Thing 1' })).toBeVisible();
	if (isMobile) {
		await expect(header).toBeHidden();
		await expect(page.getByTestId('height')).toContainText('Header 0px');
		await page.getByRole('button', { name: 'Back' }).click();
		await expect(header).toBeVisible();
		await expect(page.getByTestId('height')).not.toContainText('Header 0px');
	} else {
		// (a short desktop window keeps its bar and Settings)
		await expect(header.getByRole('button', { name: 'Settings' })).toBeVisible();
	}
});

test('on a wide screen the tabs sit in the bar, next to the name', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	const header = page.getByRole('banner');
	const nav = header.getByRole('navigation', { name: 'Sections' });
	const title = header.getByRole('heading', { level: 1 });
	const [n, t] = [(await nav.boundingBox())!, (await title.boundingBox())!];
	expect(Math.abs(n.y + n.height / 2 - (t.y + t.height / 2))).toBeLessThan(8);
	expect(n.x).toBeGreaterThan(t.x + t.width);
});

test('theme: Automatic follows the system; Light and Dark override it, on this device, after a reload too', async ({ page }) => {
	await page.emulateMedia({ colorScheme: 'dark' });
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	// (the demo's dark --bg, not base.css's #000 for the time before followTheme)
	expect(await bg(page)).toBe('rgb(10, 12, 16)');
	// the browser's bar takes the page's color
	await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0a0c10');
	await page.emulateMedia({ colorScheme: 'light' });
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
	expect(await bg(page)).toBe('rgb(244, 247, 249)');

	await page.getByRole('button', { name: 'Settings' }).click();
	const dialog = page.getByRole('dialog', { name: 'Settings' });
	const theme = dialog.getByRole('radiogroup', { name: 'Theme' });
	await expect(theme.getByRole('radio', { name: 'Automatic' })).toBeChecked();
	await theme.getByText('Dark').click();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	// the native controls and the browser's bar follow
	expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');

	await page.reload();
	await expect(page.getByRole('banner')).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	// the system's light mode doesn't change a choice of Dark
	await page.emulateMedia({ colorScheme: 'light' });
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test("Settings: a row of buttons wraps a button whole, never inside its label; a destructive one is outlined in red", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 700 });
	await page.getByRole('button', { name: 'Settings' }).click();
	const clear = page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Clear data…' });
	const box = (await clear.boundingBox())!;
	// one line: about one line's height (the button's least height), not two
	expect(box.height).toBeLessThan(52);
	const colors = await clear.evaluate((b) => {
		const s = getComputedStyle(b);
		return { color: s.color, border: s.borderColor };
	});
	expect(colors.color).toBe('rgb(200, 30, 30)');
	expect(colors.border).toBe('rgb(200, 30, 30)');
});

test('Settings → App → Open-source licenses shows the third-party notices', async ({ page }) => {
	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Open-source licenses' }).click();
	const dialog = page.getByRole('dialog', { name: 'Open-source licenses' });
	await expect(dialog).toContainText('Third-party software in');
	await expect(dialog).toContainText('svelte');
});
