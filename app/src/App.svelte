<!--
	Keel's desktop app: every device with the user's apps and every app copy's settings in one grid
	(Grid.svelte). Connect (off at every start) connects to Keel on the user's other PCs and answers
	phones for every app that's closed here (phones.svelte.ts). A copy is changed only while it's
	connected: this PC's while its app is closed, another PC's while its Keel is connected and the
	app closed there, a phone's while it's connected to this Keel. The rest shows what Keel saw last.
-->
<script lang="ts">
	import { AppSection } from 'keel/settings';
	import { AppHeader, errorMessage, Modal, StatusSwitch, ThemeSetting } from 'keel/ui';
	import { invoke } from '@tauri-apps/api/core';
	import { listen } from '@tauri-apps/api/event';
	import { untrack } from 'svelte';
	import { cantRename, renameOne, type Context } from './actions';
	import { AppUpdates, CHECK_EVERY_MS } from './app-updates.svelte';
	import { knownApps, listApps, type InstalledApp, type KnownApp } from './apps';
	import Grid from './Grid.svelte';
	import { buildGrid } from './model';
	import { ipOf, KeelNet, type PeerSession } from './net.svelte';
	import OtherPcs from './OtherPcs.svelte';
	import Background from './Background.svelte';
	import { PhoneHub } from './phones.svelte';
	import { StandIns } from './stand-ins.svelte';
	import { Links } from './links.svelte';
	import { NetHub } from './nets.svelte';
	import ReachSection from './ReachSection.svelte';
	import { settings } from './settings.svelte';
	import { DeviceStore } from './store.svelte';
	import { restartWhen, updates } from './updates.svelte';

	/** How often the apps' state is read while connected (an app opened or closed here) */
	const POLL_MS = 3_000;
	/** A failed look at the apps' releases is repeated after this */
	const RETRY_RELEASES_MS = 2 * 60_000;
	/** An app's latest release is asked again, for a phone on another version, at most this often */
	const RECHECK_LATEST_MS = 10 * 60_000;
	/** No automatic app update in the first minute: Keel and the apps start at once at login */
	const NO_AUTO_UPDATE_AT_START_MS = 60_000;
	/** The same while Keel's window is hidden (in the background: apps that link to Keel say when
	 * they open and close anyway, `keel-link`) */
	const POLL_HIDDEN_MS = 30_000;
	/** A second look after an app's link opened or closed */
	const LINK_FOLLOW_UP_MS = 2_000;

	let known = $state<readonly KnownApp[]>([]);
	let apps = $state<readonly InstalledApp[] | null>(null);
	let loadError = $state<string | null>(null);
	let settingsOpen = $state(false);
	let pcsOpen = $state(false);
	let switchFailure = $state<string | null>(null);

	const store = new DeviceStore();
	// (the apps' data, synced in their place while they're closed)
	const standIns = new StandIns({ invoke });
	// (a sync there renamed an app's data set, or agreed on another: shown at once)
	standIns.ondataset = () => void load();
	const hub = new PhoneHub(undefined, standIns);
	hub.backupPathOf = (identifier) => apps?.find((a) => a.identifier === identifier)?.settings?.backupPath ?? null;
	// (the apps Keel syncs for: "Let Keel sync")
	const nets = new NetHub(standIns);
	nets.backupPathOf = hub.backupPathOf;
	nets.release = (identifier) => hub.stopOne(identifier);
	nets.phones = hub;
	// (a phone paired through the code Keel showed: the app's phones are read anew)
	nets.onpaired = () => void load();
	const sessions = (): PeerSession[] => hub.sessions.map((s) => ({ identifier: s.identifier, phoneId: s.phoneId, name: s.name, pairings: s.pairings, dataset: s.dataset, profiles: s.profiles, updates: s.updates, app: s.app ?? null }));
	const net = new KeelNet(
		() => apps ?? [],
		() => load(),
		undefined,
		{ devices: () => store.data, sessions, receiveDevices: (data) => void store.receive(data) },
	);
	store.onChange = () => net.sendDevices();
	hub.onChange = () => net.sendInventory();
	// (the apps running on this PC: Connect and settings reach them through their link)
	const links = new Links();
	// (this PC's apps updated while they're closed)
	// (updated: Keel syncs its data anew, with the new version's Keel module; one it answers phones
	// for is served anew by the next load)
	const appUpdates = new AppUpdates(invoke, () => load(), (identifier) => (nets.nets[identifier] ? nets.restart(identifier) : hub.stopOne(identifier)));
	// (Keel updates itself in the background between its apps' updates)
	restartWhen(() => appUpdates.installing.size === 0);
	const startedAt = Date.now();
	appUpdates.paused = () => updates.updating || Date.now() - startedAt < NO_AUTO_UPDATE_AT_START_MS;
	/** The newer version found for one of this PC's apps, by its name */
	const newerFor = (app: InstalledApp): string | null => {
		const found = appUpdates.newerFor(app);
		return found ? (found.display ?? found.version) : null;
	};
	net.newVersionOf = newerFor;
	/** Keel installs apps on this PC (its own updates work, and the apps are built for it) */
	let installsHere = $state(false);
	void invoke<boolean>('keel_installs_apps')
		.then((on) => {
			installsHere = net.installs = on === true;
			net.sendInventory();
		})
		.catch(() => undefined);
	net.changeProfiles = (identifier, change) => standIns.changeProfiles(identifier, change);
	net.profilesChangeable = (identifier) => standIns.running(identifier);
	const ctx: Context = {
		net,
		hub,
		links,
		nets,
		standIns,
		appUpdates,
		store,
		invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
			try {
				return await invoke<T>(command, args);
			} catch (e) {
				throw new Error(errorMessage(e));
			}
		},
		reload: () => load(),
	};

	/** The latest load: an earlier one finishing later doesn't overwrite it */
	let loads = 0;
	/** What the last load found (unchanged: nothing is redrawn or sent to the other Keels) */
	let loadedText = '';
	/** When the inventory last went to the other Keels: sent again now and then even unchanged (one may have been lost) */
	let inventorySentAt = 0;
	const INVENTORY_AGAIN_MS = 60_000;

	async function load() {
		const n = ++loads;
		try {
			const loaded = await listApps();
			if (n !== loads) return;
			const text = JSON.stringify(loaded);
			const changed = text !== loadedText;
			if (changed || loadError !== null) {
				loadedText = text;
				apps = loaded;
				loadError = null;
			}
			if (changed || Date.now() - inventorySentAt >= INVENTORY_AGAIN_MS) {
				inventorySentAt = Date.now();
				net.sendInventory();
			}
			void links.sync(loaded);
			await nets.sync(loaded, net.enabled);
			// (Keel answers phones in the place of a closed app it doesn't sync for: the old way)
			if (net.enabled) await hub.serve(loaded.filter((a) => a.settings?.keelSyncs !== true && !nets.nets[a.identifier]));
			// (an app set to Automatic updates that closed with an update found: installed now)
			void appUpdates.auto(loaded);
		} catch (e) {
			if (n === loads) loadError = errorMessage(e);
		}
	}

	void knownApps().then((k) => (known = k), (e: unknown) => (loadError = errorMessage(e)));

	// the apps' releases: as soon as Keel knows its apps (again soon if that failed, e.g. the network
	// wasn't up yet at login), then now and then
	let retry: ReturnType<typeof setTimeout> | undefined;
	const checkReleases = () => {
		clearTimeout(retry);
		const now = untrack(() => apps ?? []);
		const updated = appUpdates.check(now).then(async (ok) => (await appUpdates.auto(untrack(() => apps ?? [])), ok));
		const latest = appUpdates.checkLatest(untrack(() => known).map((k) => k.identifier));
		void Promise.all([updated, latest]).then(([a, b]) => {
			if (!a || !b) retry = setTimeout(checkReleases, RETRY_RELEASES_MS);
		});
	};
	let releasesChecked = false;
	$effect(() => {
		if (releasesChecked || apps === null || known.length === 0) return;
		releasesChecked = true;
		untrack(checkReleases);
	});
	$effect(() => {
		const timer = setInterval(checkReleases, CHECK_EVERY_MS);
		return () => (clearInterval(timer), clearTimeout(retry));
	});
	// (a phone showed a version other than the latest release Keel knows: perhaps a newer one is out)
	$effect(() => {
		const versions = [...hub.sessions, ...Object.values(net.peers).flatMap((p) => p.sessions)].map((s) => [s.identifier, s.app?.version] as const);
		untrack(() => {
			const ask = versions.filter(([id, v]) => v && appUpdates.latest[id] && v !== appUpdates.latest[id]).map(([id]) => id);
			if (ask.length) void appUpdates.checkLatest([...new Set(ask)], Date.now() - RECHECK_LATEST_MS);
		});
	});
	void store.load().then(() => load());

	$effect(() => {
		const stop = net.start();
		// Connect when Keel starts, if the user chose so, or it started hidden (with the PC, or by an
		// app Keel syncs for: else it would do nothing)
		void stop.then(() => invoke<{ connect: boolean; startedInBackground: boolean }>('keel_background')).then(
			(v) => (v.connect || v.startedInBackground) && untrack(() => void connect(true)),
			() => undefined,
		);
		// Quit from the tray: what's due is saved first (a backup the stand-ins owe, then Keel's device
		// list, with what stopping them changed)
		const stopQuit = listen('keel-quit', () =>
			untrack(
				() =>
					void Promise.allSettled([nets.sync(apps ?? [], false), hub.stopAll()])
						.then(() => store.flush())
						.then(() => invoke('keel_quit')),
			),
		);
		const stopHub = hub.start();
		const stopLinks = links.start();
		const stopNets = nets.start();
		return () => {
			void stop.then((f) => f());
			void stopHub.then((f) => f());
			void stopLinks.then((f) => f());
			void stopNets.then((f) => f());
			void stopQuit.then((f) => f());
			void store.flush();
		};
	});

	// while connected: the apps' state now and then (answering phones for an app once it's closed)
	$effect(() => {
		const enabled = net.enabled;
		// (only the switch counts here: what these read and write mustn't run this again)
		return untrack(() => {
			void links.setConnect(enabled);
			if (!enabled) {
				void Promise.all([hub.stopAll(), nets.sync(apps ?? [], false)]).then(() => load());
				return;
			}
			void load();
			let last = Date.now();
			const timer = setInterval(() => {
				if (document.hidden && Date.now() - last < POLL_HIDDEN_MS) return;
				last = Date.now();
				void load();
			}, POLL_MS);
			// (an app linking to Keel or its link closing: it opened or closed)
			// (and once more a moment later: the app may still be letting go of its data then)
			const followUps = new Set<ReturnType<typeof setTimeout>>();
			const stopLinkEvents = listen<{ event: string }>('keel-link', ({ payload }) => {
				if (payload.event === 'message') return;
				void load();
				const followUp = setTimeout(() => {
					followUps.delete(followUp);
					void load();
				}, LINK_FOLLOW_UP_MS);
				followUps.add(followUp);
			});
			return () => {
				clearInterval(timer);
				for (const followUp of followUps) clearTimeout(followUp);
				void stopLinkEvents.then((f) => f());
			};
		});
	});

	$effect(() => {
		const name = net.info?.name ?? 'PC';
		untrack(() => (hub.from = name));
	});

	const thisPc = $derived(net.info ? { id: net.info.deviceId, name: net.info.name } : null);
	const grid = $derived(buildGrid({ known, thisPc, thisIp: ipOf(net.info?.address ?? null), apps: apps ?? [], peers: net.peers, sessions: hub.sessions, store: store.data, connected: net.enabled, links: links.linked, newerFor, installsHere, latestOf: (identifier) => appUpdates.latest[identifier] ?? null }));

	/** Which apps' stand-ins run (not their sync rounds): told to the other Keels when it changes */
	const standInsRunning = $derived(
		Object.entries(standIns.states)
			.map(([id, state]) => `${id}:${state.running === true}`)
			.join(),
	);
	// (an update found for one of this PC's apps, or installed: the other Keels are told)
	$effect(() => {
		void appUpdates.found;
		// (and when a stand-in starts or stops: whether Keel changes that app's profiles)
		void standInsRunning;
		untrack(() => net.sendInventory());
	});

	// what's live is kept: the PCs as devices, their apps on them, what each copy looks like now
	$effect(() => {
		const pc = thisPc;
		const peers = Object.values(net.peers);
		const copies = [...grid.rows.flatMap((r) => Object.values(r.cells)), ...Object.values(grid.unassigned).flat()];
		untrack(() => {
			if (pc) store.ensurePc(pc.id, pc.name);
			for (const peer of peers) store.ensurePc(peer.id, peer.name);
			for (const copy of copies) {
				if (copy.automatic && copy.device && store.data.assignments[copy.key]?.device !== copy.device) store.assign(copy.key, copy.device, 1);
				// (only where it is: another Keel's view of it may be older)
				if ((copy.place.at !== 'here' && copy.place.at !== 'phone') || copy.pcs === null) continue;
				store.see({ identifier: copy.identifier, copyId: copy.copyId, kind: copy.kind, name: copy.name, dataset: copy.dataset, profiles: copy.profiles, pcs: copy.pcs, phones: copy.phones, updates: copy.updates, backup: copy.backup, address: copy.address ?? store.data.seen[copy.key]?.address ?? null, ...(copy.version ? { version: copy.version } : {}) });
			}
		});
	});

	// a device's new name, given to the copies that couldn't be renamed then, once they can be
	const renaming = new Set<string>();
	$effect(() => {
		const due = grid.rows.flatMap((r) => Object.values(r.cells)).filter((c) => cantRename(c) === '' && c.place.at !== 'away' && c.pcs !== null);
		untrack(() => {
			for (const copy of due) {
				const pending = store.pending(copy.key);
				if (!pending || renaming.has(copy.key)) continue;
				if (pending.name === copy.name) {
					store.setPending(copy.key, null);
					continue;
				}
				renaming.add(copy.key);
				void renameOne(ctx, copy, pending.name)
					.then(() => store.setPending(copy.key, null))
					.catch(() => undefined)
					.finally(() => renaming.delete(copy.key));
			}
		});
	});

	// new versions from Keel's releases (automatic, or "Update" below; nothing to save first)
	$effect(() => {
		const stop = updates.start(async () => {});
		return () => void stop.then((f) => f());
	});

	async function connect(on: boolean) {
		switchFailure = null;
		try {
			await net.setEnabled(on);
		} catch (e) {
			switchFailure = errorMessage(e);
		}
	}

	// (the apps phones reach through Keel: closed ones it answers for, and all it syncs for)
	const serving = $derived([...new Set([...Object.keys(hub.serving), ...Object.keys(nets.nets)])].map((id) => known.find((k) => k.identifier === id)?.name ?? id));
	const problems = $derived(
		[...Object.entries(hub.problems), ...Object.entries(standIns.states).flatMap(([id, s]) => (s.problem ? [[id, s.problem] as const] : []))].map(([id, p]) => `${known.find((k) => k.identifier === id)?.name ?? id}: ${p}`),
	);
	const peersConnected = $derived(net.connected.length);
</script>

<!-- (an app may have been opened or closed meanwhile) -->
<svelte:window onfocus={() => void load()} />
<svelte:document onvisibilitychange={() => !document.hidden && void load()} />

<div class="page">
	<AppHeader title="Keel" onsettings={() => (settingsOpen = true)}>
		{#snippet tools()}
			<StatusSwitch
				label="Connect"
				text={switchFailure ? 'Connect failed' : net.enabled ? 'Connect on' : 'Connect off'}
				look={switchFailure ? 'problem' : net.enabled ? 'on' : 'off'}
				title="Connect to Keel on your other PCs, and answer phones for the apps"
				checked={net.enabled}
				disabled={!net.info}
				onchange={(input) => {
					const on = input.checked;
					// (shows the state there is: it changes when it's switched, not if switching fails)
					input.checked = net.enabled;
					void connect(on);
				}}
			/>
			<button type="button" onclick={() => (pcsOpen = true)}>Other PCs{net.pcs.length ? ` (${peersConnected}/${net.pcs.length})` : ''}</button>
		{/snippet}
	</AppHeader>

	<div class="bar" role="status">
		{#if updates.available && !updates.manual && settings.updates === 'ask'}
			<span>Version {updates.newVersion} available.</span>
			<button type="button" disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
		{/if}
		{#if switchFailure}
			<span class="error">{switchFailure}</span>
		{:else if !net.enabled}
			<span class="muted">Not connected: everything is shown as Keel saw it last. Turn on Connect to change your devices (on your own network only).</span>
		{:else}
			<span class="muted"
				>{peersConnected ? `Connected with ${peersConnected} other PC${peersConnected === 1 ? '' : 's'}. ` : ''}{serving.length
					? `Phones connect to Keel for ${serving.join(', ')}.`
					: 'Phones connect to Keel for apps that are closed here or that Keel syncs for.'}</span
			>
		{/if}
		{#each problems as problem (problem)}<span class="error">{problem}</span>{/each}
		{#if store.problem}<span class="error">{store.problem}</span>{/if}
	</div>

	<main>
		{#if loadError}
			<p class="error" role="alert">{loadError}</p>
		{:else if apps === null || known.length === 0}
			<p class="muted pad">Loading…</p>
		{:else}
			<Grid {grid} {ctx} thisPcId={thisPc?.id ?? null} />
		{/if}
	</main>
</div>

{#if pcsOpen}
	<Modal title="Other PCs" onclose={() => (pcsOpen = false)}>
		<OtherPcs {net} />
	</Modal>
{/if}

{#if settingsOpen}
	<Modal title="Settings" onclose={() => (settingsOpen = false)}>
		<div class="settings">
			<ThemeSetting bind:value={settings.theme} />
			<Background />
			<ReachSection />
			<AppSection {updates} />
		</div>
	</Modal>
{/if}

<style>
	.page {
		display: grid;
		grid-template-rows: auto auto 1fr;
		height: 100vh;
		overflow: hidden;
	}
	main {
		min-height: 0;
	}
	.bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem 1rem;
		padding: 0.4rem 0.75rem;
		font-size: 0.9rem;
	}
	.settings {
		display: grid;
		gap: 1rem;
	}
	.pad {
		padding: 1rem;
	}
	p {
		margin: 0;
	}
	.muted {
		color: var(--muted);
	}
	.error {
		color: var(--negative);
	}
</style>
