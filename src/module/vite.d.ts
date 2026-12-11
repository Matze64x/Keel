import type { Plugin } from 'vite';

/** The file name of the built module, in the app's build and its data folder */
export const KEEL_MODULE_FILE: 'keel-module.js';
/** Builds the app's Keel module (`entry`, relative to the Vite root) into `keel-module.js` (see vite.js) */
export function keelModule(entry: string): Plugin;
