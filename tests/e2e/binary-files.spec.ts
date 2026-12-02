/**
 * Binary files with keel/desktop (`/?binary`, a MIDI export and import as Clavile's): every byte
 * value goes out and comes back unchanged. In the browser through the download, the share sheet
 * (faked: Playwright has none) and a file input; in the desktop app against a fake Tauri backend
 * (as workspace-desktop.spec.ts), which records how the commands were invoked: the bytes as the
 * raw body, the path percent-encoded in a header. The real IPC is checked in a real Tauri window
 * (see the README's crate part); the commands themselves are tested in the crate.
 */
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const ALL_BYTES = Array.from({ length: 256 }, (_, i) => i);

test.describe('in the browser', () => {
	test('the download has the bytes unchanged', async ({ page, hasTouch }) => {
		test.skip(hasTouch === true, 'the share sheet on touch devices');
		await page.goto('/?binary');
		const download = page.waitForEvent('download');
		await page.getByRole('button', { name: 'Export song' }).click();
		const file = await download;
		expect(file.suggestedFilename()).toBe('song.mid');
		expect([...(await readFile(await file.path()))]).toEqual(ALL_BYTES);
		await expect(page.getByRole('status')).toHaveText('Exported.');
	});

	test('the share sheet gets the bytes unchanged', async ({ page, hasTouch }) => {
		test.skip(hasTouch !== true, 'the download on desktops');
		await page.addInitScript(() => {
			const shared: { name: string; type: string; bytes: number[] }[] = [];
			const offered: string[] = [];
			Object.assign(window, { shared, offered });
			Object.defineProperty(navigator, 'canShare', {
				value: ({ files }: { files: File[] }) => (offered.push(files[0]!.type), files[0]!.type === 'application/octet-stream'),
			});
			Object.defineProperty(navigator, 'share', {
				value: async ({ files }: { files: File[] }) => {
					for (const file of files) shared.push({ name: file.name, type: file.type, bytes: [...new Uint8Array(await file.arrayBuffer())] });
				},
			});
		});
		await page.goto('/?binary');
		await page.getByRole('button', { name: 'Export song' }).click();
		await expect(page.getByRole('status')).toHaveText('Exported.');
		const { shared, offered } = await page.evaluate(() => {
			const { shared, offered } = window as unknown as { shared: { name: string; type: string; bytes: number[] }[]; offered: string[] };
			return { shared, offered };
		});
		// MIDI not shareable here: as plain bytes
		expect(offered).toEqual(['audio/midi', 'application/octet-stream']);
		expect(shared).toEqual([{ name: 'song.mid', type: 'application/octet-stream', bytes: ALL_BYTES }]);
	});

	test('a chosen file is read as bytes', async ({ page }) => {
		await page.goto('/?binary');
		await page.getByLabel('Import song').setInputFiles({ name: 'Lied.mid', mimeType: 'audio/midi', buffer: Buffer.from(ALL_BYTES.toReversed()) });
		await expect(page.getByRole('status')).toHaveText('Imported “Lied.mid”: 256 bytes (ff fe fd … 02 01 00)');
	});
});

interface Fake {
	/** The files, as byte values */
	disk: Record<string, number[]>;
	/** How `write_file_bytes` was invoked: whether its body was raw bytes, and its headers */
	writes: { raw: boolean; headers: Record<string, string> }[];
	dialogPath: string | null;
	filters: unknown[];
	replace: boolean;
	asked: string[];
}

async function installFakeTauri(page: Page) {
	await page.addInitScript(() => {
		const fake: Fake = { disk: {}, writes: [], dialogPath: null, filters: [], replace: true, asked: [] };
		const dialog = (args: unknown) => (fake.filters.push((args as { options: { filters: unknown } }).options.filters), fake.dialogPath);
		const commands: Record<string, (args: unknown, options?: { headers?: Record<string, string> }) => unknown> = {
			'plugin:dialog|open': dialog,
			'plugin:dialog|save': dialog,
			'plugin:dialog|message': (args) => (fake.asked.push((args as { message: string }).message), fake.replace ? 'Yes' : 'No'),
			file_exists: (args) => (args as { path: string }).path in fake.disk,
			// as the Rust side: a raw response is an ArrayBuffer in the page
			read_file_bytes: (args) => {
				const { path } = args as { path: string };
				if (!(path in fake.disk)) throw `Can't read ${path}: No such file or directory`;
				return new Uint8Array(fake.disk[path]!).buffer;
			},
			write_file_bytes: (body, options) => {
				const headers = options?.headers ?? {};
				fake.writes.push({ raw: body instanceof Uint8Array, headers });
				fake.disk[decodeURIComponent(headers['path']!)] = [...(body as Uint8Array)];
			},
		};
		Object.assign(window, {
			fake,
			__TAURI_INTERNALS__: {
				metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
				invoke: async (cmd: string, args: unknown, options?: { headers?: Record<string, string> }) => {
					const command = commands[cmd];
					if (!command) throw `unknown command ${cmd}`;
					return command(args, options);
				},
				transformCallback: () => 0,
			},
		});
	});
}

/** Runs `change` on the fake (in the page) */
const onFake = (page: Page, change: (fake: Fake) => void) => page.evaluate(`(${change.toString()})(window.fake)`);
const fakeState = (page: Page) => page.evaluate(() => (window as unknown as { fake: Fake }).fake);

test.describe('in the desktop app', () => {
	test.skip(({ hasTouch }) => hasTouch === true, 'the desktop app');

	test.beforeEach(async ({ page }) => {
		await installFakeTauri(page);
		await page.goto('/?binary');
		await expect(page.getByRole('button', { name: 'Import song…' })).toBeVisible();
	});

	test('export: the bytes as the raw body, any path in a percent-encoded header, the extension added', async ({ page }) => {
		await onFake(page, (fake) => (fake.dialogPath = '/home/user/Lieder/Jürgen’s Lied ♫ 100%'));
		await page.getByRole('button', { name: 'Export song' }).click();
		await expect(page.getByRole('status')).toHaveText('Exported to Jürgen’s Lied ♫ 100%.mid.');
		const fake = await fakeState(page);
		expect(fake.disk).toEqual({ '/home/user/Lieder/Jürgen’s Lied ♫ 100%.mid': ALL_BYTES });
		expect(fake.writes).toEqual([{ raw: true, headers: { path: '%2Fhome%2Fuser%2FLieder%2FJ%C3%BCrgen%E2%80%99s%20Lied%20%E2%99%AB%20100%25.mid' } }]);
		expect(fake.filters).toEqual([[{ name: 'MIDI file', extensions: ['mid', 'midi'] }]]);
		// (no "replace?": the file didn't exist)
		expect(fake.asked).toEqual([]);
	});

	test('export: a Windows path, .midi kept; an existing file with the added extension is asked about', async ({ page }) => {
		await onFake(page, (fake) => (fake.dialogPath = 'C:\\Users\\me\\Music\\song.MIDI'));
		await page.getByRole('button', { name: 'Export song' }).click();
		await expect(page.getByRole('status')).toHaveText('Exported to song.MIDI.');
		expect((await fakeState(page)).writes[0]!.headers).toEqual({ path: 'C%3A%5CUsers%5Cme%5CMusic%5Csong.MIDI' });

		await onFake(page, (fake) => ((fake.dialogPath = 'C:\\Users\\me\\Music\\old'), (fake.disk['C:\\Users\\me\\Music\\old.mid'] = [1, 2, 3]), (fake.replace = false)));
		await page.getByRole('button', { name: 'Export song' }).click();
		await expect.poll(async () => (await fakeState(page)).asked).toEqual(['old.mid already exists. Replace it?']);
		const fake = await fakeState(page);
		expect(fake.writes).toHaveLength(1);
		expect(fake.disk['C:\\Users\\me\\Music\\old.mid']).toEqual([1, 2, 3]);
	});

	test('import: the bytes as they are on disk', async ({ page }) => {
		await onFake(page, (fake) => ((fake.disk['/home/user/Ä.midi'] = Array.from({ length: 256 }, (_, i) => 255 - i)), (fake.dialogPath = '/home/user/Ä.midi')));
		await page.getByRole('button', { name: 'Import song…' }).click();
		await expect(page.getByRole('status')).toHaveText('Imported “Ä.midi”: 256 bytes (ff fe fd … 02 01 00)');
		expect((await fakeState(page)).filters).toEqual([[{ name: 'MIDI file', extensions: ['mid', 'midi'] }]]);
	});

	test('export and import again: unchanged', async ({ page }) => {
		await onFake(page, (fake) => (fake.dialogPath = '/home/user/song'));
		await page.getByRole('button', { name: 'Export song' }).click();
		await expect(page.getByRole('status')).toHaveText('Exported to song.mid.');
		await onFake(page, (fake) => (fake.dialogPath = '/home/user/song.mid'));
		await page.getByRole('button', { name: 'Import song…' }).click();
		await expect(page.getByRole('status')).toHaveText('Imported “song.mid”: 256 bytes (00 01 02 … fd fe ff)');
	});

	test('a failing read shows', async ({ page }) => {
		await onFake(page, (fake) => (fake.dialogPath = '/home/user/gone.mid'));
		await page.getByRole('button', { name: 'Import song…' }).click();
		await expect(page.getByRole('alert')).toHaveText("Can't read /home/user/gone.mid: No such file or directory");
	});
});
