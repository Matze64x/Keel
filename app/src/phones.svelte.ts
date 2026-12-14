/**
 * Phones connected to Keel: while Connect is on, Keel answers phones in the place of every app
 * that's closed on this PC (on its port, with its key: `keel::manager::serve_phones`, holding the
 * app's lock meanwhile; let go at once when the app starts: `keel-phone-released`). A paired phone
 * that opens its app with sync on reaches Keel instead; Keel keeps the connection while it's open
 * and changes the phone through it (keel/sync's `keel` message):
 *   to the phone:   { type: 'keel', v: 1, from, add: [pairing], remove: [pcId], name?, dataset?, updates? }
 *   its answer:     { type: 'keel-done', v: 1, pairings: [{ pcId, name, fingerprint }], device?, dataset?, updates? }
 * (`name`, `dataset` and the answer's `device`, `dataset` since 2026-12-11: a phone from before
 * ignores them and answers without `device`). On connecting, Keel asks with an empty message what
 * the phone has. A phone from before Keel gave pairings answers `error`.
 *
 * The phone's sync on the same connection runs in Keel too (`StandIns`: the app's data, synced in
 * its place), when given.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { log } from 'keel/log';
import { errorMessage } from 'keel/ui';
import { readProfiles, type Dataset, type InstalledApp } from './apps';
import type { Backend } from './net.svelte';
import type { DeviceInfo } from 'keel/sync';
import type { StandInApp, StandIns } from './stand-ins.svelte';

/** How long a phone may take to answer */
export const ANSWER_MS = 20_000;
/** When Keel asks a connected phone again what it has (its update check runs at its start), then how often */
const ASK_FIRST_MS = 60_000;
const ASK_AGAIN_MS = 60 * 60_000;

interface PhoneEvent {
	identifier: string;
	event: 'connected' | 'message' | 'closed';
	conn: number;
	phoneId?: string;
	phoneName?: string;
	text?: string;
}

export interface PhonePairing {
	readonly pcId: string;
	readonly name: string;
}

export interface PhoneSession {
	readonly identifier: string;
	readonly conn: number;
	readonly phoneId: string;
	readonly name: string;
	/** Its PCs (null until it answered) */
	readonly pairings: readonly PhonePairing[] | null;
	readonly dataset: Dataset | null;
	/** Every profile's data set, from its sync's hello and profile updates (null: not known, a version without profiles) */
	readonly profiles: readonly Dataset[] | null;
	/** It takes a new name and data set name (a phone from before 2026-12-11 doesn't) */
	readonly renames: boolean;
	/** Too old to take anything from Keel */
	readonly outdated: boolean;
	/** Its Updates choice (null: not known yet, or a phone that can't tell it) */
	readonly updates: 'auto' | 'ask' | null;
	/** Its version and whether it found an update (null: a phone that doesn't tell) */
	readonly app?: AppVersion | null;
}

/** A copy's version, and whether a newer one is out for it (`newVersion` null: not known which) */
export interface AppVersion {
	readonly version: string;
	readonly update: boolean;
	readonly newVersion: string | null;
}

/** A version as another device or Keel told it (null: none, or not readable) */
export function readAppVersion(value: unknown): AppVersion | null {
	const v = value as Partial<AppVersion> | null | undefined;
	if (!v || typeof v.version !== 'string' || typeof v.update !== 'boolean') return null;
	return { version: v.version.slice(0, 64), update: v.update, newVersion: typeof v.newVersion === 'string' ? v.newVersion.slice(0, 64) : null };
}

/** A change to a phone (keel/sync's `keel` message) */
export interface PhoneChange {
	readonly add?: readonly Record<string, unknown>[];
	readonly remove?: readonly string[];
	readonly name?: string;
	readonly dataset?: Dataset;
	readonly updates?: 'auto' | 'ask';
}

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256(text: string): Promise<string> {
	return hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** A new token for a phone (as the apps' endpoint makes them: 32 random bytes, hex) */
export function newToken(): string {
	return hexOf(crypto.getRandomValues(new Uint8Array(32)));
}

const readDataset = (v: unknown): Dataset | null => {
	const d = v as Partial<Dataset> | null | undefined;
	return d && typeof d.id === 'string' && typeof d.name === 'string' && typeof d.renamedAt === 'number' ? { id: d.id, name: d.name, renamedAt: d.renamedAt } : null;
};

/** The data sets in a phone's profiles info (`{ list: [{ dataset }] }`; null: none told) */
function profilesIn(info: unknown): Dataset[] | null {
	const list = (info as { list?: unknown } | null | undefined)?.list;
	return Array.isArray(list) ? readProfiles(list.map((e: { dataset?: unknown } | null) => e?.dataset)) : null;
}

export class PhoneHub {
	sessions = $state.raw<readonly PhoneSession[]>([]);
	/** The apps Keel answers phones for, by identifier: the address */
	serving = $state.raw<Readonly<Record<string, string>>>({});
	/** Why Keel can't answer for an app, by identifier */
	problems = $state.raw<Readonly<Record<string, string>>>({});
	/** This PC's name, as Keel tells phones where a change came from */
	from = 'PC';
	/** Called when a session started, changed or ended */
	onChange: (() => void) | null = null;
	/** The app's backup file (its keel-settings.json), for syncing its data in its place */
	backupPathOf: (identifier: string) => string | null = () => null;

	readonly #answers = new Map<number, { resolve: (reply: Record<string, unknown>) => void; reject: (e: Error) => void }>();
	/** Changes to one phone, one after the other */
	readonly #queues = new Map<number, Promise<unknown>>();
	readonly #starting = new Set<string>();
	/** Counts `stopAll`s: a serve that started before one doesn't count any more */
	#generation = 0;
	readonly #backend: Backend;
	readonly #standIns: StandIns | null;
	/** This PC in each served app (as phones and PCs know it) */
	#selves: Record<string, DeviceInfo> = {};

	#standInApp(app: InstalledApp): StandInApp {
		return { identifier: app.identifier, name: app.name, self: this.#selves[app.identifier]!, backupPath: () => this.backupPathOf(app.identifier) };
	}

	constructor(backend: Backend = { invoke: tauriInvoke, listen: tauriListen }, standIns: StandIns | null = null) {
		this.#backend = backend;
		this.#standIns = standIns;
	}

	async start(): Promise<() => void> {
		const stops = await Promise.all([
			this.#backend.listen<PhoneEvent>('keel-phone', ({ payload }) => this.#event(payload)),
			this.#backend.listen<string>('keel-phone-released', ({ payload }) => this.#released(payload)),
			// (the app's other PCs, connected to Keel in its place: only their sync, which runs in `StandIns`)
			this.#backend.listen<PhoneEvent>('keel-pc', ({ payload: e }) => {
				if (e.event === 'connected') this.#standIns?.connected(e.identifier, e.conn, e.phoneId ?? '', 'pc');
				else if (e.event === 'message') this.#standIns?.message(e.identifier, e.conn, e.text ?? '', 'pc');
				else this.#standIns?.closed(e.identifier, e.conn, 'pc');
			}),
		]);
		return () => {
			stops.forEach((stop) => stop());
			void this.stopAll();
		};
	}

	session(identifier: string, phoneId: string): PhoneSession | null {
		return this.sessions.find((s) => s.identifier === identifier && s.phoneId === phoneId) ?? null;
	}

	/** Answers phones for each of these apps that's closed and synced (and not yet answered for) */
	async serve(apps: readonly InstalledApp[]): Promise<void> {
		// (an app served already whose data Keel couldn't sync: tried again)
		for (const app of apps) if (this.serving[app.identifier] && this.#selves[app.identifier]) void this.#standIns?.start(this.#standInApp(app));
		await Promise.all(
			apps
				.filter((a) => a.state === 'closed' && a.deviceId !== null && !a.error && !this.serving[a.identifier] && !this.#starting.has(a.identifier))
				.map(async (app) => {
					this.#starting.add(app.identifier);
					const generation = this.#generation;
					// (the app's other PCs may connect before the answer below arrives)
					this.#standIns?.prepare(app.identifier);
					try {
						const info = await this.#backend.invoke<{ address: string; deviceId: string; name: string }>('keel_phones_serve', { identifier: app.identifier });
						// (Connect was turned off meanwhile)
						if (generation !== this.#generation) {
							await this.#standIns?.stop(app.identifier);
							await this.#backend.invoke('keel_phones_stop', { identifier: app.identifier }).catch(() => undefined);
							return;
						}
						this.serving = { ...this.serving, [app.identifier]: info.address };
						const { [app.identifier]: _, ...rest } = this.problems;
						this.problems = rest;
						log.info('keel', `Answering phones for ${app.name} at ${info.address}`);
						this.#selves = { ...this.#selves, [app.identifier]: { id: info.deviceId, name: info.name, kind: 'pc' } };
						void this.#standIns?.start(this.#standInApp(app));
					} catch (e) {
						void this.#standIns?.stop(app.identifier);
						const problem = errorMessage(e);
						if (this.problems[app.identifier] !== problem) log.warn('keel', `Can’t answer phones for ${app.name}: ${problem}`);
						this.problems = { ...this.problems, [app.identifier]: problem };
					} finally {
						this.#starting.delete(app.identifier);
					}
				}),
		);
	}

	/** Stops answering phones for every app */
	async stopAll(): Promise<void> {
		this.#generation++;
		const identifiers = Object.keys(this.serving);
		this.serving = {};
		this.problems = {};
		this.#drop(() => true);
		// (Keel still holds the apps' locks: a backup that's due is written)
		await Promise.all(identifiers.map((identifier) => this.#standIns?.stop(identifier, { flush: true })));
		await Promise.all(identifiers.map((identifier) => this.#backend.invoke('keel_phones_stop', { identifier }).catch(() => undefined)));
	}

	/** Stops answering phones for one app (Keel syncs for it from now on: its ports are needed) */
	async stopOne(identifier: string): Promise<void> {
		if (!this.serving[identifier]) return;
		const { [identifier]: _, ...rest } = this.serving;
		this.serving = rest;
		this.#drop((s) => s.identifier === identifier);
		await this.#standIns?.stop(identifier, { flush: true });
		await this.#backend.invoke('keel_phones_stop', { identifier }).catch(() => undefined);
	}

	/** It stopped by itself: the app starts (its server is replaced at the next serve, not stopped here: a newer one may be running already) */
	#released(identifier: string): void {
		log.info('keel', `${identifier} started: Keel no longer answers phones in its place`);
		const { [identifier]: _, ...rest } = this.serving;
		this.serving = rest;
		this.#drop((s) => s.identifier === identifier);
		void this.#standIns?.stop(identifier);
	}

	#drop(which: (s: PhoneSession) => boolean): void {
		for (const s of this.sessions.filter(which)) this.#answers.get(s.conn)?.reject(new Error(`${s.name} isn’t connected any more.`));
		this.sessions = this.sessions.filter((s) => !which(s));
		this.onChange?.();
	}

	#update(conn: number, changes: Partial<PhoneSession>): void {
		this.sessions = this.sessions.map((s) => (s.conn === conn ? { ...s, ...changes } : s));
		this.onChange?.();
	}

	/**
	 * A phone of an app Keel syncs for ("Let Keel sync", nets.svelte.ts), while the app is closed:
	 * its session here, so its settings can be changed (`send`: the app's networking). Its sync is
	 * the stand-in's, fed by NetHub.
	 */
	external(e: PhoneEvent, send: (conn: number, text: string) => Promise<unknown>): void {
		this.#senders.set(e.identifier, send);
		this.#event(e, false);
	}

	/** The app's window took over its phones (it's open): their sessions here end */
	dropApp(identifier: string): void {
		this.#senders.delete(identifier);
		this.#drop((s) => s.identifier === identifier);
	}

	/** How Keel's messages reach an app's phones when it isn't Keel answering in the app's place */
	readonly #senders = new Map<string, (conn: number, text: string) => Promise<unknown>>();

	#event(e: PhoneEvent, served = true): void {
		if (e.event === 'connected') {
			// (the same phone again: the newer connection counts)
			for (const old of this.sessions.filter((s) => s.identifier === e.identifier && s.phoneId === e.phoneId)) {
				if (served) void this.#backend.invoke('keel_phone_close', { identifier: old.identifier, conn: old.conn }).catch(() => undefined);
			}
			this.#drop((s) => s.identifier === e.identifier && s.phoneId === e.phoneId);
			const session: PhoneSession = { identifier: e.identifier, conn: e.conn, phoneId: e.phoneId ?? '', name: e.phoneName ?? 'Phone', pairings: null, dataset: null, profiles: null, renames: false, outdated: false, updates: null };
			this.sessions = [...this.sessions, session];
			log.info('keel', `${session.name} connected to Keel (${e.identifier})`);
			this.onChange?.();
			if (served) this.#standIns?.connected(e.identifier, e.conn, session.phoneId);
			// (what it has; asked again now and then: e.g. an update it found after connecting)
			const ask = (after: number) =>
				setTimeout(() => {
					if (this.session(e.identifier, session.phoneId)?.conn !== e.conn) return;
					void this.change(e.identifier, session.phoneId, {}).catch(() => undefined);
					ask(ASK_AGAIN_MS);
				}, after);
			void this.change(e.identifier, session.phoneId, {}).catch(() => undefined);
			ask(ASK_FIRST_MS);
			return;
		}
		const session = this.sessions.find((s) => s.conn === e.conn && s.identifier === e.identifier);
		if (!session) return;
		if (e.event === 'closed') {
			if (served) this.#standIns?.closed(e.identifier, e.conn);
			log.info('keel', `${session.name} disconnected from Keel (${e.identifier})`);
			this.#drop((s) => s.conn === e.conn && s.identifier === e.identifier);
			return;
		}
		const text = e.text ?? '';
		// (the phone's sync: everything but the answers to Keel's own messages)
		if (served && !text.startsWith('{"type":"keel-done"')) this.#standIns?.message(e.identifier, e.conn, text);
		if (text.startsWith('{"type":"hello"')) {
			// (its data set, also from a phone that can't tell it in its answer)
			try {
				const hello = JSON.parse(text) as { dataset?: unknown; profiles?: { list?: unknown }; device?: { app?: unknown } };
				const app = readAppVersion(hello.device?.app);
				if (app) this.#update(e.conn, { app });
				const dataset = readDataset(hello.dataset);
				if (dataset) this.#update(e.conn, { dataset });
				const profiles = profilesIn(hello.profiles);
				if (profiles) this.#update(e.conn, { profiles });
			} catch {
				// (not for Keel)
			}
		} else if (text.startsWith('{"type":"profiles"')) {
			// (its profiles changed: one made, deleted, renamed)
			try {
				const profiles = profilesIn(JSON.parse(text));
				if (profiles) this.#update(e.conn, { profiles });
			} catch {
				// (not for Keel)
			}
		} else if (text.startsWith('{"type":"keel-done"')) {
			try {
				const reply = JSON.parse(text) as Record<string, unknown>;
				if (typeof reply.error === 'string') throw new Error(reply.error);
				this.#answers.get(e.conn)?.resolve(reply);
			} catch (error) {
				this.#answers.get(e.conn)?.reject(new Error(errorMessage(error)));
			}
		} else if (text.startsWith('{"type":"error"')) {
			this.#update(e.conn, { outdated: true });
			this.#answers.get(e.conn)?.reject(new Error(`Update the app on ${session.name} first: its version can’t take changes from Keel.`));
		}
	}

	/**
	 * Changes a connected phone (an empty change asks what it has) and waits for its answer, which
	 * updates its session. Throws why it failed.
	 */
	change(identifier: string, phoneId: string, change: PhoneChange): Promise<void> {
		const session = this.session(identifier, phoneId);
		if (!session) return Promise.reject(new Error('That phone isn’t connected to Keel.'));
		if (session.outdated) return Promise.reject(new Error(`Update the app on ${session.name} first: its version can’t take changes from Keel.`));
		const conn = session.conn;
		const run = (this.#queues.get(conn) ?? Promise.resolve()).catch(() => undefined).then(() => this.#send(session, change));
		this.#queues.set(conn, run);
		return run;
	}

	async #send(session: PhoneSession, change: PhoneChange): Promise<void> {
		if (!this.sessions.some((s) => s.conn === session.conn)) throw new Error(`${session.name} isn’t connected any more.`);
		const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${session.name} didn’t answer.`)), ANSWER_MS);
			this.#answers.set(session.conn, {
				resolve: (r) => (clearTimeout(timer), resolve(r)),
				reject: (e) => (clearTimeout(timer), reject(e)),
			});
		});
		const message = { type: 'keel', v: 1, from: this.from, add: change.add ?? [], remove: change.remove ?? [], ...(change.name ? { name: change.name } : {}), ...(change.dataset ? { dataset: change.dataset } : {}), ...(change.updates ? { updates: change.updates } : {}) };
		try {
			const send = this.#senders.get(session.identifier);
			if (send) await send(session.conn, JSON.stringify(message));
			else await this.#backend.invoke('keel_phone_send', { identifier: session.identifier, conn: session.conn, text: JSON.stringify(message) });
			const answer = await reply;
			const device = answer.device as { name?: unknown } | undefined;
			const pairings = (Array.isArray(answer.pairings) ? answer.pairings : []).filter((p): p is PhonePairing => typeof p?.pcId === 'string' && typeof p?.name === 'string');
			this.#update(session.conn, {
				pairings: pairings.map((p) => ({ pcId: p.pcId, name: p.name })),
				renames: device !== undefined,
				...(typeof device?.name === 'string' ? { name: device.name } : {}),
				...('dataset' in answer ? { dataset: readDataset(answer.dataset) } : {}),
				updates: answer.updates === 'auto' || answer.updates === 'ask' ? answer.updates : null,
				...(readAppVersion(answer.app) ? { app: readAppVersion(answer.app) } : {}),
			});
			if (change.updates && answer.updates !== change.updates) throw new Error(`Update the app on ${session.name} first: its version can’t take its Updates choice from Keel.`);
			if ((change.name || change.dataset) && device === undefined) throw new Error(`Update the app on ${session.name} first: its version can’t be renamed from Keel.`);
			// (it answers what it has: what it didn't take shows)
			const has = new Set(pairings.map((p) => p.pcId));
			if (change.remove?.some((id) => has.has(id))) throw new Error(`${session.name} kept a PC it was asked to remove.`);
			if (change.add?.some((p) => !has.has(String(p['pcId'])))) {
				// (a PC handed over without a token: a phone from before asking drops it)
				const handed = change.add.some((p) => !p['token']);
				throw new Error(handed ? `Update the app on ${session.name} first: its version can’t ask a PC.` : `${session.name} didn’t take the PC.`);
			}
			const dataset = readDataset(answer.dataset);
			if (change.dataset && (dataset?.id !== change.dataset.id || dataset.name !== change.dataset.name)) throw new Error(`${session.name} has another data set now: nothing was renamed.`);
		} finally {
			this.#answers.delete(session.conn);
		}
	}
}
