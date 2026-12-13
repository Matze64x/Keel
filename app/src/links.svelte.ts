/**
 * Keel linked to the apps running on this PC (keel::sync::local: Keel listens on 127.0.0.1, each
 * running app finds it through its keel-settings.json and links to it by itself). Through the link, Keel's Connect
 * switch switches the app's sync, and the settings Keel manages are changed while the app runs.
 * Keel turns on the sync of each linked app once it told its state (the app may start listening
 * after Keel linked), and off again only in the apps it turned on (one the user switched on stays on).
 * The messages (keel/sync's DesktopSync):
 *   to the app:    { t: 'connect', on }, { t: 'settings', updates?, backupPath? }
 *   from the app:  { t: 'status', v: 1, enabled, updates, backupPath }
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { log } from 'keel/log';
import { backupPathProblem } from 'keel/desktop';
import type { InstalledApp } from './apps';
import type { Backend } from './net.svelte';

export interface AppStatus {
	/** The app's sync is on */
	readonly enabled: boolean;
	readonly updates: 'auto' | 'ask' | null;
	readonly backupPath: string | null;
}

interface LinkEvent {
	identifier: string;
	link: number;
	event: 'connected' | 'message' | 'closed';
	text?: string;
}

export class Links {
	/** The linked apps, by identifier (null: linked, its state not told yet) */
	linked = $state.raw<Readonly<Record<string, AppStatus | null>>>({});
	/** Keel's Connect switch, passed on to each app linked */
	#connect = false;
	/** The apps whose sync Keel turned on (turned off again with Connect) */
	readonly #switchedOn = new Set<string>();
	/** The link number of each linked app (a closed link's late events don't count) */
	readonly #numbers = new Map<string, number>();
	readonly #opening = new Set<string>();
	readonly #backend: Backend;

	constructor(backend: Backend = { invoke: tauriInvoke, listen: tauriListen }) {
		this.#backend = backend;
	}

	async start(): Promise<() => void> {
		const stop = await this.#backend.listen<LinkEvent>('keel-link', ({ payload }) => this.#event(payload));
		return () => {
			stop();
			for (const identifier of this.#numbers.keys()) void this.#backend.invoke('keel_link_close', { identifier }).catch(() => undefined);
		};
	}

	/** Links to each running app not linked yet; drops the links of apps that closed */
	async sync(apps: readonly InstalledApp[]): Promise<void> {
		const running = new Set(apps.filter((a) => a.state === 'running').map((a) => a.identifier));
		for (const identifier of this.#numbers.keys()) if (!running.has(identifier)) this.#closed(identifier);
		await Promise.all(
			apps
				.filter((a) => a.state === 'running' && !this.#numbers.has(a.identifier) && !this.#opening.has(a.identifier))
				.map(async (app) => {
					this.#opening.add(app.identifier);
					try {
						const number = await this.#backend.invoke<number>('keel_link_open', { identifier: app.identifier });
						// (its `connected` event may have come meanwhile, maybe of a newer link: that one counts)
						if (this.#numbers.has(app.identifier)) return;
						this.#numbers.set(app.identifier, number);
						this.linked = { ...this.linked, [app.identifier]: this.linked[app.identifier] ?? null };
						log.info('keel', `Linked to ${app.name} on this PC`);
					} catch {
						// (a version without the link, or it's just starting: tried again at the next look)
					} finally {
						this.#opening.delete(app.identifier);
					}
				}),
		);
	}

	/** Keel's Connect switch: each linked app's sync follows it (never throws) */
	async setConnect(on: boolean): Promise<void> {
		if (on === this.#connect) return;
		this.#connect = on;
		if (on) {
			await Promise.allSettled(Object.entries(this.linked).map(([identifier, status]) => (status && !status.enabled ? this.#turnOn(identifier) : undefined)));
			return;
		}
		const turnedOn = [...this.#switchedOn];
		this.#switchedOn.clear();
		await Promise.allSettled(turnedOn.filter((id) => this.#numbers.has(id)).map((identifier) => this.send(identifier, { t: 'connect', on: false })));
	}

	async #turnOn(identifier: string): Promise<void> {
		this.#switchedOn.add(identifier);
		await this.send(identifier, { t: 'connect', on: true });
	}

	/** Changes a running app's settings through its link (throws if it isn't linked, or the path isn't whole) */
	async setSettings(identifier: string, settings: { updates?: 'auto' | 'ask'; backupPath?: string | null }): Promise<void> {
		const problem = typeof settings.backupPath === 'string' ? backupPathProblem(settings.backupPath) : '';
		if (problem) throw new Error(problem);
		await this.send(identifier, { t: 'settings', ...settings });
	}

	isLinked(identifier: string): boolean {
		return this.#numbers.has(identifier);
	}

	async send(identifier: string, message: Record<string, unknown>): Promise<void> {
		await this.#backend.invoke('keel_link_send', { identifier, text: JSON.stringify(message) });
	}

	#closed(identifier: string): void {
		this.#numbers.delete(identifier);
		this.#switchedOn.delete(identifier);
		const { [identifier]: _, ...rest } = this.linked;
		this.linked = rest;
		void this.#backend.invoke('keel_link_close', { identifier }).catch(() => undefined);
	}

	#event(e: LinkEvent): void {
		// (the app links to Keel by itself, e.g. when it starts)
		if (e.event === 'connected') {
			this.#numbers.set(e.identifier, e.link);
			// (a new link: its first status counts as first, also if it replaced an older one)
			this.#switchedOn.delete(e.identifier);
			this.linked = { ...this.linked, [e.identifier]: null };
			log.info('keel', `${e.identifier} linked to Keel`);
			return;
		}
		if (this.#numbers.get(e.identifier) !== e.link) return;
		if (e.event === 'closed') {
			this.#numbers.delete(e.identifier);
			this.#switchedOn.delete(e.identifier);
			const { [e.identifier]: _, ...rest } = this.linked;
			this.linked = rest;
			return;
		}
		try {
			const m = JSON.parse(e.text ?? '') as { t?: unknown; enabled?: unknown; updates?: unknown; backupPath?: unknown };
			if (m.t !== 'status') return;
			const first = this.linked[e.identifier] === null;
			this.linked = {
				...this.linked,
				[e.identifier]: {
					enabled: m.enabled === true,
					updates: m.updates === 'auto' || m.updates === 'ask' ? m.updates : null,
					backupPath: typeof m.backupPath === 'string' ? m.backupPath : null,
				},
			};
			// (it listens now: an app opened while Keel is connected syncs too)
			if (first && this.#connect && m.enabled !== true) void this.#turnOn(e.identifier).catch(() => undefined);
		} catch {
			// (not a message for Keel)
		}
	}
}
