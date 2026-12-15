/**
 * A fake `RTCPeerConnection` for the phone side in Node: no network, the PC's side of the
 * connection is the test's (`FakePc`). It records what the phone puts on the wire: the data
 * channel's label, the SDP answer it made from the pairing code, and every frame it sends.
 */
import { Reassembler, splitFrames } from 'keel/sync';

/** The PC on the other end */
export class FakePc {
	/** Every connection the phone opened, in order */
	readonly connections: FakePeerConnection[] = [];
	/** The answer to the phone's first message (null: no answer) */
	reply: (first: Record<string, unknown>) => Record<string, unknown> | null = (first) => ({ t: 'ok', id: '00000000000000aa', name: 'Desk', ...(first['t'] === 'pair' ? { token: 'ab'.repeat(32) } : {}) });
	/** Fail connecting (the PC can't be reached) */
	unreachable = false;
	/** Addresses (IPs) that can't be reached: a connection offered only those never opens */
	readonly unreachableIps = new Set<string>();
	/** The PC that answers a connection offered these addresses (its answer's candidates): its id in the reply (default: `reply`'s) */
	idFor: ((answer: string) => string | null) | null = null;

	install(): void {
		const pc = this;
		globalThis.RTCPeerConnection = class extends FakePeerConnection {
			constructor() {
				super(pc);
			}
		} as never;
	}
}

class FakeChannel {
	readyState: RTCDataChannelState = 'connecting';
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onbufferedamountlow: (() => void) | null = null;

	constructor(
		readonly label: string,
		readonly options: RTCDataChannelInit,
		private readonly connection: FakePeerConnection,
	) {}

	send(frame: string): void {
		this.connection.frames.push(frame);
		this.connection.receive(frame);
	}

	close(): void {
		if (this.readyState === 'closed') return;
		this.readyState = 'closed';
		this.onclose?.();
	}
}

export class FakePeerConnection {
	channel: FakeChannel | null = null;
	/** The answer the phone made from the pairing code */
	answer: string | null = null;
	offer = 'v=0\r\no=- 4 2 IN IP4 127.0.0.1\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n';
	/** Frames the phone sent */
	readonly frames: string[] = [];
	/** Messages the phone sent (put back together) */
	readonly messages: string[] = [];
	connectionState: RTCPeerConnectionState = 'new';
	onconnectionstatechange: (() => void) | null = null;
	readonly #reassembler = new Reassembler(Infinity);
	#authenticated = false;

	constructor(readonly pc: FakePc) {
		pc.connections.push(this);
	}

	createDataChannel(label: string, options: RTCDataChannelInit): FakeChannel {
		return (this.channel = new FakeChannel(label, options, this));
	}

	async createOffer(): Promise<RTCSessionDescriptionInit> {
		return { type: 'offer', sdp: this.offer };
	}

	async setLocalDescription(): Promise<void> {}

	async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.answer = description.sdp ?? null;
		if (this.pc.unreachable) return;
		const ips = [...(this.answer ?? '').matchAll(/^a=candidate:\S+ \d+ udp \d+ (\S+) /gm)].map((m) => m[1]!);
		if (ips.length > 0 && ips.every((ip) => this.pc.unreachableIps.has(ip))) return;
		setTimeout(() => {
			if (!this.channel || this.channel.readyState !== 'connecting') return;
			this.channel.readyState = 'open';
			this.connectionState = 'connected';
			this.channel.onopen?.();
		}, 0);
	}

	receive(frame: string): void {
		const message = this.#reassembler.push(frame);
		if (message === null) return;
		this.messages.push(message);
		if (this.#authenticated) return;
		const answered = this.pc.reply(JSON.parse(message) as Record<string, unknown>);
		if (!answered) return;
		const id = this.pc.idFor?.(this.answer ?? '');
		const reply = id ? { ...answered, id } : answered;
		this.#authenticated = reply['t'] === 'ok';
		setTimeout(() => this.deliver(JSON.stringify(reply)), 0);
	}

	/** Sends the phone a message from the PC */
	deliver(message: string): void {
		for (const frame of splitFrames(message)) this.channel?.onmessage?.({ data: frame });
	}

	close(): void {
		this.connectionState = 'closed';
		this.channel?.close();
	}
}
