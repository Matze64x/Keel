/** Handing a file to the user to save in the browser; picking files is done with a file input in the app. */

function shareable(text: string, fileName: string, type: string): File | null {
	if (!navigator.canShare) return null;
	// some iOS versions only share JSON as text/plain
	for (const t of [type, 'text/plain']) {
		const file = new File([text], fileName, { type: t });
		if (navigator.canShare({ files: [file] })) return file;
	}
	return null;
}

/**
 * Gives the file to the user: on touch devices via the share sheet ("Save to Files" on iOS),
 * elsewhere as a download. Returns false if the user cancelled the share sheet.
 * Must be called directly from a click handler (browsers require a user action for both).
 * `type`: the file's media type, default 'application/json'.
 */
export async function saveFile(text: string, fileName: string, type = 'application/json'): Promise<boolean> {
	// on desktops the share sheet is unusual for saving files, so prefer the download there
	const file = window.matchMedia('(pointer: coarse)').matches ? shareable(text, fileName, type) : null;
	if (file) {
		try {
			await navigator.share({ files: [file] });
			return true;
		} catch (e) {
			if ((e as Error).name === 'AbortError') return false;
			throw e;
		}
	}
	const url = URL.createObjectURL(new File([text], fileName, { type }));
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
