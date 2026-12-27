import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../primitives/primitives.css';
import '../shared/shared.css';
import './command.css';
import { CommandBar } from './CommandBar';
import { applyDocumentTheme } from '../shared/theme';

document.documentElement.dataset.surface = 'command';
applyDocumentTheme();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde command bar: missing #root element');
}

createRoot(container).render(
  <StrictMode>
    <CommandBar standalone />
  </StrictMode>,
);
