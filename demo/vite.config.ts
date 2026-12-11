// The demo app: the smallest app that uses Keel's modules the way the apps do (imported as
// `keel/…`), for Keel's own e2e tests. `npm run demo` runs it; the tests build it (playwright.config.ts).
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { keelModule } from 'keel/module/vite';
import { appVersion, pwaOptions } from 'keel/updates/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
	root: fileURLToPath(new URL('.', import.meta.url)),
	base: process.env['KEEL_DEMO_BASE'] ?? '/',
	// Keel's dependencies, pre-bundled at the start: found only when a page first loads them, the dev
	// server would optimize them then and reload the page (in the middle of a test)
	optimizeDeps: { include: ['@tauri-apps/api/core', '@tauri-apps/api/event', '@tauri-apps/api/path', '@tauri-apps/api/window', '@tauri-apps/plugin-dialog', 'jsqr'] },
	plugins: [
		svelte(),
		appVersion('KEEL_DEMO'),
		keelModule('src/keel-module.ts'),
		VitePWA(
			pwaOptions({
				srcDir: 'src',
				manifest: { id: '.', name: 'Keel demo', short_name: 'Keel demo', start_url: '.', scope: '.', display: 'standalone', icons: [] },
			}),
		),
	],
});
