// Builds the app's Keel module (keel/module) into the app's build as `keel-module.js`: the entry and
// everything it imports in one file, with no imports left, so Keel's desktop app can load it on its
// own. The crate's desktop setup writes it into the app's data folder at every start.
//
// Plain JS (Node won't strip TypeScript inside node_modules).
import path from 'node:path';
import { build } from 'vite';

export const KEEL_MODULE_FILE = 'keel-module.js';

/** @param {string} entry the module's entry, relative to the Vite root (e.g. 'src/keel-module.ts') */
export function keelModule(entry) {
	/** @type {string} */
	let root = process.cwd();
	let skip = false;
	return {
		name: 'keel-module',
		apply: 'build',
		configResolved(config) {
			root = config.root;
			// (the nested build below, and server-side builds, don't make one of their own)
			skip = Boolean(config.build.ssr) || config.build.lib !== false;
		},
		async generateBundle() {
			if (skip) return;
			const result = await build({
				configFile: false,
				root,
				logLevel: 'warn',
				publicDir: false,
				build: {
					write: false,
					emptyOutDir: false,
					minify: false,
					lib: { entry: path.resolve(root, entry), formats: ['es'], fileName: () => KEEL_MODULE_FILE },
					rolldownOptions: { output: { codeSplitting: false } },
				},
			});
			const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => ('output' in r ? r.output : []));
			const chunks = outputs.filter((o) => o.type === 'chunk');
			if (chunks.length !== 1) throw new Error(`keel/module: ${entry} must build into one file (got ${chunks.length})`);
			const chunk = chunks[0];
			if (chunk.imports.length || chunk.dynamicImports.length) throw new Error(`keel/module: ${entry} still imports something after bundling`);
			// (code that only works in the app: Svelte's runes stay unknown names here, Tauri's API would call Keel's)
			const appOnly = chunk.moduleIds.filter((id) => /\.svelte(\.[jt]s)?$|[\\/]@tauri-apps[\\/]/.test(id.split('?')[0]));
			if (appOnly.length) throw new Error(`keel/module: ${entry} imports code that only runs in the app: ${appOnly.join(', ')} (keep the module to plain TypeScript, e.g. the app's core)`);
			const code = chunk.code;
			this.emitFile({ type: 'asset', fileName: KEEL_MODULE_FILE, source: code });
		},
	};
}
