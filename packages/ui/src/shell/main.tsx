import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../shared/shared.css';
import './shell.css';
import { App } from './App';
import { FloatingPaneHeaderApp } from './FloatingPaneHeader';
import { FloatingPaneChromeApp } from './FloatingPaneChrome';
import { FindInPageHostApp } from './FindInPageBar';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

// The same bundle serves the auto-hide titlebar view (`index.html#pane-header`),
// each floating pane's chrome/rim view (`index.html#floating-pane=<id>`),
// and the standalone Find in Page host (`index.html#find-bar`).
const hash = window.location.hash;
const Root =
  hash === '#pane-header'
    ? FloatingPaneHeaderApp
    : hash === '#find-bar'
      ? FindInPageHostApp
      : hash.startsWith('#floating-pane=')
        ? FloatingPaneChromeApp
        : App;

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
