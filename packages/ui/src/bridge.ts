import type { TildeOverlayBridge, TildeShellBridge } from './bridge-types';
import { createMockOverlayBridge, createMockShellBridge } from './mockBridge';

let mockShellBridge: TildeShellBridge | null = null;
let mockOverlayBridge: TildeOverlayBridge | null = null;

export function hasInjectedShellBridge(): boolean {
  return Boolean((window as Partial<Window>).tilde);
}

export function hasInjectedOverlayBridge(): boolean {
  return Boolean((window as Partial<Window>).tildeOverlay);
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

export function invoke(promise: Promise<void>): void {
  promise.catch((error) => {
    console.error('[tilde] bridge call failed', error);
  });
}
