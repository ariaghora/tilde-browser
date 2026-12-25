/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import { app, nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { getDrmStatus, initDrm } from './drm';
import { createFallbackWorkspaceController, type WorkspaceController } from './engine-adapter';
import { runSmokeCheck } from './smoke-check';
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

function applyDockIcon(): void {
  if (process.platform !== 'darwin') return;
  try {
    const iconPath = path.resolve(app.getAppPath(), 'assets/icons/icon-512.png');
    if (!existsSync(iconPath)) return;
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
    // Integration pass: replace this factory with the @tilde/tiling-core adapter.
    controller = createFallbackWorkspaceController({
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

  const drmStatus = await initDrm({ log: (message) => console.log(`[tilde:drm] ${message}`) });

  if (SMOKE_CHECK) {
    const ok = await runSmokeCheck({
      drmStatus,
      preloadPath: shellPreloadPath(),
      overlayPreloadPath: overlayPreloadPath(),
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
