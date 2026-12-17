/**
 * A phone's (or a browser's) connection to a PC's desktop app: WebRTC without a signaling server.
 * The PC's side of the handshake is built from what the pairing QR code holds (see the app's
 * `src-tauri/src/sync/endpoint.rs`): its address, ICE credentials and certificate fingerprint.
 * The browser checks that fingerprint during the DTLS handshake, so only that PC can answer. No
 * STUN/TURN servers: the PC's addresses on the home network and Tailscale, all offered at once
 * (best first; the browser keeps the best that works). The first message proves who the phone is
 * (pairing secret or token); after the PC's "ok", sync messages flow.
 *
 * All of it is on the wire to a desktop app that may be an older version: the answer (`answerFor`),
 * the first message and the reply stay exactly as they are (tests/sync/ pins them).
 */
import { Reassembler, splitFrames } from './framing';
import type { SyncNames } from './options';
import { splitAddress, type KnownEntry } from './addresses';
import type { PcAddress } from './pairing-code';

/** Messages carry the whole data (e.g. about 3 MB for 10 habits over 10 years of daily entries, 5 MB at 20 000 transactions) */
const MESSAGE_LIMIT = 256 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
/** A connection that stays "disconnected" this long counts as lost (the PC may have dropped it) */
const DISCONNECTED_MS = 5_000;
/** Send more frames only while less than this is waiting in the browser's buffer */
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

/** `known` (auth and ask, since 2026-12-16): what this device knows of its other PCs' addresses (addresses.ts `KnownEntry`) */
export type FirstMessage = { t: 'pair'; secret: string; id: string; name: string } | { t: 'auth'; id: string; token: string; name: string; known?: readonly KnownEntry[] } | { t: 'ask'; id: string; name: string; known?: readonly KnownEntry[] };
/** `refusal` (to a phone that asked, since 2026-12-11): "refused" by the user, "removed" earlier, "busy".
 * `addresses` (since 2026-12-13): where the PC can be reached ("ip:port", home network and Tailscale).
 * `known` (since 2026-12-16): what the PC knows of its other PCs' addresses (addresses.ts `readKnown`) */
export type Reply = { t: 'ok'; id: string; name: string; token?: string; addresses?: unknown; via?: unknown; reach?: unknown; known?: unknown } | { t: 'denied'; reason: string; refusal?: string };

/** How long the PC's user has to answer a phone asking (the PC waits 120 s) */
const ASK_TIMEOUT_MS = 130_000;

/**
 * The first message of a phone that has a PC's address and key but no token (it was handed the PC,
 * e.g. by Keel's desktop app): it asks to sync, and the PC's user accepts once both show the same
 * code (since 2026-12-11)
 */
export function askMessage(id: string, name: string, known: readonly KnownEntry[] = []): FirstMessage {
	return fitted({ t: 'ask', id, name, ...(known.length ? { known } : {}) });
}

/** What every PC's version reads of a first message (the crate's `AUTH_MESSAGE_LIMIT`, also before `known`) */
const FIRST_MESSAGE_LIMIT = 4 * 1024;

/**
 * A first message cut to what every PC reads: the oldest removed addresses in `known` go first,
 * then whole entries from the end (the crate's `pcs::fitted` does the same for PCs)
 */
export function fitted<M extends FirstMessage>(message: M): M {
	if (!('known' in message) || !message.known) return message;
	const budget = FIRST_MESSAGE_LIMIT - 256;
	const known = message.known.map((e) => ({ ...e, ips: [...e.ips] }));
	const size = () => new TextEncoder().encode(JSON.stringify({ ...message, known })).length;
	while (known.length > 0 && size() > budget) {
		let found: { at: number; entry: { ips: unknown[] }; i: number } | null = null;
		for (const entry of known) {
			for (const [i, ip] of entry.ips.entries()) if (ip.gone !== undefined && (!found || ip.gone < found.at)) found = { at: ip.gone, entry, i };
		}
		// (a present address keeps its place, only its older removal goes)
		if (found) {
			const ip = found.entry.ips[found.i] as { seen: number; gone?: number };
			if (ip.seen > 0) {
				const { gone: _, ...rest } = ip;
				found.entry.ips[found.i] = rest;
			} else found.entry.ips.splice(found.i, 1);
		}
		else known.pop();
	}
	if (known.length === 0) {
		const { known: _, ...rest } = message;
		return rest as M;
	}
	return { ...message, known };
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

/** The code a phone asking and the PC both show (the PC's `endpoint::ask_code`) */
export async function askCode(channelLabel: string, phoneId: string, pc: { pcId: string; fingerprint: string }, phoneNonce: string, pcNonce: string): Promise<string> {
	const hash = await sha256Hex(`${channelLabel}-ask-v1|${phoneId}|${pc.pcId}|${pc.fingerprint}|${phoneNonce}|${pcNonce}`);
	const n = parseInt(hash.slice(0, 8), 16) % 1_000_000;
	return `${String(Math.floor(n / 1000)).padStart(3, '0')} ${String(n % 1000).padStart(3, '0')}`;
}

/** The first message when pairing: the one-time secret from the QR code (field order as it always was) */
export function pairMessage(secret: string, id: string, name: string): FirstMessage {
	return { t: 'pair', secret, id, name };
}

/** The first message of a paired phone: the token the PC gave it when pairing */
export function authMessage(id: string, token: string, name: string, known: readonly KnownEntry[] = []): FirstMessage {
	return fitted({ t: 'auth', id, token, name, ...(known.length ? { known } : {}) });
}

export interface PcLink {
	/** The PC's answer to the first message (always "ok" here: a refusal throws) */
	readonly reply: Reply & { t: 'ok' };
	/** The PC's address the connection is over ("ip:port"; null if the browser doesn't say) */
	readonly address: string | null;
	send(text: string): void;
	close(): void;
	readonly closed: boolean;
	/** Why the connection ended (for the log), once it did */
	readonly closeReason: string | null;
	/** Messages received before this is set are kept until then */
	onMessage: ((text: string) => void) | null;
	/** Called once when the connection ends (right away if it already did) */
	onClose: (() => void) | null;
}

export class LinkError extends Error {
	/** For the log: how each address fared (e.g. "100.64.0.3:47680 failed, 192.168.1.20:47680 waiting"), when it couldn't be reached */
	tried?: string;
}

/** A refusal of a phone that asked: why (the PC's user refused it, or removed it earlier) */
export class RefusedError extends LinkError {
	readonly refusal: 'refused' | 'removed';
	constructor(refusal: 'refused' | 'removed', message: string) {
		super(message);
		this.refusal = refusal;
	}
}

/** An address to offer for a PC: its IP and port */
export interface Candidate {
	readonly ip: string;
	readonly port: number;
}

/**
 * The PC's side of the handshake (an SDP answer) made from its address, for the browser's offer.
 * `candidates`: all its addresses, best first (else just `pc`'s); the browser tries them all and
 * keeps the best that works (each gets a lower ICE priority than the one before).
 */
export function answerFor(pc: PcAddress, offerSdp: string, candidates: readonly Candidate[] = []): string {
	const mid = /^a=mid:(\S+)/m.exec(offerSdp)?.[1] ?? '0';
	const fingerprint = pc.fingerprint.toUpperCase().match(/../g)!.join(':');
	return [
		'v=0',
		'o=- 1 2 IN IP4 127.0.0.1',
		's=-',
		't=0 0',
		'a=ice-lite',
		`a=group:BUNDLE ${mid}`,
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'c=IN IP4 0.0.0.0',
		`a=mid:${mid}`,
		`a=ice-ufrag:${pc.ufrag}`,
		`a=ice-pwd:${pc.pass}`,
		`a=fingerprint:sha-256 ${fingerprint}`,
		'a=setup:passive',
		'a=sctp-port:5000',
		'a=max-message-size:262144',
		// (host type 126, local preference 65535 down, component 1: the first is 2130706431, as always)
		...(candidates.length > 0 ? candidates : [pc]).map((c, i) => `a=candidate:${i + 1} 1 udp ${126 * 2 ** 24 + (65535 - i) * 256 + 255} ${c.ip} ${c.port} typ host`),
		'a=end-of-candidates',
		'',
	].join('\r\n');
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new LinkError(message)), ms)))]).finally(() => clearTimeout(timer));
}

/**
 * Connects to a PC and sends the first message. Throws `LinkError` if it can't be reached or
 * refuses, or `abort` fired (then the attempt stops right away). `names`: the app's data channel
 * label, and its name for the messages.
 */
export async function connectToPc(
	pc: PcAddress,
	first: FirstMessage,
	names: Pick<SyncNames, 'channelLabel' | 'appName'>,
	abort?: AbortSignal,
	/** Asking (`askMessage`): the PC that's asked (its id) and where the code goes once both show it */
	asking?: { readonly pcId: string; readonly onCode: (code: string) => void },
	/** All the PC's addresses, best first (else just `pc`'s) */
	candidates: readonly Candidate[] = [],
): Promise<PcLink> {
	if (abort?.aborted) throw new LinkError('Stopped.');
	if (typeof RTCPeerConnection === 'undefined') throw new LinkError('This browser doesn’t support WebRTC.');
	// no STUN/TURN servers: only the local network
	const peer = new RTCPeerConnection({ iceServers: [] });
	const channel = peer.createDataChannel(names.channelLabel, { negotiated: true, id: 0 });
	channel.bufferedAmountLowThreshold = LOW_WATER;
	const reassembler = new Reassembler(MESSAGE_LIMIT);
	const outbox: string[] = [];
	let closed = false;
	let closeReason: string | null = null;
	let replyResolve: ((reply: Reply) => void) | null = null;
	let replyReject: ((error: Error) => void) | null = null;
	let authenticated = false;
	/** Messages that arrive before a handler is set */
	const early: string[] = [];
	let messageHandler: ((text: string) => void) | null = null;
	let closeHandler: (() => void) | null = null;
	let disconnectedTimer: ReturnType<typeof setTimeout> | undefined;

	const link: PcLink = {
		reply: undefined as never,
		address: null,
		send(text) {
			if (closed) return;
			outbox.push(...splitFrames(text));
			pump();
		},
		close() {
			shutdown('closed here');
		},
		get closed() {
			return closed;
		},
		get closeReason() {
			return closeReason;
		},
		get onMessage() {
			return messageHandler;
		},
		set onMessage(handler) {
			messageHandler = handler;
			if (handler) for (const m of early.splice(0)) handler(m);
		},
		get onClose() {
			return closeHandler;
		},
		set onClose(handler) {
			closeHandler = handler;
			if (handler && closed && authenticated) handler();
		},
	};

	function pump() {
		while (outbox.length > 0 && channel.readyState === 'open' && channel.bufferedAmount < HIGH_WATER) channel.send(outbox.shift()!);
	}

	function shutdown(reason: string) {
		if (closed) return;
		closed = true;
		closeReason = reason;
		clearTimeout(disconnectedTimer);
		replyReject?.(new LinkError('The connection closed.'));
		channel.close();
		peer.close();
		if (authenticated) closeHandler?.();
	}

	abort?.addEventListener('abort', () => shutdown('stopped'), { once: true });
	channel.onbufferedamountlow = pump;
	channel.onclose = () => shutdown('the data channel closed');
	peer.onconnectionstatechange = () => {
		const state = peer.connectionState;
		if (state === 'failed' || state === 'closed') return shutdown(`the connection ${state === 'failed' ? 'failed' : 'closed'}`);
		clearTimeout(disconnectedTimer);
		// (it may recover by itself; if not, it's gone: reconnecting is quicker than waiting)
		if (state === 'disconnected') disconnectedTimer = setTimeout(() => shutdown(`disconnected for ${DISCONNECTED_MS / 1000} s`), DISCONNECTED_MS);
	};
	channel.onmessage = (event) => {
		if (typeof event.data !== 'string') return shutdown('a binary message arrived');
		let message: string | null;
		try {
			message = reassembler.push(event.data);
		} catch (e) {
			return shutdown(`an unreadable frame arrived (${e instanceof Error ? e.message : String(e)})`);
		}
		if (message === null) return;
		if (!authenticated) {
			try {
				replyResolve?.(JSON.parse(message) as Reply);
			} catch {
				shutdown('the PC’s answer was unreadable');
			}
			return;
		}
		if (messageHandler) messageHandler(message);
		else early.push(message);
	};

	try {
		const opened = new Promise<void>((resolve, reject) => {
			channel.onopen = () => resolve();
			channel.onerror = () => reject(new LinkError('The connection failed.'));
			abort?.addEventListener('abort', () => reject(new LinkError('Stopped.')), { once: true });
		});
		const offer = await peer.createOffer();
		await peer.setLocalDescription(offer);
		await peer.setRemoteDescription({ type: 'answer', sdp: answerFor(pc, offer.sdp ?? '', candidates) });
		try {
			await withTimeout(opened, CONNECT_TIMEOUT_MS, `The PC can’t be reached. Is ${names.appName} running there, and is this device on the same network?`);
		} catch (e) {
			if (e instanceof LinkError) e.tried = (await pairStates(peer)) ?? undefined;
			throw e;
		}
		const address = await selectedAddress(peer);

		const next = (message: unknown, ms: number) =>
			withTimeout(
				new Promise<Reply>((resolve, reject) => {
					replyResolve = resolve;
					replyReject = reject;
					if (message !== null) link.send(JSON.stringify(message));
				}),
				ms,
				'The PC didn’t answer.',
			);
		let reply = await next(first, CONNECT_TIMEOUT_MS);
		if (first.t === 'ask' && asking && (reply as { t: string }).t === 'ask') {
			// the PC committed to its number; ours goes now, then it reveals its own
			const commit = (reply as unknown as { commit?: unknown }).commit;
			if (typeof commit !== 'string' || (reply as unknown as { id?: unknown }).id !== asking.pcId) throw new LinkError('The PC answered strangely.');
			const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
			const reveal = (await next({ t: 'nonce', nonce }, CONNECT_TIMEOUT_MS)) as unknown as { t?: unknown; nonce?: unknown };
			if (reveal.t !== 'reveal' || typeof reveal.nonce !== 'string' || (await sha256Hex(reveal.nonce)) !== commit) throw new LinkError('The PC answered strangely.');
			asking.onCode(await askCode(names.channelLabel, first.id, { pcId: asking.pcId, fingerprint: pc.fingerprint.toLowerCase() }, nonce, reveal.nonce));
			reply = await next(null, ASK_TIMEOUT_MS);
		}
		replyResolve = replyReject = null;
		if (reply.t === 'denied' && (reply.refusal === 'refused' || reply.refusal === 'removed')) throw new RefusedError(reply.refusal, reply.reason);
		// (a PC from before asking can't read the request: it says so in no way of its own)
		if (first.t === 'ask' && reply.t === 'denied' && reply.refusal === undefined) throw new LinkError(`It can’t accept this device yet: update ${names.appName} there, or pair with its code.`);
		if (reply.t !== 'ok') throw new LinkError(reply.t === 'denied' && typeof reply.reason === 'string' ? reply.reason : 'The PC refused the connection.');
		if (typeof reply.id !== 'string' || typeof reply.name !== 'string') throw new LinkError('The PC answered strangely.');
		authenticated = true;
		// (the PC says which of its addresses it was reached at, since 2026-12-14: browsers may not say)
		const via = typeof reply.via === 'string' && splitAddress(reply.via) ? reply.via : null;
		Object.assign(link, { reply, address: via ?? address });
		return link;
	} catch (e) {
		shutdown('connecting failed');
		throw e instanceof LinkError ? e : new LinkError(`The connection failed: ${e instanceof Error ? e.message : String(e)}`);
	}
}

/** The PC's address the browser picked ("ip:port"), from its statistics (null if they don't say) */
/** How the checks of each of the PC's addresses fared (null: the browser doesn't say) */
async function pairStates(peer: RTCPeerConnection): Promise<string | null> {
	try {
		const stats = await peer.getStats();
		const states = new Map<string, string>();
		stats.forEach((r: { type?: string; remoteCandidateId?: string; state?: string }) => {
			if (r.type !== 'candidate-pair' || !r.remoteCandidateId) return;
			const remote = stats.get(r.remoteCandidateId) as { address?: string; ip?: string; port?: number } | undefined;
			const ip = remote?.address ?? remote?.ip;
			if (!ip || !remote?.port) return;
			const address = `${ip}:${remote.port}`;
			// (one pair per local address of this device: the best state counts)
			const rank = (state: string | undefined) => ['succeeded', 'in-progress', 'waiting', 'frozen', 'failed'].indexOf(state ?? '');
			const old = states.get(address);
			if (old === undefined || (rank(r.state) >= 0 && (rank(old) < 0 || rank(r.state) < rank(old)))) states.set(address, r.state ?? 'unknown');
		});
		return states.size > 0 ? [...states].map(([address, state]) => `${address} ${state}`).join(', ') : null;
	} catch {
		return null;
	}
}

async function selectedAddress(peer: RTCPeerConnection): Promise<string | null> {
	try {
		const stats = await peer.getStats();
		let pairId: string | undefined;
		stats.forEach((r: { type?: string; selectedCandidatePairId?: string; selected?: boolean; nominated?: boolean; state?: string; id?: string }) => {
			if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
		});
		// (Firefox has no transport entry: its pair says it's selected)
		if (!pairId)
			stats.forEach((r: { type?: string; selected?: boolean; nominated?: boolean; state?: string; id?: string }) => {
				if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pairId ??= r.id;
			});
		const pair = pairId ? (stats.get(pairId) as { remoteCandidateId?: string } | undefined) : undefined;
		const remote = pair?.remoteCandidateId ? (stats.get(pair.remoteCandidateId) as { address?: string; ip?: string; port?: number } | undefined) : undefined;
		const ip = remote?.address ?? remote?.ip;
		return ip && remote?.port ? `${ip}:${remote.port}` : null;
	} catch {
		return null;
	}
}
