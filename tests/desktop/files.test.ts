/**
 * keel/desktop in the browser: `saveFile` hands text and bytes to the share sheet or the download,
 * with the bytes unchanged. The browser parts it uses (matchMedia, the share sheet, object URLs, a
 * link) are faked; File and Blob are Node's.
 */
import { saveFile } from 'keel/desktop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);

let coarse: boolean;
/** The files the share sheet was asked about and given */
let offered: File[];
let shared: File[];
/** The types the share sheet takes */
let shareable: (type: string) => boolean;
let shareError: Error | null;
/** The files downloaded, by object URL */
let objects: Map<string, Blob>;
let downloads: { href: string; download: string }[];

beforeEach(() => {
	coarse = false;
	offered = [];
	shared = [];
	shareable = () => true;
	shareError = null;
	objects = new Map();
	downloads = [];
	vi.stubGlobal('window', { matchMedia: () => ({ matches: coarse }) });
	vi.stubGlobal('navigator', {
		canShare: ({ files }: { files: File[] }) => (offered.push(files[0]!), shareable(files[0]!.type)),
		share: async ({ files }: { files: File[] }) => {
			if (shareError) throw shareError;
			shared.push(...files);
		},
	});
	vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
		const url = `blob:test/${objects.size}`;
		objects.set(url, blob as Blob);
		return url;
	});
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
	vi.stubGlobal('document', {
		createElement: () => {
			const link = { href: '', download: '', click: () => downloads.push({ href: link.href, download: link.download }) };
			return link;
		},
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const downloaded = () => {
	expect(downloads).toHaveLength(1);
	return objects.get(downloads[0]!.href)!;
};

describe('the download (a pointer that hovers)', () => {
	it('text, as before: UTF-8, application/json by default', async () => {
		expect(await saveFile('{"a": "ü€"}', 'data.json')).toBe(true);
		const file = downloaded();
		expect(downloads[0]!.download).toBe('data.json');
		expect(file.type).toBe('application/json');
		expect(await file.text()).toBe('{"a": "ü€"}');
		expect(offered).toEqual([]);
	});

	it('bytes: all 256 values unchanged', async () => {
		expect(await saveFile(ALL_BYTES, 'song.mid', 'audio/midi')).toBe(true);
		const file = downloaded();
		expect(file.type).toBe('audio/midi');
		expect(file.size).toBe(256);
		expect(await bytesOf(file)).toEqual(ALL_BYTES);
	});

	it('a part of a larger buffer: only that part', async () => {
		const buffer = new Uint8Array(300).fill(7);
		buffer.set(ALL_BYTES, 20);
		await saveFile(buffer.subarray(20, 276), 'song.mid', 'audio/midi');
		expect(await bytesOf(downloaded())).toEqual(ALL_BYTES);
	});

	it('bytes over a SharedArrayBuffer: copied', async () => {
		const bytes = new Uint8Array(new SharedArrayBuffer(256));
		bytes.set(ALL_BYTES);
		await saveFile(bytes, 'song.mid', 'audio/midi');
		expect(await bytesOf(downloaded())).toEqual(ALL_BYTES);
	});

	it('a Blob: its bytes, with the type given', async () => {
		await saveFile(new Blob([ALL_BYTES], { type: 'application/x-whatever' }), 'song.mid', 'audio/midi');
		const file = downloaded();
		expect(file.type).toBe('audio/midi');
		expect(await bytesOf(file)).toEqual(ALL_BYTES);
	});

	it('without a type: bytes as application/octet-stream, a Blob as its own type (not JSON)', async () => {
		const last = () => objects.get(downloads.at(-1)!.href)!;
		await saveFile(ALL_BYTES, 'song.mid');
		expect(last().type).toBe('application/octet-stream');
		await saveFile(new Blob([ALL_BYTES], { type: 'audio/midi' }), 'song.mid');
		expect(last().type).toBe('audio/midi');
		await saveFile(new Blob([ALL_BYTES]), 'song.mid');
		expect(last().type).toBe('application/octet-stream');
	});
});

describe('the share sheet (touch)', () => {
	beforeEach(() => {
		coarse = true;
	});

	it('text: its type, else text/plain', async () => {
		shareable = (type) => type === 'text/plain';
		expect(await saveFile('{"a": 1}', 'data.json')).toBe(true);
		expect(offered.map((f) => f.type)).toEqual(['application/json', 'text/plain']);
		expect(shared).toHaveLength(1);
		expect(shared[0]!.name).toBe('data.json');
		expect(shared[0]!.type).toBe('text/plain');
		expect(await shared[0]!.text()).toBe('{"a": 1}');
		expect(downloads).toEqual([]);
	});

	it('bytes: their type, else application/octet-stream, the bytes unchanged', async () => {
		shareable = (type) => type === 'application/octet-stream';
		expect(await saveFile(ALL_BYTES, 'song.mid', 'audio/midi')).toBe(true);
		expect(offered.map((f) => f.type)).toEqual(['audio/midi', 'application/octet-stream']);
		expect(shared[0]!.type).toBe('application/octet-stream');
		expect(await bytesOf(shared[0]!)).toEqual(ALL_BYTES);
	});

	it('a Blob: its type given first, the bytes unchanged', async () => {
		expect(await saveFile(new Blob([ALL_BYTES]), 'song.mid', 'audio/midi')).toBe(true);
		expect(offered.map((f) => f.type)).toEqual(['audio/midi']);
		expect(await bytesOf(shared[0]!)).toEqual(ALL_BYTES);
	});

	it('neither type shareable: the download', async () => {
		shareable = () => false;
		expect(await saveFile(ALL_BYTES, 'song.mid', 'audio/midi')).toBe(true);
		expect(offered.map((f) => f.type)).toEqual(['audio/midi', 'application/octet-stream']);
		expect(await bytesOf(downloaded())).toEqual(ALL_BYTES);
	});

	it('canceled: false', async () => {
		shareError = Object.assign(new Error('canceled'), { name: 'AbortError' });
		expect(await saveFile(ALL_BYTES, 'song.mid', 'audio/midi')).toBe(false);
		expect(downloads).toEqual([]);
	});
});
