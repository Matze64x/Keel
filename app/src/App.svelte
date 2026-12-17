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
	import { cantRename, makesWaiting, makeWaiting, renameOne, type Context } from './actions';
	import { AppUpdates, CHECK_EVERY_MS } from './app-updates.svelte';
	import { knownApps, listApps, type InstalledApp, type KnownApp } from './apps';
	import Grid from './Grid.svelte';
	import Icon from './Icon.svelte';
	import logo from '../src-tauri/icons/128x128.png';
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
	import { DeviceStore, SEEN_EVERY_MS } from './store.svelte';
	import { syncAddresses } from './known';
	import { log } from 'keel/log';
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

	// what's live is kept: the PCs as devices, their apps on them, what each copy looks like now (and,
	// every few minutes, that it's still there: when it was last seen goes to every Keel)
	let seenTick = $state(0);
	$effect(() => {
		const timer = setInterval(() => seenTick++, SEEN_EVERY_MS);
		return () => clearInterval(timer);
	});
	$effect(() => {
		void seenTick;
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
				store.see({ identifier: copy.identifier, copyId: copy.copyId, kind: copy.kind, name: copy.name, dataset: copy.dataset, profiles: copy.profiles, pcs: copy.pcs, phones: copy.phones, updates: copy.updates, backup: copy.backup, address: copy.address ?? store.data.seen[copy.key]?.address ?? null, ...(copy.version ? { version: copy.version } : {}), ...(copy.place.at === 'here' ? { waits: copy.waits === true } : {}) });
			}
		});
	});

	// the PCs' addresses as Keel's data: gathered from this PC's apps, shared with the other Keels, and
	// given back to every app here (known.ts): a few seconds after a change, and every few minutes
	let addressRound: ReturnType<typeof setTimeout> | undefined;
	let addressesBusy = false;
	const addressesGiven = new Map<string, string>();
	// (only when the addresses change, not at every change of the device list)
	const addressesNow = $derived(JSON.stringify(store.data.addresses));
	let givenTick = -1;
	$effect(() => {
		void addressesNow;
		// (given again every few minutes: an app may not have been able to take it, or lost it)
		if (seenTick !== givenTick) addressesGiven.clear();
		givenTick = seenTick;
		const list = apps;
		const pc = thisPc?.id ?? null;
		if (!list) return;
		clearTimeout(addressRound);
		const run = () => {
			// (one round at a time: this one again after it)
			if (addressesBusy) return void (addressRound = setTimeout(run, 3000));
			addressesBusy = true;
			void syncAddresses({ invoke }, store, list, pc, undefined, addressesGiven)
				.then((changed) => changed.length && log.info('keel', `Addresses of the PCs given to ${changed.join(', ')}`))
				.catch(() => undefined)
				.finally(() => (addressesBusy = false));
		};
		addressRound = setTimeout(run, 3000);
		return () => clearTimeout(addressRound);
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

	// the changes waiting for a copy (made while it couldn't be changed), once this Keel can make them
	// (a phone connected here; this PC's copy, its app closed): in the order made
	const tried = new Map<string, number>();
	const applying = new Set<string>();
	$effect(() => {
		const live = grid.rows.flatMap((r) => Object.values(r.cells)).concat(Object.values(grid.unassigned).flat()).filter(makesWaiting);
		const pending = store.data.pendingChanges;
		untrack(() => {
			void pending;
			for (const copy of live) {
				if (applying.has(copy.key)) continue;
				const conn = copy.place.at === 'phone' ? copy.place.session.conn : copy.locked === '' ? -1 : -2;
				if (!store.waiting(copy.key).some((p) => tried.get(p.id) !== conn)) continue;
				applying.add(copy.key);
				void makeWaiting(ctx, copy, tried).finally(() => applying.delete(copy.key));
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
	/** Everything Keel can't do now, by app or Keel's own; the notice lists them on request */
	const allProblems = $derived([...(switchFailure ? [switchFailure] : []), ...problems, ...(store.problem ? [store.problem] : [])]);
	let problemsOpen = $state(false);
	/** The header's pill: how connected Keel is */
	const connection = $derived(
		!net.enabled
			? { text: 'Not connected', tone: 'off' }
			: { text: peersConnected ? `Connected · ${peersConnected} PC${peersConnected === 1 ? '' : 's'}` : 'Connected', tone: 'ok' },
	);
</script>

<!-- (an app may have been opened or closed meanwhile) -->
<svelte:window onfocus={() => void load()} />
<svelte:document onvisibilitychange={() => !document.hidden && void load()} />

<div class="page">
	<AppHeader onsettings={() => (settingsOpen = true)}>
		{#snippet title()}
			<div class="brand">
				<img class="logo" src={logo} alt="" />
				<h1>Keel</h1>
				<span class="pill tone-{connection.tone}"><span class="dot" aria-hidden="true"></span>{connection.text}</span>
			</div>
		{/snippet}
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

	<div class="notices">
		{#if updates.available && !updates.manual && settings.updates === 'ask'}
			<div class="notice tone-info" role="status">
				<div class="grow"><b>Keel {updates.newVersion} is out.</b></div>
				<button type="button" class="small primary" disabled={updates.busy} onclick={() => void updates.apply()}>{updates.updating ? 'Updating…' : 'Update'}</button>
			</div>
		{/if}
		{#if !net.enabled && !switchFailure}
			<div class="notice tone-off" role="status">
				<div class="grow muted">Not connected: everything shows as Keel saw it last. Turn on Connect to change your devices (on your own network only).</div>
			</div>
		{:else if net.enabled && !switchFailure}
			<p class="serving muted">{serving.length ? `Phones connect to Keel for ${serving.join(', ')}.` : 'Phones connect to Keel for apps that are closed here or that Keel syncs for.'}</p>
		{/if}
		{#if allProblems.length === 1}
			<div class="notice tone-warn" role="alert">
				<Icon name="warning" />
				<div class="grow">{allProblems[0]}</div>
			</div>
		{:else if allProblems.length > 1}
			<div class="notice tone-warn" role="alert">
				<Icon name="warning" />
				<div class="grow">
					<b>{allProblems.length} things need a look.</b>
					{#if problemsOpen}
						<ul>
							{#each allProblems as problem (problem)}<li>{problem}</li>{/each}
						</ul>
					{/if}
				</div>
				<button type="button" class="small" aria-expanded={problemsOpen} onclick={() => (problemsOpen = !problemsOpen)}>{problemsOpen ? 'Hide' : 'Show'}</button>
			</div>
		{/if}
	</div>

	<main>
		{#if loadError}
			<p class="error pad" role="alert">{loadError}</p>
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
			<section class="card pad-card" aria-labelledby="appearance-heading"><h3 id="appearance-heading">Appearance</h3><ThemeSetting bind:value={settings.theme} /></section>
			<div class="card pad-card"><Background /></div>
			<div class="card pad-card"><ReachSection /></div>
			<section class="card pad-card" aria-labelledby="app-heading"><h3 id="app-heading">Keel</h3><AppSection {updates} /></section>
		</div>
	</Modal>
{/if}

<style>
	.page {
		display: grid;
		grid-template-rows: auto auto 1fr;
		/* (the board scrolls sideways in its own box: it never widens the window's page) */
		grid-template-columns: minmax(0, 1fr);
		height: 100vh;
		overflow: hidden;
	}
	main {
		min-height: 0;
	}
	.brand {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		min-width: 0;
	}
	.brand h1 {
		margin: 0;
		font-size: 1.15rem;
	}
	.logo {
		width: 1.6rem;
		height: 1.6rem;
		border-radius: 7px;
	}
	.notices {
		display: grid;
		gap: 0.5rem;
		padding: 0 1.5rem;
	}
	.notices {
		padding-top: 1rem;
	}
	.notice {
		display: flex;
		align-items: flex-start;
		gap: 0.75rem;
		padding: 0.6rem 0.9rem;
		background: var(--surface);
		border: 1px solid var(--border);
		border-left: 3px solid var(--tone);
		border-radius: 10px;
		box-shadow: var(--shadow);
		font-size: 0.9rem;
	}
	.notice > :global(.icon) {
		color: var(--tone);
		margin-top: 0.1rem;
	}
	.notice .grow {
		flex: 1;
		min-width: 0;
		align-self: center;
	}
	.serving {
		font-size: 0.85rem;
	}
	.notice ul {
		margin: 0.3rem 0 0;
		padding-left: 1.1rem;
		color: var(--muted);
	}
	.settings {
		display: grid;
		gap: 0.75rem;
	}
	.pad-card {
		padding: 0.9rem 1rem;
		display: grid;
		gap: 0.5rem;
	}
	.pad-card > h3 {
		margin: 0;
		padding: 0;
		font-size: 1rem;
		font-weight: 600;
		letter-spacing: normal;
		text-transform: none;
		color: var(--text);
	}
	.pad {
		padding: 1rem 1.5rem;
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
