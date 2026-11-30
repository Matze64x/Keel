import type { Plugin } from 'vite';

/** The app's version: the day and commit it was built from (see vite.js) */
export function appVersionString(envPrefix: string): string;
/** Defines `__APP_VERSION__` and writes `version.json` into the build (see vite.js) */
export function appVersion(envPrefix: string): Plugin;
