/**
 * Two Keels on two fake PCs for the app's tests: their desktop sides (the keel crate's sync commands
 * and events, and Keel's own commands) are in memory, the connection between them passes the
 * messages through.
 */
import type { InstalledApp } from '../src/apps';
import { KeelNet, othersOf, type Backend, type LocalApps, type OtherPc, type OtherPhone, type SharedState } from '../src/net.svelte';

export const settle = async () => {
	for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
};

/** One PC: its Discipline (in memory), its Keel and a fake desktop side */
export class Pc {
	discipline: InstalledApp;
	readonly listeners = new Map<string, ((e: { payload: unknown }) => void)[]>();
	other: Pc | null = null;
	/** Makes this PC's app refuse changes (open) */
	open = false;
	readonly net: KeelNet;
	/** The fake desktop side (for other parts of the app under test) */
	backend!: Backend;
	/** What this PC's Keel shares besides its apps (a test sets its own) */
	shared: SharedState = { devices: () => null, sessions: () => [], receiveDevices: () => {} };

	constructor(
		readonly id: string,
		readonly ip: string,
	) {
		this.discipline = {
			name: 'Discipline',
			identifier: 'matze64x.discipline',
			state: 'closed',
			error: null,
			deviceName: id,
			deviceId: `dev-${id}`,
			fingerprint: `fp-${id}`,
			tcpPort: 47680,
			udpPort: 47680,
			iceUfrag: `ufrag-${id}`,
			icePass: `pass-${id}`,
			phones: [],
			pcs: [],
			dataset: null,
			profiles: null,
			served: false,
			settings: { updates: 'auto', backupPath: null, backupWrittenAt: null },
		};
		const backend: Backend = (this.backend = {
			invoke: async <T>(command: string, args: Record<string, unknown> = {}) => this.#invoke(command, args) as T,
			listen: async <T>(event: string, handler: (e: { payload: T }) => void) => {
				const list = this.listeners.get(event) ?? [];
				list.push(handler as (e: { payload: unknown }) => void);
				this.listeners.set(event, list);
				return () => undefined;
			},
		});
		this.net = new KeelNet(
			() => [this.discipline],
			async () => this.net.sendInventory(),
			backend,
			{ devices: () => this.shared.devices(), sessions: () => this.shared.sessions(), receiveDevices: (d) => this.shared.receiveDevices(d) },
		);
	}

	emit(event: string, payload: unknown) {
		for (const handler of this.listeners.get(event) ?? []) handler({ payload });
	}

	/** This PC's own changes (what App.svelte passes as `local`) */
	readonly local: LocalApps = {
		linkPc: async (_identifier, pc) => this.link(pc),
		forgetPc: async (_identifier, pcId) => this.unlink(pcId),
	};

	/** The PC entries' addresses (InstalledApp doesn't show them) */
	addresses = new Map<string, string | null>();
	/** Drops what this PC's Keel would send (the other PC never gets an answer) */
	mute = false;

	link(pc: OtherPc) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		// (as keel_link_pc: one entry per PC id)
		this.discipline = { ...this.discipline, pcs: [...this.discipline.pcs.filter((p) => p.id !== pc.id), { id: pc.id, name: pc.name, pairedAt: 1, fingerprint: pc.fingerprint }] };
		this.addresses.set(pc.id, pc.lastAddress);
	}

	/** Phones' token hashes, by phone id (InstalledApp doesn't show them) */
	tokenHashes = new Map<string, string>();
	/** What Keel sent phones while answering for the app (`keel_phone_send`) */
	readonly toPhone: unknown[] = [];
	serving = false;
	/** The phone's answer to what Keel sends it (null: it doesn't answer) */
	phoneReply: ((message: unknown) => unknown) | null = null;

	linkPhone(phone: OtherPhone) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		this.discipline = { ...this.discipline, phones: [...this.discipline.phones.filter((p) => p.id !== phone.id), { id: phone.id, name: phone.name, pairedAt: 1, fingerprint: null }] };
		this.tokenHashes.set(phone.id, phone.tokenHash);
	}

	unlinkPhone(phoneId: string) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		this.discipline = { ...this.discipline, phones: this.discipline.phones.filter((p) => p.id !== phoneId) };
	}

	unlink(pcId: string) {
		if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
		this.discipline = { ...this.discipline, pcs: this.discipline.pcs.filter((p) => p.id !== pcId) };
	}

	/** The desktop side's commands called, in order */
	readonly calls: [string, Record<string, unknown>][] = [];

	#invoke(command: string, args: Record<string, unknown>): unknown {
		this.calls.push([command, args]);
		switch (command) {
			case 'sync_start':
			case 'sync_set_enabled':
				return { deviceId: this.id, name: this.id, enabled: true, address: `${this.ip}:47600` };
			case 'sync_pcs':
				return { paired: this.other ? [{ id: this.other.id, name: this.other.id }] : [], found: [] };
			case 'sync_send':
				// (to the other PC's connection 1, after this call returned)
				if (!this.mute) setTimeout(() => this.other?.emit('sync-message', { conn: 1, text: args['text'] }), 0);
				return null;
			case 'keel_link_pc':
				this.link(args['pc'] as OtherPc);
				return null;
			case 'keel_forget':
				if (args['kind'] === 'phone') this.unlinkPhone(args['id'] as string);
				else this.unlink(args['id'] as string);
				return null;
			case 'keel_link_phone':
				this.linkPhone(args['phone'] as OtherPhone);
				return null;
			case 'keel_phones_serve':
				if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
				this.serving = true;
				return { address: `${this.ip}:47680`, deviceId: this.discipline.deviceId, name: this.id, fingerprint: this.discipline.fingerprint };
			case 'keel_phones_stop':
				this.serving = false;
				return null;
			case 'keel_rename':
				if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
				this.discipline = { ...this.discipline, deviceName: args['name'] as string };
				return null;
			case 'keel_set_settings': {
				if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
				const old = this.discipline.settings!;
				this.discipline = {
					...this.discipline,
					settings: { ...old, ...(args['updates'] ? { updates: args['updates'] as 'auto' | 'ask' } : {}), ...(args['backupOff'] ? { backupPath: null } : args['backupPath'] ? { backupPath: args['backupPath'] as string } : {}) },
				};
				return null;
			}
			case 'keel_rename_dataset':
				if (this.open) throw new Error('Discipline is open. Close it to change its devices here.');
				this.discipline = { ...this.discipline, dataset: args['dataset'] as InstalledApp['dataset'] };
				return null;
			case 'keel_phone_send': {
				const message = JSON.parse(args['text'] as string) as unknown;
				this.toPhone.push(message);
				const reply = this.phoneReply?.(message);
				if (reply !== undefined) setTimeout(() => this.emit('keel-phone', { identifier: args['identifier'], event: 'message', conn: args['conn'], text: JSON.stringify(reply) }), 0);
				return null;
			}
			default:
				return null;
		}
	}
}

export async function twoPcs() {
	const desk = new Pc('desk', '192.168.1.10');
	const laptop = new Pc('laptop', '192.168.1.20');
	desk.other = laptop;
	laptop.other = desk;
	await desk.net.start();
	await laptop.net.start();
	desk.emit('sync-connected', { conn: 1, peerId: 'laptop', peerName: 'laptop', kind: 'pc' });
	laptop.emit('sync-connected', { conn: 1, peerId: 'desk', peerName: 'desk', kind: 'pc' });
	await settle();
	return { desk, laptop };
}

/** The laptop as the desk sees it, for Discipline */
export const laptopOnDesk = (desk: Pc) => othersOf(desk.discipline, desk.net.peers)[0]!;

