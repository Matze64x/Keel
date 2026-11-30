/**
 * Wire compatibility: what the apps' own sync code put on the wire (recorded from their sources,
 * see fixtures/recorded.json `recordedFrom`) must be exactly what keel/sync puts there, so a phone
 * on a Keel-based web app keeps syncing with a PC still running an older desktop build, and back.
 * - each recorded exchange, run again with Keel's `PeerSession` on both sides: byte-identical
 * - each side of it replayed alone against the other side's recorded messages: Keel answers the
 *   old code exactly as the old code did (and ends with the same data and base)
 * - `hashText`, frames, pairing codes and the PC's handshake answer: golden values
 */
import { answerFor, authMessage, FRAME_PAYLOAD, hashText, pairMessage, parsePairingCode, PeerSession, splitFrames, SYNC_PROTOCOL } from 'keel/sync';
import { describe, expect, it } from 'vitest';
import recorded from './fixtures/recorded.json';
import { itemsFormat } from './helpers';
import { serializeItems } from './items-format';
import { play, replay, SCENARIOS, type Entry, type MakeSession } from './transcript';

interface Transcript {
	app: string;
	version: number | string;
	scenario: string;
	log: Entry[];
	final: unknown;
}
const transcripts = recorded.transcripts as unknown as Transcript[];

const keel =
	(app: string, version: number | string): MakeSession =>
	(setup) =>
		new PeerSession({ ...setup, format: itemsFormat(version), appName: app }) as never;

describe('recorded exchanges (Discipline: format 3; CashGuard: a string format)', () => {
	it('cover every scenario for both', () => {
		expect(transcripts).toHaveLength(SCENARIOS.length * 2);
		expect(SYNC_PROTOCOL).toBe(1);
	});

	for (const t of transcripts) {
		const scenario = SCENARIOS.find((s) => s.name === t.scenario)!;
		const serialize = (d: Parameters<typeof serializeItems>[0]) => serializeItems(d, t.version);

		it(`${t.app}: ${t.scenario}: the same exchange, byte for byte`, async () => {
			const { log, final } = await play(scenario, keel(t.app, t.version), serialize);
			expect(log).toEqual(t.log);
			expect(final).toEqual(t.final);
		});

		for (const side of ['a', 'b'] as const) {
			it(`${t.app}: ${t.scenario}: Keel as ${side === 'a' ? 'the merger (PC)' : 'the client (phone)'} against the old code`, async () => {
				const result = await replay(side, t.log, keel(t.app, t.version), serialize);
				const sent = t.log.flatMap((e) => ('from' in e && e.from === side ? [e.text] : []));
				expect(result.sent).toEqual(sent);
				expect(result.events).toEqual(t.log.filter((e) => ('synced' in e && e.synced === side) || ('failed' in e && e.failed === side)));
				const final = t.final as { a: string; b: string; baseA: unknown; baseB: unknown };
				expect(result.data).toBe(final[side]);
				expect(result.base).toEqual(side === 'a' ? final.baseA : final.baseB);
			});
		}
	}
});

describe('golden values', () => {
	it('hashText', () => {
		expect(recorded.hashes.length).toBeGreaterThan(5);
		for (const [text, discipline, cashguard] of recorded.hashes) {
			expect(hashText(text!)).toBe(discipline);
			expect(hashText(text!)).toBe(cashguard);
		}
	});

	it('frames', () => {
		const inputs = ['', 'short', 'x'.repeat(FRAME_PAYLOAD), 'x'.repeat(FRAME_PAYLOAD + 1), 'x'.repeat(FRAME_PAYLOAD - 1) + '€' + 'ü'.repeat(FRAME_PAYLOAD) + '😀'.repeat(5000), '😀'.repeat(4097)];
		expect(inputs).toHaveLength(recorded.frames.length);
		inputs.forEach((text, i) => expect(splitFrames(text).map((f) => [f[0], f.length, hashText(f)])).toEqual(recorded.frames[i]));
	});

	it("pairing codes: each app's prefix reads its own codes only", () => {
		for (const [key, expected] of Object.entries(recorded.codes)) {
			const [prefix, , other] = key.split(' ') as [string, string, string];
			const text = `${other}|192.168.1.20|47680|pcufrag1|pcpassword0123456789abcd|${'AB'.repeat(32)}|SecretSecret12345678|00000000000000aa`;
			expect(parsePairingCode(text, prefix), key).toEqual(expected);
		}
	});

	it("the PC's answer to the browser's offer", () => {
		const pc = { ip: '192.168.1.20', port: 47680, ufrag: 'pcufrag1', pass: 'pcpassword0123456789abcd', fingerprint: '0a'.repeat(32) };
		for (const [offer, answer] of recorded.answers) expect(answerFor(pc, offer!)).toBe(answer);
	});

	it("the phone's first message (as the apps' phone-sync.svelte.ts wrote it inline)", () => {
		expect(JSON.stringify(pairMessage('SecretSecret12345678', '0123456789abcdef', 'My iPhone'))).toBe('{"t":"pair","secret":"SecretSecret12345678","id":"0123456789abcdef","name":"My iPhone"}');
		expect(JSON.stringify(authMessage('0123456789abcdef', 'ab'.repeat(32), 'My iPhone'))).toBe(`{"t":"auth","id":"0123456789abcdef","token":"${'ab'.repeat(32)}","name":"My iPhone"}`);
	});
});
