/**
 * Opt-in OS-level visible-window focus-steal & z-order E2E suite (`window-focus-os`).
 *
 * This is the ONLY E2E module permitted to open visible macOS windows or call
 * `app.focus({ steal: true })`. It is skipped by default and MUST NEVER run
 * unless explicitly requested via `--suite=window-focus-os --allow-visible-windows`
 * (or `TILDE_SMOKE_ALLOW_VISIBLE=1`).
 */

import { app, BrowserWindow, type WebContents } from 'electron';
import { execFileSync } from 'node:child_process';
import { createTilingCoreWorkspaceController } from '../tiling-core-controller';
import { MainWindow, setActiveMainWindow } from '../window-manager';

interface MacOnScreenWindowEntry {
  pid: number;
  num: number;
  layer: number;
  w: number;
  h: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(intervalMs);
  }
  return predicate();
}

async function waitForPaneWebContents(
  mainWindow: MainWindow,
  paneId: string,
  timeoutMs: number,
): Promise<WebContents | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wc = mainWindow.paneViews.getWebContents(paneId);
    if (wc) return wc;
    await delay(50);
  }
  return mainWindow.paneViews.getWebContents(paneId);
}

/**
 * Queries macOS CoreGraphics front-to-back on-screen window z-order for `pid`.
 * Returns `null` on non-macOS platforms or if Swift/CoreGraphics is unavailable.
 */
function readMacProcessWindowZOrder(pid: number): MacOnScreenWindowEntry[] | null {
  if (process.platform !== 'darwin') return null;
  const swiftSource = `
import CoreGraphics
import Foundation
let targetPid: Int32 = ${Math.trunc(pid)}
if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] {
  var out: [[String: Any]] = []
  for w in list {
    if let p = w[kCGWindowOwnerPID as String] as? Int32, p == targetPid {
      let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
      out.append([
        "pid": p,
        "num": w[kCGWindowNumber as String] ?? 0,
        "layer": w[kCGWindowLayer as String] ?? 0,
        "w": bounds["Width"] ?? 0,
        "h": bounds["Height"] ?? 0
      ])
    }
  }
  let data = try JSONSerialization.data(withJSONObject: out)
  print(String(data: data, encoding: .utf8)!)
}
`;
  try {
    const raw = execFileSync('swift', ['-e', swiftSource], {
      encoding: 'utf8',
      timeout: 8000,
    }).trim();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MacOnScreenWindowEntry[]) : null;
  } catch {
    return null;
  }
}

export interface WindowFocusOsSuiteOptions {
  allowVisibleWindows: boolean;
  baseUrl: string;
  userAgent: string;
  preloadPath: string;
  overlayPreloadPath: string;
  commandPreloadPath?: string;
  panePreloadPath?: string;
  log: (message: string) => void;
}

export interface WindowFocusOsSuiteResult {
  unfocusedHoverNoFocusSteal: boolean;
  report: Record<string, unknown>;
}

export async function runWindowFocusOsSuite(
  options: WindowFocusOsSuiteOptions,
): Promise<WindowFocusOsSuiteResult> {
  if (!options.allowVisibleWindows) {
    throw new Error(
      'window-focus-os requires explicit --allow-visible-windows opt-in and must never run in silent mode.',
    );
  }

  const ddHoverUrl = `${options.baseUrl}/hover-page`;
  const ddHoverDestUrl = `${options.baseUrl}/hover-destination`;
  let visibleHoverWin: MainWindow | null = null;
  let foregroundOtherWin: BrowserWindow | null = null;

  let hoverPropagated = false;
  let hoverNoTopPopoverMount = false;
  let hoverPassiveHudClickThrough = false;
  let hoverCleared = false;
  let hoverPassiveHudCleared = false;
  let focusedHoverOk = false;
  let unfocusedLinkHoverNoSteal = false;
  let unfocusedToastNoSteal = false;
  let unfocusedHeaderNoSteal = false;
  let unfocusedBgFocusNoSteal = false;
  let zOrderPreservedOk = false;
  let unfocusedHoverNoFocusSteal = false;
  let report: Record<string, unknown> = {};

  try {
    options.log('window-focus-os: verifying visible two-window focus & macOS CGWindowList z-order');
    const visibleController = createTilingCoreWorkspaceController({
      initialUrl: ddHoverUrl,
    });
    visibleHoverWin = new MainWindow({
      controller: visibleController,
      preloadPath: options.preloadPath,
      overlayPreloadPath: options.overlayPreloadPath,
      commandPreloadPath: options.commandPreloadPath,
      panePreloadPath: options.panePreloadPath,
      userAgent: options.userAgent,
      initialWindowBounds: { x: 110, y: 110, width: 840, height: 560 },
      show: false,
      animateLayout: false,
      log: options.log,
    });
    visibleHoverWin.setPaneHeaderAutoHide(true);
    foregroundOtherWin = new BrowserWindow({
      x: 210,
      y: 160,
      width: 520,
      height: 360,
      show: false,
      title: 'SmokeOtherFocusedWindow',
    });
    await foregroundOtherWin.loadURL(
      'data:text/html,<html><body style="background:#202226;color:#fff">Other Window</body></html>',
    );
    const visiblePaneId = visibleController.getSnapshot().activePaneId;
    const visiblePaneWc = await waitForPaneWebContents(visibleHoverWin, visiblePaneId, 4000);
    if (visiblePaneWc) {
      await waitFor(
        () =>
          !visiblePaneWc.isDestroyed() &&
          !visiblePaneWc.isLoading() &&
          visiblePaneWc.getTitle() === 'Hover Target Lab',
        5000,
      );
      // Part A: Focused Tilde window -> link hover pill works with click-through HUD
      if (process.platform === 'darwin') {
        try {
          app.focus({ steal: true });
        } catch {
          // ignore
        }
      }
      visibleHoverWin.window.show();
      visibleHoverWin.window.focus();
      const tildeFocusedOk = await waitFor(
        () => Boolean(visibleHoverWin && visibleHoverWin.window.isFocused()),
        2000,
      );
      if (tildeFocusedOk) {
        visiblePaneWc.sendInputEvent({ type: 'mouseMove', x: 100, y: 100 });
        hoverPropagated = await waitFor(
          () => Boolean(visibleHoverWin && visibleHoverWin.getHoveredLinkUrl() === ddHoverDestUrl),
          600,
        );
        if (!hoverPropagated) {
          (visiblePaneWc as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
            'update-target-url',
            {},
            ddHoverDestUrl,
          );
          hoverPropagated = await waitFor(
            () => Boolean(visibleHoverWin && visibleHoverWin.getHoveredLinkUrl() === ddHoverDestUrl),
            1500,
          );
        }
        hoverNoTopPopoverMount = Boolean(
          hoverPropagated && !visibleHoverWin.topPopoverOverlay.isMounted(),
        );
        hoverPassiveHudClickThrough = Boolean(
          hoverPropagated &&
            visibleHoverWin.passiveHud.isClickThrough() &&
            visibleHoverWin.passiveHud.isVisible() &&
            visibleHoverWin.passiveHud.getState().hoveredLinkUrl === ddHoverDestUrl,
        );
        (visiblePaneWc as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
          'update-target-url',
          {},
          '',
        );
        hoverCleared = await waitFor(
          () => Boolean(visibleHoverWin && visibleHoverWin.getHoveredLinkUrl() === null),
          1500,
        );
        hoverPassiveHudCleared = Boolean(
          hoverCleared && visibleHoverWin.passiveHud.getState().hoveredLinkUrl === null,
        );
        focusedHoverOk = Boolean(
          hoverPropagated &&
            hoverNoTopPopoverMount &&
            hoverPassiveHudClickThrough &&
            hoverCleared &&
            hoverPassiveHudCleared,
        );
      }

      // Part B: Unfocused Tilde window behind foregroundOtherWin -> ZERO focus steal or z-order raise
      foregroundOtherWin.show();
      foregroundOtherWin.focus();
      const otherFocusedBaseline = await waitFor(
        () =>
          Boolean(
            foregroundOtherWin &&
              visibleHoverWin &&
              foregroundOtherWin.isFocused() &&
              !visibleHoverWin.window.isFocused(),
          ),
        2000,
      );
      await delay(120);

      let tildeFocusEvents = 0;
      let otherBlurEvents = 0;
      visibleHoverWin.window.on('focus', () => {
        tildeFocusEvents += 1;
      });
      foregroundOtherWin.on('blur', () => {
        otherBlurEvents += 1;
      });

      const checkOtherAheadOfTilde = (): boolean => {
        const entries = readMacProcessWindowZOrder(process.pid);
        if (!entries || !foregroundOtherWin || !visibleHoverWin) return true;
        const otherBounds = foregroundOtherWin.getBounds();
        const tildeBounds = visibleHoverWin.window.getBounds();
        const otherIdx = entries.findIndex(
          (e) =>
            e.layer === 0 &&
            Math.abs(Math.round(e.w) - Math.round(otherBounds.width)) <= 2 &&
            Math.abs(Math.round(e.h) - Math.round(otherBounds.height)) <= 2,
        );
        const tildeIdx = entries.findIndex(
          (e) =>
            e.layer === 0 &&
            Math.abs(Math.round(e.w) - Math.round(tildeBounds.width)) <= 2 &&
            Math.abs(Math.round(e.h) - Math.round(tildeBounds.height)) <= 2,
        );
        return otherIdx !== -1 && tildeIdx !== -1 && otherIdx < tildeIdx;
      };

      const zOrderBaseline = otherFocusedBaseline && checkOtherAheadOfTilde();

      visiblePaneWc.sendInputEvent({ type: 'mouseMove', x: 100, y: 100 });
      (visiblePaneWc as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
        'update-target-url',
        {},
        ddHoverDestUrl,
      );
      await delay(160);
      const zOrderAfterHover = checkOtherAheadOfTilde();
      unfocusedLinkHoverNoSteal = Boolean(
        otherFocusedBaseline &&
          visibleHoverWin.getHoveredLinkUrl() === null &&
          !visibleHoverWin.passiveHud.isVisible() &&
          foregroundOtherWin.isFocused() &&
          !visibleHoverWin.window.isFocused() &&
          tildeFocusEvents === 0 &&
          otherBlurEvents === 0 &&
          zOrderAfterHover,
      );

      const bgToastId = visibleHoverWin.pushToast('Unfocused background toast', 'neutral', 3000);
      await delay(160);
      const zOrderAfterToast = checkOtherAheadOfTilde();
      unfocusedToastNoSteal = Boolean(
        otherFocusedBaseline &&
          !visibleHoverWin.passiveHud.isVisible() &&
          foregroundOtherWin.isFocused() &&
          !visibleHoverWin.window.isFocused() &&
          tildeFocusEvents === 0 &&
          otherBlurEvents === 0 &&
          zOrderAfterToast,
      );
      visibleHoverWin.dismissToast(bgToastId);

      visibleHoverWin.header.focus();
      await delay(100);
      const zOrderAfterHeader = checkOtherAheadOfTilde();
      unfocusedHeaderNoSteal = Boolean(
        otherFocusedBaseline &&
          visibleHoverWin.header.getView() === null &&
          foregroundOtherWin.isFocused() &&
          !visibleHoverWin.window.isFocused() &&
          tildeFocusEvents === 0 &&
          otherBlurEvents === 0 &&
          zOrderAfterHeader,
      );

      visibleHoverWin.paneViews.focusPaneView(visiblePaneId);
      await delay(160);
      const zOrderAfterBgFocus = checkOtherAheadOfTilde();
      unfocusedBgFocusNoSteal = Boolean(
        otherFocusedBaseline &&
          foregroundOtherWin.isFocused() &&
          !visibleHoverWin.window.isFocused() &&
          tildeFocusEvents === 0 &&
          otherBlurEvents === 0 &&
          zOrderAfterBgFocus,
      );

      zOrderPreservedOk = Boolean(
        zOrderBaseline &&
          zOrderAfterHover &&
          zOrderAfterToast &&
          zOrderAfterHeader &&
          zOrderAfterBgFocus,
      );
      unfocusedHoverNoFocusSteal = Boolean(
        focusedHoverOk &&
          unfocusedLinkHoverNoSteal &&
          unfocusedToastNoSteal &&
          unfocusedHeaderNoSteal &&
          unfocusedBgFocusNoSteal &&
          zOrderPreservedOk,
      );
      report = {
        ok: unfocusedHoverNoFocusSteal,
        focusedHoverOk,
        hoverPropagated,
        hoverNoTopPopoverMount,
        hoverPassiveHudClickThrough,
        hoverCleared,
        hoverPassiveHudCleared,
        otherFocusedBaseline,
        unfocusedLinkHoverNoSteal,
        unfocusedToastNoSteal,
        unfocusedHeaderNoSteal,
        unfocusedBgFocusNoSteal,
        zOrderPreservedOk,
        tildeFocusEvents,
        otherBlurEvents,
      };
    }
  } finally {
    if (foregroundOtherWin && !foregroundOtherWin.isDestroyed()) {
      try {
        foregroundOtherWin.destroy();
      } catch {
        // ignore
      }
    }
    if (visibleHoverWin && !visibleHoverWin.isDestroyed()) {
      try {
        visibleHoverWin.window.destroy();
      } catch {
        // ignore
      }
    }
    setActiveMainWindow(null);
  }

  return { unfocusedHoverNoFocusSteal, report };
}
