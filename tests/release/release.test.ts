import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { isHigher, isReleaseName, isReleaseVersion, manifest, prepareConfig, releaseVersion, tauriMismatches } from '../../src/release/release.mjs';

const SCRIPT = resolve('src/release/release.mjs');

/** Compares as Tauri's updater does (semver; no pre-release parts here) */
const newer = (a: string, b: string) => {
	const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
	return false;
};

describe('releaseVersion', () => {
	test('the day (UTC) and the run number', () => {
		expect(releaseVersion({ date: new Date('2026-11-30T23:30:00Z'), run: '7' })).toBe('2026.1130.7');
		// (no leading zero: semver forbids it)
		expect(releaseVersion({ date: new Date('2027-01-05T08:00:00Z'), run: 12 })).toBe('2027.105.12');
		expect(releaseVersion({ date: new Date('2026-12-01T00:00:00Z'), run: '8' })).toBe('2026.1201.8');
	});

	test('rises with every release: later days, and the run number on the same day', () => {
		const days = ['2026-11-30', '2026-12-01', '2026-12-31', '2027-01-01', '2027-01-09', '2027-01-10', '2027-10-01'];
		const versions = days.map((day, run) => releaseVersion({ date: new Date(`${day}T12:00:00Z`), run: run + 7 }));
		for (let i = 1; i < versions.length; i++) expect(newer(versions[i]!, versions[i - 1]!), `${versions[i]} > ${versions[i - 1]}`).toBe(true);
		const day = new Date('2026-11-30T12:00:00Z');
		expect(newer(releaseVersion({ date: day, run: 10 }), releaseVersion({ date: day, run: 9 }))).toBe(true);
		// above what the apps had before (tauri.conf.json's 0.1.0)
		expect(newer(versions[0]!, '0.1.0')).toBe(true);
	});

	test('a tag v<year>.<month><day>.<n> gives it', () => {
		expect(releaseVersion({ tag: 'v2026.1130.9', date: new Date(), run: 1 })).toBe('2026.1130.9');
		expect(() => releaseVersion({ tag: 'v1.2', date: new Date(), run: 1 })).toThrow(/isn't v<year>/);
		// (another shape: the installed apps would stop updating themselves)
		expect(() => releaseVersion({ tag: 'v1.2.3', date: new Date(), run: 1 })).toThrow(/isn't v<year>/);
		expect(() => releaseVersion({ tag: 'v1.02.3', date: new Date(), run: 1 })).toThrow();
		expect(() => releaseVersion({ date: new Date(), run: '' })).toThrow(/no run number/);
	});
});

test('release versions: the shape keel::updater accepts (the same cases as its is_release_version test)', () => {
	for (const version of ['2026.1130.7', '2027.105.12', '2026.1201.0', '2030.1231.123456']) expect(isReleaseVersion(version), version).toBe(true);
	for (const version of ['0.1.0', '1.2.3', '2026.1130', '2026.1130.7.1', '2026.1300.1', '2026.1132.1', '2026.100.1', '2026.01130.7', '2026.1130.07', '2026.1130.x', '1999.1130.1', '', '2026.1130.7-beta'])
		expect(isReleaseVersion(version), version).toBe(false);
	// every day of a year is one
	for (let day = new Date('2026-01-01T12:00:00Z'); day.getUTCFullYear() === 2026; day = new Date(day.getTime() + 86_400_000))
		expect(isReleaseVersion(releaseVersion({ date: day, run: 1 }))).toBe(true);
});

test('isHigher compares as semver', () => {
	expect(isHigher('2026.1201.8', '2026.1130.7')).toBe(true);
	expect(isHigher('2026.1130.8', '2026.1130.7')).toBe(true);
	expect(isHigher('2027.105.1', '2026.1231.99')).toBe(true);
	expect(isHigher('2026.1130.7', '2026.1130.7')).toBe(false);
	expect(isHigher('2026.1130.10', '2026.1201.1')).toBe(false);
	expect(() => isHigher('2026.1130', '2026.1130.7')).toThrow();
});

test('prepareConfig sets the version (nothing else)', () => {
	const config = JSON.stringify({ productName: 'Demo', version: '0.1.0', bundle: { active: true, targets: ['deb'] } }, null, 2);
	expect(JSON.parse(prepareConfig(config, '2026.1130.7'))).toEqual({ productName: 'Demo', version: '2026.1130.7', bundle: { active: true, targets: ['deb'] } });
	expect(() => prepareConfig(config, '2026.01.7')).toThrow();
	expect(() => prepareConfig(config, '1.2.3')).toThrow();
});

test('manifest: Tauri’s static format, with Keel’s Linux entry and the release page', () => {
	const release = manifest({
		version: '2026.1130.7',
		name: '2026-11-30 abc1234',
		repo: 'Matze64x/Demo',
		notes: 'Desktop release 2026.1130.7, built from abc1234.',
		date: new Date('2026-11-30T12:34:56.789Z'),
		installer: { name: 'Demo_2026.1130.7_amd64-install.sh', signature: 'c2lnLWxpbnV4\n' },
		setup: { name: 'Demo_2026.1130.7_x64-setup.exe', signature: 'c2lnLXdpbmRvd3M=' },
	});
	expect(release).toEqual({
		version: '2026.1130.7',
		display_version: '2026-11-30 abc1234',
		notes: 'Desktop release 2026.1130.7, built from abc1234.',
		pub_date: '2026-11-30T12:34:56Z',
		page: 'https://github.com/Matze64x/Demo/releases/tag/v2026.1130.7',
		platforms: {
			'linux-x86_64-installer': { url: 'https://github.com/Matze64x/Demo/releases/download/v2026.1130.7/Demo_2026.1130.7_amd64-install.sh', signature: 'c2lnLWxpbnV4' },
			'windows-x86_64-nsis': { url: 'https://github.com/Matze64x/Demo/releases/download/v2026.1130.7/Demo_2026.1130.7_x64-setup.exe', signature: 'c2lnLXdpbmRvd3M=' },
		},
	});
	// the app's Keel module, when the release has one
	expect(manifest({ ...releaseArgs(), module: { name: 'keel-module.js', signature: 'c2lnLW1vZHVsZQ==\n' } }).keel_module).toEqual({ url: 'https://github.com/o/r/releases/download/v1.0.0/keel-module.js', signature: 'c2lnLW1vZHVsZQ==' });
	expect(manifest(releaseArgs()).keel_module).toBeUndefined();
	expect(() => manifest({ ...releaseArgs(), installer: { name: 'a.sh', signature: ' \n' } })).toThrow(/a.sh has no signature/);
	expect(() => manifest({ ...releaseArgs(), repo: 'Demo' })).toThrow(/<owner>\/<repository>/);
	expect(() => manifest({ ...releaseArgs(), name: '2026.1130.7' })).toThrow(/isn't <year>-<month>-<day> <commit>/);
});

test('isReleaseName: the web app’s version shape', () => {
	for (const name of ['2026-11-30 abc1234', '2027-01-05 0123456789abcdef0123456789abcdef01234567']) expect(isReleaseName(name), name).toBe(true);
	for (const name of ['', '2026.1130.7', '2026-11-30', '2026-11-30 abc', '2026-11-30 ABC1234', '2026-11-30  abc1234', '2026-11-30 abc1234 next', 'unknown', '2026-11-30 abc1234\n'])
		expect(isReleaseName(name), name).toBe(false);
});

const releaseArgs = () => ({
	version: '1.0.0',
	name: '2026-11-30 abc1234',
	repo: 'o/r',
	notes: '',
	date: new Date(),
	installer: { name: 'a.sh', signature: 'x' },
	setup: { name: 'b.exe', signature: 'y' },
});

test('the program, as the workflow runs it', () => {
	const dir = mkdtempSync(join(tmpdir(), 'keel-release-'));
	const run = (args: string[], env: Record<string, string> = {}) => execFileSync('node', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });

	expect(run(['version'], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2026.1130.9' }).trim()).toBe('2026.1130.9');
	expect(run(['version'], { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'master', GITHUB_RUN_NUMBER: '41' }).trim()).toMatch(/^20\d\d\.[1-9]\d{2,3}\.41$/);

	mkdirSync(join(dir, 'src-tauri'));
	writeFileSync(join(dir, 'src-tauri/tauri.conf.json'), '{ "version": "0.1.0", "bundle": { "active": true } }');
	run(['prepare', '2026.1130.7']);
	expect(JSON.parse(readFileSync(join(dir, 'src-tauri/tauri.conf.json'), 'utf8'))).toEqual({ version: '2026.1130.7', bundle: { active: true } });

	run(['newer', '2026.1130.7', 'v2026.1129.6']);
	// the first release (no latest one)
	run(['newer', '2026.1130.7']);
	expect(() => execFileSync('node', [SCRIPT, 'newer', '2026.1130.7', 'v2026.1130.7'], { stdio: 'pipe' })).toThrow(/isn't higher than the latest release 2026.1130.7/);

	writeFileSync(join(dir, 'Demo-install.sh'), '');
	writeFileSync(join(dir, 'Demo-install.sh.sig'), 'c2lnLWxpbnV4');
	writeFileSync(join(dir, 'Demo-setup.exe.sig'), 'c2lnLXdpbmRvd3M=');
	expect(run(['name'], { KEEL_RELEASE_VERSION: '2026-11-30 abc1234' }).trim()).toBe('2026-11-30 abc1234');
	expect(() => execFileSync('node', [SCRIPT, 'name'], { cwd: dir, stdio: 'pipe', env: { ...process.env, KEEL_RELEASE_VERSION: 'unknown' } })).toThrow(/isn't <year>-<month>-<day> <commit>/);
	// (from git, in Keel's own checkout: as the web app's version)
	expect(execFileSync('node', [SCRIPT, 'name'], { encoding: 'utf8' }).trim()).toMatch(/^\d{4}-\d{2}-\d{2} [0-9a-f]{7,}$/);
	const latest = JSON.parse(run(['manifest', '2026.1130.7', '2026-11-30 abc1234', 'Matze64x/Demo', join(dir, 'Demo-install.sh'), 'Demo-setup.exe'], { GITHUB_SHA: 'abc1234def' }));
	expect(latest.display_version).toBe('2026-11-30 abc1234');
	expect(latest.notes).toBe('Desktop release 2026.1130.7, built from abc1234.');
	expect(latest.platforms['linux-x86_64-installer']).toEqual({ url: 'https://github.com/Matze64x/Demo/releases/download/v2026.1130.7/Demo-install.sh', signature: 'c2lnLWxpbnV4' });

	expect(() => execFileSync('node', [SCRIPT, 'nothing'], { stdio: 'pipe' })).toThrow();
});

describe('tauriMismatches', () => {
	const cargoLock = (tauri: string, dialog: string) =>
		`version = 4\n\n[[package]]\nname = "serde"\nversion = "1.0.228"\n\n[[package]]\nname = "tauri"\nversion = "${tauri}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "tauri-plugin-dialog"\nversion = "${dialog}"\n\n[[package]]\nname = "tauri-plugin-log"\nversion = "2.8.0"\n`;
	const packageLock = (api: string, dialog: string) =>
		JSON.stringify({
			lockfileVersion: 3,
			packages: {
				'': { name: 'app' },
				'node_modules/@tauri-apps/api': { version: api },
				'node_modules/@tauri-apps/plugin-dialog': { version: dialog },
				// (the CLI has no crate of its own name to compare with)
				'node_modules/@tauri-apps/cli': { version: '2.14.0' },
				'node_modules/@tauri-apps/cli-linux-x64-gnu': { version: '2.14.0' },
			},
		});

	test('the same major.minor passes, whatever the patch; a crate without an npm package is fine', () => {
		expect(tauriMismatches(packageLock('2.12.5', '2.8.0'), cargoLock('2.12.7', '2.8.4'))).toEqual([]);
	});

	test("a new minor on the npm side (a fresh npm install through ^), as Cartula's first release", () => {
		expect(tauriMismatches(packageLock('2.13.0', '2.9.0'), cargoLock('2.12.7', '2.8.4'))).toEqual(['@tauri-apps/api 2.13.0 : tauri 2.12.7', '@tauri-apps/plugin-dialog 2.9.0 : tauri-plugin-dialog 2.8.4']);
		expect(tauriMismatches(packageLock('2.12.5', '2.8.4'), cargoLock('3.0.0', '2.8.4'))).toEqual(['@tauri-apps/api 2.12.5 : tauri 3.0.0']);
	});

	test('the command fails with the mismatches, and passes for matching lock files', () => {
		const dir = mkdtempSync(join(tmpdir(), 'keel-release-'));
		mkdirSync(join(dir, 'src-tauri'));
		writeFileSync(join(dir, 'src-tauri/Cargo.lock'), cargoLock('2.12.7', '2.8.4'));
		writeFileSync(join(dir, 'package-lock.json'), packageLock('2.12.5', '2.8.4'));
		execFileSync('node', [SCRIPT, 'tauri-versions'], { cwd: dir, stdio: 'pipe' });
		writeFileSync(join(dir, 'package-lock.json'), packageLock('2.13.0', '2.8.4'));
		expect(() => execFileSync('node', [SCRIPT, 'tauri-versions'], { cwd: dir, stdio: 'pipe' })).toThrow(/@tauri-apps\/api 2\.13\.0 : tauri 2\.12\.7/);
	});
});
