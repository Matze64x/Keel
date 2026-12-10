// Keel's desktop app (Tauri: src-tauri). `npm run dev` serves it for `tauri dev`; `npm run build`
// builds it into dist.
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { appVersion } from 'keel/updates/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
	base: './',
	// (no web app, no service worker: keel/updates' web side never runs, see src/no-pwa.ts)
	resolve: { alias: { 'virtual:pwa-register': fileURLToPath(new URL('src/no-pwa.ts', import.meta.url)) } },
	server: { port: 5190, strictPort: true },
	// (__APP_VERSION__ from git, as the apps': the release's name)
	plugins: [svelte(), appVersion('KEEL')],
});
