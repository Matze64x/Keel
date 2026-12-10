/** Keel's own settings on this PC (the theme, how it updates), in localStorage as the apps keep theirs */
import { isThemeChoice, type ThemeChoice } from 'keel/ui';

const KEY = 'keel-settings-v1';

interface Values {
	theme: ThemeChoice;
	updates: 'auto' | 'ask';
}

function load(): Values {
	try {
		const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Values>;
		return { theme: isThemeChoice(raw.theme) ? raw.theme : 'auto', updates: raw.updates === 'ask' ? 'ask' : 'auto' };
	} catch {
		return { theme: 'auto', updates: 'auto' };
	}
}

class Settings {
	#values = $state<Values>(load());

	get theme(): ThemeChoice {
		return this.#values.theme;
	}
	set theme(theme: ThemeChoice) {
		this.#set({ theme });
	}
	get updates(): 'auto' | 'ask' {
		return this.#values.updates;
	}
	set updates(updates: 'auto' | 'ask') {
		this.#set({ updates });
	}

	#set(change: Partial<Values>) {
		this.#values = { ...this.#values, ...change };
		try {
			localStorage.setItem(KEY, JSON.stringify(this.#values));
		} catch {
			// (storage blocked: kept until the window closes)
		}
	}
}

export const settings = new Settings();
