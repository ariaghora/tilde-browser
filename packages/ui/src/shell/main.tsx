import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../shared/shared.css';
import './shell.css';
import { App } from './App';
import { FloatingPaneHeaderApp } from './FloatingPaneHeader';
import { FloatingPaneChromeApp } from './FloatingPaneChrome';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

// The same bundle serves the auto-hide titlebar view (`index.html#pane-header`)
// and each floating pane's chrome/rim view (`index.html#floating-pane=<id>`).
const hash = window.location.hash;
const Root =
  hash === '#pane-header'
    ? FloatingPaneHeaderApp
    : hash.startsWith('#floating-pane=')
      ? FloatingPaneChromeApp
      : App;

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
