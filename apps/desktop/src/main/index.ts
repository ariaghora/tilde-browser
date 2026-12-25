/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import { app, nativeImage, nativeTheme } from 'electron';
import * as path from 'node:path';
import { getDrmStatus, initDrm } from './drm';
import type { WorkspaceController } from './engine-adapter';
import { resolveDockIconPath } from './paths';
import { runSmokeCheck } from './smoke-check';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import {
  buildApplicationMenu,
  MainWindow,
  registerShellIpcHandlers,
  setActiveMainWindow,
} from './window-manager';

const SMOKE_CHECK = process.argv.includes('--smoke-check');

app.setName('Tilde');

let controller: WorkspaceController | null = null;
let mainWindow: MainWindow | null = null;

function shellPreloadPath(): string {
  return path.join(__dirname, '../preload/shell-preload.js');
}

function overlayPreloadPath(): string {
  return path.join(__dirname, '../preload/overlay-preload.js');
}

function commandPreloadPath(): string {
  return path.join(__dirname, '../preload/command-preload.js');
}

function panePreloadPath(): string {
  return path.join(__dirname, '../preload/pane-preload.js');
}

function applyDockIcon(): void {
  if (process.platform !== 'darwin') return;
  try {
    const iconPath = resolveDockIconPath();
    if (!iconPath) return;
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    const dock = (app as unknown as { dock?: { setIcon?: (icon: unknown) => void } }).dock;
    dock?.setIcon?.(image);
  } catch (error) {
    console.log(`[tilde] could not set dock icon: ${String(error)}`);
  }
}

function ensureController(): WorkspaceController {
  if (!controller) {
    controller = createTilingCoreWorkspaceController({
      initialUrl: process.env.TILDE_HOME_URL || undefined,
    });
  }
  return controller;
}

function createMainWindow(): MainWindow {
  const win = new MainWindow({
    controller: ensureController(),
    preloadPath: shellPreloadPath(),
    overlayPreloadPath: overlayPreloadPath(),
    commandPreloadPath: commandPreloadPath(),
    panePreloadPath: panePreloadPath(),
    userAgent: getDrmStatus().userAgent,
    show: true,
  });
  mainWindow = win;
  setActiveMainWindow(win);
  win.onClosed = () => {
    if (mainWindow === win) mainWindow = null;
    setActiveMainWindow(null);
  };
  return win;
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  // Tilde is a dark shell: keep the window glass smoked in system Light mode too.
  nativeTheme.themeSource = 'dark';

  const drmStatus = await initDrm({ log: (message) => console.log(`[tilde:drm] ${message}`) });

  if (SMOKE_CHECK) {
    const ok = await runSmokeCheck({
      drmStatus,
      preloadPath: shellPreloadPath(),
      overlayPreloadPath: overlayPreloadPath(),
      commandPreloadPath: commandPreloadPath(),
      panePreloadPath: panePreloadPath(),
    });
    app.exit(ok ? 0 : 1);
    return;
  }

  applyDockIcon();
  registerShellIpcHandlers();
  createMainWindow();
  buildApplicationMenu(() => mainWindow);

  app.on('second-instance', () => {
    if (!mainWindow) return;
    const win = mainWindow.window;
    if (!win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });

  app.on('activate', () => {
    if (!mainWindow) createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

const gotLock = SMOKE_CHECK || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  bootstrap().catch((error: unknown) => {
    console.error('[tilde] failed to start:', error);
    app.exit(1);
  });
}
