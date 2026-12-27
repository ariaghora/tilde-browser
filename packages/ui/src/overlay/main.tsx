import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../tokens.css';
import '../primitives/primitives.css';
import '../shared/shared.css';
import './overlay.css';
import { DragOverlay } from './DragOverlay';
import { applyDocumentTheme } from '../shared/theme';

applyDocumentTheme();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Tilde overlay: missing #root element');
}

createRoot(container).render(
  <StrictMode>
    <DragOverlay />
  </StrictMode>,
);
