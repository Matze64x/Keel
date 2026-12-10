import { mount } from 'svelte';
import 'keel/ui/base.css';
import 'keel/ui/adaptive.css';
import './app.css';
import { followTheme, preventPinchZoom } from 'keel/ui';
import App from './App.svelte';
import { settings } from './settings.svelte';

preventPinchZoom();
followTheme(() => settings.theme);
mount(App, { target: document.getElementById('app')! });
