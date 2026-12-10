/**
 * Keel's desktop app has no web app, so no service worker: keel/updates' web side (which imports
 * vite-plugin-pwa's `virtual:pwa-register`) never runs here; this stands in for that module.
 */
export function registerSW(): never {
	throw new Error('Keel has no web app.');
}
