// Keel's desktop app (Tauri: app/src-tauri). `npm run app:dev` serves it for `tauri dev`;
// `npm run app:build` builds it into app/dist.
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
	root: fileURLToPath(new URL('.', import.meta.url)),
	base: './',
	server: { port: 5190, strictPort: true },
	build: { outDir: 'dist', emptyOutDir: true },
	optimizeDeps: { include: ['@tauri-apps/api/core', '@tauri-apps/api/event', '@tauri-apps/api/window'] },
	plugins: [svelte()],
});
