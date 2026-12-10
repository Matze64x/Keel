/** Keel's own settings on this PC (the theme), in localStorage as the apps keep theirs */
import { isThemeChoice, type ThemeChoice } from 'keel/ui';

const KEY = 'keel-theme-v1';

function load(): ThemeChoice {
	try {
		const raw = localStorage.getItem(KEY);
		return isThemeChoice(raw) ? raw : 'auto';
	} catch {
		return 'auto';
	}
}

class Settings {
	#theme = $state<ThemeChoice>(load());
	get theme(): ThemeChoice {
		return this.#theme;
	}
	set theme(value: ThemeChoice) {
		this.#theme = value;
		try {
			localStorage.setItem(KEY, value);
		} catch {
			// (storage blocked: kept until the window closes)
		}
	}
}

export const settings = new Settings();
