import type { Plugin } from 'vite';
import type { ManifestOptions, VitePWAOptions } from 'vite-plugin-pwa';

/** The app's version: the day and commit it was built from (see vite.js) */
export function appVersionString(envPrefix: string): string;
/** Defines `__APP_VERSION__` and writes `version.json` into the build (see vite.js) */
export function appVersion(envPrefix: string): Plugin;
/** The vite-plugin-pwa options `keel/updates` needs, given the app's manifest (see vite.js) */
export function pwaOptions(options: { manifest: Partial<ManifestOptions>; srcDir?: string; filename?: string; globPatterns?: string[] }): Partial<VitePWAOptions>;
