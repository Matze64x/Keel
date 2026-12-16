import type { Locator, Page, PlaywrightTestConfig, TestInfo } from '@playwright/test';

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
/** Makes the first profile through keel/settings' `NoProfile` (a new install has none) and waits until the app's content shows */
export function makeProfile(page: Page, name?: string): Promise<void>;
/**
 * Picks a file through the app's file chooser (`open` makes the app open it), also where automated
 * Firefox ignores a second chooser in one page (see playwright.js). `input`: the app's file input if
 * it has several.
 */
export function chooseFile(page: Page, open: () => Promise<unknown>, files: Parameters<Locator['setInputFiles']>[0], options?: { input?: Locator | string }): Promise<void>;
