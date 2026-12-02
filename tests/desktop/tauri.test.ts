/**
 * keel/desktop in the desktop app: the commands invoked for binary files (raw bytes, the path in a
 * percent-encoded header) and DesktopFiles' extensions, against a fake `window.__TAURI_INTERNALS__`
 * (what @tauri-apps/api's `invoke` calls). The Rust side of the commands is tested in the crate.
 */
import { DesktopFiles, readFile, readFileBytes, writeFile, writeFileBytes } from 'keel/desktop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);

interface Call {
	command: string;
	args: unknown;
	options: unknown;
}
let calls: Call[];
let answers: Record<string, (args: Record<string, unknown>) => unknown>;

beforeEach(() => {
	calls = [];
	answers = {};
	vi.stubGlobal('window', {
		__TAURI_INTERNALS__: {
			invoke: async (command: string, args: Record<string, unknown>, options: unknown) => {
				calls.push({ command, args, options });
				const answer = answers[command];
				if (!answer) throw `unknown command ${command}`;
				return answer(args);
			},
		},
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('binary files', () => {
	it('writeFileBytes: the bytes as the raw body, the path percent-encoded in a header', async () => {
		answers['write_file_bytes'] = () => null;
		const path = 'C:\\Users\\Jürgen\\Musik\\Lied 1 ♫ 100%.mid';
		await writeFileBytes(path, ALL_BYTES);
		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call!.command).toBe('write_file_bytes');
		// the same array, not a copy or a JSON array (Tauri sends a Uint8Array as the raw body)
		expect(call!.args).toBe(ALL_BYTES);
		expect(call!.options).toEqual({ headers: { path: 'C%3A%5CUsers%5CJ%C3%BCrgen%5CMusik%5CLied%201%20%E2%99%AB%20100%25.mid' } });
		const header = (call!.options as { headers: { path: string } }).headers.path;
		// a header holds visible ASCII only
		expect(header).toMatch(/^[\x21-\x7e]*$/);
		expect(decodeURIComponent(header)).toBe(path);
	});

	it('writeFileBytes: bytes in shared memory are sent as a copy (fetch refuses them)', async () => {
		answers['write_file_bytes'] = () => null;
		const shared = new Uint8Array(new SharedArrayBuffer(256));
		shared.set(ALL_BYTES);
		await writeFileBytes('song.mid', shared);
		const body = calls[0]!.args as Uint8Array;
		expect(body.buffer).toBeInstanceOf(ArrayBuffer);
		expect(body).toEqual(ALL_BYTES);
	});

	it('writeFileBytes: a failure is an Error with the Rust side message', async () => {
		answers['write_file_bytes'] = () => {
			throw "Can't write /x.mid: No space left on device";
		};
		await expect(writeFileBytes('/x.mid', ALL_BYTES)).rejects.toThrow("Can't write /x.mid: No space left on device");
	});

	it('readFileBytes: the raw response (an ArrayBuffer) as bytes', async () => {
		answers['read_file_bytes'] = () => ALL_BYTES.slice().buffer;
		const bytes = await readFileBytes('/home/me/Lieder/ä.mid');
		expect(calls[0]).toMatchObject({ command: 'read_file_bytes', args: { path: '/home/me/Lieder/ä.mid' } });
		expect(bytes).toBeInstanceOf(Uint8Array);
		expect(bytes).toEqual(ALL_BYTES);
	});

	it('readFileBytes: a number array too (Tauri’s postMessage fallback)', async () => {
		answers['read_file_bytes'] = () => Array.from(ALL_BYTES);
		expect(await readFileBytes('/x.mid')).toEqual(ALL_BYTES);
	});

	it('the text commands as before', async () => {
		answers['read_file'] = () => 'text ü';
		answers['write_file'] = () => null;
		expect(await readFile('/a.json')).toBe('text ü');
		await writeFile('/a.json', '{}');
		expect(calls.map(({ command, args }) => [command, args])).toEqual([
			['read_file', { path: '/a.json' }],
			['write_file', { path: '/a.json', contents: '{}' }],
		]);
	});
});

describe('DesktopFiles', () => {
	/** The save dialog answers `chosen`; files in `existing` exist; the "replace?" question answers `replace` */
	function fakeDialogs(chosen: string | null, existing: string[] = [], replace = true) {
		answers['plugin:dialog|save'] = () => chosen;
		answers['plugin:dialog|open'] = () => chosen;
		answers['plugin:dialog|message'] = () => (replace ? 'Yes' : 'No');
		answers['file_exists'] = ({ path }) => existing.includes(path as string);
	}
	const filtersOf = (command: string) => (calls.find((c) => c.command === command)!.args as { options: { filters: unknown } }).options.filters;

	it('as the apps construct it: json, a backup file', async () => {
		const files = new DesktopFiles({ fileTypeName: 'Discipline file', backupFileName: 'discipline-backup.json' });
		expect(files.extension).toBe('json');
		expect(files.extensions).toEqual(['json']);
		expect(files.backupFileName).toBe('discipline-backup.json');
		fakeDialogs('/home/me/export');
		expect(await files.chooseFileToSave('Export', 'x.json')).toBe('/home/me/export.json');
		expect(filtersOf('plugin:dialog|save')).toEqual([{ name: 'Discipline file', extensions: ['json'] }]);
		answers['plugin:path|resolve_directory'] = () => '/home/me/Documents';
		answers['plugin:path|join'] = ({ paths }) => (paths as string[]).join('/');
		expect(await files.suggestedBackupPath()).toBe('/home/me/Documents/discipline-backup.json');
	});

	it('one other extension', async () => {
		const files = new DesktopFiles({ fileTypeName: 'Notes', extension: 'txt', backupFileName: 'b.txt' });
		expect(files.extensions).toEqual(['txt']);
		fakeDialogs('/home/me/a.TXT');
		expect(await files.chooseFileToSave('Export', 'a.txt')).toBe('/home/me/a.TXT');
	});

	describe('several extensions, no backup (MIDI)', () => {
		const midi = () => new DesktopFiles({ fileTypeName: 'MIDI file', extensions: ['mid', 'midi'] });

		it('the dialogs filter by all of them', async () => {
			const files = midi();
			expect(files.extension).toBe('mid');
			fakeDialogs('/home/me/song.midi');
			expect(await files.chooseExistingFile('Import')).toBe('/home/me/song.midi');
			expect(await files.chooseFileToSave('Export', 'song.mid')).toBe('/home/me/song.midi');
			expect(filtersOf('plugin:dialog|open')).toEqual([{ name: 'MIDI file', extensions: ['mid', 'midi'] }]);
			expect(filtersOf('plugin:dialog|save')).toEqual([{ name: 'MIDI file', extensions: ['mid', 'midi'] }]);
		});

		it('a name with any of them (any case) stays as chosen, without asking again', async () => {
			for (const name of ['/home/me/a.mid', '/home/me/a.MIDI', '/home/me/a.Mid']) {
				calls = [];
				fakeDialogs(name, [name]);
				expect(await midi().chooseFileToSave('Export', 'a.mid')).toBe(name);
				expect(calls.map((c) => c.command)).toEqual(['plugin:dialog|save']);
			}
		});

		it('a name with none of them gets the first; replacing that file is asked', async () => {
			fakeDialogs('/home/me/song', []);
			expect(await midi().chooseFileToSave('Export', 'song.mid')).toBe('/home/me/song.mid');
			// (a dot in the name isn't an extension of the type)
			fakeDialogs('/home/me/song.v2', []);
			expect(await midi().chooseFileToSave('Export', 'song.mid')).toBe('/home/me/song.v2.mid');

			calls = [];
			fakeDialogs('/home/me/song', ['/home/me/song.mid'], false);
			expect(await midi().chooseFileToSave('Export', 'song.mid')).toBeNull();
			const question = calls.find((c) => c.command === 'plugin:dialog|message')!.args as { message: string };
			expect(question.message).toBe('song.mid already exists. Replace it?');

			fakeDialogs('/home/me/song', ['/home/me/song.mid'], true);
			expect(await midi().chooseFileToSave('Export', 'song.mid')).toBe('/home/me/song.mid');
		});

		it('canceled: null', async () => {
			fakeDialogs(null);
			expect(await midi().chooseFileToSave('Export', 'song.mid')).toBeNull();
		});

		it('no backup file: suggestedBackupPath says so', async () => {
			const files = midi();
			expect(files.backupFileName).toBeUndefined();
			await expect(files.suggestedBackupPath()).rejects.toThrow('DesktopFiles (MIDI file): no backupFileName given');
		});

		it('`extensions` wins over `extension`; none at all is refused', () => {
			expect(new DesktopFiles({ fileTypeName: 'X', extension: 'json', extensions: ['mid'] }).extensions).toEqual(['mid']);
			expect(() => new DesktopFiles({ fileTypeName: 'X', extensions: [] })).toThrow('no extension');
		});
	});
});
