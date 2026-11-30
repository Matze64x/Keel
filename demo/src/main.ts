import { mount } from 'svelte';
import 'keel/ui/base.css';
import 'keel/ui/mobile-first.css';
import './app.css';
import { preventPinchZoom } from 'keel/ui';
import App from './App.svelte';
import WorkspaceDemo from './WorkspaceDemo.svelte';

preventPinchZoom();
// `?workspace=single` or `?workspace=records`: the workspace demo (keel/workspace, keel/desktop)
const layout = new URLSearchParams(location.search).get('workspace');
const target = document.getElementById('app')!;
if (layout === 'single' || layout === 'records') mount(WorkspaceDemo, { target, props: { layout } });
else mount(App, { target });
