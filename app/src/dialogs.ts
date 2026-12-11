/** This PC's file dialogs (Keel chooses backup files for its apps here) */

/** Lets the user choose a backup file (suggested: the current one, or `<Documents>/<name>`); null if canceled */
export async function chooseBackupFile(appName: string, current: string | null, name: string): Promise<string | null> {
	const { save } = await import('@tauri-apps/plugin-dialog');
	const { documentDir, join } = await import('@tauri-apps/api/path');
	const defaultPath = current ?? (await join(await documentDir(), name));
	return save({ title: `Back up ${appName} to`, defaultPath, filters: [{ name: `${appName} backup`, extensions: ['json'] }] });
}

/** Lets the user choose a folder; null if canceled */
export async function chooseFolder(title: string): Promise<string | null> {
	const { open } = await import('@tauri-apps/plugin-dialog');
	const chosen = await open({ title, directory: true, multiple: false });
	return typeof chosen === 'string' ? chosen : null;
}

export async function joinPath(a: string, b: string): Promise<string> {
	const { join } = await import('@tauri-apps/api/path');
	return join(a, b);
}
