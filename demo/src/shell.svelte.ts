/** The shell demo's per-device setting (the theme), in localStorage as the apps keep theirs */
import { isThemeChoice, type ThemeChoice } from 'keel/ui';

const KEY = 'keel-demo-theme';

function load(): ThemeChoice {
	try {
		const raw = localStorage.getItem(KEY);
		return isThemeChoice(raw) ? raw : 'auto';
	} catch {
		return 'auto';
	}
}

class ShellSettings {
	#theme = $state<ThemeChoice>(load());
	get theme(): ThemeChoice {
		return this.#theme;
	}
	set theme(value: ThemeChoice) {
		this.#theme = value;
		try {
			localStorage.setItem(KEY, value);
		} catch {
			// (storage blocked: kept until the page closes)
		}
	}
}

export const shellSettings = new ShellSettings();
