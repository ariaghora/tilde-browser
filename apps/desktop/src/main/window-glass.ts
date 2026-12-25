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

const OPAQUE_BACKGROUND = '#08090b';
const CLEAR_BACKGROUND = '#00000000';
const WINDOW_CORNER_RADIUS = 16;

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
export function planWindowGlass(log: (message: string) => void): WindowGlassPlan {
  const preference = (process.env.TILDE_WINDOW_GLASS ?? '').trim().toLowerCase();

  if (process.platform !== 'darwin' || preference === 'off') {
    return {
      backend: 'opaque',
      windowOptions: { backgroundColor: OPAQUE_BACKGROUND, titleBarStyle: 'hidden' },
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

/** Finishes the backdrop on the created window and returns the backend in effect. */
export function applyWindowGlass(
  window: BaseWindow,
  plan: WindowGlassPlan,
  log: (message: string) => void,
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
    guarded.setWindowButtonVisibility?.(true);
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
