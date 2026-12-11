// The app's version for `keel/updates`: plain JavaScript (with vite.d.ts), since an app's
// vite.config loads it through Node, which doesn't strip TypeScript inside node_modules.
import { execSync } from 'node:child_process';

/**
 * The app's version: the day and commit it was built from, e.g. "2026-11-25 92e6f68".
 * `<envPrefix>_VERSION` gives it instead (a build in a container may have no usable git), and
 * `<envPrefix>_VERSION_SUFFIX` is appended (a second build for the update tests).
 * @param {string} envPrefix
 * @returns {string}
 */
export function appVersionString(envPrefix) {
	let version = process.env[`${envPrefix}_VERSION`];
	if (!version) {
		try {
			version = execSync('git log -1 --format="%cd %h" --date=format:%Y-%m-%d', { encoding: 'utf8' }).trim();
		} catch {
			version = 'unknown';
		}
	}
	return [version, process.env[`${envPrefix}_VERSION_SUFFIX`]].filter(Boolean).join(' ');
}

/**
 * Defines `__APP_VERSION__` (read by `keel/updates` as `APP_VERSION`), and writes `version.json`
 * into the build, which the installed app fetches to see whether a newer version is out. Also
 * keeps Keel out of the dev server's dependency pre-bundling: that hands `.svelte.ts` files to the
 * Svelte compiler as JavaScript, which fails on their TypeScript. Keel's own dependencies are
 * pre-bundled up front instead (else found late, reloading the page in the middle of a test).
 * @param {string} envPrefix  e.g. "DISCIPLINE": see `appVersionString`
 * @returns {import('vite').Plugin}
 */
export function appVersion(envPrefix) {
	const version = appVersionString(envPrefix);
	return {
		name: 'keel-app-version',
		config: () => ({ define: { __APP_VERSION__: JSON.stringify(version) }, optimizeDeps: { exclude: ['keel'], include: ['keel > jsqr'] } }),
		generateBundle() {
			this.emitFile({ type: 'asset', fileName: 'version.json', source: `${JSON.stringify({ version })}\n` });
		},
	};
}

/** What the service worker precaches by default: the whole app (never version.json, see `pwaOptions`) */
// (the third-party notices too: Settings shows them offline as well; precached by revision, so
// downloaded again only when they change)
const GLOB_PATTERNS = ['**/*.{js,css,html,svg,png}', 'third-party-notices.txt'];

/**
 * The vite-plugin-pwa options `keel/updates` needs, given the app's manifest: its own service
 * worker (`<srcDir>/<filename>`, calling `startServiceWorker`), registered by `Updates` (not by the
 * plugin), none in the desktop app (Tauri ships its files itself). `version.json` must never be
 * precached: the service worker would answer the check from its cache and no update would be seen.
 * @param {{ manifest: Partial<import('vite-plugin-pwa').ManifestOptions>, srcDir?: string, filename?: string, globPatterns?: string[] }} options
 * @returns {Partial<import('vite-plugin-pwa').VitePWAOptions>}
 */
export function pwaOptions({ manifest, srcDir = 'src/sw', filename = 'sw.ts', globPatterns = GLOB_PATTERNS }) {
	if (globPatterns.some((pattern) => pattern.includes('json'))) throw new Error('pwaOptions: version.json must not be precached (no "json" in globPatterns)');
	return {
		disable: Boolean(process.env['TAURI_ENV_PLATFORM']),
		strategies: 'injectManifest',
		srcDir,
		filename,
		registerType: 'prompt',
		injectRegister: false,
		manifest,
		// (the desktop app's Keel module isn't for phones: keel/module/vite)
		injectManifest: { globPatterns, globIgnores: ['**/keel-module.js'] },
	};
}
