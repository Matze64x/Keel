import { mount } from 'svelte';
import 'keel/ui/base.css';
import 'keel/ui/mobile-first.css';
import './app.css';
import { followTheme, preventPinchZoom } from 'keel/ui';
import { log } from 'keel/log';
import { APP_VERSION } from 'keel/updates';
import App from './App.svelte';
import { shellSettings } from './shell.svelte';
import WorkspaceDemo from './WorkspaceDemo.svelte';

preventPinchZoom();
// light or dark as chosen (the shell demo's Settings), before anything shows, as the apps do
followTheme(() => shellSettings.theme);
// the diagnostics log (as the apps start it, first thing); the e2e tests reach it through `window.__keelLog`
void log.start({ storageKey: 'keel-demo-log-v1', appName: 'Keel demo', version: APP_VERSION });
Object.assign(window, { __keelLog: log });
// `?workspace=single` or `?workspace=records`: the workspace demo (keel/workspace, keel/desktop)
const params = new URLSearchParams(location.search);
const layout = params.get('workspace');
const target = document.getElementById('app')!;
if (layout === 'single' || layout === 'records') mount(WorkspaceDemo, { target, props: { layout } });
// `?sync`: the sync demo (keel/sync); loaded only then (it starts its workspace and sync)
else if (params.has('sync')) void import('./SyncDemo.svelte').then(({ default: SyncDemo }) => mount(SyncDemo, { target }));
// `?binary`: binary files (keel/desktop), as a MIDI export and import
else if (params.has('binary')) void import('./BinaryDemo.svelte').then(({ default: BinaryDemo }) => mount(BinaryDemo, { target }));
// `?shell`: the app shell (top bar, back bar, empty state, theme)
else if (params.has('shell')) void import('./ShellDemo.svelte').then(({ default: ShellDemo }) => mount(ShellDemo, { target }));
else mount(App, { target });
