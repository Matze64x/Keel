/**
 * Keel syncing for the apps on this PC ("Let Keel sync", `keelSyncs` in each app's
 * keel-settings.json): while Connect is on, Keel holds each such app's ports and identity for good
 * (`keel_net_start`: the crate's SyncNet for the app), so phones and other PCs can't tell Keel from
 * the app. While the app is open it runs the sync rounds itself, through Keel (it takes over the
 * connections: `keel-net-attached`); while it's closed, Keel does (`StandIns`), on the same
 * connections (`keel-net-detached` hands them back). An app's window asks to switch with its
 * link's `{ t: 'keel-syncs', on }`; Keel's grid switches it with `setKeelSyncs`.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { log } from 'keel/log';
import type { DeviceInfo } from 'keel/sync';
import { errorMessage } from 'keel/ui';
import type { InstalledApp } from './apps';
import type { Backend } from './net.svelte';
import type { PhoneHub } from './phones.svelte';
import type { PeerKind, StandInApp, StandIns, StandInTransport } from './stand-ins.svelte';

interface NetEvent {
	identifier: string;
	name: string;
	payload: unknown;
}

interface Connection {
	readonly conn: number;
	readonly peerId: string;
	readonly peerName: string;
	readonly kind: PeerKind;
}

export class NetHub {
	/** The apps Keel syncs for now, by identifier: whether the app's window runs the sync */
	nets = $state.raw<Readonly<Record<string, { readonly attached: boolean }>>>({});
	/** Why Keel can't sync for an app, by identifier */
	problems = $state.raw<Readonly<Record<string, string>>>({});
	/** The app's backup file, for the stand-in */
	backupPathOf: (identifier: string) => string | null = () => null;
	/** Keel's sessions with the phones (their settings, changed from the grid), while an app is closed */
	phones: Pick<PhoneHub, 'external' | 'dropApp'> | null = null;
	/** By identifier: the pairing code Keel shows for a phone to scan (its QR code's SVG, and until when it works) */
	pairing = $state.raw<Readonly<Record<string, { readonly svg: string; readonly until: number }>>>({});
	/** A phone paired with an app through the code Keel showed */
	onpaired: ((identifier: string) => void) | null = null;

	/** Shows a code a phone scans to pair with the app (Keel syncs for it): it works once, for a few minutes */
	async startPairing(identifier: string): Promise<void> {
		const code = await this.#backend.invoke<{ svg: string; seconds: number }>('keel_net_call', { identifier, command: 'sync_pairing_start', args: {} });
		const shown = { svg: code.svg, until: Date.now() + code.seconds * 1000 };
		this.pairing = { ...this.pairing, [identifier]: shown };
		// (expired: not shown any more)
		setTimeout(() => {
			if (this.pairing[identifier] !== shown) return;
			const { [identifier]: _, ...rest } = this.pairing;
			this.pairing = rest;
		}, code.seconds * 1000);
	}

	async stopPairing(identifier: string): Promise<void> {
		const { [identifier]: _, ...rest } = this.pairing;
		this.pairing = rest;
		await this.#backend.invoke('keel_net_call', { identifier, command: 'sync_pairing_stop', args: {} }).catch(() => undefined);
	}

	/** Frees an app's ports before Keel syncs for it (the old way of answering phones in its place) */
	release: (identifier: string) => Promise<void> = async () => {};
	/** Connect is on (Keel syncs for the apps only then) */
	#connect = false;
	/** Called after this PC's own id and name in each app are known (for the stand-in) */
	readonly #selves = new Map<string, DeviceInfo>();
	/** Each connection's kind (the events after `sync-connected` don't say it) */
	readonly #kinds = new Map<string, PeerKind>();
	readonly #apps = new Map<string, InstalledApp>();
	readonly #starting = new Set<string>();
	/** The apps whose window is Keel's client now: it writes the backup file then (it has the user's current choice) */
	readonly #clients = new Set<string>();
	readonly #backend: Backend;
	readonly #standIns: StandIns;

	constructor(standIns: StandIns, backend: Backend = { invoke: tauriInvoke, listen: tauriListen }) {
		this.#standIns = standIns;
		this.#backend = backend;
	}

	async start(): Promise<() => void> {
		const stops = await Promise.all([
			this.#backend.listen<NetEvent>('keel-net', ({ payload }) => this.#event(payload)),
			this.#backend.listen<string>('keel-net-attached', ({ payload }) => void this.#attached(payload)),
			// (the app's window opened as Keel's client: the stand-in syncs with its version's module)
			this.#backend.listen<string>('keel-client', ({ payload }) => {
				this.#clients.add(payload);
				void this.#client(payload);
			}),
			// (the app's window, as Keel's client, saved its data: the stand-in reloads)
			this.#backend.listen<string>('keel-workspace-changed', ({ payload }) => {
				this.#standIns.changed(payload);
				// (a stand-in that couldn't start, e.g. the data was made only by this first save, tries again)
				if (!this.#standIns.has(payload)) void this.#client(payload);
			}),
			this.#backend.listen<{ identifier: string; connections: Connection[] }>('keel-net-detached', ({ payload }) => void this.#detached(payload.identifier, payload.connections)),
			this.#backend.listen<{ identifier: string; event: string; text?: string }>('keel-link', ({ payload }) => {
				if (payload.event === 'closed') this.#clients.delete(payload.identifier);
				if (payload.event !== 'message') return;
				try {
					const m = JSON.parse(payload.text ?? '') as { t?: unknown; on?: unknown; action?: unknown; peerId?: unknown };
					// (the user's choice about a device, in the app's window as Keel's client)
					if (m.t === 'sync-action' && (m.action === 'combine' || m.action === 'forget-problem' || m.action === 'forget-device') && typeof m.peerId === 'string') {
						void this.#standIns.act(payload.identifier, { t: m.action, peerId: m.peerId });
					}
					if (m.t === 'keel-syncs' && typeof m.on === 'boolean') void this.setKeelSyncs(payload.identifier, m.on).catch((e: unknown) => log.warn('keel', `Can’t switch Keel syncing: ${errorMessage(e)}`));
				} catch {
					// (not one for Keel's syncing)
				}
			}),
		]);
		return () => {
			for (const stop of stops) stop();
		};
	}

	#transport(identifier: string): StandInTransport {
		return {
			send: (conn, text) => this.#backend.invoke('keel_net_call', { identifier, command: 'sync_send', args: { conn, text } }),
			close: (conn) => this.#backend.invoke('keel_net_call', { identifier, command: 'sync_close', args: { conn } }),
		};
	}

	#standInApp(app: InstalledApp): StandInApp | null {
		const self = this.#selves.get(app.identifier);
		if (!self) return null;
		// (no backup while the app's window is Keel's client: the window writes it)
		const backupPath = () => (this.#clients.has(app.identifier) ? null : this.backupPathOf(app.identifier));
		return { identifier: app.identifier, name: app.name, self, backupPath, transport: this.#transport(app.identifier) };
	}

	/** Keel syncs for each app that wants it (while `connect`); stops for the others */
	async sync(apps: readonly InstalledApp[], connect: boolean): Promise<void> {
		this.#connect = connect;
		for (const app of apps) this.#apps.set(app.identifier, app);
		// (settings that couldn't be read this time, e.g. while the app rewrites them on Windows,
		// change nothing: Keel goes on as it is)
		const wanted = new Set(connect ? apps.filter((a) => a.settings?.keelSyncs === true || (a.settings === null && this.nets[a.identifier])).map((a) => a.identifier) : []);
		for (const identifier of Object.keys(this.nets)) if (!wanted.has(identifier)) await this.#stop(identifier);
		await Promise.allSettled([...wanted].filter((id) => !this.nets[id] && !this.#starting.has(id)).map((id) => this.#start(this.#apps.get(id)!)));
	}

	async #start(app: InstalledApp): Promise<void> {
		this.#starting.add(app.identifier);
		try {
			await this.release(app.identifier);
			// (connections may come before the networking's start answered: they wait for the stand-in)
			this.#standIns.prepare(app.identifier, this.#transport(app.identifier));
			const info = await this.#backend.invoke<{ deviceId: string; name: string }>('keel_net_start', { identifier: app.identifier });
			this.#selves.set(app.identifier, { id: info.deviceId, name: info.name, kind: 'pc' });
			const attached = (await this.#backend.invoke<Record<string, boolean>>('keel_nets'))[app.identifier] === true;
			this.nets = { ...this.nets, [app.identifier]: { attached } };
			this.#problem(app.identifier, null);
			log.info('keel', `Syncing for ${app.name}`);
			const standIn = this.#standInApp(app);
			if (!attached && standIn) void this.#standIns.start(standIn);
			else await this.#standIns.stop(app.identifier);
		} catch (e) {
			await this.#standIns.stop(app.identifier);
			this.#problem(app.identifier, errorMessage(e));
			log.warn('keel', `Can’t sync for ${app.name}: ${errorMessage(e)}`);
		} finally {
			this.#starting.delete(app.identifier);
		}
	}

	async #stop(identifier: string): Promise<void> {
		this.#dropPairing(identifier);
		const { [identifier]: _, ...rest } = this.nets;
		this.nets = rest;
		this.phones?.dropApp(identifier);
		await this.#standIns.stop(identifier, { flush: true });
		await this.#backend.invoke('keel_net_stop', { identifier }).catch(() => undefined);
	}

	#problem(identifier: string, problem: string | null): void {
		const { [identifier]: _, ...rest } = this.problems;
		this.problems = problem === null ? rest : { ...rest, [identifier]: problem };
	}

	/** "Let Keel sync" for an app: the setting, then Keel takes over or lets go (the app's window follows) */
	async setKeelSyncs(identifier: string, on: boolean): Promise<void> {
		await this.#backend.invoke('keel_set_keel_syncs', { identifier, on });
		const app = this.#apps.get(identifier);
		log.info('keel', `${app?.name ?? identifier}: ${on ? 'Keel syncs for it now' : 'it syncs itself again'}`);
		if (!on) await this.#stop(identifier);
		// (with Connect off, Keel syncs for it once Connect is on)
		else if (app && this.#connect) await this.#start({ ...app, settings: app.settings ? { ...app.settings, keelSyncs: true } : null });
		if (app?.settings) this.#apps.set(identifier, { ...app, settings: { ...app.settings, keelSyncs: on } });
		// (a running app's window starts anew that way)
		await this.#backend.invoke('keel_link_send', { identifier, text: JSON.stringify({ t: 'mode', keel: on }) }).catch(() => undefined);
	}

	/** A phone's session for Keel's own messages (`PhoneHub.external`) */
	#phone(identifier: string, event: 'connected' | 'message' | 'closed', conn: number, more: { phoneId?: string; phoneName?: string; text?: string } = {}): void {
		// (only while Keel syncs for the app and its window doesn't: events queued from before don't count)
		const net = this.nets[identifier];
		if (!net || net.attached) return;
		const send = (c: number, text: string) => this.#backend.invoke('keel_net_call', { identifier, command: 'sync_send', args: { conn: c, text } });
		this.phones?.external({ identifier, event, conn, ...more }, send);
	}

	#event({ identifier, name, payload }: NetEvent): void {
		if (name === 'sync-connected') {
			const c = payload as Connection;
			this.#kinds.set(`${identifier}:${c.conn}`, c.kind);
			this.#standIns.connected(identifier, c.conn, c.peerId, c.kind);
			if (c.kind === 'phone') this.#phone(identifier, 'connected', c.conn, { phoneId: c.peerId, phoneName: c.peerName });
		} else if (name === 'sync-message') {
			const m = payload as { conn: number; text: string };
			const kind = this.#kinds.get(`${identifier}:${m.conn}`) ?? 'phone';
			// (a phone's answer to Keel's own message isn't the sync's)
			if (!m.text.startsWith('{"type":"keel-done"')) this.#standIns.message(identifier, m.conn, m.text, kind);
			if (kind === 'phone') this.#phone(identifier, 'message', m.conn, { text: m.text });
		} else if (name === 'sync-paired') {
			// (a phone scanned the code Keel showed, or a phone's request was accepted: the code goes)
			if (this.pairing[identifier]) void this.stopPairing(identifier);
			this.onpaired?.(identifier);
		} else if (name === 'sync-pc-refused') {
			const r = payload as { peerId: string; reason: string };
			void this.#standIns.refused(identifier, r.peerId, r.reason);
		} else if (name === 'sync-closed') {
			const conn = payload as number;
			const kind = this.#kinds.get(`${identifier}:${conn}`) ?? 'phone';
			this.#standIns.closed(identifier, conn, kind);
			if (kind === 'phone') this.#phone(identifier, 'closed', conn);
			this.#kinds.delete(`${identifier}:${conn}`);
		}
	}

	/** The app opened and runs the sync now: Keel's stand-in lets go (the connections stay) */
	/** The code Keel showed for the app isn't shown any more (the app's window runs its sync, or Keel stopped syncing it) */
	#dropPairing(identifier: string): void {
		if (!this.pairing[identifier]) return;
		const { [identifier]: _, ...rest } = this.pairing;
		this.pairing = rest;
	}

	async #attached(identifier: string): Promise<void> {
		this.#dropPairing(identifier);
		if (this.nets[identifier]) this.nets = { ...this.nets, [identifier]: { attached: true } };
		log.info('keel', `${this.#apps.get(identifier)?.name ?? identifier} runs its sync through Keel`);
		this.phones?.dropApp(identifier);
		await this.#standIns.stop(identifier, { flush: false });
	}

	/**
	 * Keel updated the closed app: its data is synced anew with the new version's Keel module (a
	 * new stand-in; also one that couldn't start before, without a module). The devices' connections
	 * are closed: they connect again, to the new one. Nothing if the app runs (or starts meanwhile).
	 */
	async restart(identifier: string, why = 'updated'): Promise<void> {
		const app = this.#apps.get(identifier);
		const standIn = app && this.#standInApp(app);
		if (!standIn || this.nets[identifier]?.attached !== false) return;
		await this.#standIns.stop(identifier, { flush: true });
		// (the app started during the flush: its window syncs now)
		if (this.nets[identifier]?.attached !== false) return;
		log.info('keel', `${app.name} ${why}: Keel syncs its data with ${why === 'updated' ? 'its new version' : 'the version that opened'}`);
		this.#standIns.prepare(identifier, this.#transport(identifier));
		void this.#standIns.start(standIn);
		const transport = this.#transport(identifier);
		for (const key of [...this.#kinds.keys()].filter((k) => k.startsWith(`${identifier}:`))) {
			// (its "closed" event tidies up, as for any connection that ends)
			void transport.close(Number(key.slice(identifier.length + 1)), this.#kinds.get(key) ?? 'phone').catch(() => undefined);
		}
	}

	/**
	 * The app's window opened as Keel's client (it wrote its Keel module just now): a stand-in on
	 * another version's module starts anew with this one (the app may have updated itself), and one
	 * that couldn't start (no module or data yet) tries again
	 */
	async #client(identifier: string): Promise<void> {
		const text = await this.#backend.invoke<string | null>('keel_module_read', { identifier }).catch(() => null);
		// (a new stand-in tells the window its state when it starts; this one does now)
		if (text === null || (await this.#standIns.runs(identifier, text))) return this.#standIns.tellState(identifier);
		await this.restart(identifier, 'opened');
	}

	/** The app closed: Keel syncs its data again, on the connections there are */
	async #detached(identifier: string, connections: Connection[]): Promise<void> {
		if (this.nets[identifier]) this.nets = { ...this.nets, [identifier]: { attached: false } };
		const app = this.#apps.get(identifier);
		const standIn = app && this.#standInApp(app);
		if (!standIn) return;
		log.info('keel', `${app.name} closed: Keel syncs its data again`);
		this.#standIns.prepare(identifier, this.#transport(identifier));
		void this.#standIns.start(standIn);
		for (const c of connections) {
			this.#kinds.set(`${identifier}:${c.conn}`, c.kind);
			this.#standIns.connected(identifier, c.conn, c.peerId, c.kind);
			if (c.kind === 'phone') this.#phone(identifier, 'connected', c.conn, { phoneId: c.peerId, phoneName: c.peerName });
		}
	}
}
