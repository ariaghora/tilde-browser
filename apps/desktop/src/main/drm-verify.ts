/**
 * `--verify-drm` self-contained Widevine / DRM diagnostic runner.
 *
 * Works identically in dev mode and inside a packaged `Tilde.app` bundle
 * (requires no dev/test fixtures). Starts a temporary loopback HTTP server
 * (treated as a Chromium Secure Context), opens a hidden WebContentsView on
 * `persist:tilde`, and verifies:
 *   1. castLabs ECS `components` API presence & readiness
 *   2. Widevine CDM status (`components.status()`)
 *   3. EME `navigator.requestMediaKeySystemAccess('com.widevine.alpha', ...)`
 *      and `createMediaKeys()` instantiation
 *   4. Reduced standard Chrome User-Agent identity (no `Electron/` token)
 */

import { app, BaseWindow, WebContentsView } from 'electron';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readLiveComponentsStatus, type DrmStatus } from './drm';

export interface DrmVerifyOptions {
  drmStatus: DrmStatus;
  timeoutMs?: number;
}

export interface EmeProbeResult {
  supported: boolean;
  keySystem?: string;
  mediaKeysCreated?: boolean;
  error?: string;
  reason?: string;
}

export interface DrmVerifyReport {
  ok: boolean;
  packaged: boolean;
  appPath: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  macOS: string;
  checks: {
    ecsAvailable: boolean;
    componentsReady: boolean;
    widevineReady: boolean;
    widevineEmeSupported: boolean;
    widevineMediaKeysCreated: boolean;
    userAgentIsStandardChrome: boolean;
  };
  drm: {
    ecsAvailable: boolean;
    componentsReady: boolean;
    componentsReadyMs?: number;
    componentsError?: string;
    componentsStatus: unknown;
    liveComponentsStatus: unknown;
    widevine: DrmStatus['widevine'];
    userAgent: string;
    rendererUserAgent: string;
    userAgentBrands: Array<{ brand: string; version: string }> | null;
  };
  eme: {
    h264Aac: EmeProbeResult;
    swRobustness: EmeProbeResult;
    vp9Opus: EmeProbeResult;
  };
}

interface PageProbePayload {
  rendererUserAgent: string;
  userAgentBrands: Array<{ brand: string; version: string }> | null;
  h264Aac: EmeProbeResult;
  swRobustness: EmeProbeResult;
  vp9Opus: EmeProbeResult;
}

const DRM_VERIFY_PAGE_SCRIPT = `(async function () {
  async function probe(configs, createKeys) {
    if (typeof navigator.requestMediaKeySystemAccess !== 'function') {
      return { supported: false, reason: 'navigator.requestMediaKeySystemAccess unavailable' };
    }
    try {
      var access = await navigator.requestMediaKeySystemAccess('com.widevine.alpha', configs);
      var mediaKeysCreated = false;
      if (createKeys) {
        var keys = await access.createMediaKeys();
        mediaKeysCreated = Boolean(keys);
      }
      return {
        supported: true,
        keySystem: access.keySystem,
        mediaKeysCreated: createKeys ? mediaKeysCreated : undefined,
      };
    } catch (err) {
      return {
        supported: false,
        error: String(err && err.name ? err.name + ': ' + err.message : err),
      };
    }
  }

  var h264Aac = await probe([{
    initDataTypes: ['cenc'],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
  }], true);

  var swRobustness = await probe([{
    initDataTypes: ['cenc'],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', robustness: 'SW_SECURE_CRYPTO' }],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"', robustness: 'SW_SECURE_DECODE' }],
  }], false);

  var vp9Opus = await probe([{
    initDataTypes: ['webm'],
    audioCapabilities: [{ contentType: 'audio/webm; codecs="opus"' }],
    videoCapabilities: [{ contentType: 'video/webm; codecs="vp09.00.10.08"' }],
  }], false);

  var brands = null;
  try {
    if (navigator.userAgentData && Array.isArray(navigator.userAgentData.brands)) {
      brands = navigator.userAgentData.brands.map(function (b) {
        return { brand: String(b.brand), version: String(b.version) };
      });
    }
  } catch (_) {
    brands = null;
  }

  return {
    rendererUserAgent: String(navigator.userAgent || ''),
    userAgentBrands: brands,
    h264Aac: h264Aac,
    swRobustness: swRobustness,
    vp9Opus: vp9Opus,
  };
})()`;

function startLoopbackServer(): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Tilde DRM Verify</title></head><body><h1>DRM Verify</h1></body></html>');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to bind loopback server for DRM verification'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}/drm-verify` });
    });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export async function runDrmVerify(options: DrmVerifyOptions): Promise<boolean> {
  const { drmStatus } = options;
  const timeoutMs = options.timeoutMs ?? 20_000;

  let server: http.Server | null = null;
  let win: BaseWindow | null = null;

  const fallbackProbe: PageProbePayload = {
    rendererUserAgent: '',
    userAgentBrands: null,
    h264Aac: { supported: false, error: 'DRM verification probe did not complete' },
    swRobustness: { supported: false, error: 'DRM verification probe did not complete' },
    vp9Opus: { supported: false, error: 'DRM verification probe did not complete' },
  };

  let probeResult: PageProbePayload = fallbackProbe;

  try {
    const started = await startLoopbackServer();
    server = started.server;

    win = new BaseWindow({
      width: 640,
      height: 480,
      show: false,
      title: 'Tilde DRM Verification',
    });

    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:tilde',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 640, height: 480 });

    if (drmStatus.userAgent) {
      view.webContents.setUserAgent(drmStatus.userAgent);
    }

    await withTimeout(view.webContents.loadURL(started.url), timeoutMs, undefined);

    probeResult = await withTimeout(
      view.webContents.executeJavaScript(DRM_VERIFY_PAGE_SCRIPT, true) as Promise<PageProbePayload>,
      timeoutMs,
      {
        ...fallbackProbe,
        h264Aac: { supported: false, error: `EME probe timed out after ${timeoutMs} ms` },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    probeResult = {
      ...fallbackProbe,
      h264Aac: { supported: false, error: message },
    };
  } finally {
    try {
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
    } catch {
      // ignore cleanup errors
    }
    if (server) {
      await new Promise<void>((resolve) => {
        try {
          server!.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }

  const liveComponentsStatus = readLiveComponentsStatus();
  const effectiveUa = probeResult.rendererUserAgent || drmStatus.userAgent;
  const userAgentIsStandardChrome =
    effectiveUa.includes('Chrome/') &&
    !effectiveUa.includes('Electron/') &&
    !effectiveUa.includes('Tilde/');

  const checks: DrmVerifyReport['checks'] = {
    ecsAvailable: drmStatus.ecsAvailable,
    componentsReady: drmStatus.componentsReady,
    widevineReady: drmStatus.widevine.ready,
    widevineEmeSupported: probeResult.h264Aac.supported === true,
    widevineMediaKeysCreated: probeResult.h264Aac.mediaKeysCreated === true,
    userAgentIsStandardChrome,
  };

  const ok = Object.values(checks).every(Boolean);

  const report: DrmVerifyReport = {
    ok,
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    electron: drmStatus.electronVersion,
    chrome: drmStatus.chromeVersion,
    node: drmStatus.nodeVersion,
    platform: drmStatus.platform,
    arch: drmStatus.arch,
    macOS: drmStatus.osVersion,
    checks,
    drm: {
      ecsAvailable: drmStatus.ecsAvailable,
      componentsReady: drmStatus.componentsReady,
      componentsReadyMs: drmStatus.componentsReadyMs,
      componentsError: drmStatus.componentsError,
      componentsStatus: drmStatus.componentsStatus,
      liveComponentsStatus,
      widevine: drmStatus.widevine,
      userAgent: drmStatus.userAgent,
      rendererUserAgent: probeResult.rendererUserAgent,
      userAgentBrands: probeResult.userAgentBrands,
    },
    eme: {
      h264Aac: probeResult.h264Aac,
      swRobustness: probeResult.swRobustness,
      vp9Opus: probeResult.vp9Opus,
    },
  };

  const payload = `TILDE_DRM_VERIFY_RESULT_BEGIN\n${JSON.stringify(report, null, 2)}\nTILDE_DRM_VERIFY_RESULT_END\n`;
  await new Promise<void>((resolve) => {
    process.stdout.write(payload, () => resolve());
  });

  return ok;
}
