/** Handing a file to the user to save in the browser; picking files is done with a file input in the app. */

/** What `saveFile` takes: text, or bytes as they are (e.g. a MIDI file) */
export type FileContents = string | Uint8Array | Blob;

/** As a File's part (bytes over a SharedArrayBuffer are copied: a File can't take them) */
function part(contents: FileContents): BlobPart {
	return contents instanceof Uint8Array && !(contents.buffer instanceof ArrayBuffer) ? new Uint8Array(contents) : (contents as BlobPart);
}

function shareable(contents: FileContents, fileName: string, type: string): File | null {
	if (!navigator.canShare) return null;
	// some iOS versions only share JSON as text/plain; a binary file goes as plain bytes then
	for (const t of [type, typeof contents === 'string' ? 'text/plain' : 'application/octet-stream']) {
		const file = new File([part(contents)], fileName, { type: t });
		if (navigator.canShare({ files: [file] })) return file;
	}
	return null;
}

/**
 * Gives the file to the user: on touch devices via the share sheet ("Save to Files" on iOS),
 * elsewhere as a download. Returns false if the user canceled the share sheet.
 * Must be called directly from a click handler (browsers require a user action for both).
 * `contents`: text (saved as UTF-8), or bytes or a Blob, saved unchanged.
 * `type`: the file's media type, e.g. 'audio/midi'. Default: 'application/json' for text, a Blob's own
 * type, else 'application/octet-stream'.
 */
export async function saveFile(contents: FileContents, fileName: string, type = typeof contents === 'string' ? 'application/json' : (contents instanceof Blob && contents.type) || 'application/octet-stream'): Promise<boolean> {
	// on desktops the share sheet is unusual for saving files, so prefer the download there
	const file = window.matchMedia('(pointer: coarse)').matches ? shareable(contents, fileName, type) : null;
	if (file) {
		try {
			await navigator.share({ files: [file] });
			return true;
		} catch (e) {
			if ((e as Error).name === 'AbortError') return false;
			throw e;
		}
	}
	const url = URL.createObjectURL(new File([part(contents)], fileName, { type }));
	const link = document.createElement('a');
	link.href = url;
	link.download = fileName;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
	return true;
}

/** Asks the browser not to evict the data under storage pressure (iOS evicts unused site data). */
export async function requestPersistentStorage(): Promise<void> {
	await navigator.storage?.persist?.().catch(() => undefined);
}
