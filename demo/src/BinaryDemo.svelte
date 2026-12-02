<!--
	Binary files with `keel/desktop` in the demo app (`?binary`), as Clavile's MIDI export and import:
	the bytes go out and come back unchanged (in the browser a download or the share sheet and a file
	input; in the desktop app the dialogs and `readFileBytes`/`writeFileBytes`).
-->
<script lang="ts">
	import { DesktopFiles, fileNameOf, isDesktop, readFileBytes, saveFile, writeFileBytes } from 'keel/desktop';
	import { errorMessage } from 'keel/ui';

	/** A MIDI file has no backup; .mid and .midi both are MIDI files */
	const files = new DesktopFiles({ fileTypeName: 'MIDI file', extensions: ['mid', 'midi'] });
	/** What's exported: every byte value once, in order (so any change to a byte shows) */
	const SONG = Uint8Array.from({ length: 256 }, (_, i) => i);

	let message = $state<string | null>(null);
	let failure = $state<string | null>(null);

	const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
	function describe(name: string, bytes: Uint8Array) {
		const head = hex(bytes.subarray(0, 3));
		const tail = hex(bytes.subarray(Math.max(3, bytes.length - 3)));
		return `Imported “${name}”: ${bytes.length} bytes (${head}${tail ? ` … ${tail}` : ''})`;
	}

	async function act(action: () => Promise<string | null>) {
		failure = null;
		message = null;
		try {
			message = await action();
		} catch (e) {
			failure = errorMessage(e);
		}
	}

	async function exportSong(): Promise<string | null> {
		if (!isDesktop) return (await saveFile(SONG, 'song.mid', 'audio/midi')) ? 'Exported.' : null;
		const path = await files.chooseFileToSave('Export a MIDI file', 'song.mid');
		if (!path) return null;
		await writeFileBytes(path, SONG);
		return `Exported to ${fileNameOf(path)}.`;
	}

	async function importSong(): Promise<string | null> {
		const path = await files.chooseExistingFile('Import a MIDI file');
		return path && describe(fileNameOf(path), await readFileBytes(path));
	}

	async function choose(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) await act(async () => describe(file.name, new Uint8Array(await file.arrayBuffer())));
	}
</script>

<main>
	<h1>MIDI files</h1>
	{#if failure}<p class="error" role="alert">{failure}</p>{/if}
	{#if message}<p role="status">{message}</p>{/if}
	<button onclick={() => void act(exportSong)}>Export song</button>
	{#if isDesktop}
		<button onclick={() => void act(importSong)}>Import song…</button>
	{:else}
		<label>Import song <input type="file" accept=".mid,.midi,audio/midi" onchange={choose} /></label>
	{/if}
</main>

<style>
	main {
		padding: 0 1rem;
	}
	.error {
		color: var(--negative);
	}
</style>
