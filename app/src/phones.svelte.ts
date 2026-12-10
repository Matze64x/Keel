/**
 * Giving a phone other PCs: Keel answers phones in this PC's app's place (the app is closed), and
 * when the chosen phone connects (its app open, sync on):
 * 1. Keel asks it what it has (a `keel` message that changes nothing); a phone too old to know the
 *    message fails its session instead (`error`), and nothing is changed anywhere;
 * 2. for each ticked PC the phone doesn't have yet, that PC's Keel adds the phone with a new
 *    token's hash first (`link-phone`), so the phone is accepted there from its first connection;
 *    a PC the phone already has keeps its token (never replaced: the phone would be locked out if
 *    the new one didn't reach it);
 * 3. the phone gets those PCs with their tokens; unticked PCs are taken from the phone, and the
 *    phone from them. Then Keel closes the connection and stops answering for the app.
 * Waiting for the phone ends after `WAIT_MS` (the app may want its port back).
 *
 * To the phone (keel/sync, phone side): { type: 'keel', v: 1, from, add: [pairing], remove: [pcId] };
 * it answers { type: 'keel-done', v: 1, pairings: [{ pcId, name, fingerprint }] } (or `error`).
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { errorMessage } from 'keel/ui';
import type { Device, InstalledApp } from './apps';
import type { Backend, KeelNet, Other } from './net.svelte';

/** How long Keel answers for the app waiting for the phone */
export const WAIT_MS = 3 * 60_000;
/** How long giving may take once the phone connected */
export const GIVE_MS = 60_000;

interface PhoneEvent {
	identifier: string;
	event: 'connected' | 'message' | 'closed';
	conn: number;
	phoneId?: string;
	phoneName?: string;
	text?: string;
}

export type HandoffState =
	| { readonly step: 'waiting' }
	| { readonly step: 'giving' }
	| { readonly step: 'done'; readonly knows: readonly string[]; readonly failed: readonly string[] }
	| { readonly step: 'failed'; readonly error: string };

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text: string): Promise<string> {
	return hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** A new token for a phone (as the apps' endpoint makes them: 32 random bytes, hex) */
export function newToken(): string {
	return hexOf(crypto.getRandomValues(new Uint8Array(32)));
}

type PhonePairing = { readonly pcId: string; readonly name: string };

export class PhoneHandoff {
	state = $state.raw<HandoffState>({ step: 'waiting' });
	#stopListening: (() => void) | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#conn: number | null = null;
	/** Waiting for the phone's answer: what it has (1), or the change applied (3) */
	#answer: ((pairings: PhonePairing[]) => void) | null = null;
	#failedAnswer: ((error: string) => void) | null = null;
	readonly #failed: string[] = [];
	readonly #backend: Backend;
	readonly app: InstalledApp;
	readonly phone: Device;
	readonly choices: readonly { readonly other: Other; readonly give: boolean }[];
	readonly net: KeelNet;

	constructor(
		app: InstalledApp,
		phone: Device,
		/** The other PCs' copies, and whether the phone should have each */
		choices: readonly { readonly other: Other; readonly give: boolean }[],
		net: KeelNet,
		backend: Backend = { invoke: tauriInvoke, listen: tauriListen },
	) {
		this.app = app;
		this.phone = phone;
		this.choices = choices;
		this.net = net;
		this.#backend = backend;
	}

	/** Starts answering phones for the app; resolves once it does (throws if it can't, e.g. the app is open) */
	async start(): Promise<void> {
		this.#stopListening = await this.#backend.listen<PhoneEvent>('keel-phone', ({ payload }) => {
			if (payload.identifier === this.app.identifier) this.#event(payload);
		});
		try {
			await this.#backend.invoke('keel_phones_serve', { identifier: this.app.identifier });
		} catch (e) {
			this.stop();
			throw new Error(errorMessage(e));
		}
		this.#timer = setTimeout(() => {
			if (this.state.step === 'waiting') this.#fail(`${this.phone.name} didn’t connect. Try again.`);
		}, WAIT_MS);
	}

	/** Stops answering phones (the app may start again) */
	stop(): void {
		clearTimeout(this.#timer);
		this.#stopListening?.();
		this.#stopListening = null;
		void this.#backend.invoke('keel_phones_stop', { identifier: this.app.identifier }).catch(() => undefined);
	}

	#fail(error: string): void {
		this.state = { step: 'failed', error };
		this.#failedAnswer?.(error);
		if (this.#conn !== null) void this.#backend.invoke('keel_phone_close', { identifier: this.app.identifier, conn: this.#conn }).catch(() => undefined);
		this.stop();
	}

	#send(message: unknown) {
		return this.#backend.invoke('keel_phone_send', { identifier: this.app.identifier, conn: this.#conn, text: JSON.stringify(message) });
	}

	/** Sends the phone a change and waits for its answer (what it has then) */
	#ask(add: Record<string, unknown>[], remove: string[]): Promise<PhonePairing[]> {
		const answer = new Promise<PhonePairing[]>((resolve, reject) => {
			this.#answer = resolve;
			this.#failedAnswer = (error) => reject(new Error(error));
		});
		void this.#send({ type: 'keel', v: 1, from: this.app.deviceName ?? 'PC', add, remove }).catch((e: unknown) => this.#fail(errorMessage(e)));
		return answer;
	}

	#event(e: PhoneEvent): void {
		if (e.event === 'connected') {
			// (another paired phone, or this one again while giving: not now)
			if (e.phoneId !== this.phone.id || this.state.step !== 'waiting') {
				void this.#backend.invoke('keel_phone_close', { identifier: this.app.identifier, conn: e.conn }).catch(() => undefined);
				return;
			}
			this.#conn = e.conn;
			this.state = { step: 'giving' };
			// (a phone that stays connected but doesn't answer)
			clearTimeout(this.#timer);
			this.#timer = setTimeout(() => {
				if (this.state.step === 'giving') this.#fail(`${this.phone.name} didn’t answer. Try again.`);
			}, GIVE_MS);
			void this.#give();
			return;
		}
		if (e.conn !== this.#conn) return;
		if (e.event === 'closed') {
			if (this.state.step === 'giving') this.#fail(`${this.phone.name} closed the connection. Try again.`);
			return;
		}
		const text = e.text ?? '';
		if (text.startsWith('{"type":"keel-done"')) {
			try {
				const done = JSON.parse(text) as { pairings?: PhonePairing[]; error?: string };
				if (done.error) throw new Error(done.error);
				this.#answer?.(Array.isArray(done.pairings) ? done.pairings : []);
			} catch (error) {
				this.#fail(errorMessage(error));
			}
		} else if (text.startsWith('{"type":"error"')) {
			// (a phone from before Keel gave pairings: its sync refused Keel's message)
			this.#fail(`Update ${this.app.name} on ${this.phone.name} first: its version can’t take PCs from Keel.`);
		}
	}

	/** Asks the phone what it has, gets the PCs ready that it lacks, then gives them */
	async #give(): Promise<void> {
		let has: PhonePairing[];
		try {
			has = await this.#ask([], []);
		} catch {
			return;
		}
		const add: Record<string, unknown>[] = [];
		const remove: string[] = [];
		for (const { other, give } of this.choices) {
			// (failed meanwhile, e.g. the phone went away: nothing more is changed)
			if (this.state.step !== 'giving') return;
			const theirs = other.theirs;
			if (!theirs.deviceId) continue;
			// (a PC that forgot the phone doesn't accept its token any more: it gets a new one)
			const phoneHasIt = has.some((p) => p.pcId === theirs.deviceId) && (theirs.givesPhones === false || theirs.phones.includes(this.phone.id));
			try {
				if (give && !phoneHasIt) {
					if (theirs.givesPhones === false) throw new Error(`update Keel on ${other.peer.name} first`);
					if (!theirs.fingerprint || !theirs.udpPort || !theirs.iceUfrag || !theirs.icePass || !other.peer.ip) throw new Error(`${other.peer.name} isn’t reachable on the network`);
					const token = newToken();
					await this.net.request(other.peer.id, { t: 'link-phone', identifier: this.app.identifier, phone: { id: this.phone.id, name: this.phone.name, tokenHash: await sha256(token) } });
					add.push({ pcId: theirs.deviceId, name: theirs.deviceName ?? other.peer.name, ip: other.peer.ip, port: theirs.udpPort, ufrag: theirs.iceUfrag, pass: theirs.icePass, fingerprint: theirs.fingerprint, token });
				} else if (!give) {
					if (theirs.phones.includes(this.phone.id)) await this.net.request(other.peer.id, { t: 'unlink-phone', identifier: this.app.identifier, phoneId: this.phone.id });
					if (phoneHasIt) remove.push(theirs.deviceId);
				}
			} catch (e) {
				this.#failed.push(`${other.peer.name}: ${errorMessage(e)}`);
			}
		}
		if (this.state.step !== 'giving') return;
		let now: PhonePairing[];
		try {
			now = add.length || remove.length ? await this.#ask(add, remove) : has;
		} catch {
			return;
		}
		clearTimeout(this.#timer);
		this.state = { step: 'done', knows: now.map((p) => p.name), failed: [...this.#failed] };
		if (this.#conn !== null) void this.#backend.invoke('keel_phone_close', { identifier: this.app.identifier, conn: this.#conn }).catch(() => undefined);
		this.stop();
	}
}
