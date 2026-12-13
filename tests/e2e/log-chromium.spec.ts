/**
 * keel/log's "Copy log" in Chromium (the engine of the Windows desktop app's WebView2), with the real
 * clipboard (Firefox and WebKit: log.spec.ts). One run, in the firefox project.
 */
import { expect, test } from '@playwright/test';

test.use({ browserName: 'chromium', permissions: ['clipboard-read', 'clipboard-write'] });

test('"Copy log" puts the text on the clipboard', async ({ page }, testInfo) => {
	test.skip(testInfo.project.name !== 'firefox', 'one Chromium run is enough');
	await page.goto('/?sync');
	await expect(page.getByRole('switch', { name: 'Sync' })).toBeEnabled();
	await page.evaluate(() => (window as never as { __keelLog: { info(area: string, message: string): void } }).__keelLog.info('test', 'On the clipboard'));
	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'App', exact: true }).click();
	await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Copy log' }).click();
	await expect(page.getByText('Log copied. Paste it into a message.')).toBeVisible();
	const clipboard = await page.evaluate(() => navigator.clipboard.readText());
	expect(clipboard).toMatch(/^Keel demo log, copied /);
	expect(clipboard).toContain(' info  test  On the clipboard\n');
});
