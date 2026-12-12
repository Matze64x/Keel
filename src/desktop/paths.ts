/** Checks of file paths given from outside the app (plain TypeScript, no Tauri) */

/**
 * Why a backup path given from outside (Keel's desktop app) isn't taken ('' if it is): it must be a
 * whole path (on Linux starting with a slash, on Windows with a drive letter or a network share),
 * without control characters.
 */
export function backupPathProblem(path: string): string {
	if (!path.trim()) return 'Choose a file.';
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(path)) return 'That path has characters a file name can’t have.';
	if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) return 'Give the whole path to the file.';
	return '';
}
