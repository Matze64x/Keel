import { mount } from 'svelte';
import 'keel/ui/base.css';
import 'keel/ui/adaptive.css';
import './app.css';
import { log } from 'keel/log';
import { APP_VERSION } from 'keel/updates';
import { followTheme, preventPinchZoom } from 'keel/ui';
import App from './App.svelte';
import { settings } from './settings.svelte';

preventPinchZoom();
// the diagnostics log (Settings → App → Copy log), first thing as in the apps
void log.start({ storageKey: 'keel-log-v1', appName: 'Keel', version: APP_VERSION });
followTheme(() => settings.theme);
mount(App, { target: document.getElementById('app')! });
