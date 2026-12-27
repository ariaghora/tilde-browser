/**
 * Window backdrop material.
 *
 * macOS: macOS draws the material behind the window content. The default is
 * Electron's own vibrancy (`under-window`, always active), which does not need
 * a transparent window; a transparent window is recomposited through an alpha
 * mask on every frame of a live resize, so it is avoided here. When the
 * optional `electron-liquid-glass` package is installed and the system is
 * macOS 26 or later, its native NSGlassEffectView is used instead, on a
 * transparent window as that package requires. The package is looked up at
 * run time, so the build does not depend on it.
 *
 * Other platforms: an opaque dark window.
 *
 * `TILDE_WINDOW_GLASS` overrides the choice: `liquid`, `vibrancy` or `off`.
 */

import type { BaseWindow } from 'electron';
import { getTrafficLightPosition, TRAFFIC_LIGHT_DIAMETER } from '@tilde/tiling-core';
import type { ResolvedTheme, TabBarMode } from '../shared/contract';

export type GlassBackend = 'liquid-glass' | 'vibrancy' | 'opaque';

type BaseWindowOptions = NonNullable<ConstructorParameters<typeof BaseWindow>[0]>;

interface LiquidGlassModule {
  addView(handle: Buffer, options?: { cornerRadius?: number }): number;
}

export interface WindowGlassPlan {
  backend: GlassBackend;
  windowOptions: BaseWindowOptions;
  liquidGlass: LiquidGlassModule | null;
}

export interface TrafficLightState {
  mode: TabBarMode | null;
  visible: boolean | null;
  position: { x: number; y: number } | null;
}

export interface TrafficLightWindowLike {
  isDestroyed?: () => boolean;
  setWindowButtonVisibility?: (visible: boolean) => void;
  setWindowButtonPosition?: (position: { x: number; y: number } | null) => void;
}

export interface SyncWindowTrafficLightsOptions {
  isFullScreen: boolean;
  platform?: NodeJS.Platform;
  onWarn?: (message: string) => void;
}

const OPAQUE_BACKGROUND_DARK = '#08090b';
const OPAQUE_BACKGROUND_LIGHT = '#e3e4e8';
const CLEAR_BACKGROUND = '#00000000';
const WINDOW_CORNER_RADIUS = 16;

/** Returns the canonical opaque window frame background (`--color-backdrop`) for `theme`. */
export function resolveOpaqueWindowBackground(theme: ResolvedTheme): string {
  return theme === 'light' ? OPAQUE_BACKGROUND_LIGHT : OPAQUE_BACKGROUND_DARK;
}

function macOsMajorVersion(): number {
  try {
    const version = (process as unknown as { getSystemVersion?: () => string }).getSystemVersion?.();
    const major = Number.parseInt(String(version ?? '').split('.')[0] ?? '', 10);
    return Number.isFinite(major) ? major : 0;
  } catch {
    return 0;
  }
}

function loadLiquidGlass(): LiquidGlassModule | null {
  // The name is kept in a variable so neither tsc nor a bundler resolves it.
  const moduleName = 'electron-liquid-glass';
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const loaded: unknown = require(moduleName);
    const candidate = (
      loaded && typeof loaded === 'object' && 'default' in loaded
        ? (loaded as { default: unknown }).default
        : loaded
    ) as Partial<LiquidGlassModule> | null | undefined;
    if (candidate && typeof candidate.addView === 'function') {
      return candidate as LiquidGlassModule;
    }
  } catch {
    // not installed
  }
  return null;
}

/** Chooses the backdrop and the BaseWindow options it needs. Call before creating the window. */
export function planWindowGlass(
  log: (message: string) => void,
  resolvedTheme: ResolvedTheme = 'dark',
): WindowGlassPlan {
  const preference = (process.env.TILDE_WINDOW_GLASS ?? '').trim().toLowerCase();

  if (process.platform !== 'darwin' || preference === 'off') {
    return {
      backend: 'opaque',
      windowOptions: {
        backgroundColor: resolveOpaqueWindowBackground(resolvedTheme),
        titleBarStyle: 'hidden',
      },
      liquidGlass: null,
    };
  }

  const glassWindow: BaseWindowOptions = {
    titleBarStyle: 'hidden',
    backgroundColor: CLEAR_BACKGROUND,
    roundedCorners: true,
    hasShadow: true,
  };

  if (preference !== 'vibrancy' && macOsMajorVersion() >= 26) {
    const liquidGlass = loadLiquidGlass();
    if (liquidGlass) {
      log('window backdrop: native Liquid Glass (electron-liquid-glass)');
      // The native glass view replaces vibrancy; the two must not be combined.
      return {
        backend: 'liquid-glass',
        windowOptions: { ...glassWindow, transparent: true },
        liquidGlass,
      };
    }
    if (preference === 'liquid') {
      log('TILDE_WINDOW_GLASS=liquid, but electron-liquid-glass is not installed; using vibrancy');
    }
  }

  log('window backdrop: macOS vibrancy (under-window)');
  return {
    backend: 'vibrancy',
    windowOptions: { ...glassWindow, vibrancy: 'under-window', visualEffectState: 'active' },
    liquidGlass: null,
  };
}

export function createTrafficLightState(): TrafficLightState {
  return { mode: null, visible: null, position: null };
}

export function resetTrafficLightState(): TrafficLightState {
  return { mode: null, visible: null, position: null };
}

/**
 * Synchronizes native macOS window traffic-light visibility and origin for the
 * active `TabBarMode`:
 * - In native macOS full-screen or HTML5 full-screen, traffic lights are
 *   managed by macOS's menu bar; cached state is cleared so exiting full-screen
 *   always reapplies the exact visibility and position.
 * - In `hidden` tab-bar mode, traffic lights are hidden so they never sit on
 *   top of top-left web page content, and `position` is cleared to `null`.
 * - In `top` and `side` modes, traffic lights are shown and positioned inside
 *   the tab-bar clearance strip.
 * - Redundant native calls are skipped when neither `mode` nor visibility
 *   changed (e.g., during window resize).
 */
export function syncWindowTrafficLights(
  window: TrafficLightWindowLike,
  mode: TabBarMode,
  state: TrafficLightState,
  options: SyncWindowTrafficLightsOptions,
): TrafficLightState {
  if (options.isFullScreen) {
    return resetTrafficLightState();
  }
  if (window.isDestroyed?.()) {
    return state;
  }

  const desiredVisible = mode !== 'hidden';
  if (state.mode === mode && state.visible === desiredVisible) {
    return state;
  }

  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      mode,
      visible: null,
      position: null,
    };
  }

  if (!desiredVisible) {
    if (typeof window.setWindowButtonVisibility !== 'function') {
      options.onWarn?.(
        'BaseWindow.setWindowButtonVisibility is unavailable; cannot hide traffic lights in hidden tab-bar mode',
      );
      return {
        mode,
        visible: null,
        position: null,
      };
    }
    try {
      window.setWindowButtonVisibility(false);
      return {
        mode,
        visible: false,
        position: null,
      };
    } catch (error) {
      options.onWarn?.(`setWindowButtonVisibility(false) failed: ${String(error)}`);
      return {
        mode: state.mode,
        visible: state.visible,
        position: null,
      };
    }
  }

  let appliedVisible: boolean | null = state.visible;
  if (typeof window.setWindowButtonVisibility === 'function') {
    try {
      window.setWindowButtonVisibility(true);
      appliedVisible = true;
    } catch (error) {
      options.onWarn?.(`setWindowButtonVisibility(true) failed: ${String(error)}`);
    }
  }

  if (typeof window.setWindowButtonPosition !== 'function') {
    options.onWarn?.(
      'BaseWindow.setWindowButtonPosition is unavailable; keeping default traffic light position',
    );
    return {
      mode,
      visible: appliedVisible,
      position: null,
    };
  }

  // getTrafficLightPosition returns the close-button centre; Electron expects
  // the top-left origin of the traffic light controls.
  const center = getTrafficLightPosition(mode);
  const position = {
    x: Math.round(center.x - TRAFFIC_LIGHT_DIAMETER / 2),
    y: Math.round(center.y - TRAFFIC_LIGHT_DIAMETER / 2),
  };
  try {
    window.setWindowButtonPosition(position);
    return {
      mode,
      visible: appliedVisible,
      position,
    };
  } catch (error) {
    options.onWarn?.(`setWindowButtonPosition failed: ${String(error)}`);
    return {
      mode: state.mode,
      visible: appliedVisible,
      position: state.position,
    };
  }
}

/** Finishes the backdrop on the created window and returns the backend in effect. */
export function applyWindowGlass(
  window: BaseWindow,
  plan: WindowGlassPlan,
  log: (message: string) => void,
  options?: { showTrafficLights?: boolean },
): GlassBackend {
  if (process.platform !== 'darwin') {
    return plan.backend;
  }

  const guarded = window as unknown as {
    setWindowButtonVisibility?: (visible: boolean) => void;
    setVibrancy?: (type: string | null) => void;
    getNativeWindowHandle?: () => Buffer;
  };

  try {
    guarded.setWindowButtonVisibility?.(options?.showTrafficLights !== false);
  } catch (error) {
    log(`setWindowButtonVisibility failed: ${String(error)}`);
  }

  if (plan.backend !== 'liquid-glass' || !plan.liquidGlass) {
    return plan.backend;
  }

  try {
    const handle = guarded.getNativeWindowHandle?.();
    if (handle) {
      const viewId = plan.liquidGlass.addView(handle, { cornerRadius: WINDOW_CORNER_RADIUS });
      if (typeof viewId === 'number' && viewId >= 0) {
        return 'liquid-glass';
      }
      log(`electron-liquid-glass addView returned ${String(viewId)}; using vibrancy`);
    }
  } catch (error) {
    log(`electron-liquid-glass addView failed: ${String(error)}; using vibrancy`);
  }

  try {
    guarded.setVibrancy?.('under-window');
    return typeof guarded.setVibrancy === 'function' ? 'vibrancy' : 'opaque';
  } catch (error) {
    log(`setVibrancy failed: ${String(error)}`);
    return 'opaque';
  }
}

/**
 * Synchronizes the window backdrop color on theme changes.
 * macOS `vibrancy` and `liquid-glass` follow `nativeTheme.themeSource` natively;
 * the `opaque` backend updates `BaseWindow.setBackgroundColor()` explicitly.
 */
export function syncWindowGlassTheme(
  window: BaseWindow,
  backend: GlassBackend,
  resolvedTheme: ResolvedTheme,
  log?: (message: string) => void,
): void {
  if (window.isDestroyed() || backend !== 'opaque') return;
  const guarded = window as unknown as { setBackgroundColor?: (color: string) => void };
  try {
    guarded.setBackgroundColor?.(resolveOpaqueWindowBackground(resolvedTheme));
  } catch (error) {
    log?.(`setBackgroundColor failed: ${String(error)}`);
  }
}
