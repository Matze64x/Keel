/** A tab of AppHeader (in a .ts file of its own: type imports then work without Svelte's types, e.g. with plain tsc) */
export interface Tab {
	id: string;
	label: string;
	/** a count (e.g. things due) shown next to the label, or a text like '4+'; 0, '' or absent: none */
	badge?: number | string;
	/** what the count counts, for screen readers (e.g. 'due': "Manage, 4 due") */
	badgeLabel?: string;
	/** the tab's keyboard shortcut, for the tooltip (e.g. 'g t') */
	keys?: string;
}
