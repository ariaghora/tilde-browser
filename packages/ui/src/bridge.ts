import type {
  TildeCommandBridge,
  TildeOverlayBridge,
  TildeShellBridge,
} from './bridge-types';
import {
  createMockCommandBridge,
  createMockOverlayBridge,
  createMockShellBridge,
} from './mockBridge';

let mockShellBridge: TildeShellBridge | null = null;
let mockOverlayBridge: TildeOverlayBridge | null = null;
let mockCommandBridge: TildeCommandBridge | null = null;

export function hasInjectedShellBridge(): boolean {
  return Boolean((window as Partial<Window>).tilde);
}

export function hasInjectedOverlayBridge(): boolean {
  return Boolean((window as Partial<Window>).tildeOverlay);
}

export function hasInjectedCommandBridge(): boolean {
  return Boolean((window as Partial<Window>).tildeCommand);
}

export function getShellBridge(): TildeShellBridge {
  const injected = (window as Partial<Window>).tilde;
  if (injected) {
    return injected;
  }
  if (!mockShellBridge) {
    mockShellBridge = createMockShellBridge();
  }
  return mockShellBridge;
}

export function getOverlayBridge(): TildeOverlayBridge {
  const injected = (window as Partial<Window>).tildeOverlay;
  if (injected) {
    return injected;
  }
  if (!mockOverlayBridge) {
    mockOverlayBridge = createMockOverlayBridge();
  }
  return mockOverlayBridge;
}

export function getCommandBridge(): TildeCommandBridge {
  const injected = (window as Partial<Window>).tildeCommand;
  if (injected) {
    return injected;
  }
  if (!mockCommandBridge) {
    mockCommandBridge = createMockCommandBridge();
  }
  return mockCommandBridge;
}

/**
 * Marks the document as running in the Electron shell or in a plain browser,
 * so the stylesheet can leave the page clear over the native window glass.
 */
export function tagDocumentRuntime(): 'electron' | 'browser' {
  const runtime = hasInjectedShellBridge() ? 'electron' : 'browser';
  document.documentElement.dataset.runtime = runtime;
  return runtime;
}

export function invoke(promise: Promise<void> | undefined): void {
  if (!promise) {
    return;
  }
  promise.catch((error) => {
    console.error('[tilde] bridge call failed', error);
  });
}
