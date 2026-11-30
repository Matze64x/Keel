/**
 * Files in the desktop app (Tauri): choosing, reading and writing them, and the window closing.
 * Only call these when `isDesktop` is true; the Tauri modules are loaded on demand, so the browser
 * build doesn't need them.
 *
 * The app's Rust side provides the commands `read_file`, `write_file` (atomic), `file_exists` and
 * `data_location` (the apps' `src-tauri/src/files.rs`), and the dialog plugin.
 */
import { errorMessage } from '../ui/errors';

/** The desktop app (Tauri) */
export const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	try {
		return await invoke<T>(command, args);
	} catch (e) {
		throw new Error(errorMessage(e));
	}
}

export interface DesktopFilesOptions {
	/** The file type in the dialogs' filter, and in the workspace's dialog titles, e.g. 'Discipline file' */
	readonly fileTypeName: string;
	/** The extension the app's files have (without the dot); default 'json' */
	readonly extension?: string;
	/** The name a new backup file is suggested under (in the Documents folder), e.g. 'discipline-backup.json' */
	readonly backupFileName: string;
}

/** The app's own files in the desktop app's dialogs: choosing one to read, where to save one, and where to suggest the backup. */
export class DesktopFiles {
	readonly fileTypeName: string;
	readonly extension: string;
	readonly backupFileName: string;
	readonly #filters: { name: string; extensions: string[] }[];

	constructor({ fileTypeName, extension = 'json', backupFileName }: DesktopFilesOptions) {
		this.fileTypeName = fileTypeName;
		this.extension = extension;
		this.backupFileName = backupFileName;
		this.#filters = [{ name: fileTypeName, extensions: [extension] }];
	}

	/** Lets the user pick an existing file of the app. Returns its path, or null if cancelled. */
	async chooseExistingFile(title: string): Promise<string | null> {
		const { open } = await import('@tauri-apps/plugin-dialog');
		return open({ title, filters: this.#filters, multiple: false, directory: false });
	}

	/** Lets the user choose where to save a file of the app (the dialog asks before replacing one). Returns its path, or null. */
	async chooseFileToSave(title: string, defaultPath: string): Promise<string | null> {
		const { ask, save } = await import('@tauri-apps/plugin-dialog');
		const chosen = await save({ title, filters: this.#filters, defaultPath });
		const suffix = `.${this.extension}`;
		if (!chosen || chosen.toLowerCase().endsWith(suffix.toLowerCase())) return chosen;
		// the extension is added after the dialog's own "replace?" question, so ask again for that name
		const path = `${chosen}${suffix}`;
		if (await fileExists(path)) {
			if (!(await ask(`${fileNameOf(path)} already exists. Replace it?`, { title, kind: 'warning' }))) return null;
		}
		return path;
	}

	/** Where a new backup file is suggested: in the Documents folder (a bare name would mean the folder the app was started from) */
	async suggestedBackupPath(): Promise<string> {
		const name = this.backupFileName;
		try {
			const { documentDir, join } = await import('@tauri-apps/api/path');
			return await join(await documentDir(), name);
		} catch {
			return name;
		}
	}
}

export function readFile(path: string): Promise<string> {
	return invoke<string>('read_file', { path });
}

/** Writes atomically: the file has either its old content or all of the new one, never a part. */
export async function writeFile(path: string, contents: string): Promise<void> {
	await invoke('write_file', { path, contents });
}

export function fileExists(path: string): Promise<boolean> {
	return invoke<boolean>('file_exists', { path });
}

/** Where the desktop app keeps its own data (working copy, settings), and whether that's the portable folder. */
export async function dataLocation(): Promise<{ path: string; portable: boolean } | null> {
	const location = await invoke<[string, boolean] | null>('data_location', {});
	return location && { path: location[0], portable: location[1] };
}

/** How long closing the window waits for `beforeClose` at most */
const CLOSE_WAIT_MS = 5000;

/** Runs `beforeClose` (e.g. writing the backup) when the window is about to close, then closes it. */
export async function onWindowClose(beforeClose: () => Promise<void>): Promise<() => void> {
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	// the window closes once the handler is done (it's awaited)
	return getCurrentWindow().onCloseRequested(async () => {
		// closing must not hang on a slow disk, and a failure was shown already
		await Promise.race([beforeClose().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, CLOSE_WAIT_MS))]);
	});
}

export function fileNameOf(path: string): string {
	return path.split(/[\\/]/).pop() ?? path;
}
