#!/usr/bin/env node
// keel-release: the steps of Keel's release workflow (.github/workflows/app-release.yml) that are
// more than a command, in plain JavaScript (run from the app's node_modules; tested by Keel):
//
//   keel-release version                     prints the release's version (see releaseVersion)
//   keel-release prepare <version>           sets src-tauri/tauri.conf.json's version
//   keel-release newer <version> [<previous>]
//                                            fails unless <version> is higher than <previous> (the
//                                            latest release's tag, v…; none: the first release)
//   keel-release name                        prints the release's name: the commit's day and hash, as
//                                            the web app's APP_VERSION (e.g. "2026-12-01 9cbcd68")
//   keel-release manifest <version> <name> <repo> <installer.sh> <setup.exe> [<keel-module.js>]
//                                            prints latest.json for the release (Tauri's updater's
//                                            static format; reads each file's .sig next to it)
//   keel-release tauri-versions              fails if an installed @tauri-apps/* package's major.minor
//                                            differs from its Rust crate's (package-lock.json against
//                                            src-tauri/Cargo.lock): `tauri build` refuses that
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appVersionString } from '../updates/vite.js';

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Whether `version` has the release workflow's shape, `<year>.<month><day>.<run>` (e.g. 2026.1130.7,
 * 2027.105.12). The desktop app updates itself only if its own version has it (keel::updater's
 * `is_release_version`): a locally built copy (tauri.conf.json's 0.1.0) never does.
 * @param {string} version
 */
export function isReleaseVersion(version) {
	const match = SEMVER.exec(version);
	if (!match) return false;
	const [year, day] = [Number(match[1]), Number(match[2])];
	return year >= 2000 && year <= 9999 && Math.floor(day / 100) >= 1 && Math.floor(day / 100) <= 12 && day % 100 >= 1 && day % 100 <= 31;
}

/**
 * Whether semver `version` is higher than `previous` (Tauri's updater offers only a higher one)
 * @param {string} version
 * @param {string} previous
 */
export function isHigher(version, previous) {
	const parse = (/** @type {string} */ v) => {
		if (!SEMVER.test(v)) throw new Error(`keel-release: ${v} isn't <major>.<minor>.<patch>`);
		return v.split('.').map(BigInt);
	};
	const [a, b] = [parse(version), parse(previous)];
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return /** @type {bigint} */ (a[i]) > /** @type {bigint} */ (b[i]);
	return false;
}

/**
 * The desktop release's version, which Tauri's updater compares (semver): from a tag `v<version>`
 * if the workflow runs for one (in the same shape, see isReleaseVersion), else `<year>.<month><day>.<run>` from the day (UTC) and the
 * workflow's run number, e.g. 2026.1130.7 (2026.105.12 on January 5th): it rises with every
 * release, and tells the day as the web app's version does ("2026-11-30 abc1234"). Built from that
 * commit, the desktop app shows both.
 * @param {{ tag?: string | undefined, date: Date, run: string | number }} source
 * @returns {string}
 */
export function releaseVersion({ tag, date, run }) {
	if (tag) {
		const version = tag.replace(/^v/, '');
		// (another shape: the installed apps wouldn't update themselves any more)
		if (!isReleaseVersion(version)) throw new Error(`keel-release: the tag ${tag} isn't v<year>.<month><day>.<n> (e.g. v2026.1130.7)`);
		return version;
	}
	if (!/^\d+$/.test(String(run))) throw new Error(`keel-release: no run number (${run})`);
	return `${date.getUTCFullYear()}.${(date.getUTCMonth() + 1) * 100 + date.getUTCDate()}.${Number(run)}`;
}

/**
 * Whether `name` is a release's name as the web app's version has it: the commit's day and short
 * hash, e.g. "2026-12-01 9cbcd68" (keel::updater's `is_release_name`)
 * @param {string} name
 */
export function isReleaseName(name) {
	return /^\d{4}-\d{2}-\d{2} [0-9a-f]{7,40}$/.test(name);
}

/**
 * Sets the version in tauri.conf.json (the app's own stays e.g. 0.1.0 in git). The packages are
 * signed afterward by `tauri signer sign`, never by `tauri build` (the key stays out of the build).
 * @param {string} config  tauri.conf.json's text
 * @param {string} version
 * @returns {string}
 */
export function prepareConfig(config, version) {
	if (!isReleaseVersion(version)) throw new Error(`keel-release: ${version} isn't a release version (e.g. 2026.1130.7)`);
	const json = JSON.parse(config);
	json.version = version;
	return `${JSON.stringify(json, null, 2)}\n`;
}

/**
 * The release's latest.json: Tauri's updater reads `version`, `notes`, `pub_date` and, for this
 * copy's entry in `platforms`, `url` and `signature`; keel::updater also `display_version` (what the
 * app shows: the commit's day and hash, as the web app's version; not `name`, which Tauri's updater
 * reads as `version`) and `page` (the release's page, for copies
 * that are downloaded by hand). Entries: `linux-x86_64-installer` (Keel's own: the -install.sh),
 * `windows-x86_64-nsis` (the -setup.exe). `keel_module` (since 2026-12-14; Keel's own field, which
 * Tauri's updater ignores): the app's Keel module (keel-module.js, signed with the version like the
 * packages), which Keel's desktop app takes when it updates the closed app, so it syncs the app's
 * data with the new version's code at once.
 * @param {{ version: string, name: string, repo: string, notes: string, date: Date, installer: { name: string, signature: string }, setup: { name: string, signature: string }, module?: { name: string, signature: string } }} release
 */
export function manifest({ version, name, repo, notes, date, installer, setup, module }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`keel-release: ${repo} isn't <owner>/<repository>`);
	// (keel::updater takes it only in this shape)
	if (!isReleaseName(name)) throw new Error(`keel-release: the name "${name}" isn't <year>-<month>-<day> <commit>`);
	/** @param {string} name */
	const download = (name) => `https://github.com/${repo}/releases/download/v${version}/${encodeURIComponent(name)}`;
	/** @param {string} text @param {string} name */
	const signature = (text, name) => {
		const trimmed = text.trim();
		if (!trimmed) throw new Error(`keel-release: ${name} has no signature`);
		return trimmed;
	};
	return {
		version,
		display_version: name,
		notes,
		pub_date: date.toISOString().replace(/\.\d{3}Z$/, 'Z'),
		page: `https://github.com/${repo}/releases/tag/v${version}`,
		platforms: {
			'linux-x86_64-installer': { url: download(installer.name), signature: signature(installer.signature, installer.name) },
			'windows-x86_64-nsis': { url: download(setup.name), signature: signature(setup.signature, setup.name) },
		},
		...(module ? { keel_module: { url: download(module.name), signature: signature(module.signature, module.name) } } : {}),
	};
}

/**
 * The @tauri-apps/* npm packages whose major.minor differs from their Rust crate's, as `tauri build`
 * checks them ("Found version mismatched Tauri packages"): `@tauri-apps/api` against `tauri`,
 * `@tauri-apps/plugin-<x>` against `tauri-plugin-<x>`. A fresh `npm install` takes a new minor
 * through `^` while Cargo.lock stays, and only the release's build would notice.
 * @param {string} packageLock package-lock.json's text
 * @param {string} cargoLock Cargo.lock's text
 * @returns {string[]} one line per mismatch, e.g. "@tauri-apps/api 2.13.0 : tauri 2.12.7"
 */
export function tauriMismatches(packageLock, cargoLock) {
	/** @type {Map<string, string[]>} */
	const crates = new Map();
	for (const [, name, version] of cargoLock.matchAll(/^\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/gm)) {
		crates.set(/** @type {string} */ (name), [...(crates.get(/** @type {string} */ (name)) ?? []), /** @type {string} */ (version)]);
	}
	/** @param {string} version */
	const minor = (version) => version.split('.').slice(0, 2).join('.');
	const mismatches = [];
	const packages = JSON.parse(packageLock).packages ?? {};
	for (const [path, entry] of Object.entries(packages)) {
		const npm = /^node_modules\/(@tauri-apps\/(api|plugin-[a-z0-9-]+))$/.exec(path);
		if (!npm) continue;
		const crate = npm[2] === 'api' ? 'tauri' : `tauri-${npm[2]}`;
		const version = /** @type {{ version: string }} */ (entry).version;
		for (const crateVersion of crates.get(crate) ?? []) {
			if (minor(crateVersion) !== minor(version)) mismatches.push(`${npm[1]} ${version} : ${crate} ${crateVersion}`);
		}
	}
	return mismatches;
}

/** @param {string[]} argv */
function main([command, ...args]) {
	const env = process.env;
	if (command === 'version') {
		const tag = env['GITHUB_REF_TYPE'] === 'tag' ? env['GITHUB_REF_NAME'] : undefined;
		console.log(releaseVersion({ tag, date: new Date(), run: env['GITHUB_RUN_NUMBER'] ?? '' }));
	} else if (command === 'prepare' && args[0]) {
		const path = 'src-tauri/tauri.conf.json';
		writeFileSync(path, prepareConfig(readFileSync(path, 'utf8'), args[0]));
	} else if (command === 'newer' && args[0]) {
		const previous = args[1]?.replace(/^v/, '');
		if (previous && !isHigher(args[0], previous)) throw new Error(`keel-release: ${args[0]} isn't higher than the latest release ${previous}: the installed apps would ignore it`);
	} else if (command === 'name') {
		// (as the app's own build gets it: `appVersion` in keel/updates/vite; KEEL_RELEASE_VERSION
		// replaces it, for the tests)
		const name = appVersionString('KEEL_RELEASE');
		// (fails at once, not after the builds: e.g. no git)
		if (!isReleaseName(name)) throw new Error(`keel-release: the commit's name "${name}" isn't <year>-<month>-<day> <commit>`);
		console.log(name);
	} else if (command === 'manifest' && (args.length === 5 || args.length === 6)) {
		const [version, name, repo, installer, setup, module] = /** @type {[string, string, string, string, string, string | undefined]} */ (args);
		/** @param {string} path */
		const file = (path) => ({ name: basename(path), signature: readFileSync(`${path}.sig`, 'utf8') });
		const notes = `Desktop release ${version}, built from ${env['GITHUB_SHA']?.slice(0, 7) ?? 'unknown'}.`;
		console.log(JSON.stringify(manifest({ version, name, repo, notes, date: new Date(), installer: file(installer), setup: file(setup), ...(module ? { module: file(module) } : {}) }), null, 2));
	} else if (command === 'tauri-versions') {
		const mismatches = tauriMismatches(readFileSync('package-lock.json', 'utf8'), readFileSync('src-tauri/Cargo.lock', 'utf8'));
		if (mismatches.length) {
			throw new Error(
				`keel-release: npm packages and Rust crates of Tauri differ in major.minor, which \`tauri build\` refuses:\n  ${mismatches.join('\n  ')}\nPin the npm package with ~ to the crate's minor, or update the crate (cargo update -p <crate>).`,
			);
		}
	} else {
		console.error('usage: keel-release version | prepare <version> | newer <version> [<previous>] | name | tauri-versions | manifest <version> <name> <owner/repo> <installer.sh> <setup.exe> [<keel-module.js>]');
		process.exit(2);
	}
}

// (run as a program, also through node_modules/.bin's link; not when imported by the tests)
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
}
