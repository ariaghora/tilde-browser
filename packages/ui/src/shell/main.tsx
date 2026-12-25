import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../shared/shared.css';
import './shell.css';
import { App } from './App';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde shell: missing #root element');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
