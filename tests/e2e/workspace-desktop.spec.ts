/**
 * The desktop app's files (keel/desktop, keel/workspace: import, export, the backup file), run in
 * a normal browser against a fake Tauri backend (as the apps' desktop.spec.ts): an in-memory "disk"
 * (kept in sessionStorage, so it survives reloads like a real disk), file dialogs that return a
 * configured path, and a window whose closing the test requests like the user would. Matches
 * @tauri-apps/api 2.x's IPC (invoke, transformCallback, plugin:event|listen,
 * plugin:dialog|open/save/message, plugin:path|resolve_directory/join, plugin:window|destroy).
 */
import { expect, test, type Page } from '@playwright/test';
import { makeProfile } from 'keel/test/playwright';

const FILE = '/home/user/Sync/notes.json';
const CONTENT = `{
	"version": 1,
	"title": "From a file",
	"notes": [
		{"id": "f1", "text": "Imported one", "edited": 1},
		{"id": "f2", "text": "Imported two", "edited": 2},
		{"id": "f3", "text": "Imported three", "edited": 3}
	]
}
`;
const BACKUP = '/home/user/Backups/notes-backup.json';
/** The profile's backup file the app writes for BACKUP: its data set id's start added (keel/workspace `profileBackupPath`) */
const PROFILE_BACKUP = /^\/home\/user\/Backups\/notes-backup \([0-9a-f]{12}\)\.json$/;

interface Fake {
	disk: Record<string, string>;
	writes: string[];
	dialogPath: string | null;
	/** How many file dialogs were shown, and their default paths */
	dialogs: number;
	defaultPaths: string[];
	failWrites: boolean;
	destroyed: boolean;
	/** The answer to the next "replace?" question */
	replace: boolean;
	asked: string[];
	/** The crate's file store (keys → JSON text; null: none yet); off: no store commands (as in the apps' fakes) */
	fileStore: boolean;
	store: Record<string, string> | null;
	revisions: Record<string, number>;
	fire(event: string): void;
	save(): void;
}

async function installFakeTauri(page: Page) {
	await page.addInitScript(
		({ file, content }) => {
			const stored = sessionStorage.getItem('fake');
			const callbacks: Record<number, (payload: unknown) => void> = {};
			const listeners = new Map<number, string>();
			let nextId = 1;
			const fake = {
				disk: { [file]: content } as Record<string, string>,
				writes: [] as string[],
				dialogPath: file as string | null,
				dialogs: 0,
				defaultPaths: [] as string[],
				failWrites: false,
				destroyed: false,
				replace: true,
				asked: [] as string[],
				fileStore: false,
				store: null as Record<string, string> | null,
				revisions: {} as Record<string, number>,
				...(stored ? JSON.parse(stored) : {}),
				fire: (event: string) => listeners.forEach((name, id) => name === event && callbacks[id]?.({ event, id, payload: null })),
				save: () => sessionStorage.setItem('fake', JSON.stringify(fake)),
			};
			const dialog = (args: Record<string, unknown>) => {
				const options = args['options'] as { defaultPath?: string } | undefined;
				fake.dialogs++;
				if (options?.defaultPath) fake.defaultPaths.push(options.defaultPath);
				fake.save();
				return fake.dialogPath;
			};
			const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
				'plugin:dialog|open': dialog,
				'plugin:dialog|save': dialog,
				// `ask` (Yes/No buttons)
				'plugin:dialog|message': ({ message }) => {
					fake.asked.push(message as string);
					fake.save();
					return fake.replace ? 'Yes' : 'No';
				},
				'plugin:path|resolve_directory': () => '/home/user/Documents',
				'plugin:path|join': ({ paths }) => (paths as string[]).join('/'),
				file_exists: ({ path }) => fake.disk[path as string] !== undefined,
				read_file: ({ path }) => {
					const text = fake.disk[path as string];
					if (text === undefined) throw `Can't read ${path}: No such file or directory`;
					return text;
				},
				write_file: ({ path, contents }) => {
					if (fake.failWrites) throw `Can't write ${path}: No space left on device`;
					fake.disk[path as string] = contents as string;
					fake.writes.push(path as string);
					fake.save();
				},
				data_location: () => ['/home/me/Demo-data', true],
				// (the crate's desktop::store: ops in order, the revision check)
				workspace_open: () => {
					if (!fake.fileStore) throw 'unknown command workspace_open';
					return { fresh: fake.store === null };
				},
				workspace_read: ({ keys, prefixes }) => {
					const s = fake.store ?? {};
					return {
						values: Object.fromEntries((keys as string[]).filter((k) => k in s).map((k) => [k, s[k]])),
						ranges: Object.fromEntries((prefixes as string[]).map((p) => [p, Object.entries(s).filter(([k]) => k.startsWith(p))])),
					};
				},
				workspace_commit: ({ check, ops }) => {
					const s = { ...(fake.store ?? {}) };
					const r = { ...fake.revisions };
					const { key, revision } = check as { key: string; revision: number };
					if ((r[key] ?? 0) !== revision) throw 'keel:stale';
					for (const op of ops as ({ put: string; value: string; revision?: number } | { delete: string } | { deletePrefix: string })[]) {
						if ('put' in op) {
							s[op.put] = op.value;
							if (op.revision === undefined) delete r[op.put];
							else r[op.put] = op.revision;
						} else if ('delete' in op) {
							delete s[op.delete];
							delete r[op.delete];
						} else for (const k of Object.keys(s)) if (k.startsWith(op.deletePrefix)) (delete s[k], delete r[k]);
					}
					fake.store = s;
					fake.revisions = r;
					fake.save();
					return null;
				},
				'plugin:event|listen': ({ event, handler }) => (listeners.set(handler as number, event as string), handler),
				'plugin:event|unlisten': ({ eventId }) => void listeners.delete(eventId as number),
				'plugin:window|destroy': () => {
					fake.destroyed = true;
					fake.save();
				},
			};
			Object.assign(window, {
				fake,
				__TAURI_INTERNALS__: {
					metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
					invoke: async (cmd: string, args: Record<string, unknown>) => {
						const command = commands[cmd];
						if (!command) throw `unknown command ${cmd}`;
						return command(args);
					},
					transformCallback: (callback: (payload: unknown) => void) => {
						const id = nextId++;
						callbacks[id] = callback;
						return id;
					},
				},
				__TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
			});
		},
		{ file: FILE, content: CONTENT },
	);
}

/** Runs `change` on the fake (in the page) and saves it */
async function onFake(page: Page, change: string, arg: unknown = null) {
	await page.evaluate(
		({ change, arg }) => {
			const fake = (window as unknown as { fake: Fake }).fake;
			new Function('fake', 'arg', change)(fake, arg);
			fake.save();
		},
		{ change, arg },
	);
}
const fakeState = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify((window as unknown as { fake: Fake }).fake)) as Fake);
/** How many notes a file on the fake disk has (null: no such file) */
const notesIn = async (page: Page, path: string) => {
	const { disk, writes } = await fakeState(page);
	// (BACKUP: the profile's own file next to it, the one written last: cleared data has no data set
	// until it syncs or is named, and is backed up to BACKUP itself)
	const file = path === BACKUP ? writes.findLast((p) => p === BACKUP || PROFILE_BACKUP.test(p)) : path;
	const text = file === undefined ? undefined : disk[file];
	return text === undefined ? null : (JSON.parse(text) as { notes: unknown[] }).notes.length;
};

const notes = (page: Page) => page.getByRole('list', { name: 'Notes' }).getByRole('listitem');

async function importFile(page: Page) {
	await page.getByRole('button', { name: 'Import…' }).click();
	const preview = page.getByRole('region', { name: 'Import “notes.json”' });
	await preview.getByRole('button', { name: 'Apply import' }).click();
	await expect(preview).toBeHidden();
	await expect(notes(page)).toHaveCount(3);
}

async function chooseBackup(page: Page) {
	await onFake(page, 'fake.dialogPath = arg', BACKUP);
	await page.getByRole('button', { name: 'Choose backup…' }).click();
	await expect(page.getByText(new RegExp(`^Backup: ${PROFILE_BACKUP.source.slice(1)}`))).toBeVisible();
}

/** A change: adds a note */
async function add(page: Page, text: string) {
	await page.getByLabel('New note').fill(text);
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(notes(page).filter({ hasText: text })).toBeVisible();
}

test.skip(({ hasTouch }) => hasTouch === true, 'the desktop app');

for (const layout of ['single', 'records'] as const) {
	test.describe(layout, () => {
		test.beforeEach(async ({ page }) => {
			await installFakeTauri(page);
			await page.goto(`/?workspace=${layout}`);
			// (a new install asks for a profile first)
			await makeProfile(page);
			await expect(page.getByLabel('New note')).toBeVisible();
		});

		test('the data moves from the browser storage into files once, and stays there', async ({ page }) => {
			await add(page, 'Before the file store');
			await onFake(page, 'fake.fileStore = true');
			await page.reload();
			await expect(notes(page).filter({ hasText: 'Before the file store' })).toBeVisible();
			const moved = (await fakeState(page)).store!;
			expect(Object.keys(moved).length).toBeGreaterThan(0);
			await add(page, 'In the files');
			// (only the files have it: the browser storage was left as it was)
			const after = (await fakeState(page)).store!;
			expect(Object.values(after).some((v) => v.includes('In the files'))).toBe(true);
			await onFake(page, 'fake.fileStore = false');
			await page.reload();
			await expect(notes(page).filter({ hasText: 'Before the file store' })).toBeVisible();
			await expect(notes(page).filter({ hasText: 'In the files' })).toHaveCount(0);
			await onFake(page, 'fake.fileStore = true');
			await page.reload();
			await expect(notes(page).filter({ hasText: 'In the files' })).toBeVisible();
		});

		test('import with a preview, and export where the user chooses', async ({ page }) => {
			await importFile(page);
			await expect(page.getByRole('button', { name: 'Undo import' })).toBeVisible();
			await add(page, 'Added on the desktop');
			await onFake(page, 'fake.dialogPath = arg', '/home/user/export');
			await page.getByRole('button', { name: 'Export' }).click();
			await expect(page.getByRole('status')).toHaveText('Exported.');
			// the extension is added; the file's name is suggested next time
			expect(await notesIn(page, '/home/user/export.json')).toBe(4);
			await expect(page.getByText('Last file: export.json')).toBeVisible();
			expect((await fakeState(page)).defaultPaths).toEqual(['notes.json']);
		});

		test('the backup file: written when chosen, after changes, and when the window closes', async ({ page }) => {
			await importFile(page);
			// suggested in the Documents folder
			await onFake(page, 'fake.dialogPath = null');
			await page.getByRole('button', { name: 'Choose backup…' }).click();
			await expect.poll(async () => (await fakeState(page)).defaultPaths).toEqual(['/home/user/Documents/keel-demo-backup.json']);
			await chooseBackup(page);
			// written right away
			await expect.poll(() => notesIn(page, BACKUP)).toBe(3);

			// a moment after a change (the demo waits 1 s, the apps 3 s)
			await add(page, 'First');
			expect(await notesIn(page, BACKUP)).toBe(3);
			await expect.poll(() => notesIn(page, BACKUP), { timeout: 5000 }).toBe(4);

			// closing writes a pending backup at once, then closes the window
			await add(page, 'Second');
			await page.evaluate(() => (window as unknown as { fake: Fake }).fake.fire('tauri://close-requested'));
			await expect.poll(async () => (await fakeState(page)).destroyed).toBe(true);
			expect(await notesIn(page, BACKUP)).toBe(5);
			// the original file was only read
			expect((await fakeState(page)).writes.filter((p) => p === FILE)).toEqual([]);
		});

		test('a failing backup shows, and the next change tries again', async ({ page }) => {
			await importFile(page);
			await chooseBackup(page);
			await onFake(page, 'fake.failWrites = true');
			await add(page, 'Not backed up yet');
			await expect(page.getByRole('alert')).toContainText("The backup file couldn't be written: Can't write", { timeout: 5000 });
			await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();
			await expect(page.getByRole('alert')).toBeHidden();
			await add(page, 'Still not backed up');
			await expect(page.getByRole('alert')).toBeVisible({ timeout: 5000 });

			await onFake(page, 'fake.failWrites = false');
			await add(page, 'Backed up again');
			await expect(page.getByRole('alert')).toBeHidden({ timeout: 5000 });
			expect(await notesIn(page, BACKUP)).toBe(6);
		});

		test('changes made before restarting are backed up after the restart', async ({ page }) => {
			await importFile(page);
			await chooseBackup(page);
			await onFake(page, 'fake.failWrites = true');
			await add(page, 'Typed, then the app was gone');
			await onFake(page, 'fake.failWrites = false');
			await page.reload();
			await expect.poll(() => notesIn(page, BACKUP), { timeout: 5000 }).toBe(4);
		});

		test('clearing the data leaves the backup file as it was; the backup can be turned off', async ({ page }) => {
			await importFile(page);
			await chooseBackup(page);
			await expect.poll(() => notesIn(page, BACKUP)).toBe(3);
			await page.getByRole('button', { name: 'Clear data' }).click();
			await expect(notes(page)).toHaveCount(0);
			const before = (await fakeState(page)).writes.filter((p) => PROFILE_BACKUP.test(p));
			// not even after a while, or after a restart
			await page.waitForTimeout(1500);
			await page.reload();
			await expect(page.getByLabel('New note')).toBeVisible();
			await page.waitForTimeout(1500);
			expect(await notesIn(page, BACKUP)).toBe(3);
			// the next change is backed up as usual
			await add(page, 'Starting over');
			await expect.poll(() => notesIn(page, BACKUP), { timeout: 5000 }).toBe(1);
			// (no data set now: the old data's file stays, as a way back)
			expect((await fakeState(page)).writes.at(-1)).toBe(BACKUP);
			for (const p of before) expect(await notesIn(page, p)).toBe(3);

			await page.getByRole('button', { name: 'Turn off backup' }).click();
			await expect(page.getByText('Backup: off')).toBeVisible();
			const writes = (await fakeState(page)).writes.length;
			await add(page, 'Not backed up');
			await page.waitForTimeout(2000);
			expect((await fakeState(page)).writes.length).toBe(writes);
		});

		test('closing while a change is still being saved backs it up', async ({ page }) => {
			await importFile(page);
			await chooseBackup(page);
			await page.getByLabel('New note').fill('Saved while closing');
			await page.evaluate(() => {
				(document.querySelector('form:nth-of-type(2) button[type=submit]') as HTMLButtonElement).click();
				(window as unknown as { fake: Fake }).fake.fire('tauri://close-requested');
			});
			await expect.poll(async () => (await fakeState(page)).destroyed).toBe(true);
			expect(await notesIn(page, BACKUP)).toBe(4);
		});

		test('closing right after typing (held back by the app until typing pauses) saves and backs it up', async ({ page }) => {
			await importFile(page);
			await chooseBackup(page);
			await page.getByLabel('Draft note').fill('Typed just now');
			await page.evaluate(() => (window as unknown as { fake: Fake }).fake.fire('tauri://close-requested'));
			await expect.poll(async () => (await fakeState(page)).destroyed).toBe(true);
			expect(await notesIn(page, BACKUP)).toBe(4);
			await expect(notes(page).filter({ hasText: 'Typed just now' })).toBeVisible();
		});
	});
}

test('Settings → Data: the backup file is chosen, changed and turned off there; clearing asks first and names it', async ({ page }) => {
	await installFakeTauri(page);
	await page.goto('/?workspace=single');
	await makeProfile(page);
	await expect(page.getByLabel('New note')).toBeVisible();
	await importFile(page);
	await page.getByRole('button', { name: 'Settings' }).click();
	const settings = page.getByRole('dialog', { name: 'Settings' });
	const data = settings.getByRole('region', { name: 'Data' });
	// (no "Last file": the name is only suggested for the next export, user 2026-12-07)
	await expect(data).not.toContainText('notes.json');
	// (no shortcuts in this app: no hint on the buttons)
	await expect(data.getByRole('button', { name: 'Import' })).not.toHaveAttribute('title');

	// suggested in the Documents folder; canceling changes nothing
	await onFake(page, 'fake.dialogPath = null');
	await data.getByRole('button', { name: 'Choose…' }).click();
	await expect.poll(async () => (await fakeState(page)).defaultPaths).toEqual(['/home/user/Documents/keel-demo-backup.json']);
	await expect(data.getByRole('button', { name: 'Choose…' })).toBeVisible();

	await onFake(page, 'fake.dialogPath = arg', BACKUP);
	await data.getByRole('button', { name: 'Choose…' }).click();
	await expect(data.locator('code.path')).toHaveText(PROFILE_BACKUP);
	await expect.poll(() => notesIn(page, BACKUP)).toBe(3);
	// changing it suggests the current one
	await onFake(page, 'fake.dialogPath = null');
	await data.getByRole('button', { name: 'Change…' }).click();
	await expect.poll(async () => (await fakeState(page)).defaultPaths.at(-1)).toBe(BACKUP);

	await data.getByRole('button', { name: 'Delete…' }).click();
	const ask = page.getByRole('dialog', { name: 'Delete “Mine”?' });
	await expect(ask).toHaveText(/Deletes it on this device and on every device it syncs with\. Its backup file stays\./);
	await ask.getByRole('button', { name: 'Cancel' }).click();
	await expect(notes(page)).toHaveCount(3);

	await data.getByRole('button', { name: 'Turn off' }).click();
	await expect(data.getByRole('button', { name: 'Choose…' })).toBeVisible();
	await expect(page.getByText('Backup: off')).toBeVisible();
	await data.getByRole('button', { name: 'Delete…' }).click();
	await expect(ask).not.toContainText('backup file');
	await ask.getByRole('button', { name: 'Delete', exact: true }).click();
	await expect(notes(page)).toHaveCount(0);
	expect(await notesIn(page, BACKUP)).toBe(3);
});

test.describe('dialogs', () => {
	test.beforeEach(async ({ page }) => {
		await installFakeTauri(page);
		await page.goto('/?workspace=single');
		await makeProfile(page);
		await expect(page.getByLabel('New note')).toBeVisible();
	});

	test('a canceled dialog changes nothing', async ({ page }) => {
		await onFake(page, 'fake.dialogPath = null');
		await page.getByRole('button', { name: 'Import…' }).click();
		await page.getByRole('button', { name: 'Export' }).click();
		await expect.poll(async () => (await fakeState(page)).dialogs).toBe(2);
		await expect(page.getByRole('region', { name: /^Import/ })).toHaveCount(0);
		expect((await fakeState(page)).writes).toEqual([]);
		await expect(page.getByRole('status')).toHaveCount(0);
	});

	test('a name typed without .json still asks before replacing that file', async ({ page }) => {
		await importFile(page);
		await onFake(page, 'fake.disk["/home/user/Sync/phone.json"] = "keep me"; fake.dialogPath = "/home/user/Sync/phone"; fake.replace = false');
		await page.getByRole('button', { name: 'Export' }).click();
		await expect.poll(async () => (await fakeState(page)).asked).toEqual(['phone.json already exists. Replace it?']);
		expect((await fakeState(page)).disk['/home/user/Sync/phone.json']).toBe('keep me');

		await onFake(page, 'fake.replace = true');
		await page.getByRole('button', { name: 'Export' }).click();
		await expect.poll(() => notesIn(page, '/home/user/Sync/phone.json')).toBe(3);
	});

	test('the app says where it keeps its data', async ({ page }) => {
		await expect(page.getByText('Data folder: /home/me/Demo-data (portable)')).toBeVisible();
		await page.getByRole('button', { name: 'Settings' }).click();
		await expect(page.getByRole('dialog', { name: 'Settings' })).toContainText('Data folder (portable): /home/me/Demo-data');
	});
});

test('a backup carries its profile: written now on request, imported into it (either name kept), or as the profile again once deleted', async ({ page }) => {
	await installFakeTauri(page);
	await page.goto('/?workspace=single');
	await makeProfile(page);
	await importFile(page);
	await page.getByRole('button', { name: 'Settings' }).click();
	const settings = page.getByRole('dialog', { name: 'Settings' });
	const data = settings.getByRole('region', { name: 'Data' });
	await onFake(page, 'fake.dialogPath = arg', BACKUP);
	await data.getByRole('button', { name: 'Choose…' }).click();
	await expect.poll(() => notesIn(page, BACKUP)).toBe(3);
	const { writes, disk } = await fakeState(page);
	const path = writes.findLast((p) => PROFILE_BACKUP.test(p))!;
	const file = JSON.parse(disk[path]!) as { profile: { id: string; name: string }; notes: unknown[] };
	expect(file.profile).toMatchObject({ name: 'Mine' });
	expect(path).toContain(`(${file.profile.id.slice(0, 12)})`);
	// (the profile block comes first, the app's own data after it as it was)
	expect(Object.keys(file)[0]).toBe('profile');

	// written now, also unchanged
	const count = (await fakeState(page)).writes.filter((p) => p === path).length;
	await data.getByRole('button', { name: 'Write now' }).click();
	await expect(data.getByRole('button', { name: 'Written' })).toBeVisible();
	expect((await fakeState(page)).writes.filter((p) => p === path).length).toBe(count + 1);

	// renamed here (a copy of the backup kept: the backup follows the new name): importing it asks which name to keep
	await onFake(page, 'fake.disk["/home/user/mine.json"] = arg', disk[path]!);
	await data.getByRole('textbox', { name: 'Profile', exact: true }).fill('Renamed');
	await data.getByRole('button', { name: 'Rename' }).click();
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await onFake(page, 'fake.dialogPath = arg', '/home/user/mine.json');
	await page.getByRole('button', { name: 'Import…' }).click();
	const preview = page.getByRole('region', { name: 'Import “mine.json”' });
	await expect(preview).toContainText('Merge into “Renamed”');
	await preview.getByRole('radio', { name: 'Mine' }).check();
	await preview.getByRole('button', { name: 'Apply import' }).click();
	await expect(preview).toBeHidden();
	await page.getByRole('button', { name: 'Settings' }).click();
	await expect(data.getByRole('textbox', { name: 'Profile', exact: true })).toHaveValue('Mine');

	// deleted (it never comes back as it was): imported from the empty start as a new profile of its name
	await data.getByRole('button', { name: 'Delete…' }).click();
	await page.getByRole('dialog', { name: 'Delete “Mine”?' }).getByRole('button', { name: 'Delete', exact: true }).click();
	await page.getByRole('button', { name: 'Close', exact: true }).click();
	await page.getByRole('region', { name: 'New profile' }).getByRole('button', { name: 'import a backup' }).click();
	await expect(preview).toContainText('Into a new profile “Mine”');
	await preview.getByRole('button', { name: 'Apply import' }).click();
	await expect(notes(page)).toHaveCount(3);
});
