import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../shared/shared.css';
import './shell.css';
import { App } from './App';
import { FloatingPaneHeaderApp } from './FloatingPaneHeader';
import { FloatingPaneChromeApp } from './FloatingPaneChrome';
import { FindInPageHostApp } from './FindInPageBar';
import { ExtensionsManagerHostApp } from './ExtensionsControl';
import { SwipeIndicatorHostApp } from './SwipeGestureOverlay';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

// The same bundle serves the auto-hide titlebar view (`index.html#pane-header`),
// each floating pane's chrome/rim view (`index.html#floating-pane=<id>`),
// the standalone Find in Page host (`index.html#find-bar`),
// and the top-layer Extensions Manager host (`index.html#extensions-manager`).
// and the top-layer trackpad swipe edge-chevron host (`index.html#swipe-indicator`).
const hash = window.location.hash;
const Root =
  hash === '#pane-header'
    ? FloatingPaneHeaderApp
    : hash === '#find-bar'
      ? FindInPageHostApp
      : hash === '#extensions-manager'
        ? ExtensionsManagerHostApp
        : hash === '#swipe-indicator'
          ? SwipeIndicatorHostApp
          : hash.startsWith('#floating-pane=')
            ? FloatingPaneChromeApp
            : App;

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
