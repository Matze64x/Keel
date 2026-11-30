import type { PlaywrightTestConfig, TestInfo } from '@playwright/test';

/** The ports of an app's test servers, from its own range (see playwright.js) */
export function e2ePorts(port: number): { dev: number; published: number; update: { firefox: number; iphone: number } };
/**
 * The whole Playwright config of an app (see playwright.js). Extend it with Playwright's
 * `defineConfig(e2eConfig({ … }), { webServer: …, projects: […], use: … })`: that adds web servers,
 * merges `use` and projects by name. Don't replace `metadata.keel` (read by `e2eUrls`).
 */
export function e2eConfig(options: { name: string; envPrefix: string; port: number; viteConfig?: string; root?: string }): PlaywrightTestConfig;
/** Where a test finds the app's servers: the published build, this project's update server (see playwright.js) */
export function e2eUrls(testInfo: TestInfo): { published: string; updateServer: string; base: string };
