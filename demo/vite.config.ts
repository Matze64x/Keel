// The demo app: the smallest app that uses Keel's modules the way the apps do (imported as
// `keel/…`), for Keel's own e2e tests. `npm run demo` runs it; the tests build it (playwright.config.ts).
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { appVersion } from 'keel/updates/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
	root: fileURLToPath(new URL('.', import.meta.url)),
	base: process.env['KEEL_DEMO_BASE'] ?? '/',
	plugins: [
		svelte(),
		appVersion('KEEL_DEMO'),
		VitePWA({
			strategies: 'injectManifest',
			srcDir: 'src',
			filename: 'sw.ts',
			registerType: 'prompt',
			injectRegister: false,
			manifest: { id: '.', name: 'Keel demo', short_name: 'Keel demo', start_url: '.', scope: '.', display: 'standalone', icons: [] },
			injectManifest: { globPatterns: ['**/*.{js,css,html}'] },
		}),
	],
});
