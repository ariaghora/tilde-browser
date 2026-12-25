import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../shared/shared.css';
import './shell.css';
import { App } from './App';
import { FloatingPaneHeaderApp } from './FloatingPaneHeader';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

// The same bundle serves the floating pane titlebar view (`index.html#pane-header`).
const Root = window.location.hash === '#pane-header' ? FloatingPaneHeaderApp : App;

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
