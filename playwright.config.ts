import { defineConfig } from '@playwright/test';
import { e2eConfig } from 'keel/test/playwright';

// Keel's end-to-end tests, against the demo app (demo/), with the same setup the apps get. Keel's
// ports are 545x. Run with: npm run test:e2e (in Docker, as the apps do)
export default defineConfig(e2eConfig({ name: 'Demo', envPrefix: 'KEEL_DEMO', port: 5450, viteConfig: 'demo/vite.config.ts', root: 'demo' }));
