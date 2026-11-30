/**
 * The demo app's data: notes and a title, in a JSON file with a version line and one record per
 * line, like the apps' formats (so both workspace layouts can store it). Immutable: a change makes
 * new objects and keeps the unchanged notes.
 */
import type { Issue, ParseResult } from 'keel/workspace';

export const FORMAT_VERSION = 1;

export interface Note {
	readonly id: string;
	readonly text: string;
	/** When it was last changed (ms) */
	readonly edited: number;
}

export interface NotesData {
	/** Kept when the data is cleared (like an app's preferences) */
	readonly title: string;
	readonly notes: readonly Note[];
}

export const EMPTY: NotesData = { title: '', notes: [] };

export interface ImportPlan {
	readonly next: NotesData;
	readonly added: number;
	readonly updated: number;
}

// ------------------------------------------------------------------------------------- reading

export function parseNotes(text: string): ParseResult<NotesData> {
	const errors: Issue[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, errors: [{ path: '', message: 'Not a JSON file' }] };
	}
	if (typeof raw !== 'object' || raw === null) return { ok: false, errors: [{ path: '', message: 'Not a notes file' }] };
	const r = raw as Record<string, unknown>;
	const version = r['version'];
	if (typeof version !== 'number') return { ok: false, errors: [{ path: 'version', message: 'Missing' }] };
	if (version > FORMAT_VERSION) return { ok: false, errors: [{ path: 'version', message: `The file was written by a newer version of the demo (format ${version}).` }] };
	if (version < FORMAT_VERSION) return { ok: false, errors: [{ path: 'version', message: `An old format (${version}) the demo no longer reads.` }] };
	const title = r['title'];
	if (typeof title !== 'string') errors.push({ path: 'title', message: 'Not a text' });
	const notes: Note[] = [];
	const ids = new Set<string>();
	if (!Array.isArray(r['notes'])) errors.push({ path: 'notes', message: 'Not a list' });
	else
		r['notes'].forEach((n: unknown, i) => {
			const note = n as Record<string, unknown>;
			if (typeof note !== 'object' || note === null || typeof note['id'] !== 'string' || note['id'] === '' || typeof note['text'] !== 'string' || typeof note['edited'] !== 'number')
				errors.push({ path: `notes[${i}]`, message: 'Not a note' });
			else if (ids.has(note['id'])) errors.push({ path: `notes[${i}].id`, message: 'Twice' });
			else {
				ids.add(note['id']);
				notes.push({ id: note['id'], text: note['text'], edited: note['edited'] });
			}
		});
	if (errors.length > 0) return { ok: false, errors, warnings: [] };
	return { ok: true, data: { title: title as string, notes }, warnings: [] };
}

// ------------------------------------------------------------------------------------- writing

// A note's line, computed once per note object (they're never changed)
const lines = new WeakMap<Note, string>();

/** A note's line in the file (the records layout stores each note under its own key in this form) */
export function noteToJson(n: Note): string {
	let text = lines.get(n);
	if (text === undefined) lines.set(n, (text = `{"id": ${JSON.stringify(n.id)}, "text": ${JSON.stringify(n.text)}, "edited": ${n.edited}}`));
	return text;
}

const NO_NOTES = '\n\t"notes": []\n}\n';

/** The file text without the notes (`"notes": []`) */
export function textWithoutNotes(data: NotesData): string {
	return `{\n\t"version": ${FORMAT_VERSION},\n\t"title": ${JSON.stringify(data.title)},${NO_NOTES}`;
}

/** Puts notes' lines into text from `textWithoutNotes` (other text is returned as it is, for the parser to report) */
export function withNotes(text: string, noteLines: readonly string[]): string {
	return noteLines.length === 0 ? text : text.replace(NO_NOTES, `\n\t"notes": [\n${noteLines.map((l) => `\t\t${l}`).join(',\n')}\n\t]\n}\n`);
}

const byId = (a: Note, b: Note) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The file text (notes sorted by id, so equal data gives equal text) */
export function serializeNotes(data: NotesData): string {
	return withNotes(textWithoutNotes(data), [...data.notes].sort(byId).map(noteToJson));
}

/** Whether the stored text is the current format (records layout) */
export const isCurrentFormat = (text: string) => text.startsWith(`{\n\t"version": ${FORMAT_VERSION},`);

/** A newer version wrote it: the parser's first error is at `version` and says so */
export const isNewer = (errors: readonly Issue[]) => errors[0]?.path === 'version' && errors[0].message.includes('newer version');

/** A hash of a base's text (as the apps' sync `hashText`) */
export function hashText(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(16);
}

// ------------------------------------------------------------------------------------- changes

let counter = 0;

export function addNote(data: NotesData, text: string, now: number): NotesData {
	const id = `${now.toString(36)}-${(counter++).toString(36)}`;
	return { ...data, notes: [...data.notes, { id, text, edited: now }] };
}

export function deleteNote(data: NotesData, id: string): NotesData {
	return { ...data, notes: data.notes.filter((n) => n.id !== id) };
}

export function setTitle(data: NotesData, title: string): NotesData {
	return title === data.title ? data : { ...data, title };
}

/** Adds the file's notes that are new or newer (nothing is deleted); the title if there's none yet */
export function planImport(working: NotesData, theirs: NotesData): ImportPlan {
	const mine = new Map(working.notes.map((n) => [n.id, n]));
	let added = 0;
	let updated = 0;
	for (const n of theirs.notes) {
		const m = mine.get(n.id);
		if (!m) added++;
		else if (n.edited > m.edited) updated++;
		else continue;
		mine.set(n.id, n);
	}
	const title = working.title === '' ? theirs.title : working.title;
	const next = added + updated === 0 && title === working.title ? working : { title, notes: [...mine.values()] };
	return { next, added, updated };
}

/** Keeps the title (like Discipline keeps its preferences) */
export function cleared(current: NotesData | null): NotesData {
	return current && current.title !== '' ? { ...EMPTY, title: current.title } : EMPTY;
}
