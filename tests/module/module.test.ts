/**
 * keel/module: the app's merge logic built into one file with no imports (keel/module/vite), which
 * loads on its own and passes Keel's check; what isn't a module, or a newer one, is refused.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { checkKeelModule, type KeelModule } from 'keel/module';
import { keelModule } from 'keel/module/vite';
import demoModule from '../../demo/src/keel-module';

const demo = fileURLToPath(new URL('../../demo', import.meta.url));
const out = mkdtempSync(path.join(tmpdir(), 'keel-module-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe('keel/module', () => {
	it('builds into one file with no imports, which loads on its own and is the app’s module', async () => {
		writeFileSync(path.join(out, 'index.html'), '<!doctype html><script type="module" src="/main.js"></script>');
		writeFileSync(path.join(out, 'main.js'), 'console.log("app")');
		await build({ configFile: false, root: out, logLevel: 'silent', plugins: [keelModule(path.join(demo, 'src/keel-module.ts'))], build: { outDir: path.join(out, 'dist') } });
		const code = readFileSync(path.join(out, 'dist/keel-module.js'), 'utf8');
		expect(code).not.toMatch(/^\s*import\s/m);
		const file = path.join(out, 'loaded.mjs');
		writeFileSync(file, code);
		const loaded = checkKeelModule(((await import(file)) as { default: unknown }).default);
		expect(typeof loaded).toBe('object');
		const m = loaded as KeelModule;
		expect(m.sync.names).toEqual(demoModule.sync.names);
		// (the same merge as the app's)
		const text = '{\n\t"version": 1,\n\t"title": "T",\n\t"notes": []\n}\n';
		expect(m.workspace.hash(text)).toBe(demoModule.workspace.hash(text));
		const parsed = m.sync.format.parse(text);
		expect(parsed.ok).toBe(true);
	});

	it('refuses what isn’t a module, an incomplete one, or one for a newer Keel', () => {
		expect(checkKeelModule(undefined)).toMatch(/no module/);
		expect(checkKeelModule({ keelModule: 2 })).toMatch(/newer Keel/);
		expect(checkKeelModule({ ...demoModule, sync: { ...demoModule.sync, format: {} } })).toMatch(/sync options/);
		expect(checkKeelModule({ ...demoModule, files: {} })).toMatch(/file names/);
		expect(checkKeelModule(demoModule)).toBe(demoModule);
		expect(checkKeelModule({ ...demoModule, syncProtocol: 99 })).toMatch(/newer protocol: update Keel/);
		expect(checkKeelModule({ ...demoModule, syncProtocol: 0 })).toMatch(/older protocol: update the app/);
		// (a module from before the field: protocol 1)
		expect(checkKeelModule({ ...demoModule, syncProtocol: undefined })).not.toBeTypeOf('string');
	});
});

describe('keel/module/vite', () => {
	it('refuses a module that imports code only the app can run (Svelte runes, Tauri)', async () => {
		const root = mkdtempSync(path.join(tmpdir(), 'keel-module-bad-'));
		writeFileSync(path.join(root, 'index.html'), '<!doctype html><script type="module" src="/main.js"></script>');
		writeFileSync(path.join(root, 'main.js'), 'console.log("app")');
		writeFileSync(path.join(root, 'state.svelte.ts'), 'export const count = $state(0);');
		writeFileSync(path.join(root, 'bad.ts'), "import { count } from './state.svelte';\nexport default { keelModule: 1, count };");
		await expect(build({ configFile: false, root, logLevel: 'silent', plugins: [keelModule('bad.ts')], build: { outDir: path.join(root, 'dist') } })).rejects.toThrow(/only runs in the app/);
		rmSync(root, { recursive: true, force: true });
	});
});
