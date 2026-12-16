/**
 * `keel/workspace` in the demo app (dev server), in both layouts: editing with undo/redo, import
 * and export, clearing, data that can't be read, another tab.
 */
import { expect, test, type Page } from '@playwright/test';
import { chooseFile, makeProfile } from 'keel/test/playwright';
import { readFileSync } from 'node:fs';

const FILE = `{
	"version": 1,
	"title": "From a file",
	"notes": [
		{"id": "f1", "text": "Imported one", "edited": 1},
		{"id": "f2", "text": "Imported two", "edited": 2}
	]
}
`;

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');

async function add(page: Page, text: string) {
	await page.getByLabel('New note').fill(text);
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page).filter({ hasText: text })).toBeVisible();
}

async function importFile(page: Page, text: string, name = 'notes.json') {
	await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) });
	return page.getByRole('region', { name: `Import “${name}”` });
}

/** Writes values straight into the app's storage (IndexedDB), by key, as the apps' tests do */
async function store(page: Page, values: Record<string, unknown>) {
	await page.evaluate(async (values) => {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open('keyval-store');
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const transaction = db.transaction('keyval', 'readwrite');
		for (const [key, value] of Object.entries(values)) transaction.objectStore('keyval').put(value, key);
		await new Promise((resolve) => (transaction.oncomplete = resolve));
	}, values);
}

async function storedKeys(page: Page): Promise<string[]> {
	return page.evaluate(async () => {
		const db = await new Promise<IDBDatabase>((resolve) => (indexedDB.open('keyval-store').onsuccess = (e) => resolve((e.target as IDBOpenDBRequest).result)));
		const request = db.transaction('keyval').objectStore('keyval').getAllKeys();
		return new Promise<string[]>((resolve) => (request.onsuccess = () => resolve(request.result as string[])));
	});
}

for (const layout of ['single', 'records'] as const) {
	test.describe(layout, () => {
		const open = async (page: Page) => {
			await page.goto(`/?workspace=${layout}`);
			await expect(page.getByRole('heading', { name: `Notes (${layout})` })).toBeVisible();
			// (a new install asks for a profile first; stored data from before profiles is one)
			await expect(page.getByLabel('New note').or(page.getByRole('region', { name: 'New profile' }))).toBeVisible();
			if (await page.getByRole('region', { name: 'New profile' }).isVisible()) await makeProfile(page);
			await expect(page.getByLabel('New note')).toBeVisible();
		};
		/** The working copy as stored, written by another (older or newer) version of the app */
		const storeWorking = (page: Page, working: string) =>
			store(
				page,
				layout === 'single'
					? { 'keel-demo-workspace-v1': { current: { working, fileName: null }, beforeImport: null, revision: 5 } }
					: { 'keel-demo-head-v1': { withoutNotes: working, fileName: null, revision: 5 }, 'keel-demo-note-v1:999': '{"id": "999"}' },
			);

		test('edits are saved, and can be undone and redone', async ({ page }) => {
			await open(page);
			await add(page, 'First');
			await add(page, 'Second');
			await page.getByRole('button', { name: 'Undo Add “Second”' }).click();
			await expect(notes(page)).toHaveCount(1);
			await page.getByRole('button', { name: 'Redo Add “Second”' }).click();
			await expect(notes(page)).toHaveCount(2);
			await page.getByRole('button', { name: 'Delete First' }).click();
			await expect(notes(page)).toHaveText(['Second ×']);
			await page.reload();
			await expect(notes(page)).toHaveText(['Second ×']);
			// (undo is for this session)
			await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled();
		});

		test('import with a preview, undo import, export', async ({ page }) => {
			await open(page);
			await add(page, 'Mine');
			const broken = await importFile(page, '{', 'broken.json');
			await expect(broken).toContainText("Can't be imported: file: Not a JSON file");
			await broken.getByRole('button', { name: 'Cancel' }).click();

			const preview = await importFile(page, FILE);
			await expect(preview).toContainText('2 new, 0 updated');
			await preview.getByRole('button', { name: 'Apply import' }).click();
			await expect(notes(page)).toHaveCount(3);
			await expect(page.getByText('Last file: notes.json')).toBeVisible();
			// the banner offers to undo it
			const banner = page.getByRole('status').filter({ hasText: 'Imported.' });
			await expect(banner.getByRole('button', { name: 'Undo import' })).toBeVisible();
			// the same file again: nothing new
			await expect(await importFile(page, FILE)).toContainText('Nothing new');
			await page.getByRole('button', { name: 'Cancel' }).click();

			await page.reload();
			await expect(notes(page)).toHaveCount(3);
			if (!test.info().project.use.hasTouch) {
				const download = page.waitForEvent('download');
				await page.getByRole('button', { name: 'Export' }).click();
				const file = await download;
				expect(file.suggestedFilename()).toBe('notes.json');
				const text = readFileSync(await file.path(), 'utf8');
				expect(text).toContain('"title": "From a file"');
				// (the notes' three ids, and the profile's: the file says which profile it is)
				expect(text.match(/"id"/g)).toHaveLength(4);
				expect(JSON.parse(text)).toMatchObject({ profile: { name: 'Mine' } });
				await expect(page.getByRole('status').filter({ hasNotText: 'Imported' })).toHaveText('Exported.');
			}

			await page.getByRole('button', { name: 'Undo import' }).click();
			await expect(notes(page)).toHaveText(['Mine ×']);
			await page.reload();
			await expect(notes(page)).toHaveText(['Mine ×']);
			await expect(page.getByRole('button', { name: 'Undo import' })).toBeHidden();
			await expect(page.getByText('Last file: none')).toBeVisible();

			// dismissed, the banner keeps the import: gone for good, also after a restart
			await (await importFile(page, FILE)).getByRole('button', { name: 'Apply import' }).click();
			await banner.getByRole('button', { name: 'Dismiss' }).click();
			await expect(banner).toHaveCount(0);
			await page.reload();
			await expect(notes(page)).toHaveCount(3);
			await expect(banner).toHaveCount(0);
		});

		test('clear: deletes the data here and every base; the title stays; other apps’ keys stay', async ({ page }) => {
			await open(page);
			await page.getByLabel('Title').fill('My notes');
			await page.getByRole('button', { name: 'Set title' }).click();
			await (await importFile(page, FILE)).getByRole('button', { name: 'Apply import' }).click();
			await expect(notes(page)).toHaveCount(2);
			await store(page, { [`keel-demo-${layout}-base-v1:peer`]: { text: '', hash: '', previous: null }, 'other-app-base-v1:peer': 'keep', 'other-app-workspace-v1': 'keep' });
			await page.getByRole('button', { name: 'Clear data' }).click();
			await expect(page.getByRole('status').filter({ hasNotText: 'Imported' })).toHaveText('Cleared the data on this device.');
			await expect(notes(page)).toHaveCount(0);
			await page.reload();
			await expect(notes(page)).toHaveCount(0);
			await expect(page.getByLabel('Title')).toHaveValue('My notes');
			await expect(page.getByRole('button', { name: 'Undo import' })).toBeHidden();
			const keys = await storedKeys(page);
			// (and the profiles' index next to it)
			expect(keys.filter((k) => k.startsWith('keel-demo-') && !k.endsWith('@profiles'))).toEqual([layout === 'single' ? 'keel-demo-workspace-v1' : 'keel-demo-head-v1']);
			expect(keys).toEqual(expect.arrayContaining(['other-app-base-v1:peer', 'other-app-workspace-v1']));
		});

		test("data from a newer version: not offered for clearing", async ({ page }) => {
			await open(page);
			await storeWorking(page, FILE.replace('"version": 1', '"version": 99'));
			await page.reload();
			await expect(page.getByRole('alert')).toContainText("Your data can't be loaded: The data stored in this browser can't be read (version: The file was written by a newer version");
			await expect(page.getByRole('alert')).not.toContainText('clear it');
			await expect(page.getByRole('button', { name: 'Clear data' })).toBeDisabled();
		});

		test('stored data the app can no longer read can be cleared to start over', async ({ page }) => {
			await open(page);
			await storeWorking(page, FILE.replace('"version": 1', '"version": 0'));
			await page.reload();
			await expect(page.getByRole('alert')).toContainText('To start over, clear it.');
			const reloaded = page.waitForEvent('load');
			await page.getByRole('button', { name: 'Clear data' }).click();
			await reloaded;
			await expect(page.getByLabel('New note')).toBeVisible();
			await expect(page.getByRole('alert')).toHaveCount(0);
			await expect(notes(page)).toHaveCount(0);
			expect((await storedKeys(page)).filter((k) => k.startsWith('keel-demo-') && !k.endsWith('@profiles'))).toEqual([layout === 'single' ? 'keel-demo-workspace-v1' : 'keel-demo-head-v1']);
			await add(page, 'Works again');
		});

		test('another tab sees a save (and an import)', async ({ page, context }) => {
			await open(page);
			const other = await context.newPage();
			await other.goto(`/?workspace=${layout}`);
			await expect(other.getByLabel('New note')).toBeVisible();
			await add(page, 'From the first tab');
			await expect(notes(other)).toHaveText(['From the first tab ×']);
			await (await importFile(page, FILE)).getByRole('button', { name: 'Apply import' }).click();
			await expect(notes(other)).toHaveCount(3);
			await expect(other.getByRole('button', { name: 'Undo import' })).toBeVisible();
		});

		test('two tabs saving at the same time both keep their change', async ({ page, context }) => {
			await open(page);
			// the second tab misses the first one's "saved" message (as when both save at once)
			const other = await context.newPage();
			await other.addInitScript(() => {
				BroadcastChannel.prototype.addEventListener = () => undefined;
			});
			await other.goto(`/?workspace=${layout}`);
			await expect(other.getByLabel('New note')).toBeVisible();
			await add(page, 'Added in the first tab');
			// the second tab still shows the old data, but its save notices the first tab's and builds on it
			await add(other, 'Added in the second tab');
			await expect(notes(other)).toHaveCount(2);
			await expect(notes(page)).toHaveCount(2);
			await page.reload();
			await expect(notes(page)).toHaveCount(2);
		});
	});
}

test('on touch screens, export hands the file to the share sheet', async ({ page }) => {
	await page.addInitScript(() => {
		const original = window.matchMedia.bind(window);
		window.matchMedia = (query: string) => (query === '(pointer: coarse)' ? ({ matches: true } as MediaQueryList) : original(query));
		Object.assign(navigator, {
			canShare: () => true,
			share: async ({ files }: { files: File[] }) => {
				const file = files[0]!;
				(window as unknown as { shared: unknown }).shared = { name: file.name, type: file.type, text: await file.text() };
			},
		});
	});
	await page.goto('/?workspace=single');
	await makeProfile(page);
	await (await importFile(page, FILE, 'mine.json')).getByRole('button', { name: 'Apply import' }).click();
	await page.getByRole('button', { name: 'Export' }).click();
	await expect(page.getByRole('status').filter({ hasNotText: 'Imported' })).toHaveText('Exported.');
	const shared = await page.evaluate(() => (window as unknown as { shared: unknown }).shared);
	// (the app's text as it was, its profile first)
	expect(shared).toMatchObject({ name: 'mine.json', type: 'application/json' });
	const { text } = shared as { text: string };
	expect(text.replace(/^\{\n\t"profile": \{"id":"[0-9a-f]{32}","name":"Mine","renamedAt":\d+\},\n/, '{\n')).toBe(FILE);
});

test('keel/test/playwright’s chooseFile: several imports in one page through the file chooser', async ({ page }) => {
	await page.goto('/?workspace=single');
	await makeProfile(page);
	for (const name of ['a.json', 'b.json', 'c.json']) {
		await chooseFile(page, () => page.locator('input[type=file]').click(), { name, mimeType: 'application/json', buffer: Buffer.from(FILE) });
		const preview = page.getByRole('region', { name: `Import “${name}”` });
		await preview.getByRole('button', { name: 'Cancel' }).click();
		await expect(preview).toBeHidden();
	}
});
