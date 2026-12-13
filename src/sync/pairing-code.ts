/**
 * The pairing QR code a PC shows: `<prefix>|ip|port|ice ufrag|ice password|certificate fingerprint
 * (SHA-256, hex)|one-time secret|PC device id` (made by `sync_pairing_start` in the desktop app).
 * The prefix is the app's (e.g. `DS1`), so one app never pairs with another's PC.
 */
import { addressKind } from './addresses';

export interface PcAddress {
	/** IPv4 address on the home network or Tailscale */
	readonly ip: string;
	readonly port: number;
	readonly ufrag: string;
	readonly pass: string;
	/** SHA-256 of the PC's certificate, 64 lowercase hex digits */
	readonly fingerprint: string;
}

export interface PairingCode extends PcAddress {
	readonly secret: string;
	readonly pcId: string;
}

const ICE_TEXT = /^[A-Za-z0-9+/]{4,256}$/;

/** On the home network or Tailscale (no other address is used) */
const isLocalIpv4 = (ip: string): boolean => addressKind(ip) !== null;

/** A PC's address as a pairing code has it (also when Keel gives one): on the home network or Tailscale, with valid ICE credentials and key */
export function isPcAddress(a: { ip?: unknown; port?: unknown; ufrag?: unknown; pass?: unknown; fingerprint?: unknown }): boolean {
	return (
		typeof a.ip === 'string' &&
		isLocalIpv4(a.ip) &&
		typeof a.port === 'number' &&
		Number.isInteger(a.port) &&
		a.port >= 1 &&
		a.port <= 65535 &&
		typeof a.ufrag === 'string' &&
		ICE_TEXT.test(a.ufrag) &&
		typeof a.pass === 'string' &&
		ICE_TEXT.test(a.pass) &&
		typeof a.fingerprint === 'string' &&
		/^[0-9a-f]{64}$/.test(a.fingerprint)
	);
}

/**
 * The code's content, or null if it isn't a pairing code with this `prefix` (the app's, e.g. 'DS1'),
 * or points outside the home network and Tailscale.
 */
export function parsePairingCode(text: string, prefix: string): PairingCode | null {
	const parts = text.trim().split('|');
	if (parts.length !== 8 || parts[0] !== prefix) return null;
	const [, ip, port, ufrag, pass, fingerprint, secret, pcId] = parts as [string, string, string, string, string, string, string, string];
	if (!isLocalIpv4(ip)) return null;
	if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
	if (!ICE_TEXT.test(ufrag) || !ICE_TEXT.test(pass) || !ICE_TEXT.test(secret)) return null;
	if (!/^[0-9a-f]{64}$/i.test(fingerprint) || !/^[0-9a-f]{16}$/.test(pcId)) return null;
	return { ip, port: Number(port), ufrag, pass, fingerprint: fingerprint.toLowerCase(), secret, pcId };
}
