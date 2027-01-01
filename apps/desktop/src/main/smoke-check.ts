/**
 * `--smoke-check` diagnostic run.
 *
 * Boots the real MainWindow stack hidden (BaseWindow + chrome WebContentsView +
 * pane WebContentsViews + overlay child window), verifies the ECS Widevine CDM
 * with an EME request from a file:// page, prints a concise JSON report, and
 * returns whether the critical checks passed.
 */

import { app, BaseWindow, ipcMain, nativeImage, nativeTheme, session, WebContentsView } from 'electron';
import type { Session as ElectronSession, WebContents } from 'electron';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import {
  buildBrowserIdentityProfile,
  configureBrowserIdentitySession,
  detachBrowserIdentitySession,
  GOOGLE_AUTH_SAFARI_USER_AGENT,
  GOOGLE_AUTH_USER_AGENT,
  hasRecentUserAgentHandoff,
  isGoogleAuthHost,
  normalizeRequestHeaders,
  notifyGoogleAuthPopupOpening,
  prepareWebContentsForUrl,
} from './browser-identity';
import { buildPaneContextMenuTemplate } from './browsing-helpers';
import { readLiveComponentsStatus, type DrmStatus } from './drm';
import {
  assertChromeWebStoreIpcEvent,
  chromeExtensionBridgeRegistry,
  createExtensionManager,
  encodeChromiumExtensionId,
  SHELL_SESSION_PARTITION,
  type ElectronNotificationConstructor,
  type ElectronNotificationLike,
  type ExtensionManager,
  type WebStoreFetchLike,
  type WebStoreResponseLike,
} from './extensions';
import { floatingChromeBoundsFor } from './floating-pane-chrome';
import {
  computeBottomClipGeometry,
  paneViewBoundsFor,
  resolvePaneCornerClipPlan,
  resolvePaneViewBorderRadius,
} from './pane-view-manager';
import { resolveDockIconPath, resolveUiEntryPath } from './paths';
import {
  createPermissionManager,
  isAutoAllowedElectronPermission,
  type PermissionManager,
} from './permission-manager';
import {
  createProfileRuntimeManager,
  type ProfileRuntimeManager,
} from './profile-runtime';
import { attachRendererDiagnostics, createRendererDiagnostics } from './renderer-diagnostics';
import type { TouchIdPrompter } from './password-manager';
import { createSiteDataManager, type SiteDataManager } from './site-data-manager';
import {
  createBrowsingStore,
  createPermissionsStore,
  createProfileStore,
  createSettingsStore,
  createWorkspaceStore,
  DEFAULT_PROFILE_ID,
  type BrowsingStore,
  type PermissionsStore,
  type PersistedWorkspaceExtras,
  type ProfileStore,
  type SettingsStore,
  type VaultKeyProtector,
  type WorkspaceStore,
} from './storage';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import {
  createTranslationHelperClient,
  runTranslationHelperSelfTest,
  type TranslationHelperClient,
} from './translation-helper';
import {
  createTranslationService,
  type TranslationBackend,
  type TranslationService,
} from './translation-service';
import {
  createAppUpdaterManager,
  resolveUpdateFeedUrl,
  type AutoUpdaterLike,
  type AppUpdaterManager,
  type UpdaterFetchLike,
} from './updater';
import {
  configureMacTouchIdWebAuthn,
  createWebAuthnManager,
  type WebAuthnManager,
} from './webauthn';
import { cborEncode, type CborValue } from './webauthn-cbor';
import {
  createMacOsPasskeyNativeAdapter,
  MacOsPasskeyNativeError,
  type RawMacOsPasskeyAddon,
} from './webauthn-macos-native';
import {
  MainWindow,
  mainWindowRegistry,
  normalizeProfileAvatarIcon,
  registerShellIpcHandlers,
  setActiveMainWindow,
  setProfileIpcHandlers,
  setUpdateIpcHandlers,
} from './window-manager';
import { IPC_CHANNELS } from '../shared/contract';
import type {
  ClearBrowsingDataResult,
  CommandBarSnapshot,
  CreateProfileInput,
  DragOverlaySnapshot,
  ExtensionLoadResult,
  ExtensionSnapshot,
  ProfileSummary,
  SiteInfoSnapshot,
  SitePermissionEntry,
  TildeSettings,
  UpdateProfileInput,
  UpdateStatusSnapshot,
  UrlSuggestion,
  WebAuthnCapabilityStatus,
  WebStoreInstallResult,
  WorkspaceSnapshot,
} from '../shared/contract';
import {
  DEFAULT_SMOKE_SUITES,
  SMOKE_SUITE_REGISTRY,
  type SmokeSuiteName,
} from './smoke/suites';
import { runWindowFocusOsSuite } from './smoke/window-focus-os';
import {
  createMockP256Credential,
  runBleScannerSelfTest,
  startLoopbackCablePhoneServer,
  type LoopbackCablePhoneServer,
} from './smoke/webauthn-mock-phone';

export interface SmokeCheckOptions {
  drmStatus: DrmStatus;
  preloadPath: string;
  overlayPreloadPath: string;
  commandPreloadPath?: string;
  panePreloadPath?: string;
  suites?: readonly SmokeSuiteName[];
  allowVisibleWindows?: boolean;
}

interface EmeResult {
  supported: boolean;
  keySystem?: string;
  error?: string;
  reason?: string;
}

interface RendererDiagnosticsSnapshot {
  consoleErrors: string[];
  pageCrashes: string[];
  loadFailures: string[];
}

const EME_SCRIPT = `(async function () {
  if (typeof navigator.requestMediaKeySystemAccess !== 'function') {
    return { supported: false, reason: 'navigator.requestMediaKeySystemAccess unavailable' };
  }
  var configs = [{
    initDataTypes: ['cenc'],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }]
  }];
  try {
    var access = await navigator.requestMediaKeySystemAccess('com.widevine.alpha', configs);
    return { supported: true, keySystem: access.keySystem };
  } catch (err) {
    return { supported: false, error: String(err && err.name ? err.name + ': ' + err.message : err) };
  }
})()`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number, stepMs = 100): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (predicate()) return true;
    } catch {
      // keep polling
    }
    await delay(stepMs);
  }
  return false;
}

async function waitForAsync(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  stepMs = 100,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const remainingMs = Math.max(50, timeoutMs - (Date.now() - started));
    try {
      if (await withTimeout(predicate(), remainingMs, false)) return true;
    } catch {
      // keep polling
    }
    await delay(stepMs);
  }
  return false;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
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

async function evaluate<T>(wc: WebContents, script: string, timeoutMs = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      wc.executeJavaScript(script, true) as Promise<T>,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const snippet = script.replace(/\s+/g, ' ').trim().slice(0, 80);
          reject(new Error(`evaluate timed out after ${timeoutMs}ms: ${snippet}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function requestWidevine(wc: WebContents): Promise<EmeResult> {
  try {
    const result = await withTimeout(
      wc.executeJavaScript(EME_SCRIPT, true) as Promise<EmeResult>,
      12000,
      { supported: false, error: 'EME request timed out' },
    );
    return result ?? { supported: false, error: 'EME returned no result' };
  } catch (error) {
    return { supported: false, error: String(error) };
  }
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
  return null;
}

function startSmokeHttpServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  redirectHits: { a: number; b: number; final: number; spaReload: number };
  e2eNavHits: {
    start: number;
    pageB: number;
    pageC: number;
    pageD: number;
    redirectHop1: number;
    redirectHop2: number;
    redirectFinal: number;
  };
  hardReloadCacheHits: {
    count: number;
    requests: Array<{
      hit: number;
      cacheControl: string;
      pragma: string;
      ifNoneMatch: string;
    }>;
  };
  googleAuthFlowHits: {
    appStart: number;
    serviceLogin: number;
    signin: number;
    subresource: number;
    callback: number;
    appLoaded: number;
    docsStart: number;
    docsServiceLogin: number;
    setOsid: number;
    setOsidMethod: string;
    setOsidBody: string;
    setOsidStatus: number;
    docsDocument: number;
    docsDocumentCookie: string;
    oidcFormPage: number;
    oidcFormPost: number;
    oidcFormPostMethod: string;
    oidcFormPostBody: string;
    oidcFormPostStatus: number;
    headers: Record<string, { ua: string; hasSecCh: boolean }>;
  };
}> {
  return new Promise((resolve, reject) => {
    const redirectHits = { a: 0, b: 0, final: 0, spaReload: 0 };
    const e2eNavHits = {
      start: 0,
      pageB: 0,
      pageC: 0,
      pageD: 0,
      redirectHop1: 0,
      redirectHop2: 0,
      redirectFinal: 0,
    };
    const hardReloadCacheHits = {
      count: 0,
      requests: [] as Array<{
        hit: number;
        cacheControl: string;
        pragma: string;
        ifNoneMatch: string;
      }>,
    };
    const googleAuthFlowHits = {
      appStart: 0,
      serviceLogin: 0,
      signin: 0,
      subresource: 0,
      callback: 0,
      appLoaded: 0,
      docsStart: 0,
      docsServiceLogin: 0,
      setOsid: 0,
      setOsidMethod: '',
      setOsidBody: '',
      setOsidStatus: 0,
      docsDocument: 0,
      docsDocumentCookie: '',
      oidcFormPage: 0,
      oidcFormPost: 0,
      oidcFormPostMethod: '',
      oidcFormPostBody: '',
      oidcFormPostStatus: 0,
      headers: {} as Record<string, { ua: string; hasSecCh: boolean }>,
    };
    const recordAuthFlowHeaders = (key: string, reqHeaders: http.IncomingHttpHeaders): void => {
      const ua = typeof reqHeaders['user-agent'] === 'string' ? reqHeaders['user-agent'] : '';
      const hasSecCh = Object.keys(reqHeaders).some((k) => k.toLowerCase().startsWith('sec-ch-ua'));
      googleAuthFlowHits.headers[key] = { ua, hasSecCh };
    };
    const server = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?', 1)[0];
      if (urlPath === '/identity-fetch') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ headers: req.headers }));
        return;
      }
      if (urlPath === '/identity-iframe') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Identity Iframe</title>` +
            `<script>window.__IDENTITY_IFRAME_HEADERS = ${JSON.stringify(req.headers)};` +
            `window.__IDENTITY_INLINE_BRANDS = navigator.userAgentData ? Array.from(navigator.userAgentData.brands).map(function(b){return {brand:b.brand,version:b.version};}) : null;</script>` +
            `</head><body><p>iframe</p></body></html>`,
        );
        return;
      }
      if (urlPath === '/identity-check') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Accept-CH':
            'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Full-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Platform-Version, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Identity Check</title>` +
            `<script>window.__IDENTITY_DOC_HEADERS = ${JSON.stringify(req.headers)};` +
            `window.__IDENTITY_INLINE_BRANDS = navigator.userAgentData ? Array.from(navigator.userAgentData.brands).map(function(b){return {brand:b.brand,version:b.version};}) : null;</script>` +
            `</head><body><h1>Identity Check</h1><iframe id="identity-subframe" src="/identity-iframe"></iframe></body></html>`,
        );
        return;
      }
      if (urlPath === '/redirect-a') {
        redirectHits.a += 1;
        res.writeHead(302, { Location: '/redirect-b', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/redirect-b') {
        redirectHits.b += 1;
        res.writeHead(302, { Location: '/redirect-final', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/redirect-final') {
        const isSpaVideo2 = req.url === '/redirect-final?v=2';
        if (isSpaVideo2) {
          redirectHits.spaReload += 1;
        } else {
          redirectHits.final += 1;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>${isSpaVideo2 ? 'Redirect SPA Video 2' : 'Redirect Final Target'}</title></head><body><h1>${isSpaVideo2 ? 'Redirect SPA Video 2' : 'Redirect Final Target'}</h1></body></html>`,
        );
        return;
      }
      if (urlPath === '/hard-reload-cache-test') {
        const cacheControl =
          typeof req.headers['cache-control'] === 'string' ? req.headers['cache-control'] : '';
        const pragma =
          typeof req.headers['pragma'] === 'string' ? req.headers['pragma'] : '';
        const ifNoneMatch =
          typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : '';
        if (ifNoneMatch === '"hard-reload-v1"') {
          res.writeHead(304, {
            'Cache-Control': 'public, max-age=3600',
            ETag: '"hard-reload-v1"',
          });
          res.end();
          return;
        }
        hardReloadCacheHits.count += 1;
        const hit = hardReloadCacheHits.count;
        hardReloadCacheHits.requests.push({ hit, cacheControl, pragma, ifNoneMatch });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          ETag: '"hard-reload-v1"',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Hard Reload Cache Test #${hit}</title></head>` +
            `<body><h1 id="cache-hit" data-hit="${hit}">Hit #${hit}</h1></body></html>`,
        );
        return;
      }
      if (urlPath === '/e2e-nav-start') {
        e2eNavHits.start += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>E2E Nav Start</title></head>` +
            `<body style="margin:0;padding:24px;font-family:system-ui;">` +
            `<a id="nav-link-b" href="/e2e-nav-b" style="display:inline-block;padding:18px 28px;background:#0a84ff;color:#fff;font-size:18px;">Go Page B</a>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/e2e-nav-b') {
        e2eNavHits.pageB += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>E2E Nav Page B</title></head>` +
            `<body style="margin:0;padding:24px;font-family:system-ui;">` +
            `<a id="spa-link-c" href="/e2e-nav-c" style="display:inline-block;padding:16px 24px;margin-right:12px;background:#0a84ff;color:#fff;">SPA Page C</a>` +
            `<a id="spa-link-d" href="/e2e-nav-d" style="display:inline-block;padding:16px 24px;margin-right:12px;background:#30d158;color:#fff;">SPA Page D</a>` +
            `<a id="redirect-link" href="/e2e-redirect-1" style="display:inline-block;padding:16px 24px;background:#ff9f0a;color:#000;">Redirect Link</a>` +
            `<script>` +
            `document.getElementById('spa-link-c').addEventListener('click', function(e) {` +
            `  e.preventDefault(); history.pushState({ step: 'c' }, '', '/e2e-nav-c');` +
            `  setTimeout(function() { document.title = 'E2E SPA Page C'; }, 35);` +
            `});` +
            `document.getElementById('spa-link-d').addEventListener('click', function(e) {` +
            `  e.preventDefault(); history.pushState({ step: 'd' }, '', '/e2e-nav-d');` +
            `  setTimeout(function() { document.title = 'E2E SPA Page D'; }, 35);` +
            `});` +
            `</script></body></html>`,
        );
        return;
      }
      if (urlPath === '/e2e-nav-c') {
        e2eNavHits.pageC += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>E2E SPA Page C</title></head><body><h1>E2E SPA Page C</h1></body></html>`,
        );
        return;
      }
      if (urlPath === '/e2e-nav-d') {
        e2eNavHits.pageD += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>E2E SPA Page D</title></head>` +
            `<body style="margin:0;padding:24px;font-family:system-ui;">` +
            `<a id="redirect-link" href="/e2e-redirect-1" style="display:inline-block;padding:18px 28px;background:#ff9f0a;color:#000;font-size:18px;">Multi-Hop Redirect Link</a>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/e2e-redirect-1') {
        e2eNavHits.redirectHop1 += 1;
        res.writeHead(302, { Location: '/e2e-redirect-2', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/e2e-redirect-2') {
        e2eNavHits.redirectHop2 += 1;
        res.writeHead(302, { Location: '/e2e-redirect-final', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/e2e-redirect-final') {
        e2eNavHits.redirectFinal += 1;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>E2E Redirect Final</title></head><body><h1>E2E Redirect Final</h1></body></html>`,
        );
        return;
      }
      if (urlPath === '/google-app-start') {
        googleAuthFlowHits.appStart += 1;
        recordAuthFlowHeaders('appStart', req.headers);
        res.writeHead(302, { Location: '/mock-google-auth/ServiceLogin', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/mock-google-auth/ServiceLogin') {
        googleAuthFlowHits.serviceLogin += 1;
        recordAuthFlowHeaders('serviceLogin', req.headers);
        res.writeHead(302, { Location: '/mock-google-auth/signin', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/mock-google-auth/signin') {
        googleAuthFlowHits.signin += 1;
        recordAuthFlowHeaders('signin', req.headers);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Mock Google Sign-In</title></head><body>` +
            `<a id="complete-signin" href="/mock-google-auth/callback">Continue to Meet</a>` +
            `<script>` +
            `window.__SIGNIN_INIT_UA = navigator.userAgent;` +
            `window.__HAS_OPENER = Boolean(window.opener);` +
            `fetch('/mock-google-auth/subresource').then(function(){window.__SUBRESOURCE_DONE=true;});` +
            `</script>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/mock-google-auth/subresource') {
        googleAuthFlowHits.subresource += 1;
        recordAuthFlowHeaders('subresource', req.headers);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('{"ok":true}');
        return;
      }
      if (urlPath === '/mock-google-auth/callback') {
        googleAuthFlowHits.callback += 1;
        recordAuthFlowHeaders('callback', req.headers);
        res.writeHead(302, { Location: '/google-app-loaded', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/google-app-loaded') {
        googleAuthFlowHits.appLoaded += 1;
        recordAuthFlowHeaders('appLoaded', req.headers);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Mock Google Meet Loaded</title></head><body><h1>Meet Ready</h1></body></html>`,
        );
        return;
      }
      if (urlPath === '/google-docs-start') {
        googleAuthFlowHits.docsStart += 1;
        recordAuthFlowHeaders('docsStart', req.headers);
        res.writeHead(302, { Location: '/mock-google-auth/docs-service-login', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (urlPath === '/mock-google-auth/docs-service-login') {
        googleAuthFlowHits.docsServiceLogin += 1;
        recordAuthFlowHeaders('docsServiceLogin', req.headers);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Mock Google Docs Auth</title></head><body>` +
            `<form id="set-osid-form" method="POST" action="/accounts/SetOSID">` +
            `<input type="hidden" name="osidt" value="smoke-osid-token-42" />` +
            `<input type="hidden" name="continue" value="/document/u/0/" />` +
            `</form>` +
            `<script>document.getElementById('set-osid-form').submit();</script>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/accounts/SetOSID') {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', () => {
          googleAuthFlowHits.setOsid += 1;
          googleAuthFlowHits.setOsidMethod = req.method ?? '';
          googleAuthFlowHits.setOsidBody = body;
          recordAuthFlowHeaders('setOsid', req.headers);
          if (
            req.method !== 'POST' ||
            !body.includes('osidt=smoke-osid-token-42') ||
            !body.includes('continue=%2Fdocument%2Fu%2F0%2F')
          ) {
            googleAuthFlowHits.setOsidStatus = 400;
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('400 Bad Request');
            return;
          }
          googleAuthFlowHits.setOsidStatus = 302;
          res.writeHead(302, {
            'Set-Cookie': 'OSID=smoke_osid_cookie_ok; Path=/; HttpOnly',
            Location: '/document/u/0/',
            'Cache-Control': 'no-store',
          });
          res.end();
        });
        return;
      }
      if (urlPath === '/document/u/0/') {
        googleAuthFlowHits.docsDocument += 1;
        googleAuthFlowHits.docsDocumentCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
        recordAuthFlowHeaders('docsDocument', req.headers);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Mock Google Docs Loaded</title></head><body>` +
            `<h1>Docs Ready</h1>` +
            `<script>window.__DOCS_NAV_UA = navigator.userAgent;</script>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/mock-google-auth/oidc-form-post-start') {
        googleAuthFlowHits.oidcFormPage += 1;
        recordAuthFlowHeaders('oidcFormPage', req.headers);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Mock OIDC Form Post</title></head><body>` +
            `<form id="oidc-form" method="POST" action="/oidc-form-post-callback">` +
            `<input type="hidden" name="code" value="oidc-smoke-code-99" />` +
            `<input type="hidden" name="state" value="csrf-ok" />` +
            `</form>` +
            `<script>document.getElementById('oidc-form').submit();</script>` +
            `</body></html>`,
        );
        return;
      }
      if (urlPath === '/oidc-form-post-callback') {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', () => {
          googleAuthFlowHits.oidcFormPost += 1;
          googleAuthFlowHits.oidcFormPostMethod = req.method ?? '';
          googleAuthFlowHits.oidcFormPostBody = body;
          recordAuthFlowHeaders('oidcFormPost', req.headers);
          if (
            req.method !== 'POST' ||
            !body.includes('code=oidc-smoke-code-99') ||
            !body.includes('state=csrf-ok')
          ) {
            googleAuthFlowHits.oidcFormPostStatus = 400;
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('400 Bad Request');
            return;
          }
          googleAuthFlowHits.oidcFormPostStatus = 200;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(
            `<!doctype html><html><head><meta charset="utf-8"><title>Mock OIDC Form Post Complete</title></head><body><h1>OIDC Complete</h1></body></html>`,
          );
        });
        return;
      }
      if (urlPath === '/hn-style') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>HN Style Unthemed</title></head>` +
            `<body style="margin:8px"><center><table width="85%" bgcolor="#f6f6ef"><tr><td>HN</td></tr></table></center></body></html>`,
        );
        return;
      }
      if (urlPath === '/unstyled-plain') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Unstyled Plain HTML</title></head>` +
            `<body><p>Unstyled black text on standard white web canvas</p></body></html>`,
        );
        return;
      }
      if (urlPath === '/dark-scheme') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="dark"><title>Dark Scheme Native</title></head>` +
            `<body><h1>Dark Color Scheme</h1></body></html>`,
        );
        return;
      }
      let title = 'Tilde Smoke Page';
      let body = '<h1>Tilde Smoke</h1>';
      if (urlPath === '/alpha') {
        title = 'Alpha Research Hub';
        body =
          '<h1>Alpha Research Hub</h1>' +
          '<p>tilde alpha needle alpha needle alpha needle</p>' +
          '<a id="blank-link" href="/popup-split" target="_blank">Open Blank Split</a>';
      } else if (urlPath === '/beta') {
        title = 'Beta Design Spec';
        body = '<h1>Beta Design Spec</h1><p>beta content</p>';
      } else if (urlPath === '/alpha-note') {
        title = 'Alpha Plain Note';
        body = '<h1>Alpha Plain Note</h1><p>unbookmarked history entry</p>';
      } else if (urlPath === '/popup-split') {
        title = 'Popup Routed Split';
        body = '<h1>Popup Routed Split</h1><p>Opened via target=_blank</p>';
      } else if (urlPath === '/reopen-tab') {
        title = 'Reopenable Tab';
        body = '<h1>Reopenable Tab</h1>';
      } else if (urlPath === '/float-note') {
        title = 'Floating Note';
        body = '<h1>Floating Note</h1>';
      } else if (urlPath === '/fullscreen-video') {
        title = 'Fullscreen Video Stage';
        body =
          '<div id="video-stage" style="width:100vw;height:100vh;background:#101114;color:#fff;">Fullscreen Stage</div>';
      } else if (urlPath === '/site-data') {
        title = 'Site Data Lab';
        body = '<h1>Site Data Lab</h1><p>Cookie and localStorage verification</p>';
      } else if (urlPath === '/hover-page') {
        title = 'Hover Target Lab';
        body =
          '<a id="hover-link" href="/hover-destination" style="position:fixed;inset:0;display:block;width:100vw;height:100vh;">Hover Destination</a>';
      } else if (urlPath === '/hover-destination') {
        title = 'Hover Destination';
        body = '<h1>Hover Destination</h1>';
      } else if (urlPath === '/search') {
        title = 'Custom Search Results';
        body = '<h1>Custom Search Results</h1>';
      } else if (urlPath === '/login') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Tilde Login Lab</title></head>` +
            `<body style="margin:0;padding:32px;font-family:system-ui;">` +
            `<h1>Sign In</h1>` +
            `<form id="login-form" method="get" action="/login-done" style="display:flex;flex-direction:column;gap:12px;max-width:320px;">` +
            `<label for="login-email">Email</label>` +
            `<input id="login-email" name="email" type="email" autocomplete="username" placeholder="Email address" style="padding:8px 10px;font-size:14px;" />` +
            `<label for="login-password">Password</label>` +
            `<input id="login-password" name="password" type="password" autocomplete="current-password" placeholder="Password" style="padding:8px 10px;font-size:14px;" />` +
            `<button id="login-submit" type="submit" style="padding:10px 16px;font-size:14px;">Sign In</button>` +
            `</form>` +
            `<script>` +
            `window.__pwEvents = { emailInput: 0, emailChange: 0, passwordInput: 0, passwordChange: 0, submitted: 0 };` +
            `const emailEl = document.getElementById('login-email');` +
            `const pwEl = document.getElementById('login-password');` +
            `const formEl = document.getElementById('login-form');` +
            `emailEl.addEventListener('input', function() { window.__pwEvents.emailInput += 1; });` +
            `emailEl.addEventListener('change', function() { window.__pwEvents.emailChange += 1; });` +
            `pwEl.addEventListener('input', function() { window.__pwEvents.passwordInput += 1; });` +
            `pwEl.addEventListener('change', function() { window.__pwEvents.passwordChange += 1; });` +
            `formEl.addEventListener('submit', function(e) { e.preventDefault(); window.__pwEvents.submitted += 1; });` +
            `</script>` +
            `</body></html>`,
        );
        return;
      } else if (urlPath === '/login-done') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Tilde Login Done</title></head><body><h1>Signed In</h1></body></html>`,
        );
        return;
      } else if (urlPath === '/signup') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Tilde Sign Up Lab</title></head>` +
            `<body style="margin:0;padding:32px;font-family:system-ui;">` +
            `<h1>Create Account</h1>` +
            `<form id="signup-form" method="get" action="/signup-done" style="display:flex;flex-direction:column;gap:12px;max-width:320px;">` +
            `<label for="signup-email">Email</label>` +
            `<input id="signup-email" name="email" type="email" autocomplete="username" placeholder="Email address" style="padding:8px 10px;font-size:14px;" />` +
            `<label for="signup-password">New Password</label>` +
            `<input id="signup-password" name="new-password" type="password" autocomplete="new-password" placeholder="Create password" style="padding:8px 10px;font-size:14px;" />` +
            `<label for="signup-confirm">Confirm Password</label>` +
            `<input id="signup-confirm" name="confirm-password" type="password" autocomplete="new-password" placeholder="Confirm password" style="padding:8px 10px;font-size:14px;" />` +
            `<button id="signup-submit" type="submit" style="padding:10px 16px;font-size:14px;">Create Account</button>` +
            `</form>` +
            `<script>` +
            `window.__signupEvents = { emailInput: 0, passwordInput: 0, passwordChange: 0, confirmInput: 0, confirmChange: 0, submitted: 0 };` +
            `const sEmail = document.getElementById('signup-email');` +
            `const sPw = document.getElementById('signup-password');` +
            `const sConfirm = document.getElementById('signup-confirm');` +
            `const sForm = document.getElementById('signup-form');` +
            `sEmail.addEventListener('input', function() { window.__signupEvents.emailInput += 1; });` +
            `sPw.addEventListener('input', function() { window.__signupEvents.passwordInput += 1; });` +
            `sPw.addEventListener('change', function() { window.__signupEvents.passwordChange += 1; });` +
            `sConfirm.addEventListener('input', function() { window.__signupEvents.confirmInput += 1; });` +
            `sConfirm.addEventListener('change', function() { window.__signupEvents.confirmChange += 1; });` +
            `sForm.addEventListener('submit', function(e) { e.preventDefault(); window.__signupEvents.submitted += 1; });` +
            `</script>` +
            `</body></html>`,
        );
        return;
      } else if (urlPath === '/signup-done') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Tilde Sign Up Done</title></head><body><h1>Account Created</h1></body></html>`,
        );
        return;
      } else if (urlPath === '/translate-ja') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>Tilde 日本語翻訳テスト</title></head>` +
            `<body style="margin:0;padding:24px;font-family:system-ui,sans-serif;line-height:1.6;">` +
            `<h1 id="tr-heading">ティルドのネイティブページ翻訳テスト</h1>` +
            `<p id="tr-p1">これは日本語で書かれた最初のテスト段落です。翻訳エンジンはこの文章を英語へ翻訳します。</p>` +
            `<p id="tr-p2">二番目の段落にはインラインの<code id="tr-inline-code">const tildeKeep = "変更禁止";</code>と<span id="tr-no-translate" translate="no">TildeBrand 保持トークン</span>が含まれています。</p>` +
            `<pre id="tr-pre-block"><code>function preserveBlock() {\n  return "翻訳されないプリフォーマットコード";\n}</code></pre>` +
            `<button id="tr-append-spa" type="button" style="padding:8px 14px;font-size:14px;">動的段落を追加</button>` +
            `<div id="tr-dynamic-host"></div>` +
            `<script>` +
            `(function () {` +
            `  var btn = document.getElementById('tr-append-spa');` +
            `  var host = document.getElementById('tr-dynamic-host');` +
            `  var count = 0;` +
            `  if (btn && host) {` +
            `    btn.addEventListener('click', function () {` +
            `      count += 1;` +
            `      var p = document.createElement('p');` +
            `      p.id = 'tr-dynamic-p-' + count;` +
            `      p.textContent = 'これはボタン操作後に動的に追加された日本語の段落です。ミューテーション監視で自動翻訳されます。';` +
            `      host.appendChild(p);` +
            `    });` +
            `  }` +
            `})();` +
            `</script>` +
            `</body></html>`,
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
      );
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo | null;
      if (!addr || typeof addr.port !== 'number') {
        reject(new Error('Failed to bind local smoke HTTP server'));
        return;
      }
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        redirectHits,
        e2eNavHits,
        hardReloadCacheHits,
        googleAuthFlowHits,
      });
    });
  });
}

function reserveUnusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address() as net.AddressInfo | null;
      const port = addr && typeof addr.port === 'number' ? addr.port : 0;
      probe.close((err) => {
        if (err) reject(err);
        else if (port <= 0) reject(new Error('Failed to reserve loopback port'));
        else resolve(port);
      });
    });
  });
}

// Valid 1x1 transparent PNG bytes for synthetic CRX3 smoke fixtures.
const SMOKE_TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function smokeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildSmokeZipBuffer(
  files: Array<{ name: string; content: Buffer | string; deflate?: boolean }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const raw = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8');
    const method = file.deflate ? 8 : 0;
    const compressed = file.deflate ? zlib.deflateRawSync(raw) : raw;
    const checksum = smokeCrc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function smokeEncodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function smokeEncodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    smokeEncodeVarint((fieldNumber << 3) | 2),
    smokeEncodeVarint(payload.length),
    payload,
  ]);
}

function generateSmokeCrx3Fixture(spec: {
  name: string;
  version: string;
  description: string;
  permissions: string[];
  hostPermissions: string[];
}): { extensionId: string; crxBuffer: Buffer } {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const crxId16 = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const extensionId = encodeChromiumExtensionId(crxId16);

  const manifest = {
    manifest_version: 3,
    name: spec.name,
    version: spec.version,
    description: spec.description,
    key: publicKeyDer.toString('base64'),
    permissions: spec.permissions,
    host_permissions: spec.hostPermissions,
    icons: { '128': 'icon.png' },
    action: { default_title: spec.name },
  };
  const zipBuf = buildSmokeZipBuffer([
    { name: 'manifest.json', content: JSON.stringify(manifest, null, 2), deflate: true },
    { name: 'icon.png', content: SMOKE_TINY_PNG, deflate: false },
  ]);

  const proof = Buffer.concat([
    smokeEncodeBytesField(1, publicKeyDer),
    smokeEncodeBytesField(2, Buffer.from('synthetic-rsa-signature')),
  ]);
  const signedData = smokeEncodeBytesField(1, crxId16);
  const crxHeader = Buffer.concat([
    smokeEncodeBytesField(2, proof),
    smokeEncodeBytesField(10_000, signedData),
  ]);
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'ascii');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(crxHeader.length, 8);
  return {
    extensionId,
    crxBuffer: Buffer.concat([prefix, crxHeader, zipBuf]),
  };
}

export async function runSmokeCheck(options: SmokeCheckOptions): Promise<boolean> {
  const runStartedAt = Date.now();
  const log = (message: string): void => {
    console.log(`[tilde:smoke] ${message}`);
  };
  const selectedSuites: readonly SmokeSuiteName[] =
    options.suites && options.suites.length > 0 ? [...options.suites] : [...DEFAULT_SMOKE_SUITES];
  const allowVisibleWindows = options.allowVisibleWindows === true;
  if (selectedSuites.includes('window-focus-os') && !allowVisibleWindows) {
    console.error(
      '[tilde:smoke] Suite "window-focus-os" requires explicit --allow-visible-windows opt-in.',
    );
    return false;
  }
  const selectedSet = new Set<SmokeSuiteName>(selectedSuites);
  const hasSuite = (name: SmokeSuiteName): boolean => selectedSet.has(name);
  const needsMainWindow = selectedSuites.some((name) => SMOKE_SUITE_REGISTRY[name].needsMainWindow);
  const needsHttpServer = selectedSuites.some((name) => SMOKE_SUITE_REGISTRY[name].needsHttpServer);
  const needsExtensions = selectedSuites.some((name) => SMOKE_SUITE_REGISTRY[name].needsExtensions);
  const needsPrivacyServices = selectedSuites.some(
    (name) => SMOKE_SUITE_REGISTRY[name].needsPrivacyServices,
  );
  const suiteDurationsMs: Partial<Record<SmokeSuiteName, number>> = {};
  const beginSuite = (name: SmokeSuiteName): number => {
    log(`=== suite: ${name} ===`);
    return Date.now();
  };
  const endSuite = (name: SmokeSuiteName, startedAt: number): void => {
    suiteDurationsMs[name] = (suiteDurationsMs[name] ?? 0) + (Date.now() - startedAt);
  };
  const rectMatches = (
    a: { x: number; y: number; width: number; height: number } | null,
    b: { x: number; y: number; width: number; height: number },
  ): boolean =>
    a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  const notes: string[] = [];
  const drm = options.drmStatus;
  const liveComponentsStatus = hasSuite('drm') ? readLiveComponentsStatus() : null;

  let mainWindow: MainWindow | null = null;
  let reloadedWindow: MainWindow | null = null;
  let workspaceStore: WorkspaceStore | null = null;
  let browsingStore: BrowsingStore | null = null;
  let extensionManager: ExtensionManager | null = null;
  let settingsStore: SettingsStore | null = null;
  let permissionsStore: PermissionsStore | null = null;
  let permissionManager: PermissionManager | null = null;
  let detachPermissionSession: (() => void) | null = null;
  let siteDataManager: SiteDataManager | null = null;
  let reloadedWorkspaceStore: WorkspaceStore | null = null;
  let reloadedBrowsingStore: BrowsingStore | null = null;
  let reloadedSettingsStore: SettingsStore | null = null;
  let localServer: http.Server | null = null;
  let baseWindowCreated = false;
  let webContentsViewCreated = false;
  let chromeBridgeExposed = false;
  let windowButtonPositionAvailable = false;
  let overlayCreated = false;
  let overlayIgnoreMouseEventsAvailable = false;
  let overlayBridgeExposed = false;
  let mainContentWidth = 0;
  let mainContentHeight = 0;
  let overlayWidth = 0;
  let overlayHeight = 0;

  let controllerKind = '';
  let controllerKindTilingCore = false;
  let builtShellPath: string | null = null;
  let builtOverlayPath: string | null = null;
  let builtCommandPath: string | null = null;
  let shellExpectedUrl = '';
  let overlayExpectedUrl = '';
  let commandExpectedUrl = '';
  let shellActualUrl = '';
  let overlayActualUrl = '';
  let commandActualUrl = '';
  let shellTitle = '';
  let overlayTitle = '';
  let commandTitle = '';
  let builtShellUiLoaded = false;
  let builtOverlayUiLoaded = false;
  let builtCommandUiLoaded = false;
  let shellReactRendered = false;
  let overlayReactRendered = false;
  let commandBridgeExposed = false;
  let commandReactRendered = false;
  let shellIpc: Record<string, unknown> = {};
  let ipcGetState = false;
  let ipcToggleTabBar = false;
  let ipcToggleTabBarOrientation = false;
  let ipcSplitPane = false;
  let ipcResizeGutter = false;
  let ipcDragOverlaySnapshot = false;
  let ipcDragCancelPreserves = false;
  let ipcDragCommitMutates = false;
  let paneViewsMountedDuringDrag = false;
  let overlayInputShieldToggles = false;
  let ipcFloatPaneUpdatesAndCollapses = false;
  let floatingPaneZOrderAboveTiled = false;
  let ipcMoveFloatingPane = false;
  let ipcResizeFloatingPane = false;
  let ipcFocusFloatingPanePromotesZOrder = false;
  let ipcDockFloatingPaneSettles = false;
  let commandBarOpensAboveAllViews = false;
  let commandBarQueryAndExecuteAction = false;
  let commandBarPaneJump = false;
  let commandBarCloseLeavesZeroStrayOverlays = false;
  let linkDragProgressiveActivation = false;
  let linkDragOverlayPillAndCancel = false;
  let linkDragSplitCreatesTargetUrl = false;
  let linkDragCenterNavigatesPane = false;
  let linkDragAltFloatCreatesFloatingPane = false;
  let linkDragAltDomDropAndRace = false;
  let linkDragAltDomDetails: Record<string, unknown> = {};
  let linkDragTabBarOpensNewTab = false;
  let linkDragUnsafeUrlsRejected = false;
  let linkOptionClickSplitsAndFloats = false;
  let linkPanePreloadIsolated = false;
  let slice2Report: Record<string, unknown> = {};
  let linkDragReport: Record<string, unknown> = {};
  let track2IsolatedDataDir = false;
  let track2HistoryRecorded = false;
  let track2BookmarkToggle = false;
  let track2AutocompleteRanking = false;
  let track2PageZoom = false;
  let track2PinchToZoom = false;
  let track2PinchToZoomReport: Record<string, unknown> = {};
  let track2AudioMuteToggle = false;
  let track2FindInPageLifecycle = false;
  let track2PopupRouting = false;
  let track2ReopenLastClosed = false;
  let track2WorkspaceSaveAndReload = false;
  let track2Report: Record<string, unknown> = {};
  let browserIdentityHttpHeaders = false;
  let browserIdentityJsConsistent = false;
  let browserIdentityPopupConsistent = false;
  let googleAuthCrossBoundaryRedirectNoLoop = false;
  let googleAuthCrossBoundaryRedirectReport: Record<string, unknown> = {};
  let googleAuthCrossBoundaryPostPreserved = false;
  let googleAuthCrossBoundaryPostReport: Record<string, unknown> = {};
  let multiHopRedirectNoLoop = false;
  let multiHopRedirectReport: Record<string, unknown> = {};
  let realClickE2eNavigationStable = false;
  let realClickE2eNavigationReport: Record<string, unknown> = {};
  let browserIdentityReport: Record<string, unknown> = {};
  let track3ExtensionLoadAndMetadata = false;
  let track3ContentScriptAndIsolation = false;
  let track3ExtensionPopupLifecycle = false;
  let track3ExtensionRuntimeBridge = false;
  let track3ExtensionsManagerAbovePanes = false;
  let track3ExtensionUnload = false;
  let track3CompanionDevToolsToggle = false;
  let track3CompanionDevToolsCleanup = false;
  let track3DetachedDevToolsToggle = false;
  let cwsOriginLockOk = false;
  let cwsInstallTopLayerAndProfileIsolationOk = false;
  let cwsCancelCleansStagedTempOk = false;
  let cwsReport: Record<string, unknown> = {};
  let extRuntimeDynamicActionAndOnClickedOk = false;
  let extRuntimeContextMenusOk = false;
  let extRuntimeCookiesIsolationOk = false;
  let extRuntimeWebNavigationOk = false;
  let extRuntimeNotificationsOk = false;
  let extRuntimeTabsExpandedOk = false;
  let extRuntimeCommandsAndOptionsPageOk = false;
  let extRuntimeNativeMessagingSendOk = false;
  let extRuntimeNativeMessagingConnectAndCleanupOk = false;
  let extRuntimeNativeMessagingUnauthorizedRejectedOk = false;
  let extRuntimeReport: Record<string, unknown> = {};
  let extRuntimeE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let cwsE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let track3Report: Record<string, unknown> = {};
  let htmlFullScreenTakeoverAndRestore = false;
  let htmlFullScreenReport: Record<string, unknown> = {};
  let dailyDriverSettingsAndSearch = false;
  let dailyDriverClearSiteData = false;
  let dailyDriverClearBrowsingData = false;
  let dailyDriverPermissions = false;
  let dailyDriverResilienceAndHover = false;
  let dailyDriverTilingErgonomics = false;
  let dailyDriverMemorySaver = false;
  let dailyDriverTopLayerOverlays = false;
  let topUrlAutocompleteOk = false;
  let dailyDriverTabNamingAndRename = false;
  let omniboxRecommendationFirstE2eOk = false;
  let omniboxRecommendationFirstReport: Record<string, unknown> = {};
  let newPaneTabAddressBarFocusE2eOk = false;
  let newPaneTabAddressBarFocusReport: Record<string, unknown> = {};
  let autocompletePaneAnchoredPositioningE2eOk = false;
  let autocompletePaneAnchoredPositioningReport: Record<string, unknown> = {};
  let pointerFocusAndHoverZeroOcclusion = false;
  let pointerFocusAndHoverReport: Record<string, unknown> | null = null;
  let unfocusedHoverNoFocusSteal = false;
  let unfocusedHoverNoFocusStealReport: Record<string, unknown> = {};
  let keyboardNavigationE2e = false;
  let keyboardNavigationE2eReport: Record<string, unknown> = {};
  let topTabBarHorizontalScrollE2e = false;
  let topTabBarHorizontalScrollE2eReport: Record<string, unknown> = {};
  let hardReloadCacheBypassE2e = false;
  let hardReloadCacheBypassE2eReport: Record<string, unknown> = {};
  let dailyDriverReport: Record<string, unknown> = {};
  let flatSidebarZeroGroupsOk = false;
  let legacyWorkspaceMigrationOk = false;
  let flatTabKeyboardNavTopAndSideOk = false;
  let flatSidebarReport: Record<string, unknown> = {};
  let multiProfileDefaultPersonalOk = false;
  let multiProfileSwitcherPopoverZOrderOk = false;
  let multiProfileCreateWorkAndIsolationOk = false;
  let multiProfileCrossWindowDragRejectedOk = false;
  let multiProfileReloadAndDeleteOk = false;
  let multiProfileReport: Record<string, unknown> = {};
  let unthemedWebCanvasWhiteOk = false;
  let darkColorSchemeCanvasDarkOk = false;
  let aboutBlankThemeAwareOk = false;
  let liveThemeSwitchAllSurfacesOk = false;
  let webCanvasAndThemeReport: Record<string, unknown> = {};
  let themeE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let autoUpdatePreloadIpcOk = false;
  let autoUpdateAboutSettingsDarkAndLightOk = false;
  let autoUpdateAutoCheckTogglePersistsOk = false;
  let autoUpdateStreamProgressAndCancelOk = false;
  let autoUpdateCompleteToVerifyingOk = false;
  let autoUpdateReport: Record<string, unknown> = {};
  let autoUpdateE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let appearanceSettingsTabBarLiveOk = false;
  let appearanceSettingsTabBarDivergenceOk = false;
  let appearanceSettingsSiblingsLiveOk = false;
  let appearanceSettingsReport: Record<string, unknown> = {};
  let appearanceE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let trafficLightPositions: Array<{
    mode: string;
    visible: boolean | null;
    position: { x: number; y: number } | null;
  }> = [];
  let dockIconPath: string | null = null;
  let dockIconLoaded = false;
  let dockIconSize: { width: number; height: number } | null = null;
  let shellDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let overlayDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let commandDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let findBarDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let extensionPopupDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let settingsDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let topPopoverDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let reloadedShellDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let multiProfileDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let webAuthnStatusIpcOk = false;
  let webAuthnProvisionedTouchId = false;
  let webAuthnTouchIdAvailableOk = false;
  let webAuthnIpcShellRejectedOk = false;
  let webAuthnBleScannerSelfTestOk = false;
  let webAuthnGoogleAuthCoexistenceOk = false;
  let macOsPasskeyAddonLoadOk = false;
  let macOsPasskeyEntitledMockE2eOk = false;
  let webAuthnHybridGetE2eOk = false;
  let webAuthnHybridCreateChoiceE2eOk = false;
  let webAuthnHybridCancelAbortCloseE2eOk = false;
  let webAuthnPickerZOrderAndSelectOk = false;
  let webAuthnPickerCancelAndCloseOk = false;
  let webAuthnReport: Record<string, unknown> = {};
  let webAuthnE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let pwSavePromptAndEncryptionOk = false;
  let pwAutofillAndEventsOk = false;
  let pwGenerateStrongPasswordOk = false;
  let pwSettingsAndOptOutOk = false;
  let pwMultiProfileIsolationOk = false;
  let passwordsReport: Record<string, unknown> = {};
  let passwordsE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let trHelperSelfTestOk = false;
  let trLanguageDetectAndHeaderBtnOk = false;
  let trPopoverZOrderAndCloseOk = false;
  let trReplaceModeAndExclusionsOk = false;
  let trDynamicSpaMutationOk = false;
  let trAltHoverPeekTooltipOk = false;
  let trBilingualAndShowOriginalOk = false;
  let trNeverTranslateSitePersistsOk = false;
  let trBotGuardPrototypeCleanOk = false;
  let translationReport: Record<string, unknown> = {};
  let translationE2eDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let primaryDiagnosticsCaptured = false;
  let reloadedDiagnosticsCaptured = false;

  let paneCapabilities: {
    borderRadiusSupported: boolean;
    borderRadiusApplied: boolean;
    borderRadiusRadius: number;
    setVisibleSupported: boolean;
    viewCount: number;
  } = {
    borderRadiusSupported: false,
    borderRadiusApplied: false,
    borderRadiusRadius: 0,
    setVisibleSupported: false,
    viewCount: 0,
  };
  let paneViewInsetApplied = false;
  let paneHeaderAutoHideDefault = false;
  let paneHeaderPinnedGeometry = false;
  let paneHeaderToggleRestores = false;
  let floatingPaneBorderRadiusZero = false;
  let tiledRoundedWhileFloating = false;
  let floatingChromeBackdropDark = false;
  let dockedPaneBorderRadiusRestored = false;
  let bottomCornerClipAndInputVerified = false;
  let bottomCornerClipReport: Record<string, unknown> | null = null;
  let postFullscreenFloatingRadiusZero = false;
  let postWakePinnedRadiusZero = false;
  let postWakeFloatingRadiusZero = false;
  let postWakeAutoHideRadius11 = false;
  let reloadedPinnedAndFloatingRadiusZero = false;
  let paneCornerRadiusPolicyVerified = false;
  let paneCornerRadiusReport: Record<string, unknown> = {};
  let glassBackend = 'unknown';
  let emeResult: EmeResult = { supported: false, reason: 'not run' };
  let appliedUserAgent = '';
  let gpuFeatureStatus: Record<string, unknown> | null = null;

  const tempHtml = path.join(tmpdir(), `tilde-smoke-${process.pid}.html`);
  const tempDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-data-'));
  const previousTildeDataDir = process.env.TILDE_DATA_DIR;
  const findBarDiag = createRendererDiagnostics();
  let latestWorkspaceExtras: PersistedWorkspaceExtras = {};
  const preventAutoQuit = (): void => undefined;
  app.on('window-all-closed', preventAutoQuit);

  const windowButtonVisibilityAvailable =
    typeof (BaseWindow.prototype as unknown as { setWindowButtonVisibility?: unknown })
      .setWindowButtonVisibility === 'function';

  try {
    process.env.TILDE_DATA_DIR = tempDataDir;
    registerShellIpcHandlers();

    let startedHttpServer: Awaited<ReturnType<typeof startSmokeHttpServer>> | null = null;
    if (needsHttpServer) {
      startedHttpServer = await startSmokeHttpServer();
      localServer = startedHttpServer.server;
    }
    const baseUrl = startedHttpServer?.baseUrl ?? '';
    const redirectHits = startedHttpServer?.redirectHits ?? { a: 0, b: 0, final: 0, spaReload: 0 };
    const e2eNavHits = startedHttpServer?.e2eNavHits ?? {
      start: 0,
      pageB: 0,
      pageC: 0,
      pageD: 0,
      redirectHop1: 0,
      redirectHop2: 0,
      redirectFinal: 0,
    };
    const hardReloadCacheHits = startedHttpServer?.hardReloadCacheHits ?? {
      count: 0,
      requests: [],
    };
    const googleAuthFlowHits = startedHttpServer?.googleAuthFlowHits ?? {
      appStart: 0,
      serviceLogin: 0,
      signin: 0,
      subresource: 0,
      callback: 0,
      appLoaded: 0,
      docsStart: 0,
      docsServiceLogin: 0,
      setOsid: 0,
      setOsidMethod: '',
      setOsidBody: '',
      setOsidStatus: 0,
      docsDocument: 0,
      docsDocumentCookie: '',
      oidcFormPage: 0,
      oidcFormPost: 0,
      oidcFormPostMethod: '',
      oidcFormPostBody: '',
      oidcFormPostStatus: 0,
      headers: {} as Record<string, { ua: string; hasSecCh: boolean }>,
    };

    if (needsMainWindow) {
      workspaceStore = createWorkspaceStore({
        debounceMs: 25,
        autoBindBeforeQuit: false,
        log,
      });
      browsingStore = createBrowsingStore({
        historySaveDebounceMs: 25,
        autoBindBeforeQuit: false,
        log,
      });
      if (needsExtensions) {
        extensionManager = createExtensionManager({
          dataDir: tempDataDir,
          log,
        });
        await extensionManager.initialize();
      }
      settingsStore = createSettingsStore({
        dataDir: tempDataDir,
        log,
      });
      if (needsPrivacyServices) {
        permissionsStore = createPermissionsStore({
          dataDir: tempDataDir,
          log,
        });
        permissionManager = createPermissionManager({
          store: permissionsStore,
          log,
        });
        siteDataManager = createSiteDataManager({
          session: session.defaultSession,
          forbiddenSessions: [session.fromPartition(SHELL_SESSION_PARTITION)],
          browsingStore,
          log,
        });
      }
      const resolvedTempDataDir = path.resolve(tempDataDir);
      track2IsolatedDataDir =
        workspaceStore.dataDir === resolvedTempDataDir &&
        browsingStore.dataDir === resolvedTempDataDir;

      builtShellPath = resolveUiEntryPath('index.html');
      builtOverlayPath = resolveUiEntryPath('overlay.html');
      builtCommandPath = resolveUiEntryPath('command.html');
      if (builtShellPath) shellExpectedUrl = pathToFileURL(builtShellPath).href;
      if (builtOverlayPath) overlayExpectedUrl = pathToFileURL(builtOverlayPath).href;
      if (builtCommandPath) commandExpectedUrl = pathToFileURL(builtCommandPath).href;

      const iconCandidate = resolveDockIconPath();
      dockIconPath = iconCandidate;
      if (iconCandidate) {
        const image = nativeImage.createFromPath(iconCandidate);
        if (image && !image.isEmpty()) {
          dockIconLoaded = true;
          dockIconSize = image.getSize();
        }
      }
      if (!dockIconLoaded) {
        notes.push(`Dock icon could not be loaded (candidate: ${String(dockIconPath)}).`);
      }

      const controller = createTilingCoreWorkspaceController({
        initialUrl: 'about:blank',
        onStatePersist: (state) => {
          workspaceStore?.save(state, latestWorkspaceExtras);
        },
      });
      controllerKind = controller.kind;
      controllerKindTilingCore = controller.kind === '@tilde/tiling-core';
      // Keep smoke deterministic: avoid external network loads in the initial panes.
      for (const pane of controller.getSnapshot().panes) {
        controller.navigatePane(pane.id, 'about:blank');
      }

      mainWindow = new MainWindow({
        controller,
        preloadPath: options.preloadPath,
        overlayPreloadPath: options.overlayPreloadPath,
        commandPreloadPath: options.commandPreloadPath,
        panePreloadPath: options.panePreloadPath,
        userAgent: drm.userAgent,
        browsingStore,
        ...(extensionManager ? { extensionManager } : {}),
        settingsStore,
        ...(siteDataManager ? { siteDataManager } : {}),
        ...(permissionManager ? { permissionManager } : {}),
        onPaneHeaderAutoHideChange: (enabled) => {
          latestWorkspaceExtras = { ...latestWorkspaceExtras, paneHeaderAutoHide: enabled };
          const state = controller.getWorkspaceState?.();
          if (state) workspaceStore?.save(state, latestWorkspaceExtras);
        },
        show: false,
        animateLayout: false,
        log,
      });
      setActiveMainWindow(mainWindow);
      if (permissionManager) {
        detachPermissionSession = permissionManager.attachToSession(
          session.defaultSession,
          (wc) => {
            if (!wc || !mainWindow || mainWindow.isDestroyed()) return null;
            return mainWindow.paneViews.getPaneIdForWebContents(wc as WebContents);
          },
        );
      }
    const initialFindWc = mainWindow.findBar.getWebContents();
    if (initialFindWc) {
      attachRendererDiagnostics(initialFindWc, 'find-bar', findBarDiag);
    }
    glassBackend = mainWindow.glassBackend;

    const win = mainWindow.window;
    baseWindowCreated = win instanceof BaseWindow;
    const contentBounds = win.getContentBounds();
    mainContentWidth = contentBounds.width;
    mainContentHeight = contentBounds.height;
    webContentsViewCreated = mainWindow.chromeView instanceof WebContentsView;
    windowButtonPositionAvailable =
      typeof (win as unknown as { setWindowButtonPosition?: unknown }).setWindowButtonPosition === 'function';

    await withTimeout(mainWindow.chromeReady, 8000, undefined);
    const chromeWc = mainWindow.chromeView.webContents;
    await waitForAsync(async () => {
      const bridgeType = await evaluate<string>(chromeWc, 'typeof window.tilde');
      const islands = await evaluate<number>(
        chromeWc,
        "document.querySelectorAll('.pane-island').length",
      );
      return bridgeType === 'object' && islands > 0;
    }, 6000, 100);
    await delay(100);

    shellActualUrl = chromeWc.getURL();
    try {
      shellTitle = chromeWc.getTitle();
    } catch {
      shellTitle = '';
    }
    builtShellUiLoaded = Boolean(shellExpectedUrl && shellActualUrl === shellExpectedUrl);
    try {
      chromeBridgeExposed = (await evaluate<string>(chromeWc, 'typeof window.tilde')) === 'object';
      shellReactRendered = await evaluate<boolean>(
        chromeWc,
        "Boolean(document.querySelector('.app-root') && document.querySelectorAll('.pane-island').length > 0)",
      );
    } catch (error) {
      notes.push(`shell renderer check failed: ${String(error)}`);
    }

    paneCapabilities = mainWindow.paneViews.getCapabilities();
    const insetPaneViews = mainWindow.paneViews;
    const insetSnapshot = mainWindow.getPresentedSnapshot();
    paneViewInsetApplied =
      insetSnapshot.panes.length > 0 &&
      insetSnapshot.panes.every((pane) => {
        const applied = insetPaneViews.getAppliedBounds(pane.id);
        const expected = paneViewBoundsFor(pane);
        return (
          applied !== null &&
          applied.x === expected.x &&
          applied.y === expected.y &&
          applied.width === expected.width &&
          applied.height === expected.height
        );
      });
    notes.push(
      paneCapabilities.borderRadiusSupported && paneCapabilities.borderRadiusApplied
        ? `View/WebContentsView setBorderRadius(${paneCapabilities.borderRadiusRadius}) supported and applied via unified resolvePaneCornerClipPlan policy. Auto-hide tiled panes use 11 pt all-corners radius; floating panes and pinned-header tiled panes use bottom-only 11 pt native View clipping with 0 pt direct WebContentsView radius (sharp 90° top corners + concentrically clipped 11 pt bottom corners); HTML5 fullscreen panes use 0 pt full-bleed.`
        : 'WebContentsView.setBorderRadius support could not be confirmed on this Electron build.',
    );

    const getShellState = async (): Promise<WorkspaceSnapshot> =>
      evaluate<WorkspaceSnapshot>(chromeWc, 'window.tilde.getState()');

    const ensureCommandBarReady = async (): Promise<WebContents | null> => {
      await withTimeout(mainWindow!.commandBar.waitForReady(), 8000, undefined);
      const wc = mainWindow!.commandBar.getWebContents();
      if (wc && !wc.isDestroyed()) {
        await waitForAsync(
          async () => (await evaluate<string>(wc, 'typeof window.tildeCommand')) === 'object',
          4000,
          100,
        );
      }
      return wc;
    };

    let coreT0 = 0;
    if (hasSuite('core')) {
      coreT0 = beginSuite('core');
    // Pre-create the overlay child window so we can verify the real built
    // overlay UI document and its preload bridge before dragging.
    mainWindow.overlay.ensureWindow();
    await withTimeout(mainWindow.overlay.waitForReady(), 8000, undefined);
    const overlayWin = mainWindow.overlay.getWindow();
    const overlayWc = overlayWin ? overlayWin.webContents : null;
    if (overlayWin && overlayWc) {
      await waitForAsync(
        async () => (await evaluate<string>(overlayWc, 'typeof window.tildeOverlay')) === 'object',
        4000,
        100,
      );
      overlayActualUrl = overlayWc.getURL();
      try {
        overlayTitle = overlayWc.getTitle();
      } catch {
        overlayTitle = '';
      }
      builtOverlayUiLoaded = Boolean(overlayExpectedUrl && overlayActualUrl === overlayExpectedUrl);
      try {
        overlayBridgeExposed =
          (await evaluate<boolean>(
            overlayWc,
            "typeof window.tildeOverlay === 'object' && typeof window.tildeOverlay.updatePaneDrag === 'function' && typeof window.tildeOverlay.endPaneDrag === 'function'",
          )) === true;
        await evaluate<boolean>(
          overlayWc,
          "window.__tildeOverlayEvents = []; window.tildeOverlay.onDragStateChange(function(state){ window.__tildeOverlayEvents.push(state); }); true;",
        );
      } catch (error) {
        notes.push(`overlay bridge check failed: ${String(error)}`);
      }
    } else {
      notes.push('Overlay child BrowserWindow was not created.');
    }

    const captureTrafficLight = (mode: string): void => {
      trafficLightPositions.push({
        mode,
        visible: mainWindow?.trafficLightVisible ?? null,
        position: mainWindow?.trafficLightPosition ?? null,
      });
    };
    captureTrafficLight('initial');

    const initialSnapshot = await getShellState();
    captureTrafficLight('shell-getState');
    ipcGetState = Boolean(
      initialSnapshot &&
        typeof initialSnapshot.activeTabId === 'string' &&
        Array.isArray(initialSnapshot.panes) &&
        Array.isArray(initialSnapshot.gutters) &&
        Array.isArray(initialSnapshot.tabs),
    );

    // Pane titlebar modes: auto-hide (default) fills the island interior,
    // pinned starts the page view below the header.
    const paneViewsMatch = (
      snapshot: WorkspaceSnapshot,
      topInset: (pane: WorkspaceSnapshot['panes'][number]) => number,
    ): boolean =>
      snapshot.panes.length > 0 &&
      snapshot.panes.every((pane) => {
        const applied = mainWindow?.paneViews.getAppliedBounds(pane.id) ?? null;
        const top = topInset(pane);
        const expectedRadius = resolvePaneViewBorderRadius({
          isFloating: false,
          paneHeaderAutoHide: snapshot.paneHeaderAutoHide === true,
          isHtmlFullScreen: false,
          pane,
          islandRadius: paneCapabilities.borderRadiusRadius,
        });
        const expectedPlan = resolvePaneCornerClipPlan({
          isFloating: false,
          paneHeaderAutoHide: snapshot.paneHeaderAutoHide === true,
          isHtmlFullScreen: false,
          pane,
          islandRadius: paneCapabilities.borderRadiusRadius,
        });
        const appliedRadius = mainWindow?.paneViews.getAppliedBorderRadius(pane.id) ?? null;
        const appliedMode = mainWindow?.paneViews.getAppliedCornerClipMode(pane.id) ?? null;
        const appliedBottomRadius =
          mainWindow?.paneViews.getAppliedBottomBorderRadius(pane.id) ?? null;
        const radiusMatches =
          !paneCapabilities.borderRadiusSupported ||
          (appliedRadius === expectedRadius &&
            appliedMode === expectedPlan.mode &&
            appliedBottomRadius === expectedPlan.radius);
        return (
          applied !== null &&
          applied.x === pane.rect.x + 1 &&
          applied.y === pane.rect.y + top &&
          applied.width === pane.rect.width - 2 &&
          applied.height === pane.rect.height - top - 1 &&
          radiusMatches
        );
      });
    paneHeaderAutoHideDefault =
      initialSnapshot.paneHeaderAutoHide === true && paneViewsMatch(initialSnapshot, () => 1);
    await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
    const pinnedSnapshot = await getShellState();
    paneHeaderPinnedGeometry =
      pinnedSnapshot.paneHeaderAutoHide === false &&
      paneViewsMatch(pinnedSnapshot, (pane) => pane.headerRect.height);
    await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
    const restoredSnapshot = await getShellState();
    paneHeaderToggleRestores =
      restoredSnapshot.paneHeaderAutoHide === true && paneViewsMatch(restoredSnapshot, () => 1);

    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');
    const hiddenState = await getShellState();
    captureTrafficLight('hidden');
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBarOrientation()');
    const hiddenFlippedState = await getShellState();
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');
    const sideState = await getShellState();
    captureTrafficLight('side');
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBarOrientation()');
    const topState = await getShellState();
    captureTrafficLight('top');
    ipcToggleTabBar =
      hiddenState.tabBarMode === 'hidden' &&
      (!windowButtonVisibilityAvailable ||
        trafficLightPositions.some(
          (entry) =>
            entry.mode === 'hidden' && entry.visible === false && entry.position === null,
        )) &&
      (!windowButtonVisibilityAvailable ||
        trafficLightPositions.some(
          (entry) =>
            entry.mode === 'side' && entry.visible === true && entry.position !== null,
        )) &&
      (!windowButtonVisibilityAvailable ||
        trafficLightPositions.some(
          (entry) =>
            entry.mode === 'top' && entry.visible === true && entry.position !== null,
        )) &&
      sideState.tabBarMode === 'side' &&
      topState.tabBarMode === 'top';
    ipcToggleTabBarOrientation =
      hiddenFlippedState.tabBarMode === 'hidden' && sideState.tabBarMode === 'side';

    const beforeSplit = await getShellState();
    const splitPaneId = beforeSplit.activePaneId;
    await evaluate<void>(
      chromeWc,
      `window.tilde.splitPane(${JSON.stringify(splitPaneId)}, 'right', 'about:blank')`,
    );
    const afterSplit = await getShellState();
    ipcSplitPane = Boolean(
      afterSplit.panes.length === beforeSplit.panes.length + 1 &&
        afterSplit.gutters.length === beforeSplit.gutters.length + 1 &&
        afterSplit.activePaneId !== splitPaneId,
    );

    let afterResize = afterSplit;
    const gutter = afterSplit.gutters[0];
    if (gutter) {
      await evaluate<void>(
        chromeWc,
        `window.tilde.resizeGutter(${JSON.stringify(gutter.splitPath)}, 40)`,
      );
      afterResize = await getShellState();
      const resized = afterResize.gutters.find((candidate) => candidate.splitPath === gutter.splitPath);
      ipcResizeGutter = Boolean(
        resized && resized.ratio !== gutter.ratio && resized.ratio > gutter.ratio,
      );
    }

    // Wait briefly for newly split `about:blank` pane metadata (`isLoading` /
    // `pageBackground`) to settle so drag-cancel snapshot equality is deterministic.
    await waitForAsync(async () => {
      const current = await getShellState();
      return current.panes.every((pane) => !pane.isLoading);
    }, 2000, 50);
    await delay(50);
    afterResize = await getShellState();
    const stateBeforeDrag = afterResize;
    const draggedPane =
      stateBeforeDrag.panes.find((pane) => pane.id === stateBeforeDrag.activePaneId) ??
      stateBeforeDrag.panes[0];
    const targetPane =
      draggedPane &&
      stateBeforeDrag.panes.find(
        (pane) =>
          pane.id !== draggedPane.id &&
          (pane.rect.x !== draggedPane.rect.x ||
            pane.rect.y !== draggedPane.rect.y ||
            pane.rect.width !== draggedPane.rect.width ||
            pane.rect.height !== draggedPane.rect.height),
      );

    if (draggedPane && targetPane) {
      const targetX = Math.round(targetPane.rect.x + targetPane.rect.width / 2);
      const targetY = Math.round(targetPane.rect.y + targetPane.rect.height / 2);

      await evaluate<void>(
        chromeWc,
        `window.tilde.startPaneDrag(${JSON.stringify(draggedPane.id)}, ${targetX}, ${targetY})`,
      );
      await evaluate<void>(
        chromeWc,
        `window.tilde.updatePaneDrag(${targetX}, ${targetY}, false)`,
      );
      await delay(200);

      const mountedDuringDrag =
        stateBeforeDrag.panes.every(
          (pane) =>
            mainWindow?.paneViews.isMounted(pane.id) === true &&
            mainWindow?.paneViews.getAppliedBounds(pane.id) !== null,
        ) && win.contentView.children.length >= 1 + stateBeforeDrag.panes.length;
      const shieldActiveDuringDrag = mainWindow.overlay.isClickThrough() === false;

      let overlayState: DragOverlaySnapshot | null = null;
      let overlayEvents: Array<DragOverlaySnapshot | null> = [];
      if (overlayWc) {
        try {
          overlayReactRendered = await waitForAsync(
            async () => evaluate<boolean>(overlayWc, "Boolean(document.querySelector('.overlay-root'))"),
            2000,
            50,
          );
          // Re-apply the synthetic pointer right before reading state so a live
          // host cursor over the overlay window cannot overwrite targetX/targetY.
          await evaluate<void>(
            chromeWc,
            `window.tilde.updatePaneDrag(${targetX}, ${targetY}, false)`,
          );
          overlayState = await evaluate<DragOverlaySnapshot | null>(
            overlayWc,
            'window.tildeOverlay.getDragState()',
          );
          overlayEvents = await evaluate<Array<DragOverlaySnapshot | null>>(
            overlayWc,
            'window.__tildeOverlayEvents || []',
          );
        } catch (error) {
          notes.push(`overlay drag state check failed: ${String(error)}`);
        }
      }
      const pushedActive =
        Array.isArray(overlayEvents) &&
        overlayEvents.some(
          (event) =>
            event !== null &&
            event.active === true &&
            event.draggedPaneId === draggedPane.id,
        );
      ipcDragOverlaySnapshot = Boolean(
        overlayState &&
          overlayState.active === true &&
          overlayState.draggedPaneId === draggedPane.id &&
          overlayState.activeDrop &&
          overlayState.activeDrop.kind === 'pane-swap' &&
          overlayState.activeDrop.targetPaneId === targetPane.id &&
          pushedActive,
      );
      shellIpc.overlayDragState = overlayState
        ? {
            active: overlayState.active,
            draggedPaneId: overlayState.draggedPaneId,
            label: overlayState.activeDrop ? overlayState.activeDrop.label : null,
          }
        : null;

      await evaluate<void>(chromeWc, 'window.tilde.endPaneDrag(false)');
      const afterCancel = await getShellState();
      ipcDragCancelPreserves =
        JSON.stringify(afterCancel) === JSON.stringify(stateBeforeDrag);
      if (!ipcDragCancelPreserves) {
        notes.push(
          `dragCancelPreserves diff: before=${JSON.stringify(stateBeforeDrag)} after=${JSON.stringify(afterCancel)}`,
        );
      }
      const clickThroughRestored = mainWindow.overlay.isClickThrough() === true;
      paneViewsMountedDuringDrag = mountedDuringDrag;
      overlayInputShieldToggles = shieldActiveDuringDrag && clickThroughRestored;

      await evaluate<void>(
        chromeWc,
        `(async () => {
          await window.tilde.startPaneDrag(${JSON.stringify(draggedPane.id)}, ${targetX}, ${targetY});
          await window.tilde.updatePaneDrag(${targetX}, ${targetY}, true);
          await window.tilde.endPaneDrag(true);
        })()`,
      );
      const afterCommit = await getShellState();
      const draggedAfter = afterCommit.panes.find((pane) => pane.id === draggedPane.id);
      const targetAfter = afterCommit.panes.find((pane) => pane.id === targetPane.id);
      ipcDragCommitMutates = Boolean(
        JSON.stringify(afterCommit) !== JSON.stringify(stateBeforeDrag) &&
          draggedAfter &&
          targetAfter &&
          JSON.stringify(draggedAfter.rect) === JSON.stringify(targetPane.rect) &&
          JSON.stringify(targetAfter.rect) === JSON.stringify(draggedPane.rect),
      );
    } else {
      notes.push('Drag smoke check could not pick a dragged/target pane pair.');
    }
    } // end core base checks (tiling ergonomics runs below)

    // -------------------------------------------------------------------------
    // Slice 2: Floating Panes (float, split collapse, bounds/z-order, move,
    // resize, focus z-order promotion, and dock-back)
    // -------------------------------------------------------------------------
    if (hasSuite('floating')) {
      const floatingT0 = beginSuite('floating');
      let stateBeforeFloat = await getShellState();
      if (stateBeforeFloat.panes.length < 2 && stateBeforeFloat.panes[0]) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.splitPane(${JSON.stringify(stateBeforeFloat.panes[0].id)}, 'right', 'about:blank')`,
        );
        await delay(60);
        stateBeforeFloat = await getShellState();
      }
    const floatTargetPane =
      stateBeforeFloat.panes.find((pane) => pane.id === stateBeforeFloat.activePaneId) ??
      stateBeforeFloat.panes[0];

    if (floatTargetPane && stateBeforeFloat.panes.length >= 2) {
      const tiledCountBefore = stateBeforeFloat.panes.length;
      const gutterCountBefore = stateBeforeFloat.gutters.length;
      const originalPaneView = mainWindow.paneViews.getView(floatTargetPane.id);
      const originalPaneWcId = mainWindow.paneViews.getWebContents(floatTargetPane.id)?.id ?? null;

      await evaluate<void>(
        chromeWc,
        `window.tilde.floatPane(${JSON.stringify(floatTargetPane.id)})`,
      );
      const afterFloat = await getShellState();
      const floated = afterFloat.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
      const floatedView = mainWindow.paneViews.getView(floatTargetPane.id);
      const floatedWcId = mainWindow.paneViews.getWebContents(floatTargetPane.id)?.id ?? null;
      const floatedAppliedBounds = mainWindow.paneViews.getAppliedBounds(floatTargetPane.id);
      const floatingChromeView = mainWindow.floatingChrome.getView(floatTargetPane.id);

      const remainingTiledBoundsValid =
        afterFloat.panes.length === tiledCountBefore - 1 &&
        afterFloat.gutters.length === gutterCountBefore - 1 &&
        !afterFloat.panes.some((pane) => pane.id === floatTargetPane.id) &&
        afterFloat.panes.every((pane) => {
          const applied = mainWindow?.paneViews.getAppliedBounds(pane.id) ?? null;
          return (
            pane.rect.width > 0 &&
            pane.rect.height > 0 &&
            rectMatches(applied, paneViewBoundsFor(pane))
          );
        });

      ipcFloatPaneUpdatesAndCollapses = Boolean(
        floated &&
          floated.isFloating === true &&
          afterFloat.floatingPanes.length === 1 &&
          afterFloat.activePaneId === floatTargetPane.id &&
          remainingTiledBoundsValid &&
          originalPaneView !== null &&
          floatedView === originalPaneView &&
          originalPaneWcId !== null &&
          floatedWcId === originalPaneWcId &&
          mainWindow.paneViews.isMounted(floatTargetPane.id) &&
          rectMatches(floatedAppliedBounds, paneViewBoundsFor(floated)) &&
          floatingChromeView !== null &&
          rectMatches(floatingChromeView.getBounds(), floatingChromeBoundsFor(floated.rect)),
      );
      floatingPaneBorderRadiusZero =
        !paneCapabilities.borderRadiusSupported ||
        (mainWindow.paneViews.getAppliedBorderRadius(floatTargetPane.id) === 0 &&
          mainWindow.paneViews.getAppliedCornerClipMode(floatTargetPane.id) === 'bottom-only' &&
          mainWindow.paneViews.getAppliedBottomBorderRadius(floatTargetPane.id) ===
            paneCapabilities.borderRadiusRadius &&
          mainWindow.paneViews.getBottomClipViews(floatTargetPane.id) !== null);
      tiledRoundedWhileFloating =
        afterFloat.panes.length > 0 &&
        afterFloat.panes.every(
          (pane) =>
            !paneCapabilities.borderRadiusSupported ||
            (mainWindow?.paneViews.getAppliedBorderRadius(pane.id) ===
              paneCapabilities.borderRadiusRadius &&
              mainWindow?.paneViews.getAppliedCornerClipMode(pane.id) === 'all-corners' &&
              mainWindow?.paneViews.getBottomClipViews(pane.id) === null),
        );

      const childrenAfterFloat = win.contentView.children;
      const chromeIdx = childrenAfterFloat.indexOf(mainWindow.chromeView);
      const tiledIndices = afterFloat.panes.map((pane) => {
        const view = mainWindow?.paneViews.getHostView(pane.id) ?? null;
        return view ? childrenAfterFloat.indexOf(view) : -1;
      });
      const maxTiledIdx = tiledIndices.length > 0 ? Math.max(...tiledIndices) : -1;
      const floatChromeIdx = floatingChromeView
        ? childrenAfterFloat.indexOf(floatingChromeView)
        : -1;
      const floatedHostView = mainWindow.paneViews.getHostView(floatTargetPane.id);
      const floatWebIdx = floatedHostView ? childrenAfterFloat.indexOf(floatedHostView) : -1;
      floatingPaneZOrderAboveTiled = Boolean(
        chromeIdx === 0 &&
          tiledIndices.every((idx) => idx > chromeIdx) &&
          floatChromeIdx > maxTiledIdx &&
          floatWebIdx > floatChromeIdx,
      );

      if (floated) {
        // Verify the dedicated floating chrome view finishes loading and renders React UI.
        if (floatingChromeView && !floatingChromeView.webContents.isDestroyed()) {
          await waitForAsync(
            async () =>
              evaluate<boolean>(
                floatingChromeView.webContents,
                "Boolean(document.querySelector('.floating-chrome-root'))",
              ),
            3000,
            50,
          );
          const contentBg = await evaluate<string>(
            floatingChromeView.webContents,
            "(() => { const el = document.querySelector('.floating-pane__content'); return el ? getComputedStyle(el).backgroundColor : ''; })()",
          );
          const activeThemeForFloatChrome = mainWindow.getResolvedTheme();
          floatingChromeBackdropDark =
            activeThemeForFloatChrome === 'light'
              ? contentBg === 'rgb(247, 247, 249)' || contentBg === '#f7f7f9'
              : contentBg === 'rgb(22, 23, 26)' || contentBg === '#16171a';
        }

        // Move floating pane
        const targetMoveX = floated.rect.x > 160 ? floated.rect.x - 60 : floated.rect.x + 60;
        const targetMoveY = floated.rect.y > 140 ? floated.rect.y - 40 : floated.rect.y + 40;
        await evaluate<void>(
          chromeWc,
          `window.tilde.moveFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${targetMoveX}, ${targetMoveY})`,
        );
        const afterMove = await getShellState();
        const movedFp = afterMove.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
        ipcMoveFloatingPane = Boolean(
          movedFp &&
            movedFp.rect.x === targetMoveX &&
            movedFp.rect.y === targetMoveY &&
            movedFp.rect.width === floated.rect.width &&
            movedFp.rect.height === floated.rect.height &&
            rectMatches(
              mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
              paneViewBoundsFor(movedFp),
            ),
        );

        // Resize floating pane
        const baseForResize = movedFp ?? floated;
        const targetWidth =
          baseForResize.rect.width >= 520
            ? baseForResize.rect.width - 80
            : baseForResize.rect.width + 80;
        const targetHeight =
          baseForResize.rect.height >= 360
            ? baseForResize.rect.height - 60
            : baseForResize.rect.height + 60;
        const resizeRect = {
          x: baseForResize.rect.x,
          y: baseForResize.rect.y,
          width: targetWidth,
          height: targetHeight,
        };
        await evaluate<void>(
          chromeWc,
          `window.tilde.resizeFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${JSON.stringify(resizeRect)})`,
        );
        const afterResizeFp = await getShellState();
        const resizedFp = afterResizeFp.floatingPanes.find(
          (pane) => pane.id === floatTargetPane.id,
        );
        ipcResizeFloatingPane = Boolean(
          resizedFp &&
            resizedFp.rect.width === targetWidth &&
            resizedFp.rect.height === targetHeight &&
            rectMatches(
              mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
              paneViewBoundsFor(resizedFp),
            ),
        );

        // Float a second pane, then focus the first floating pane and verify z-order promotion
        const secondFloatCandidate = afterResizeFp.panes[0];
        if (secondFloatCandidate) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.floatPane(${JSON.stringify(secondFloatCandidate.id)})`,
          );
          const afterSecondFloat = await getShellState();
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusFloatingPane(${JSON.stringify(floatTargetPane.id)})`,
          );
          const afterFocusFp = await getShellState();
          const fp1 = afterFocusFp.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
          const fp2 = afterFocusFp.floatingPanes.find(
            (pane) => pane.id === secondFloatCandidate.id,
          );
          const focusChildren = win.contentView.children;
          const fp1Chrome = mainWindow.floatingChrome.getView(floatTargetPane.id);
          const fp1Web = mainWindow.paneViews.getHostView(floatTargetPane.id);
          const fp2Chrome = mainWindow.floatingChrome.getView(secondFloatCandidate.id);
          if (fp2Chrome && !fp2Chrome.webContents.isDestroyed()) {
            await waitForAsync(
              async () =>
                evaluate<boolean>(
                  fp2Chrome.webContents,
                  "Boolean(document.querySelector('.floating-chrome-root'))",
                ),
              3000,
              50,
            );
          }
          const fp2Web = mainWindow.paneViews.getHostView(secondFloatCandidate.id);
          const maxTiledNow = Math.max(
            ...afterFocusFp.panes.map((pane) => {
              const v = mainWindow?.paneViews.getHostView(pane.id) ?? null;
              return v ? focusChildren.indexOf(v) : -1;
            }),
          );
          const fp2ChromeIdx = fp2Chrome ? focusChildren.indexOf(fp2Chrome) : -1;
          const fp2WebIdx = fp2Web ? focusChildren.indexOf(fp2Web) : -1;
          const fp1ChromeIdx = fp1Chrome ? focusChildren.indexOf(fp1Chrome) : -1;
          const fp1WebIdx = fp1Web ? focusChildren.indexOf(fp1Web) : -1;

          ipcFocusFloatingPanePromotesZOrder = Boolean(
            afterSecondFloat.floatingPanes.length === 2 &&
              afterSecondFloat.activePaneId === secondFloatCandidate.id &&
              afterFocusFp.activePaneId === floatTargetPane.id &&
              fp1 &&
              fp2 &&
              fp1.isActive === true &&
              fp1.zIndex > fp2.zIndex &&
              fp2ChromeIdx > maxTiledNow &&
              fp2WebIdx > fp2ChromeIdx &&
              fp1ChromeIdx > fp2WebIdx &&
              fp1WebIdx > fp1ChromeIdx,
          );

          // Dock both floating panes back into the split tree
          const dockTarget = afterFocusFp.panes[0];
          await evaluate<void>(
            chromeWc,
            `window.tilde.dockFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${JSON.stringify(dockTarget?.id)}, 'right')`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.dockFloatingPane(${JSON.stringify(secondFloatCandidate.id)})`,
          );
          const afterDock = await getShellState();
          const dockedPrimary = afterDock.panes.find((pane) => pane.id === floatTargetPane.id);
          const dockedSecondary = afterDock.panes.find(
            (pane) => pane.id === secondFloatCandidate.id,
          );
          ipcDockFloatingPaneSettles = Boolean(
            afterDock.floatingPanes.length === 0 &&
              afterDock.panes.length === tiledCountBefore &&
              afterDock.gutters.length === gutterCountBefore &&
              dockedPrimary &&
              dockedSecondary &&
              mainWindow.floatingChrome.getView(floatTargetPane.id) === null &&
              mainWindow.floatingChrome.getView(secondFloatCandidate.id) === null &&
              mainWindow.paneViews.getView(floatTargetPane.id) === originalPaneView &&
              rectMatches(
                mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
                paneViewBoundsFor(dockedPrimary),
              ) &&
              win.contentView.children.length === 1 + afterDock.panes.length,
          );
          dockedPaneBorderRadiusRestored = Boolean(
            dockedPrimary &&
              dockedSecondary &&
              (!paneCapabilities.borderRadiusSupported ||
                (mainWindow.paneViews.getAppliedBorderRadius(floatTargetPane.id) ===
                  paneCapabilities.borderRadiusRadius &&
                  mainWindow.paneViews.getAppliedCornerClipMode(floatTargetPane.id) ===
                    'all-corners' &&
                  mainWindow.paneViews.getBottomClipViews(floatTargetPane.id) === null &&
                  mainWindow.paneViews.getAppliedBorderRadius(secondFloatCandidate.id) ===
                    paneCapabilities.borderRadiusRadius &&
                  mainWindow.paneViews.getAppliedCornerClipMode(secondFloatCandidate.id) ===
                    'all-corners')),
          );

          // Silent live E2E verification of bottom-only corner clipping + sharp 90° top corners +
          // intact #0A84FF 1px rim geometry + real sendInputEvent clicks (pinned tiled + floating).
          try {
            const contrastHtml =
              '<!doctype html><html><body style="margin:0;background:#ff2222;height:100vh;width:100vw;overflow:hidden;">' +
              '<script>window.__tildeClipClicks=[];document.addEventListener("mousedown",(e)=>{window.__tildeClipClicks.push({x:e.clientX,y:e.clientY});});</script>' +
              '</body></html>';
            const contrastUrl = `data:text/html;charset=utf-8,${encodeURIComponent(contrastHtml)}`;

            // Toggle pinned titlebars on (paneHeaderAutoHide = false)
            await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
            const pinnedState = await getShellState();
            const tiledCheckPane = pinnedState.panes[0];
            const floatCandidate = pinnedState.panes[1] ?? pinnedState.panes[0];
            let pinnedTiledOk = false;
            let floatingClipOk = false;
            let autoHideRestoredOk = false;
            let pinnedDetails: Record<string, unknown> = {};
            let floatingDetails: Record<string, unknown> = {};

            if (tiledCheckPane) {
              const prevTiledUrl = tiledCheckPane.url;
              await evaluate<void>(
                chromeWc,
                `window.tilde.focusPane(${JSON.stringify(tiledCheckPane.id)})`,
              );
              const tiledWc = mainWindow.paneViews.getWebContents(tiledCheckPane.id);
              if (tiledWc && !tiledWc.isDestroyed()) {
                await tiledWc.loadURL(contrastUrl);
                await delay(80);
              }
              const activePinnedSnap = await getShellState();
              const activeTiled = activePinnedSnap.panes.find((p) => p.id === tiledCheckPane.id);
              const tiledClip = mainWindow.paneViews.getBottomClipViews(tiledCheckPane.id);
              const tiledWebView = mainWindow.paneViews.getView(tiledCheckPane.id);
              const expectedTiledBounds = activeTiled ? paneViewBoundsFor(activeTiled) : null;
              const expectedTiledGeom = expectedTiledBounds
                ? computeBottomClipGeometry(expectedTiledBounds, paneCapabilities.borderRadiusRadius)
                : null;

              const tiledRimStyle = await evaluate<{
                borderRadius: string;
                rimShadow: string;
              } | null>(
                chromeWc,
                `(() => {
                  const el = document.querySelector('.pane-island.is-active');
                  if (!el) return null;
                  const after = getComputedStyle(el, '::after');
                  return {
                    borderRadius: getComputedStyle(el).borderRadius,
                    rimShadow: after ? after.boxShadow : '',
                  };
                })()`,
              );

              // Real sendInputEvent click on the pinned titlebar right above contentRect.y
              // (inside the [contentRect.y - 11, contentRect.y) band) + top & bottom of webpage.
              let tiledHeaderHit = false;
              let tiledPageHits: Array<{ x: number; y: number }> = [];
              let tiledPageInfo: { bg: string; w: number; h: number } | null = null;
              if (activeTiled && tiledWc && !tiledWc.isDestroyed()) {
                await evaluate<boolean>(
                  chromeWc,
                  `(() => {
                    window.__tildePinnedHdrHits = [];
                    const el = document.querySelector('.pane-island.is-active .pane-header');
                    if (!el) return false;
                    el.addEventListener('mousedown', (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      window.__tildePinnedHdrHits.push({ x: e.clientX, y: e.clientY });
                    }, { once: true, capture: true });
                    return true;
                  })()`,
                );
                const hdrClickX = Math.round(activeTiled.headerRect.x + Math.min(80, activeTiled.headerRect.width / 2));
                const hdrClickY = Math.round(activeTiled.contentRect.y - 5);
                chromeWc.sendInputEvent({ type: 'mouseDown', x: hdrClickX, y: hdrClickY, button: 'left', clickCount: 1 });
                chromeWc.sendInputEvent({ type: 'mouseUp', x: hdrClickX, y: hdrClickY, button: 'left', clickCount: 1 });

                const topClickX = 6;
                const topClickY = 2;
                const botClickX = Math.max(20, Math.round((expectedTiledBounds?.width ?? 100) / 2));
                const botClickY = Math.max(10, (expectedTiledBounds?.height ?? 100) - 14);
                tiledWc.sendInputEvent({ type: 'mouseDown', x: topClickX, y: topClickY, button: 'left', clickCount: 1 });
                tiledWc.sendInputEvent({ type: 'mouseUp', x: topClickX, y: topClickY, button: 'left', clickCount: 1 });
                tiledWc.sendInputEvent({ type: 'mouseDown', x: botClickX, y: botClickY, button: 'left', clickCount: 1 });
                tiledWc.sendInputEvent({ type: 'mouseUp', x: botClickX, y: botClickY, button: 'left', clickCount: 1 });
                await delay(80);

                const hdrHits = await evaluate<Array<{ x: number; y: number }>>(
                  chromeWc,
                  'window.__tildePinnedHdrHits || []',
                );
                tiledHeaderHit = Array.isArray(hdrHits) && hdrHits.length >= 1;
                tiledPageHits = await evaluate<Array<{ x: number; y: number }>>(
                  tiledWc,
                  'window.__tildeClipClicks || []',
                );
                tiledPageInfo = await evaluate<{ bg: string; w: number; h: number }>(
                  tiledWc,
                  '({ bg: getComputedStyle(document.body).backgroundColor, w: window.innerWidth, h: window.innerHeight })',
                );
              }
              if (prevTiledUrl && prevTiledUrl !== contrastUrl && tiledWc && !tiledWc.isDestroyed()) {
                await tiledWc.loadURL(prevTiledUrl).catch(() => undefined);
              }

              const tiledHierarchyOk = Boolean(
                tiledClip &&
                  tiledWebView &&
                  expectedTiledGeom &&
                  rectMatches(tiledClip.outer.getBounds(), expectedTiledGeom.outerBounds) &&
                  rectMatches(tiledClip.inner.getBounds(), expectedTiledGeom.innerBounds) &&
                  rectMatches(tiledWebView.getBounds(), expectedTiledGeom.webViewBounds) &&
                  tiledClip.outer.children.length === 1 &&
                  tiledClip.outer.children[0] === tiledClip.inner &&
                  tiledClip.inner.children.length === 1 &&
                  tiledClip.inner.children[0] === tiledWebView &&
                  win.contentView.children.includes(tiledClip.outer) &&
                  !win.contentView.children.includes(tiledWebView),
              );
              const tiledRimOk = Boolean(
                tiledRimStyle &&
                  tiledRimStyle.borderRadius === '12px' &&
                  (tiledRimStyle.rimShadow.includes('rgb(10, 132, 255)') ||
                    tiledRimStyle.rimShadow.includes('rgb(0, 122, 255)')),
              );
              pinnedTiledOk = Boolean(
                activePinnedSnap.paneHeaderAutoHide === false &&
                  mainWindow.paneViews.getAppliedCornerClipMode(tiledCheckPane.id) === 'bottom-only' &&
                  mainWindow.paneViews.getAppliedBorderRadius(tiledCheckPane.id) === 0 &&
                  mainWindow.paneViews.getAppliedBottomBorderRadius(tiledCheckPane.id) ===
                    paneCapabilities.borderRadiusRadius &&
                  tiledHierarchyOk &&
                  tiledRimOk &&
                  tiledHeaderHit &&
                  tiledPageHits.length >= 2 &&
                  tiledPageInfo &&
                  tiledPageInfo.bg === 'rgb(255, 34, 34)' &&
                  expectedTiledBounds &&
                  tiledPageInfo.w === expectedTiledBounds.width &&
                  tiledPageInfo.h === expectedTiledBounds.height,
              );
              pinnedDetails = {
                pinnedTiledOk,
                tiledHierarchyOk,
                tiledRimOk,
                tiledRimStyle,
                tiledHeaderHit,
                tiledPageHitsCount: tiledPageHits.length,
                tiledPageInfo,
                expectedTiledBounds,
              };
            }

            // Float a pane with high-contrast #ff2222 page + #0A84FF active rim and verify
            // bottom-only 11px clip, sharp 90° top corners, drag/resize tracking, and real input.
            if (floatCandidate) {
              const prevFloatUrl = floatCandidate.url;
              await evaluate<void>(
                chromeWc,
                `window.tilde.floatPane(${JSON.stringify(floatCandidate.id)}, ${JSON.stringify({
                  x: 220,
                  y: 120,
                  width: 500,
                  height: 340,
                })})`,
              );
              await delay(60);
              const fpWc = mainWindow.paneViews.getWebContents(floatCandidate.id);
              if (fpWc && !fpWc.isDestroyed()) {
                await fpWc.loadURL(contrastUrl);
                await delay(80);
              }
              const fpChromeView = mainWindow.floatingChrome.getView(floatCandidate.id);
              if (fpChromeView && !fpChromeView.webContents.isDestroyed()) {
                await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      fpChromeView.webContents,
                      "Boolean(document.querySelector('.floating-pane.is-active'))",
                    ),
                  3000,
                  50,
                );
              }
              const fpSnap = await getShellState();
              const activeFp = fpSnap.floatingPanes.find((p) => p.id === floatCandidate.id);
              const fpClip = mainWindow.paneViews.getBottomClipViews(floatCandidate.id);
              const fpWebView = mainWindow.paneViews.getView(floatCandidate.id);
              const expectedFpBounds = activeFp ? paneViewBoundsFor(activeFp) : null;
              const expectedFpGeom = expectedFpBounds
                ? computeBottomClipGeometry(expectedFpBounds, paneCapabilities.borderRadiusRadius)
                : null;

              const fpRimStyle =
                fpChromeView && !fpChromeView.webContents.isDestroyed()
                  ? await evaluate<{ borderRadius: string; rimShadow: string } | null>(
                      fpChromeView.webContents,
                      `(() => {
                        const el = document.querySelector('.floating-pane.is-active');
                        if (!el) return null;
                        const after = getComputedStyle(el, '::after');
                        return {
                          borderRadius: getComputedStyle(el).borderRadius,
                          rimShadow: after ? after.boxShadow : '',
                        };
                      })()`,
                    )
                  : null;

              let fpHeaderHit = false;
              let fpPageHits: Array<{ x: number; y: number }> = [];
              let fpPageInfo: { bg: string; w: number; h: number } | null = null;
              if (
                activeFp &&
                fpWc &&
                !fpWc.isDestroyed() &&
                fpChromeView &&
                !fpChromeView.webContents.isDestroyed()
              ) {
                await evaluate<boolean>(
                  fpChromeView.webContents,
                  `(() => {
                    window.__tildeFpHdrHits = [];
                    const el = document.querySelector('.floating-pane__header');
                    if (!el) return false;
                    el.addEventListener('mousedown', (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      window.__tildeFpHdrHits.push({ x: e.clientX, y: e.clientY });
                    }, { once: true, capture: true });
                    return true;
                  })()`,
                );
                // Floating chrome view is outset by 6px, so header sits at y=[6..34] inside chromeView;
                // click at y = 29 (5px above contentRect.y, inside the [y-11, y) band).
                const fpHdrX = 80;
                const fpHdrY = Math.round(6 + activeFp.headerRect.height - 5);
                fpChromeView.webContents.sendInputEvent({
                  type: 'mouseDown',
                  x: fpHdrX,
                  y: fpHdrY,
                  button: 'left',
                  clickCount: 1,
                });
                fpChromeView.webContents.sendInputEvent({
                  type: 'mouseUp',
                  x: fpHdrX,
                  y: fpHdrY,
                  button: 'left',
                  clickCount: 1,
                });
                const fpBotX = Math.max(20, Math.round((expectedFpBounds?.width ?? 100) / 2));
                const fpBotY = Math.max(10, (expectedFpBounds?.height ?? 100) - 14);
                fpWc.sendInputEvent({ type: 'mouseDown', x: 6, y: 2, button: 'left', clickCount: 1 });
                fpWc.sendInputEvent({ type: 'mouseUp', x: 6, y: 2, button: 'left', clickCount: 1 });
                fpWc.sendInputEvent({ type: 'mouseDown', x: fpBotX, y: fpBotY, button: 'left', clickCount: 1 });
                fpWc.sendInputEvent({ type: 'mouseUp', x: fpBotX, y: fpBotY, button: 'left', clickCount: 1 });
                await delay(80);

                const hits = await evaluate<Array<{ x: number; y: number }>>(
                  fpChromeView.webContents,
                  'window.__tildeFpHdrHits || []',
                );
                fpHeaderHit = Array.isArray(hits) && hits.length >= 1;
                fpPageHits = await evaluate<Array<{ x: number; y: number }>>(
                  fpWc,
                  'window.__tildeClipClicks || []',
                );
                fpPageInfo = await evaluate<{ bg: string; w: number; h: number }>(
                  fpWc,
                  '({ bg: getComputedStyle(document.body).backgroundColor, w: window.innerWidth, h: window.innerHeight })',
                );
              }

              const fpHierarchyOk = Boolean(
                fpClip &&
                  fpWebView &&
                  fpChromeView &&
                  expectedFpGeom &&
                  rectMatches(fpClip.outer.getBounds(), expectedFpGeom.outerBounds) &&
                  rectMatches(fpClip.inner.getBounds(), expectedFpGeom.innerBounds) &&
                  rectMatches(fpWebView.getBounds(), expectedFpGeom.webViewBounds) &&
                  fpClip.outer.children.length === 1 &&
                  fpClip.outer.children[0] === fpClip.inner &&
                  fpClip.inner.children.length === 1 &&
                  fpClip.inner.children[0] === fpWebView &&
                  win.contentView.children.indexOf(fpClip.outer) >
                    win.contentView.children.indexOf(fpChromeView),
              );
              const fpRimOk = Boolean(
                fpRimStyle &&
                  fpRimStyle.borderRadius === '12px' &&
                  (fpRimStyle.rimShadow.includes('rgb(10, 132, 255)') ||
                    fpRimStyle.rimShadow.includes('rgb(0, 122, 255)')),
              );
              floatingClipOk = Boolean(
                mainWindow.paneViews.getAppliedCornerClipMode(floatCandidate.id) === 'bottom-only' &&
                  mainWindow.paneViews.getAppliedBorderRadius(floatCandidate.id) === 0 &&
                  mainWindow.paneViews.getAppliedBottomBorderRadius(floatCandidate.id) ===
                    paneCapabilities.borderRadiusRadius &&
                  fpHierarchyOk &&
                  fpRimOk &&
                  fpHeaderHit &&
                  fpPageHits.length >= 2 &&
                  fpPageInfo &&
                  fpPageInfo.bg === 'rgb(255, 34, 34)' &&
                  expectedFpBounds &&
                  fpPageInfo.w === expectedFpBounds.width &&
                  fpPageInfo.h === expectedFpBounds.height,
              );
              floatingDetails = {
                floatingClipOk,
                fpHierarchyOk,
                fpRimOk,
                fpRimStyle,
                fpHeaderHit,
                fpPageHitsCount: fpPageHits.length,
                fpPageInfo,
                expectedFpBounds,
              };

              // Restore auto-hide (paneHeaderAutoHide = true) while floating pane stays bottom-only,
              // then dock the floating pane back so downstream suites keep clean auto-hide tiled state.
              await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
              const afterRestoreAutoHide = await getShellState();
              autoHideRestoredOk = Boolean(
                afterRestoreAutoHide.paneHeaderAutoHide === true &&
                  afterRestoreAutoHide.panes.every(
                    (p) =>
                      mainWindow?.paneViews.getAppliedCornerClipMode(p.id) === 'all-corners' &&
                      mainWindow?.paneViews.getAppliedBorderRadius(p.id) ===
                        paneCapabilities.borderRadiusRadius &&
                      mainWindow?.paneViews.getBottomClipViews(p.id) === null,
                  ) &&
                  mainWindow.paneViews.getAppliedCornerClipMode(floatCandidate.id) === 'bottom-only' &&
                  mainWindow.paneViews.getAppliedBorderRadius(floatCandidate.id) === 0 &&
                  mainWindow.paneViews.getAppliedBottomBorderRadius(floatCandidate.id) ===
                    paneCapabilities.borderRadiusRadius,
              );
              await evaluate<void>(
                chromeWc,
                `window.tilde.dockFloatingPane(${JSON.stringify(floatCandidate.id)})`,
              );
              if (prevFloatUrl && prevFloatUrl !== contrastUrl && fpWc && !fpWc.isDestroyed()) {
                await fpWc.loadURL(prevFloatUrl).catch(() => undefined);
              }
              await delay(40);
            } else {
              await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
            }

            bottomCornerClipAndInputVerified = Boolean(
              pinnedTiledOk && floatingClipOk && autoHideRestoredOk,
            );
            bottomCornerClipReport = {
              ok: bottomCornerClipAndInputVerified,
              pinnedDetails,
              floatingDetails,
              autoHideRestoredOk,
            };
          } catch (error) {
            notes.push(`bottom-corner clip live verification failed: ${String(error)}`);
            bottomCornerClipReport = { ok: false, error: String(error) };
            try {
              const cur = await getShellState();
              if (cur.paneHeaderAutoHide === false) {
                await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
              }
              for (const fp of cur.floatingPanes) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.dockFloatingPane(${JSON.stringify(fp.id)})`,
                );
              }
            } catch {
              // ignore cleanup errors
            }
          }
        }
      }
    } else {
      notes.push('Floating pane smoke check required at least 2 tiled panes.');
    }
      endSuite('floating', floatingT0);
    }

    // -------------------------------------------------------------------------
    // Slice 2: Command Bar (⌘K) — load, open on top, query & execute action,
    // pane jump, and close leaving zero stray visible overlay views
    // -------------------------------------------------------------------------
    let sharedCommandWc: WebContents | null = null;
    if (hasSuite('command-bar')) {
      const cmdT0 = beginSuite('command-bar');
    await withTimeout(mainWindow.commandBar.waitForReady(), 8000, undefined);
    const commandWc = mainWindow.commandBar.getWebContents();
    sharedCommandWc = commandWc;
    const commandView = mainWindow.commandBar.getView();
    if (commandWc && commandView) {
      await waitForAsync(
        async () => (await evaluate<string>(commandWc, 'typeof window.tildeCommand')) === 'object',
        4000,
        100,
      );
      commandActualUrl = commandWc.getURL();
      try {
        commandTitle = commandWc.getTitle();
      } catch {
        commandTitle = '';
      }
      builtCommandUiLoaded = Boolean(commandExpectedUrl && commandActualUrl === commandExpectedUrl);
      try {
        commandBridgeExposed =
          (await evaluate<boolean>(
            commandWc,
            "typeof window.tildeCommand === 'object' && typeof window.tildeCommand.getState === 'function' && typeof window.tildeCommand.execute === 'function' && typeof window.tildeCommand.close === 'function'",
          )) === true;
      } catch (error) {
        notes.push(`command bar bridge check failed: ${String(error)}`);
      }

      const closedInitially =
        !mainWindow.commandBar.isOpen() &&
        !mainWindow.commandBar.isMounted() &&
        !win.contentView.children.includes(commandView);

      // 1. Open Command Bar with a workspace command query and execute it via the UI
      await evaluate<void>(chromeWc, "window.tilde.openCommandBar('> Hide tab bar')");
      const afterCmdOpen = await getShellState();
      const cmdChildrenOpen = win.contentView.children;
      commandBarOpensAboveAllViews = Boolean(
        closedInitially &&
          mainWindow.commandBar.isOpen() &&
          mainWindow.commandBar.isMounted() &&
          afterCmdOpen.commandBarOpen === true &&
          cmdChildrenOpen[cmdChildrenOpen.length - 1] === commandView,
      );

      commandReactRendered = await waitForAsync(
        async () =>
          evaluate<boolean>(
            commandWc,
            "Boolean(document.querySelector('.cmd-dialog') && document.querySelector('.cmd-input') && document.getElementById('action-toggle-tab-bar'))",
          ),
        3000,
        50,
      );
      const cmdStateOpen = await evaluate<CommandBarSnapshot>(
        commandWc,
        'window.tildeCommand.getState()',
      );
      const clickedAction = await evaluate<boolean>(
        commandWc,
        "(() => { const el = document.getElementById('action-toggle-tab-bar'); if (!el) return false; el.click(); return true; })()",
      );
      await delay(60);
      const afterCmdAction = await getShellState();
      commandBarQueryAndExecuteAction = Boolean(
        cmdStateOpen?.open === true &&
          clickedAction &&
          afterCmdAction.tabBarMode === 'hidden' &&
          !mainWindow.commandBar.isOpen() &&
          !mainWindow.commandBar.isMounted() &&
          !win.contentView.children.includes(commandView),
      );
      // Restore tab bar back to top mode
      await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');

      // 2. Open Command Bar and execute a pane jump to an inactive pane
      const beforeJump = await getShellState();
      const jumpTarget = beforeJump.panes.find((pane) => pane.id !== beforeJump.activePaneId);
      if (jumpTarget) {
        await evaluate<void>(chromeWc, 'window.tilde.openCommandBar()');
        const paneItemReady = await waitForAsync(
          async () =>
            evaluate<boolean>(
              commandWc,
              `Boolean(document.getElementById(${JSON.stringify(`pane-${jumpTarget.id}`)}))`,
            ),
          3000,
          50,
        );
        const clickedJump = paneItemReady
          ? await evaluate<boolean>(
              commandWc,
              `(() => { const el = document.getElementById(${JSON.stringify(`pane-${jumpTarget.id}`)}); if (!el) return false; el.click(); return true; })()`,
            )
          : false;
        await delay(60);
        const afterJump = await getShellState();
        commandBarPaneJump = Boolean(
          clickedJump &&
            afterJump.activePaneId === jumpTarget.id &&
            !mainWindow.commandBar.isOpen() &&
            !mainWindow.commandBar.isMounted(),
        );
      }

      // 3. Open and dismiss via renderer close(), then verify zero stray visible overlay views
      await evaluate<void>(chromeWc, 'window.tilde.openCommandBar()');
      await delay(50);
      const reopened = mainWindow.commandBar.isOpen() && mainWindow.commandBar.isMounted();
      await evaluate<void>(commandWc, 'window.tildeCommand.close()');
      const detached = await waitFor(
        () =>
          !mainWindow!.commandBar.isOpen() &&
          !mainWindow!.commandBar.isMounted() &&
          !win.contentView.children.includes(commandView),
        1200,
        30,
      );
      const afterCmdClose = await getShellState();
      const finalChildren = win.contentView.children;
      commandBarCloseLeavesZeroStrayOverlays = Boolean(
        reopened &&
          detached &&
          afterCmdClose.commandBarOpen !== true &&
          afterCmdClose.floatingPanes.length === 0 &&
          mainWindow.overlay.isClickThrough() === true &&
          mainWindow.controller.getDragState() === null &&
          finalChildren.length === 1 + afterCmdClose.panes.length &&
          finalChildren[0] === mainWindow.chromeView &&
          !finalChildren.includes(commandView),
      );

      slice2Report = {
        floatingPane: {
          floatedAndCollapsed: ipcFloatPaneUpdatesAndCollapses,
          zOrderAboveTiled: floatingPaneZOrderAboveTiled,
          moved: ipcMoveFloatingPane,
          resized: ipcResizeFloatingPane,
          focusPromotesZOrder: ipcFocusFloatingPanePromotesZOrder,
          dockedAndSettled: ipcDockFloatingPaneSettles,
        },
        commandBar: {
          opensAboveAllViews: commandBarOpensAboveAllViews,
          queryAndExecuteAction: commandBarQueryAndExecuteAction,
          paneJump: commandBarPaneJump,
          closeLeavesZeroStrayOverlays: commandBarCloseLeavesZeroStrayOverlays,
          finalChildViewCount: finalChildren.length,
          expectedChildViewCount: 1 + afterCmdClose.panes.length,
        },
      };
    } else {
      notes.push('Command Bar WebContentsView was not available.');
    }
      endSuite('command-bar', cmdT0);
    }

    // -------------------------------------------------------------------------
    // Link drag-to-new-split, external URL drop, ⌥-float, tab-bar drop,
    // unsafe URL rejection, and ⌥-click / ⌥⇧-click verification
    // -------------------------------------------------------------------------
    if (hasSuite('drag-drop')) {
      const dragDropT0 = beginSuite('drag-drop');
      mainWindow.overlay.ensureWindow();
      await withTimeout(mainWindow.overlay.waitForReady(), 8000, undefined);
      const dragStartSnap = await getShellState();
      if (dragStartSnap.panes.length < 2 && dragStartSnap.panes[0]) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.splitPane(${JSON.stringify(dragStartSnap.panes[0].id)}, 'right', 'about:blank')`,
        );
        await delay(60);
      }
    const overlayWinForLink = mainWindow.overlay.getWindow();
    const overlayWcForLink =
      overlayWinForLink && !overlayWinForLink.isDestroyed() ? overlayWinForLink.webContents : null;

    if (overlayWcForLink) {
      const baseLinkState = await getShellState();
      const srcPane = baseLinkState.panes[0];
      const otherPane = baseLinkState.panes[1] ?? baseLinkState.panes[0];

      if (srcPane && otherPane) {
        const srcBounds = mainWindow.paneViews.getAppliedBounds(srcPane.id) ?? srcPane.contentRect;
        const interiorClientX = Math.round(srcBounds.width / 2);
        const interiorClientY = Math.round(srcBounds.height / 2);

        // 1. Progressive activation: quiet in source pane interior, wakes at outer edge
        mainWindow.handlePaneLinkDragStart(srcPane.id, {
          url: 'https://example.com/progressive',
          title: 'Progressive Link',
          clientX: interiorClientX,
          clientY: interiorClientY,
          altKey: false,
        });
        await delay(40);
        const quietWhileInterior =
          mainWindow.controller.getDragState() === null &&
          mainWindow.overlay.isClickThrough() === true;

        // Move into outer edge margin (~16px from right edge of source pane)
        mainWindow.handlePaneLinkDragMove(srcPane.id, {
          clientX: Math.max(8, srcBounds.width - 16),
          clientY: interiorClientY,
          altKey: false,
        });
        await delay(60);
        const awakeDrag = mainWindow.controller.getDragState();
        const awakeActive = Boolean(
          awakeDrag &&
            awakeDrag.active &&
            awakeDrag.dragKind === 'link' &&
            awakeDrag.draggedUrl === 'https://example.com/progressive' &&
            mainWindow.overlay.isClickThrough() === false,
        );
        linkDragProgressiveActivation = quietWhileInterior && awakeActive;

        // Verify built overlay UI renders .link-pill (not .drag-ghost) and restores click-through on cancel
        const linkPillRendered = await waitForAsync(
          async () =>
            evaluate<boolean>(
              overlayWcForLink,
              "Boolean(document.querySelector('.link-pill') && !document.querySelector('.drag-ghost'))",
            ),
          2500,
          40,
        );
        await evaluate<void>(overlayWcForLink, 'window.tildeOverlay.endLinkDrag(false)');
        await delay(50);
        const afterCancel = await getShellState();
        linkDragOverlayPillAndCancel = Boolean(
          linkPillRendered &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true &&
            afterCancel.panes.length === baseLinkState.panes.length,
        );

        // 2. Link drop split creation with target URL (splitting source pane itself)
        const splitTargetX = Math.round(srcPane.rect.x + srcPane.rect.width / 2 + 40);
        const splitTargetY = Math.round(srcPane.rect.y + srcPane.rect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-split',
            title: 'Split Guide',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
            isExternal: false,
          })})`,
        );
        await delay(50);
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.updateLinkDrag(${splitTargetX}, ${splitTargetY}, false)`,
        );
        await delay(30);
        const splitDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: '# comment\r\nhttps://example.com/link-split\r\n',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
            altPressed: false,
          })})`,
        );
        await delay(50);
        const afterSplitDrop = await getShellState();
        const splitCreatedPane = afterSplitDrop.panes.find(
          (p) => p.url === 'https://example.com/link-split',
        );
        linkDragSplitCreatesTargetUrl = Boolean(
          splitDragState?.activeDrop?.kind === 'pane-right' &&
            splitCreatedPane &&
            afterSplitDrop.panes.length === baseLinkState.panes.length + 1 &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (splitCreatedPane) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(splitCreatedPane.id)})`,
          );
          await delay(30);
        }

        // 3. Center pane-navigate ("Open here") navigates hovered pane without adding panes
        const beforeNav = await getShellState();
        const navPane = beforeNav.panes[beforeNav.panes.length - 1] ?? srcPane;
        const navCenterX = Math.round(navPane.rect.x + navPane.rect.width / 2);
        const navCenterY = Math.round(navPane.rect.y + navPane.rect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-nav',
            title: 'Nav Target',
            pointerX: navCenterX,
            pointerY: navCenterY,
            isExternal: false,
          })})`,
        );
        await delay(40);
        const navDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-nav',
            pointerX: navCenterX,
            pointerY: navCenterY,
            altPressed: false,
          })})`,
        );
        await delay(40);
        const afterNavDrop = await getShellState();
        const navigatedPane = afterNavDrop.panes.find((p) => p.id === navPane.id);
        linkDragCenterNavigatesPane = Boolean(
          navDragState?.activeDrop?.kind === 'pane-navigate' &&
            navDragState.activeDrop.label === 'Open here' &&
            navigatedPane?.url === 'https://example.com/link-nav' &&
            afterNavDrop.panes.length === beforeNav.panes.length &&
            mainWindow.overlay.isClickThrough() === true,
        );
        mainWindow.controller.navigatePane(navPane.id, 'about:blank');

        // 4. ⌥-drop floating pane creation
        const beforeFloatLink = await getShellState();
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-float',
            title: 'Floating Peek',
            pointerX: 680,
            pointerY: 380,
            altPressed: true,
            isExternal: false,
          })})`,
        );
        await delay(40);
        const floatDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-float',
            pointerX: 680,
            pointerY: 380,
            altPressed: true,
          })})`,
        );
        await delay(40);
        const afterFloatLink = await getShellState();
        const createdFloat = afterFloatLink.floatingPanes.find(
          (p) => p.url === 'https://example.com/link-float',
        );
        const floatLinkWebView = createdFloat
          ? mainWindow.paneViews.getHostView(createdFloat.id)
          : null;
        const floatLinkChromeView = createdFloat
          ? mainWindow.floatingChrome.getView(createdFloat.id)
          : null;
        const floatLinkChildren = win.contentView.children;
        const maxTiledFloatIdx = Math.max(
          ...afterFloatLink.panes.map((pane) => {
            const v = mainWindow?.paneViews.getHostView(pane.id) ?? null;
            return v ? floatLinkChildren.indexOf(v) : -1;
          }),
        );
        const floatLinkMountedAbove = Boolean(
          floatLinkWebView &&
            floatLinkChromeView &&
            floatLinkChildren.indexOf(floatLinkChromeView) > maxTiledFloatIdx &&
            floatLinkChildren.indexOf(floatLinkWebView) >
              floatLinkChildren.indexOf(floatLinkChromeView),
        );
        linkDragAltFloatCreatesFloatingPane = Boolean(
          floatDragState?.activeDrop?.kind === 'float-detach' &&
            createdFloat &&
            floatLinkMountedAbove &&
            afterFloatLink.panes.length === beforeFloatLink.panes.length &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (createdFloat) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(createdFloat.id)})`,
          );
          await delay(30);
        }

        // 4b. Regression: real DOM ⌥-dragover (dropEffect === 'copy'), spurious interior
        // dragleave immunity, dragend-vs-drop cross-process race, plain-text anchor fallback,
        // and Esc cancel check.
        const beforeAltDom = await getShellState();
        mainWindow.handlePaneLinkDragStart(srcPane.id, {
          url: 'https://example.com/alt-dom-float',
          title: 'Alt DOM Float',
          clientX: interiorClientX,
          clientY: interiorClientY,
          altKey: false,
        });
        await delay(30);
        // Press ⌥ mid-drag inside source pane interior -> wakes overlay with float-detach preview
        mainWindow.handlePaneLinkDragMove(srcPane.id, {
          clientX: interiorClientX + 10,
          clientY: interiorClientY + 10,
          altKey: true,
          source: 'drag',
        });
        const altOverlayAwake = await waitForAsync(
          async () =>
            evaluate<boolean>(
              overlayWcForLink,
              "Boolean(document.querySelector('.drop-preview--float') && document.querySelector('.link-pill--float'))",
            ),
          2500,
          40,
        );
        // Dispatch real DOM dragover with altKey: true/false and verify macOS-compatible dropEffect
        // (`'copy'` when Option is held, `'link'` otherwise). Note: Chromium's synthetic
        // `new DataTransfer()` ignores `dropEffect` writes outside a trusted OS drag session,
        // so we attach a DataTransfer-shaped spy object to observe the exact value assigned.
        const domDragOverRes = await evaluate<{
          prevented: boolean;
          altDropEffect: string;
          normalDropEffect: string;
        }>(
          overlayWcForLink,
          `(() => {
            const dtNormal = { effectAllowed: 'all', dropEffect: 'none', types: ['text/uri-list'], getData: () => '' };
            const evNormal = new DragEvent('dragover', {
              bubbles: true,
              cancelable: true,
              clientX: 660,
              clientY: 360,
              altKey: false,
            });
            Object.defineProperty(evNormal, 'dataTransfer', { value: dtNormal });
            window.dispatchEvent(evNormal);

            const dtAlt = { effectAllowed: 'all', dropEffect: 'none', types: ['text/uri-list'], getData: () => '' };
            const evAlt = new DragEvent('dragover', {
              bubbles: true,
              cancelable: true,
              clientX: 660,
              clientY: 360,
              altKey: true,
            });
            Object.defineProperty(evAlt, 'dataTransfer', { value: dtAlt });
            window.dispatchEvent(evAlt);
            return {
              prevented: evNormal.defaultPrevented && evAlt.defaultPrevented,
              altDropEffect: dtAlt.dropEffect,
              normalDropEffect: dtNormal.dropEffect,
            };
          })()`,
        );
        // Simulate cross-process race: source pane dragend arrives immediately before overlay drop,
        // AND an interior dragleave fires right before drop, AND dataTransfer has only plain anchor text.
        mainWindow.handlePaneLinkDragEnd(srcPane.id, { dropEffect: 'copy', altKey: true });
        await evaluate<void>(
          overlayWcForLink,
          `(() => {
            const leave = new DragEvent('dragleave', {
              bubbles: true,
              cancelable: true,
              clientX: 660,
              clientY: 360,
            });
            window.dispatchEvent(leave);
            const dt = new DataTransfer();
            dt.setData('text/plain', 'Alt DOM Float');
            const drop = new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              clientX: 660,
              clientY: 360,
              altKey: true,
              dataTransfer: dt,
            });
            window.dispatchEvent(drop);
          })()`,
        );
        const altDomFloatCreated = await waitForAsync(
          async () =>
            (await getShellState()).floatingPanes.some(
              (p) => p.url === 'https://example.com/alt-dom-float',
            ),
          2000,
          30,
        );
        const afterAltDom = await getShellState();
        const createdAltDomFloat = afterAltDom.floatingPanes.find(
          (p) => p.url === 'https://example.com/alt-dom-float',
        );
        const altDomViewsMounted = Boolean(
          createdAltDomFloat &&
            mainWindow.paneViews.getView(createdAltDomFloat.id) &&
            mainWindow.floatingChrome.getView(createdAltDomFloat.id) &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (createdAltDomFloat) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(createdAltDomFloat.id)})`,
          );
          await delay(30);
        }
        // Esc/canceled dragend must NOT create a floating pane
        const beforeEscCancel = await getShellState();
        mainWindow.handlePaneLinkDragStart(srcPane.id, {
          url: 'https://example.com/alt-esc-cancel',
          title: 'Esc Cancel',
          clientX: interiorClientX,
          clientY: interiorClientY,
          altKey: true,
        });
        await delay(40);
        mainWindow.handlePaneLinkDragEnd(srcPane.id, { canceled: true });
        await delay(100);
        const afterEscCancel = await getShellState();
        const escCanceledCleanly = Boolean(
          mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true &&
            afterEscCancel.floatingPanes.length === beforeEscCancel.floatingPanes.length,
        );
        linkDragAltDomDropAndRace = Boolean(
          altOverlayAwake &&
            domDragOverRes.prevented &&
            domDragOverRes.altDropEffect === 'copy' &&
            domDragOverRes.normalDropEffect === 'link' &&
            altDomFloatCreated &&
            altDomViewsMounted &&
            afterAltDom.panes.length === beforeAltDom.panes.length &&
            escCanceledCleanly,
        );
        linkDragAltDomDetails = {
          altOverlayAwake,
          domDragOverRes,
          altDomFloatCreated,
          altDomViewsMounted,
          tiledCountPreserved: afterAltDom.panes.length === beforeAltDom.panes.length,
          escCanceledCleanly,
        };

        // 5. Tab bar drop opens URL in a new tab
        const modeBeforeTabDrop = (await getShellState()).tabBarMode;
        if (modeBeforeTabDrop !== 'top') {
          await evaluate<void>(chromeWc, "window.tilde.setTabBarMode('top')");
          await delay(40);
        }
        const beforeTabDrop = await getShellState();
        const tabBarX = Math.round(beforeTabDrop.topBarRect.x + 220);
        const tabBarY = Math.round(beforeTabDrop.topBarRect.y + beforeTabDrop.topBarRect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            isExternal: true,
            pointerX: tabBarX,
            pointerY: tabBarY,
          })})`,
        );
        await delay(40);
        const tabBarDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-tab',
            pointerX: tabBarX,
            pointerY: tabBarY,
          })})`,
        );
        await delay(40);
        const afterTabDrop = await getShellState();
        const newTabPane = afterTabDrop.panes.find((p) => p.url === 'https://example.com/link-tab');
        linkDragTabBarOpensNewTab = Boolean(
          tabBarDragState?.activeDrop?.kind === 'tab-bar' &&
            afterTabDrop.tabs.length === beforeTabDrop.tabs.length + 1 &&
            newTabPane &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (afterTabDrop.tabs.length > beforeTabDrop.tabs.length) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closeTab(${JSON.stringify(afterTabDrop.activeTabId)})`,
          );
          await delay(30);
        }
        if (modeBeforeTabDrop !== 'top') {
          await evaluate<void>(
            chromeWc,
            `window.tilde.setTabBarMode(${JSON.stringify(modeBeforeTabDrop)})`,
          );
          await delay(30);
        }

        // 6. Unsafe URL rejection (javascript:, file:, data:)
        const beforeUnsafe = await getShellState();
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'javascript:alert(1)',
            pointerX: 300,
            pointerY: 300,
            isExternal: false,
          })})`,
        );
        await delay(30);
        const jsRejected =
          mainWindow.controller.getDragState() === null &&
          mainWindow.overlay.isClickThrough() === true;

        // External drag that drops a file: / data: payload must also be rejected cleanly
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            isExternal: true,
            pointerX: splitTargetX,
            pointerY: splitTargetY,
          })})`,
        );
        await delay(30);
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'file:///etc/passwd',
            plainText: 'data:text/html,<script>alert(1)</script>',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
          })})`,
        );
        await delay(40);
        const afterUnsafe = await getShellState();
        linkDragUnsafeUrlsRejected = Boolean(
          jsRejected &&
            afterUnsafe.panes.length === beforeUnsafe.panes.length &&
            afterUnsafe.floatingPanes.length === beforeUnsafe.floatingPanes.length &&
            afterUnsafe.tabs.length === beforeUnsafe.tabs.length &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true,
        );
      }
    }

    // Widevine EME capability + sandboxed pane-preload ⌥-click / ⌥⇧-click check from a file:// page.
    try {
      writeFileSync(
        tempHtml,
        '<!doctype html><html><head><meta charset="utf-8"><title>tilde-smoke</title></head><body><a id="smoke-link" href="https://example.com/opt-click">Opt Click Link</a></body></html>',
        'utf8',
      );
      const fileUrl = pathToFileURL(tempHtml).toString();
      const snapshot = await getShellState();
      const emePaneId = snapshot.activePaneId;
      await evaluate<void>(
        chromeWc,
        `window.tilde.navigatePane(${JSON.stringify(emePaneId)}, ${JSON.stringify(fileUrl)})`,
      );
      const paneWc = await waitForPaneWebContents(mainWindow, emePaneId, 4000);
      if (paneWc) {
        appliedUserAgent = paneWc.getUserAgent();
        const loaded = await waitFor(
          () => !paneWc.isLoading() && paneWc.getURL().startsWith('file:'),
          8000,
          100,
        );
        if (loaded) {
          // Verify pane-preload exposes zero globals on window
          linkPanePreloadIsolated = await evaluate<boolean>(
            paneWc,
            "typeof window.tilde === 'undefined' && typeof window.tildeOverlay === 'undefined' && typeof window.require === 'undefined' && typeof window.ipcRenderer === 'undefined'",
          );

          // Dispatch real DOM ⌥-click -> vertical split with target URL
          const beforeOpt = await getShellState();
          await evaluate<void>(
            paneWc,
            "document.getElementById('smoke-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true }))",
          );
          const splitCreated = await waitForAsync(
            async () => (await getShellState()).panes.some((p) => p.url === 'https://example.com/opt-click'),
            2000,
            40,
          );
          const afterOptSplit = await getShellState();
          const optSplitPane = afterOptSplit.panes.find(
            (p) => p.url === 'https://example.com/opt-click',
          );

          // Dispatch real DOM ⌥⇧-click -> floating peek pane with target URL
          await evaluate<void>(
            paneWc,
            "document.getElementById('smoke-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true, shiftKey: true }))",
          );
          const floatCreated = await waitForAsync(
            async () =>
              (await getShellState()).floatingPanes.some(
                (p) => p.url === 'https://example.com/opt-click',
              ),
            2000,
            40,
          );
          const afterOptFloat = await getShellState();
          const optFloatPane = afterOptFloat.floatingPanes.find(
            (p) => p.url === 'https://example.com/opt-click',
          );

          linkOptionClickSplitsAndFloats = Boolean(
            splitCreated &&
              optSplitPane &&
              afterOptSplit.panes.length === beforeOpt.panes.length + 1 &&
              floatCreated &&
              optFloatPane,
          );

          // Clean up panes created by ⌥-click checks
          if (optFloatPane) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(optFloatPane.id)})`,
            );
          }
          if (optSplitPane) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(optSplitPane.id)})`,
            );
          }
          await delay(40);

          // Mid-drag fallback: when overlay is awake and AppKit routes dragover/drop to the
          // source pane WebContentsView instead of the child overlay window, pane-preload accepts
          // dropEffect === 'copy' and commits the floating pane.
          mainWindow.handlePaneLinkDragStart(emePaneId, {
            url: 'https://example.com/pane-fallback-float',
            title: 'Pane Fallback Float',
            clientX: 120,
            clientY: 120,
            altKey: true,
          });
          await delay(60);
          const paneFallbackRes = await evaluate<{ prevented: boolean }>(
            paneWc,
            `(() => {
              // Use a real DOM DataTransfer so it crosses the contextIsolation boundary
              // into the sandboxed pane-preload isolated world.
              const dt = new DataTransfer();
              dt.setData('text/uri-list', 'https://example.com/pane-fallback-float');
              const over = new DragEvent('dragover', {
                bubbles: true,
                cancelable: true,
                clientX: 140,
                clientY: 140,
                altKey: true,
                dataTransfer: dt,
              });
              window.dispatchEvent(over);
              const drop = new DragEvent('drop', {
                bubbles: true,
                cancelable: true,
                clientX: 140,
                clientY: 140,
                altKey: true,
                dataTransfer: dt,
              });
              window.dispatchEvent(drop);
              return { prevented: over.defaultPrevented && drop.defaultPrevented };
            })()`,
          );
          const paneFallbackCreated = await waitForAsync(
            async () =>
              (await getShellState()).floatingPanes.some(
                (p) => p.url === 'https://example.com/pane-fallback-float',
              ),
            2000,
            30,
          );
          const afterPaneFallback = await getShellState();
          const fallbackFloatPane = afterPaneFallback.floatingPanes.find(
            (p) => p.url === 'https://example.com/pane-fallback-float',
          );
          linkDragAltDomDropAndRace = Boolean(
            linkDragAltDomDropAndRace &&
              paneFallbackRes.prevented &&
              paneFallbackCreated &&
              fallbackFloatPane &&
              mainWindow.overlay.isClickThrough() === true,
          );
          linkDragAltDomDetails = {
            ...linkDragAltDomDetails,
            paneFallbackRes,
            paneFallbackCreated,
            paneFallbackClickThroughRestored: mainWindow.overlay.isClickThrough() === true,
          };
          if (mainWindow.controller.getDragState()?.active) {
            mainWindow.controller.cancelLinkDrag();
          }
          if (fallbackFloatPane) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(fallbackFloatPane.id)})`,
            );
            await delay(30);
          }
        }
      }
    } catch (error) {
      notes.push(`drag-drop file:// ⌥-click check failed: ${String(error)}`);
    }

    linkDragReport = {
      progressiveActivation: linkDragProgressiveActivation,
      overlayPillAndCancel: linkDragOverlayPillAndCancel,
      splitCreatesTargetUrl: linkDragSplitCreatesTargetUrl,
      centerNavigatesPane: linkDragCenterNavigatesPane,
      altFloatCreatesFloatingPane: linkDragAltFloatCreatesFloatingPane,
      altDomDropAndRace: linkDragAltDomDropAndRace,
      altDomDetails: linkDragAltDomDetails,
      tabBarOpensNewTab: linkDragTabBarOpensNewTab,
      unsafeUrlsRejected: linkDragUnsafeUrlsRejected,
      optionClickSplitsAndFloats: linkOptionClickSplitsAndFloats,
      panePreloadIsolated: linkPanePreloadIsolated,
    };
      endSuite('drag-drop', dragDropT0);
    }

    // -------------------------------------------------------------------------
    // DRM / Widevine CDM EME capability check
    // -------------------------------------------------------------------------
    if (hasSuite('drm')) {
      const drmT0 = beginSuite('drm');
      try {
        writeFileSync(
          tempHtml,
          '<!doctype html><html><head><meta charset="utf-8"><title>tilde-smoke-drm</title></head><body>Widevine EME Check</body></html>',
          'utf8',
        );
        const fileUrl = pathToFileURL(tempHtml).toString();
        const snapshot = await getShellState();
        const emePaneId = snapshot.activePaneId;
        await evaluate<void>(
          chromeWc,
          `window.tilde.navigatePane(${JSON.stringify(emePaneId)}, ${JSON.stringify(fileUrl)})`,
        );
        const paneWc = await waitForPaneWebContents(mainWindow, emePaneId, 4000);
        if (paneWc) {
          appliedUserAgent = paneWc.getUserAgent();
          const loaded = await waitFor(
            () => !paneWc.isLoading() && paneWc.getURL().startsWith('file:'),
            8000,
            100,
          );
          emeResult = loaded
            ? await requestWidevine(paneWc)
            : { supported: false, error: 'pane page did not load file:// smoke page' };
        } else {
          emeResult = { supported: false, error: 'pane webContents was not created' };
        }
      } catch (error) {
        emeResult = { supported: false, error: String(error) };
      }
      endSuite('drm', drmT0);
    }

    // -------------------------------------------------------------------------
    // Track 2: Daily-driver browsing core & persistence verification
    // (history, bookmarks, autocomplete ranking, zoom, mute, find-in-page,
    // popup routing, reopenLastClosed, and workspace save + fresh reload)
    // -------------------------------------------------------------------------
    const alphaUrl = `${baseUrl}/alpha`;
    const betaUrl = `${baseUrl}/beta`;
    const alphaNoteUrl = `${baseUrl}/alpha-note`;
    const popupSplitUrl = `${baseUrl}/popup-split`;
    const reopenTabUrl = `${baseUrl}/reopen-tab`;
    const floatNoteUrl = `${baseUrl}/float-note`;

    const track2StartSnap = await getShellState();
    const paneA = track2StartSnap.panes[0];
    let paneB: WorkspaceSnapshot['panes'][number] | undefined = track2StartSnap.panes[1];
    if (paneA && !paneB) {
      await evaluate<void>(
        chromeWc,
        `window.tilde.splitPane(${JSON.stringify(paneA.id)}, 'right', 'about:blank')`,
      );
      const splitSnap = await getShellState();
      paneB = splitSnap.panes.find((p) => p.id !== paneA.id);
    }

    if (paneA && paneB) {
      const navigateAndWait = async (
        paneId: string,
        url: string,
        expectedTitle?: string,
      ): Promise<WebContents | null> => {
        await evaluate<void>(
          chromeWc,
          `window.tilde.navigatePane(${JSON.stringify(paneId)}, ${JSON.stringify(url)})`,
        );
        const wc = await waitForPaneWebContents(mainWindow!, paneId, 4000);
        if (!wc) return null;
        await waitFor(
          () =>
            !wc.isLoading() &&
            wc.getURL() === url &&
            (!expectedTitle || wc.getTitle() === expectedTitle),
          8000,
          50,
        );
        await delay(50);
        return wc;
      };

      let browsingT0 = 0;
      if (hasSuite('browsing')) {
        browsingT0 = beginSuite('browsing');
      // 1. History recording (real HTTP navigations)
      const paneAWc = await navigateAndWait(paneA.id, alphaUrl, 'Alpha Research Hub');
      await navigateAndWait(paneB.id, alphaNoteUrl, 'Alpha Plain Note');
      const paneBWc = await navigateAndWait(paneB.id, betaUrl, 'Beta Design Spec');

      const historySettled = await waitForAsync(async () => {
        const alphaEntry = browsingStore?.getHistoryEntry(alphaUrl);
        const betaEntry = browsingStore?.getHistoryEntry(betaUrl);
        const noteEntry = browsingStore?.getHistoryEntry(alphaNoteUrl);
        const snap = await getShellState();
        return Boolean(
          alphaEntry?.title === 'Alpha Research Hub' &&
            betaEntry?.title === 'Beta Design Spec' &&
            noteEntry?.title === 'Alpha Plain Note' &&
            snap.history?.some((h) => h.url === alphaUrl) &&
            snap.history?.some((h) => h.url === betaUrl),
        );
      }, 4000, 50);
      track2HistoryRecorded = Boolean(paneAWc && paneBWc && historySettled);

      // 2. Bookmark toggling via shell & command bridges
      await evaluate<void>(
        chromeWc,
        `window.tilde.toggleBookmark(${JSON.stringify(paneA.id)})`,
      );
      const afterBmOn = await getShellState();
      const bmOnOk = Boolean(
        browsingStore.isBookmarked(alphaUrl) &&
          afterBmOn.panes.find((p) => p.id === paneA.id)?.isBookmarked === true &&
          afterBmOn.bookmarks?.some((b) => b.url === alphaUrl),
      );
      await evaluate<void>(
        chromeWc,
        `window.tilde.toggleBookmark(${JSON.stringify(paneA.id)})`,
      );
      const afterBmOff = await getShellState();
      const bmOffOk = Boolean(
        !browsingStore.isBookmarked(alphaUrl) &&
          afterBmOff.panes.find((p) => p.id === paneA.id)?.isBookmarked !== true &&
          !afterBmOff.bookmarks?.some((b) => b.url === alphaUrl),
      );
      let bmCommandOnOk = false;
      sharedCommandWc = sharedCommandWc ?? (await ensureCommandBarReady());
      if (sharedCommandWc) {
        await evaluate<void>(
          sharedCommandWc,
          `window.tildeCommand.toggleBookmark(${JSON.stringify(paneA.id)})`,
        );
        const afterCmdBmOn = await getShellState();
        bmCommandOnOk = Boolean(
          browsingStore.isBookmarked(alphaUrl) &&
            afterCmdBmOn.panes.find((p) => p.id === paneA.id)?.isBookmarked === true &&
            afterCmdBmOn.bookmarks?.some((b) => b.url === alphaUrl),
        );
      }
      track2BookmarkToggle = bmOnOk && bmOffOk && bmCommandOnOk;

      // 4. Page zoom (setPaneZoom + resetPaneZoom)
      if (paneAWc) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.setPaneZoom(${JSON.stringify(paneA.id)}, 1.5)`,
        );
        const zoomedSnap = await getShellState();
        const zoomedPane = zoomedSnap.panes.find((p) => p.id === paneA.id);
        const zoomedFactor = mainWindow.paneViews.getZoomFactor(paneA.id);
        const wcZoomFactor = paneAWc.getZoomFactor();
        const zoomedOk =
          Math.abs((zoomedPane?.zoomLevel ?? 1) - 1.5) < 0.02 &&
          Math.abs(zoomedFactor - 1.5) < 0.02 &&
          Math.abs(wcZoomFactor - 1.5) < 0.05;

        await evaluate<void>(
          chromeWc,
          `window.tilde.resetPaneZoom(${JSON.stringify(paneA.id)})`,
        );
        const resetSnap = await getShellState();
        const resetPane = resetSnap.panes.find((p) => p.id === paneA.id);
        const resetOk =
          Math.abs((resetPane?.zoomLevel ?? 1) - 1.0) < 0.02 &&
          Math.abs(mainWindow.paneViews.getZoomFactor(paneA.id) - 1.0) < 0.02 &&
          Math.abs(paneAWc.getZoomFactor() - 1.0) < 0.05;
        track2PageZoom = zoomedOk && resetOk;
      }

      // 4b. Smooth macOS trackpad pinch-to-zoom E2E (initial page, cross-origin
      // navigation, swipe-back suppression while zoomed, Cmd+0 reset, shell
      // chromeView locked at 1.0, and DevTools companion pane locked at 1.0)
      // Run in a dedicated temporary pane so CDP debugger / DevTools toggling
      // never alters focus state on paneA for downstream sendInputEvent checks.
      if (paneAWc) {
        const beforePinchIds = new Set((await getShellState()).panes.map((p) => p.id));
        await evaluate<void>(
          chromeWc,
          `window.tilde.splitPane(${JSON.stringify(paneA.id)}, 'right', 'about:blank')`,
        );
        const pinchSplitSnap = await getShellState();
        const pinchPane = pinchSplitSnap.panes.find((p) => !beforePinchIds.has(p.id));
        const pinchWc = pinchPane
          ? await navigateAndWait(pinchPane.id, alphaUrl, 'Alpha Research Hub')
          : null;

        if (pinchPane && pinchWc) {
        const readVisualScale = async (wc: WebContents): Promise<number> => {
          try {
            const val = await evaluate<number>(
              wc,
              'window.visualViewport ? Number(window.visualViewport.scale) : 1',
              2500,
            );
            return typeof val === 'number' && Number.isFinite(val) ? val : 1;
          } catch {
            return 1;
          }
        };

        const runSilentPinch = async (
          wc: WebContents,
          scaleFactor: number,
          options?: { keepFocusEmulation?: boolean },
        ): Promise<{ ok: boolean; error?: string }> => {
          const wasAttached = wc.debugger.isAttached();
          if (!wasAttached) wc.debugger.attach('1.3');
          try {
            await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
            await delay(60);
            await withTimeout(
              wc.debugger.sendCommand('Input.synthesizePinchGesture', {
                x: 200,
                y: 160,
                scaleFactor,
                relativeSpeed: 450,
                gestureSourceType: 'mouse',
              }),
              3000,
              undefined,
            );
            await delay(140);
            return { ok: true };
          } catch (error) {
            return { ok: false, error: String(error) };
          } finally {
            if (!options?.keepFocusEmulation) {
              try {
                await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
              } catch {
                // ignore
              }
              if (!wasAttached && wc.debugger.isAttached()) {
                wc.debugger.detach();
              }
            }
          }
        };

        // 4b.1 Initial tiled pane pinch-in (scale > 1.3, layout zoomFactor still 1.0) & pinch-out (back to ~1.0)
        const initialScaleBefore = await readVisualScale(pinchWc);
        await runSilentPinch(pinchWc, 2.0);
        const initialScaleZoomedIn = await readVisualScale(pinchWc);
        const initialLayoutZoomAfterPinch = pinchWc.getZoomFactor();
        await runSilentPinch(pinchWc, 0.5);
        const initialScaleZoomedOut = await readVisualScale(pinchWc);
        const initialPinchOk =
          initialScaleBefore <= 1.05 &&
          initialScaleZoomedIn > 1.3 &&
          Math.abs(initialLayoutZoomAfterPinch - 1.0) < 0.05 &&
          initialScaleZoomedOut <= 1.05;

        // 4b.2 Cross-origin navigation (127.0.0.1 -> localhost) preserves pinch-to-zoom
        const localhostAlphaUrl = alphaUrl.replace('127.0.0.1', 'localhost');
        const crossWc = await navigateAndWait(pinchPane.id, localhostAlphaUrl, 'Alpha Research Hub');
        let crossPinchInScale = 1;
        let swipeSuppressedWhileZoomedOk = false;
        let resetClearsVisualZoomOk = false;
        if (crossWc) {
          await runSilentPinch(crossWc, 2.0, { keepFocusEmulation: true });
          crossPinchInScale = await readVisualScale(crossWc);

          // 4b.3 While visually zoomed in (with canGoBack === true), horizontal
          // two-finger wheel panning MUST NOT trigger back navigation.
          const canGoBackBeforePan = mainWindow.paneViews.getNavigationCapabilities(pinchPane.id).canGoBack;
          mainWindow.paneViews.broadcastScrollTouchPhase('begin');
          try {
            for (let i = 0; i < 6; i += 1) {
              await crossWc.debugger.sendCommand('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x: 200,
                y: 160,
                deltaX: -65,
                deltaY: 0,
              });
              await delay(20);
            }
          } catch {
            // ignore
          }
          mainWindow.paneViews.broadcastScrollTouchPhase('end');
          await delay(220);
          const urlAfterZoomedPan = crossWc.getURL();
          swipeSuppressedWhileZoomedOk = Boolean(
            canGoBackBeforePan && urlAfterZoomedPan === localhostAlphaUrl,
          );

          // 4b.4 resetPaneZoom (Cmd+0) resets visual pinch scale back to 1.0 and keeps pinch enabled
          await evaluate<void>(
            chromeWc,
            `window.tilde.resetPaneZoom(${JSON.stringify(pinchPane.id)})`,
          );
          const resetSettled = await waitForAsync(
            async () => (await readVisualScale(crossWc)) <= 1.05,
            2000,
            50,
          );
          const scaleAfterReset = await readVisualScale(crossWc);
          resetClearsVisualZoomOk = Boolean(resetSettled && scaleAfterReset <= 1.05);

          try {
            await crossWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
          } catch {
            // ignore
          }
          if (crossWc.debugger.isAttached()) crossWc.debugger.detach();
        }
        const crossOriginPinchOk = crossPinchInScale > 1.3;

        // 4b.5 Tilde shell chromeView stays strictly locked at visualViewport.scale === 1
        await runSilentPinch(chromeWc, 2.0);
        const chromeScaleAfterPinch = await readVisualScale(chromeWc);
        const chromeLockedOk = chromeScaleAfterPinch <= 1.01;

        // 4b.6 Companion DevTools pane stays strictly locked at visualViewport.scale === 1
        await evaluate<void>(
          chromeWc,
          `window.tilde.toggleDevTools(${JSON.stringify(pinchPane.id)}, 'companion-split')`,
        );
        const dtCompanionReady = await waitFor(() => {
          const cId = mainWindow?.paneViews.getDevToolsCompanionPaneId(pinchPane.id);
          if (!cId) return false;
          const cWc = mainWindow?.paneViews.getWebContents(cId);
          return Boolean(cWc && !cWc.isDestroyed() && !cWc.isLoading());
        }, 6000, 80);
        const dtCompanionId = mainWindow.paneViews.getDevToolsCompanionPaneId(pinchPane.id);
        const dtCompanionWc = dtCompanionId ? mainWindow.paneViews.getWebContents(dtCompanionId) : null;
        let devToolsScaleAfterPinch = -1;
        if (dtCompanionReady && dtCompanionWc && !dtCompanionWc.isDestroyed()) {
          await runSilentPinch(dtCompanionWc, 2.0);
          devToolsScaleAfterPinch = await readVisualScale(dtCompanionWc);
        }
        const devToolsLockedOk = Boolean(dtCompanionReady && devToolsScaleAfterPinch >= 0.99 && devToolsScaleAfterPinch <= 1.01);
        await evaluate<void>(
          chromeWc,
          `window.tilde.toggleDevTools(${JSON.stringify(dtCompanionId ?? pinchPane.id)}, 'companion-split')`,
        );
        await waitFor(
          () => mainWindow?.paneViews.getDevToolsCompanionPaneId(pinchPane.id) === null,
          4000,
          60,
        );

        track2PinchToZoom =
          initialPinchOk &&
          crossOriginPinchOk &&
          swipeSuppressedWhileZoomedOk &&
          resetClearsVisualZoomOk &&
          chromeLockedOk &&
          devToolsLockedOk;
        track2PinchToZoomReport = {
          ok: track2PinchToZoom,
          initialPinchOk,
          initialScaleBefore,
          initialScaleZoomedIn,
          initialLayoutZoomAfterPinch,
          initialScaleZoomedOut,
          crossOriginPinchOk,
          crossPinchInScale,
          swipeSuppressedWhileZoomedOk,
          resetClearsVisualZoomOk,
          chromeLockedOk,
          chromeScaleAfterPinch,
          devToolsLockedOk,
          devToolsScaleAfterPinch,
        };
        }
        if (pinchPane) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(pinchPane.id)})`,
          );
          await delay(80);
        }
      }

      // 5. Audio mute toggle (pane mute + tab mute)
      if (paneAWc) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.togglePaneMute(${JSON.stringify(paneA.id)})`,
        );
        const mutedSnap = await getShellState();
        const paneMutedOk = Boolean(
          mutedSnap.panes.find((p) => p.id === paneA.id)?.isMuted === true &&
            paneAWc.isAudioMuted() === true,
        );
        await evaluate<void>(
          chromeWc,
          `window.tilde.togglePaneMute(${JSON.stringify(paneA.id)})`,
        );
        const unmutedSnap = await getShellState();
        const paneUnmutedOk = Boolean(
          unmutedSnap.panes.find((p) => p.id === paneA.id)?.isMuted === false &&
            paneAWc.isAudioMuted() === false,
        );
        const activeTabId = unmutedSnap.activeTabId;
        await evaluate<void>(
          chromeWc,
          `window.tilde.toggleTabMute(${JSON.stringify(activeTabId)})`,
        );
        const tabMutedSnap = await getShellState();
        const tabMutedOk = Boolean(
          tabMutedSnap.tabs.find((t) => t.id === activeTabId)?.isMuted === true &&
            tabMutedSnap.panes.every((p) => p.isMuted === true),
        );
        await evaluate<void>(
          chromeWc,
          `window.tilde.toggleTabMute(${JSON.stringify(activeTabId)})`,
        );
        const tabUnmutedSnap = await getShellState();
        const tabUnmutedOk = Boolean(
          tabUnmutedSnap.tabs.find((t) => t.id === activeTabId)?.isMuted !== true &&
            tabUnmutedSnap.panes.every((p) => p.isMuted === false),
        );
        track2AudioMuteToggle = paneMutedOk && paneUnmutedOk && tabMutedOk && tabUnmutedOk;
      }

      // 6. Find-in-Page lifecycle (open, match count, step next, stop + unmount)
      if (paneAWc) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.openFindInPage(${JSON.stringify(paneA.id)})`,
        );
        const findOpenSnap = await getShellState();
        const findView = mainWindow.findBar.getView();
        const findWc = mainWindow.findBar.getWebContents();
        const childrenWithFind = win.contentView.children;
        const findMountedAbove = Boolean(
          mainWindow.findBar.isMounted() &&
            findView &&
            childrenWithFind[childrenWithFind.length - 1] === findView &&
            findOpenSnap.findInPage?.open === true &&
            findOpenSnap.findInPage.paneId === paneA.id,
        );
        const findUiRendered = findWc
          ? await waitForAsync(
              async () =>
                evaluate<boolean>(
                  findWc,
                  "Boolean(document.querySelector('.find-bar') && document.querySelector('.find-bar__input'))",
                ),
              3000,
              50,
            )
          : false;
        await evaluate<void>(
          chromeWc,
          `window.tilde.findInPage(${JSON.stringify(paneA.id)}, 'needle', { forward: true, findNext: false })`,
        );
        const foundMatches = await waitForAsync(async () => {
          const snap = await getShellState();
          return Boolean(
            snap.findInPage?.open &&
              snap.findInPage.totalMatches === 3 &&
              snap.findInPage.activeMatchOrdinal >= 1,
          );
        }, 3000, 50);
        const ordinalBeforeNext = (await getShellState()).findInPage?.activeMatchOrdinal ?? 0;
        await evaluate<void>(
          chromeWc,
          `window.tilde.findInPage(${JSON.stringify(paneA.id)}, 'needle', { forward: true, findNext: true })`,
        );
        const steppedNext = await waitForAsync(async () => {
          const snap = await getShellState();
          return Boolean(
            snap.findInPage?.open &&
              snap.findInPage.totalMatches === 3 &&
              snap.findInPage.activeMatchOrdinal !== ordinalBeforeNext &&
              snap.findInPage.activeMatchOrdinal >= 1,
          );
        }, 3000, 50);
        await evaluate<void>(
          chromeWc,
          `window.tilde.stopFindInPage(${JSON.stringify(paneA.id)}, true)`,
        );
        await delay(50);
        const afterFindClose = await getShellState();
        const findClosedClean = Boolean(
          !mainWindow.findBar.isMounted() &&
            afterFindClose.findInPage == null &&
            (!findView || !win.contentView.children.includes(findView)),
        );
        track2FindInPageLifecycle =
          findMountedAbove && findUiRendered && foundMatches && steppedNext && findClosedClean;
      }

      // 7. Popup routing (real target="_blank" click -> split pane; unsafe javascript: blocked)
      let popupPaneId: string | null = null;
      if (paneAWc) {
        const windowsBeforePopup = BaseWindow.getAllWindows().length;
        const panesBeforePopup = (await getShellState()).panes.length;
        await evaluate<void>(paneAWc, "window.open('javascript:alert(1)', '_blank')");
        await delay(80);
        const blockedUnsafePopup =
          (await getShellState()).panes.length === panesBeforePopup &&
          BaseWindow.getAllWindows().length === windowsBeforePopup;

        await evaluate<void>(paneAWc, "document.getElementById('blank-link')?.click()");
        const popupRouted = await waitForAsync(
          async () => (await getShellState()).panes.some((p) => p.url === popupSplitUrl),
          4000,
          50,
        );
        const afterPopupSnap = await getShellState();
        const popupPane = afterPopupSnap.panes.find((p) => p.url === popupSplitUrl);
        popupPaneId = popupPane?.id ?? null;
        const noLeakedWindows = BaseWindow.getAllWindows().length === windowsBeforePopup;
        track2PopupRouting = Boolean(
          blockedUnsafePopup &&
            popupRouted &&
            popupPane &&
            afterPopupSnap.panes.length === panesBeforePopup + 1 &&
            noLeakedWindows,
        );
      }

      // 8. Close pane & close tab + reopenLastClosed (⇧⌘T)
      let reopenPaneOk = false;
      if (popupPaneId) {
        const countBeforeClosePane = (await getShellState()).panes.length;
        await evaluate<void>(
          chromeWc,
          `window.tilde.closePane(${JSON.stringify(popupPaneId)})`,
        );
        const afterClosePane = await getShellState();
        const closedPaneOk =
          afterClosePane.panes.length === countBeforeClosePane - 1 &&
          !afterClosePane.panes.some((p) => p.url === popupSplitUrl) &&
          afterClosePane.canReopenClosed === true;
        await evaluate<void>(chromeWc, 'window.tilde.reopenLastClosed()');
        const afterReopenPane = await getShellState();
        const reopenedPane = afterReopenPane.panes.find((p) => p.url === popupSplitUrl);
        reopenPaneOk = Boolean(
          closedPaneOk &&
            reopenedPane &&
            afterReopenPane.panes.length === countBeforeClosePane &&
            mainWindow.paneViews.isMounted(reopenedPane.id),
        );
      }

      const tabsBeforeReopenTab = (await getShellState()).tabs.length;
      await evaluate<void>(
        chromeWc,
        `window.tilde.createTab(${JSON.stringify({ url: reopenTabUrl })})`,
      );
      const afterCreateReopenTab = await getShellState();
      const reopenTabId = afterCreateReopenTab.activeTabId;
      await evaluate<void>(
        chromeWc,
        `window.tilde.closeTab(${JSON.stringify(reopenTabId)})`,
      );
      const afterCloseTab = await getShellState();
      const closedTabOk =
        afterCloseTab.tabs.length === tabsBeforeReopenTab &&
        !afterCloseTab.tabs.some((t) => t.id === reopenTabId);
      await evaluate<void>(chromeWc, 'window.tilde.reopenLastClosed()');
      const afterReopenTab = await getShellState();
      const reopenTabOk = Boolean(
        closedTabOk &&
          afterReopenTab.tabs.length === tabsBeforeReopenTab + 1 &&
          afterReopenTab.panes.some((p) => p.url === reopenTabUrl),
      );
      track2ReopenLastClosed = reopenPaneOk && reopenTabOk;

      } // end browsing part 1

      // -----------------------------------------------------------------------
      // Browser Identity verification (reduced Chrome UA + Sec-CH-UA* headers +
      // Accept-CH high-entropy hints + untouched native JS prototypes +
      // scoped Google auth Safari UA / Client Hint stripping + zero leaked globals)
      // -----------------------------------------------------------------------
      if (hasSuite('identity')) {
        const identityT0 = beginSuite('identity');
        {
        const expectedIdentity = buildBrowserIdentityProfile();
        const identityUrl = `${baseUrl}/identity-check`;
        const identitySnap = await getShellState();
        const identityPane = identitySnap.panes[0];
        if (identityPane) {
          const reopenedWc = await waitForPaneWebContents(mainWindow!, identityPane.id, 4000);
          if (reopenedWc) {
            await waitFor(
              () => !reopenedWc.isLoading() && reopenedWc.getURL() === reopenTabUrl,
              4000,
              50,
            );
          }
        }
        const identityWc = identityPane
          ? await navigateAndWait(identityPane.id, identityUrl, 'Identity Check')
          : null;

        if (identityWc) {
          await waitForAsync(
            async () =>
              evaluate<boolean>(
                identityWc,
                "Boolean(window.__IDENTITY_DOC_HEADERS && document.getElementById('identity-subframe')?.contentWindow?.__IDENTITY_INLINE_BRANDS)",
              ),
            4000,
            50,
          );

          const probeExpr = `(async () => {
            const fetchResp = await fetch('/identity-fetch').then((r) => r.json());
            const uad = navigator.userAgentData;
            const highEntropy = uad && typeof uad.getHighEntropyValues === 'function'
              ? await uad.getHighEntropyValues([
                  'brands', 'fullVersionList', 'platform', 'platformVersion',
                  'architecture', 'bitness', 'model', 'uaFullVersion',
                ])
              : null;
            const iframeEl = document.getElementById('identity-subframe');
            const iframeInlineBrands = iframeEl && iframeEl.contentWindow
              ? iframeEl.contentWindow.__IDENTITY_INLINE_BRANDS || null
              : null;
            return JSON.stringify({
              docHeaders: window.__IDENTITY_DOC_HEADERS || {},
              fetchHeaders: fetchResp.headers || {},
              inlineBrands: window.__IDENTITY_INLINE_BRANDS || null,
              iframeInlineBrands,
              userAgent: navigator.userAgent,
              webdriver: navigator.webdriver,
              brands: uad ? Array.from(uad.brands).map((b) => ({ brand: b.brand, version: b.version })) : null,
              platform: uad ? uad.platform : null,
              mobile: uad ? uad.mobile : null,
              highEntropy,
              instanceofOk: Boolean(uad && typeof NavigatorUAData === 'function' && uad instanceof NavigatorUAData),
              getHighNative: Boolean(
                uad &&
                  typeof uad.getHighEntropyValues === 'function' &&
                  Function.prototype.toString.call(uad.getHighEntropyValues).includes('[native code]') &&
                  Function.prototype.toString.call(Function.prototype.toString).includes('[native code]'),
              ),
              toStringUntouched: Object.getOwnPropertyDescriptor(Function.prototype, 'toString')?.value === Function.prototype.toString,
              zeroLeakedGlobals:
                typeof window.tilde === 'undefined' &&
                typeof window.tildeOverlay === 'undefined' &&
                typeof window.require === 'undefined' &&
                typeof window.ipcRenderer === 'undefined' &&
                typeof window.process === 'undefined',
            });
          })()`;

          type IdentityProbePayload = {
            docHeaders: Record<string, string>;
            fetchHeaders: Record<string, string>;
            inlineBrands: Array<{ brand: string; version: string }> | null;
            iframeInlineBrands: Array<{ brand: string; version: string }> | null;
            userAgent: string;
            webdriver: boolean;
            brands: Array<{ brand: string; version: string }> | null;
            platform: string | null;
            mobile: boolean | null;
            highEntropy: {
              brands?: Array<{ brand: string; version: string }>;
              fullVersionList?: Array<{ brand: string; version: string }>;
              platform?: string;
              uaFullVersion?: string;
            } | null;
            instanceofOk: boolean;
            getHighNative: boolean;
            toStringUntouched: boolean;
            zeroLeakedGlobals: boolean;
          };

          const paneIdentityRaw = await evaluate<string>(identityWc, probeExpr);
          const paneIdentity = JSON.parse(paneIdentityRaw) as IdentityProbePayload;

          const expectedGoogleBrand = `"Google Chrome";v="${expectedIdentity.chromeMajor}"`;
          const expectedChromiumBrand = `"Chromium";v="${expectedIdentity.chromeMajor}"`;
          const expectedFullGoogleBrand = `"Google Chrome";v="${expectedIdentity.chromeVersion}"`;

          const docUa = paneIdentity.docHeaders['user-agent'] ?? '';
          const docSecChUa = paneIdentity.docHeaders['sec-ch-ua'] ?? '';
          const docSecChPlatform = paneIdentity.docHeaders['sec-ch-ua-platform'] ?? '';
          const docSecChMobile = paneIdentity.docHeaders['sec-ch-ua-mobile'] ?? '';
          const fetchFullList = paneIdentity.fetchHeaders['sec-ch-ua-full-version-list'] ?? '';

          browserIdentityHttpHeaders = Boolean(
            docUa === expectedIdentity.userAgent &&
              !docUa.includes('Electron') &&
              !docUa.includes('Tilde') &&
              docUa.includes(`Chrome/${expectedIdentity.chromeMajor}.0.0.0`) &&
              docSecChUa.includes(expectedGoogleBrand) &&
              docSecChUa.includes(expectedChromiumBrand) &&
              docSecChPlatform === expectedIdentity.secChUaPlatform &&
              docSecChMobile === '?0' &&
              fetchFullList.includes(expectedFullGoogleBrand),
          );

          const hasChromiumBrand = (
            list: Array<{ brand: string; version: string }> | null | undefined,
            version: string,
          ): boolean =>
            Boolean(list?.some((entry) => entry.brand === 'Chromium' && entry.version === version));

          const googleAuthHeaderCheck = normalizeRequestHeaders(
            {
              url: 'https://accounts.google.com/v3/signin/identifier',
              method: 'GET',
              requestHeaders: {
                'User-Agent': expectedIdentity.userAgent,
                'Sec-CH-UA': expectedIdentity.secChUa,
                'Sec-CH-UA-Platform': expectedIdentity.secChUaPlatform,
              },
            },
            expectedIdentity,
          );
          const googleAuthScopedSafari = Boolean(
            isGoogleAuthHost('https://accounts.google.com/v3/signin/identifier') &&
              !isGoogleAuthHost('https://www.youtube.com/watch?v=1') &&
              googleAuthHeaderCheck.headers['User-Agent'] === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              Object.keys(googleAuthHeaderCheck.headers).every((k) => !k.toLowerCase().startsWith('sec-ch-ua')),
          );

          browserIdentityJsConsistent = Boolean(
            paneIdentity.userAgent === docUa &&
              paneIdentity.webdriver === false &&
              hasChromiumBrand(paneIdentity.brands, expectedIdentity.chromeMajor) &&
              hasChromiumBrand(paneIdentity.inlineBrands, expectedIdentity.chromeMajor) &&
              hasChromiumBrand(paneIdentity.iframeInlineBrands, expectedIdentity.chromeMajor) &&
              hasChromiumBrand(paneIdentity.highEntropy?.fullVersionList, expectedIdentity.chromeVersion) &&
              paneIdentity.platform === expectedIdentity.platform &&
              paneIdentity.highEntropy?.platform === expectedIdentity.platform &&
              paneIdentity.instanceofOk &&
              paneIdentity.getHighNative &&
              paneIdentity.toStringUntouched &&
              paneIdentity.zeroLeakedGlobals &&
              googleAuthScopedSafari,
          );

          // Verify setWindowOpenHandler OAuth-style popup inherits the exact same HTTP & JS identity.
          let popupPayload: IdentityProbePayload | null = null;
          const popupDone = new Promise<IdentityProbePayload | null>((resolve) => {
            const timer = setTimeout(() => resolve(null), 6000);
            identityWc.once('did-create-window', (childWin) => {
              try {
                childWin.hide();
              } catch {
                // ignore
              }
              const popupWc = childWin.webContents;
              popupWc.once('did-finish-load', async () => {
                try {
                  const raw = await evaluate<string>(popupWc, probeExpr);
                  clearTimeout(timer);
                  resolve(JSON.parse(raw) as IdentityProbePayload);
                } catch {
                  clearTimeout(timer);
                  resolve(null);
                } finally {
                  try {
                    if (!childWin.isDestroyed()) childWin.destroy();
                  } catch {
                    // ignore
                  }
                }
              });
            });
          });
          await evaluate<boolean>(
            identityWc,
            `(() => { window.open(${JSON.stringify(identityUrl)}, 'oauth-smoke', 'width=500,height=600,popup=yes'); return true; })()`,
          );
          popupPayload = await popupDone;
          browserIdentityPopupConsistent = Boolean(
            popupPayload &&
              popupPayload.docHeaders['user-agent'] === expectedIdentity.userAgent &&
              (popupPayload.docHeaders['sec-ch-ua'] ?? '').includes(expectedGoogleBrand) &&
              popupPayload.userAgent === expectedIdentity.userAgent &&
              popupPayload.webdriver === false &&
              hasChromiumBrand(popupPayload.brands, expectedIdentity.chromeMajor) &&
              hasChromiumBrand(popupPayload.highEntropy?.fullVersionList, expectedIdentity.chromeVersion) &&
              popupPayload.getHighNative &&
              popupPayload.zeroLeakedGlobals,
          );

          browserIdentityReport = {
            expectedUserAgent: expectedIdentity.userAgent,
            expectedSecChUa: expectedIdentity.secChUa,
            paneDocUserAgent: docUa,
            paneDocSecChUa: docSecChUa,
            paneDocSecChPlatform: docSecChPlatform,
            paneFetchFullVersionList: fetchFullList,
            paneJsBrands: paneIdentity.brands,
            paneIframeBrands: paneIdentity.iframeInlineBrands,
            paneWebdriver: paneIdentity.webdriver,
            googleAuthScopedSafari,
            popupConsistent: browserIdentityPopupConsistent,
          };
        }
      }

      // -----------------------------------------------------------------------
      // Cross-boundary Google Workspace -> Google Auth -> Google Workspace
      // live redirect verification (regression guard for Electron 45
      // wc.setUserAgent abort/reload infinite loops on meet/mail/docs/drive/calendar).
      // -----------------------------------------------------------------------
      {
        const authFlowSession = session.fromPartition(`temp:smoke-gauth-flow-${Date.now()}`);
        const expectedIdentity = buildBrowserIdentityProfile();
        configureBrowserIdentitySession(authFlowSession, {
          profile: expectedIdentity,
          log: () => {},
          isGoogleAuthUrl: (rawUrl) => {
            if (typeof rawUrl !== 'string') return false;
            try {
              return new URL(rawUrl).pathname.startsWith('/mock-google-auth/');
            } catch {
              return false;
            }
          },
        });
        const authFlowView = new WebContentsView({
          webPreferences: {
            session: authFlowSession,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        });
        const authFlowWc = authFlowView.webContents;
        const authFlowFailures: Array<{ code: number; desc: string; url: string }> = [];
        authFlowWc.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
          if (isMainFrame) authFlowFailures.push({ code, desc, url });
        });
        authFlowWc.setWindowOpenHandler((details) => {
          notifyGoogleAuthPopupOpening(authFlowSession, details.url);
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              show: false,
              width: 480,
              height: 560,
              webPreferences: {
                session: authFlowSession,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
              },
            },
          };
        });
        try {
          const startUrl = `${baseUrl}/google-app-start`;
          prepareWebContentsForUrl(authFlowWc, startUrl);
          await authFlowWc.loadURL(startUrl).catch((error: unknown) => {
            const errLike = error as { code?: unknown; errno?: unknown } | null;
            if (
              errLike?.code === 'ERR_ABORTED' ||
              errLike?.errno === -3 ||
              ((errLike?.code === 'ERR_FAILED' || errLike?.errno === -2) &&
                hasRecentUserAgentHandoff(authFlowWc))
            ) {
              return;
            }
            throw error;
          });
          const signinSettled = await waitForAsync(async () => {
            if (authFlowWc.isLoading()) return false;
            if (authFlowWc.getURL() !== `${baseUrl}/mock-google-auth/signin`) return false;
            return Boolean(await evaluate<boolean>(authFlowWc, 'window.__SUBRESOURCE_DONE === true'));
          }, 6000, 50);
          await delay(200);
          const signinNavUa = signinSettled
            ? await evaluate<string>(authFlowWc, 'window.__SIGNIN_INIT_UA || navigator.userAgent')
            : '';

          await evaluate<void>(authFlowWc, `document.getElementById('complete-signin').click()`);
          const postLoginSettled = await waitFor(
            () =>
              !authFlowWc.isLoading() &&
              authFlowWc.getURL() === `${baseUrl}/google-app-loaded` &&
              authFlowWc.getTitle() === 'Mock Google Meet Loaded',
            6000,
            50,
          );
          await delay(200);
          const postLoginNavUa = postLoginSettled
            ? await evaluate<string>(authFlowWc, 'navigator.userAgent')
            : '';
          const hitsBeforePopup = {
            appStart: googleAuthFlowHits.appStart,
            serviceLogin: googleAuthFlowHits.serviceLogin,
            signin: googleAuthFlowHits.signin,
            subresource: googleAuthFlowHits.subresource,
            callback: googleAuthFlowHits.callback,
            appLoaded: googleAuthFlowHits.appLoaded,
          };
          const headersBeforePopup = { ...googleAuthFlowHits.headers };

          // Verify third-party OAuth window.open popup to a Google auth URL gets matching Safari UA + preserves window.opener.
          const oauthPopupUrl = `${baseUrl}/mock-google-auth/signin`;
          const oauthPopupResult = await new Promise<{ ua: string; hasOpener: boolean } | null>((resolve) => {
            const timer = setTimeout(() => resolve(null), 6000);
            authFlowWc.once('did-create-window', (childWin) => {
              try {
                childWin.hide();
              } catch {
                // ignore
              }
              const popupWc = childWin.webContents;
              waitForAsync(async () => {
                if (popupWc.isLoading() || popupWc.getURL() !== oauthPopupUrl) return false;
                const ua = await evaluate<string>(popupWc, 'window.__SIGNIN_INIT_UA || ""');
                return ua === GOOGLE_AUTH_SAFARI_USER_AGENT;
              }, 5000, 50)
                .then(async () => {
                  const raw = await evaluate<string>(
                    popupWc,
                    'JSON.stringify({ ua: window.__SIGNIN_INIT_UA || navigator.userAgent, hasOpener: Boolean(window.__HAS_OPENER) })',
                  );
                  clearTimeout(timer);
                  resolve(JSON.parse(raw) as { ua: string; hasOpener: boolean });
                })
                .catch(() => {
                  clearTimeout(timer);
                  resolve(null);
                })
                .finally(() => {
                  try {
                    if (!childWin.isDestroyed()) childWin.destroy();
                  } catch {
                    // ignore
                  }
                });
            });
            evaluate<boolean>(
              authFlowWc,
              `(() => { window.open(${JSON.stringify(oauthPopupUrl)}, 'gauth-popup-smoke', 'width=480,height=560,popup=yes'); return true; })()`,
            ).catch(() => {
              clearTimeout(timer);
              resolve(null);
            });
          });

          const h = headersBeforePopup;
          googleAuthCrossBoundaryRedirectNoLoop = Boolean(
            signinSettled &&
              postLoginSettled &&
              authFlowFailures.length === 0 &&
              hitsBeforePopup.appStart === 1 &&
              hitsBeforePopup.serviceLogin === 1 &&
              hitsBeforePopup.signin === 1 &&
              hitsBeforePopup.subresource === 1 &&
              hitsBeforePopup.callback === 1 &&
              hitsBeforePopup.appLoaded === 1 &&
              h.appStart?.ua === expectedIdentity.userAgent &&
              h.appStart?.hasSecCh === true &&
              h.serviceLogin?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              h.serviceLogin?.hasSecCh === false &&
              h.signin?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              h.signin?.hasSecCh === false &&
              signinNavUa === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              h.subresource?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              h.subresource?.hasSecCh === false &&
              h.callback?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              h.callback?.hasSecCh === false &&
              h.appLoaded?.ua === expectedIdentity.userAgent &&
              h.appLoaded?.hasSecCh === true &&
              postLoginNavUa === expectedIdentity.userAgent &&
              oauthPopupResult?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              oauthPopupResult?.hasOpener === true,
          );
          googleAuthCrossBoundaryRedirectReport = {
            ok: googleAuthCrossBoundaryRedirectNoLoop,
            signinSettled,
            postLoginSettled,
            failures: authFlowFailures,
            hits: hitsBeforePopup,
            headers: h,
            signinNavUa,
            postLoginNavUa,
            oauthPopupResult,
          };
        } finally {
          try {
            if (!authFlowWc.isDestroyed()) authFlowWc.close();
          } catch {
            // ignore
          }
        }
      }

      // -----------------------------------------------------------------------
      // Cross-boundary Google Docs SetOSID POST -> 302 -> /document/u/0/ AND
      // direct OIDC form_post POST -> 200 OK verification (regression guard for
      // POST-to-GET conversion causing 400 Bad Request on /accounts/SetOSID).
      // -----------------------------------------------------------------------
      {
        const postFlowSession = session.fromPartition(`temp:smoke-gauth-post-flow-${Date.now()}`);
        const expectedIdentity = buildBrowserIdentityProfile();
        configureBrowserIdentitySession(postFlowSession, {
          profile: expectedIdentity,
          log: () => {},
          isGoogleAuthUrl: (rawUrl) => {
            if (typeof rawUrl !== 'string') return false;
            try {
              return new URL(rawUrl).pathname.startsWith('/mock-google-auth/');
            } catch {
              return false;
            }
          },
        });
        const postFlowView = new WebContentsView({
          webPreferences: {
            session: postFlowSession,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        });
        const postFlowWc = postFlowView.webContents;
        const postFlowFailures: Array<{ code: number; desc: string; url: string }> = [];
        postFlowWc.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
          if (isMainFrame) postFlowFailures.push({ code, desc, url });
        });
        try {
          // 1. Docs -> 302 -> Google Auth -> auto-submit POST /accounts/SetOSID -> 302 (Set-Cookie OSID) -> /document/u/0/
          const docsStartUrl = `${baseUrl}/google-docs-start`;
          prepareWebContentsForUrl(postFlowWc, docsStartUrl);
          await postFlowWc.loadURL(docsStartUrl).catch((error: unknown) => {
            const errLike = error as { code?: unknown; errno?: unknown } | null;
            if (
              errLike?.code === 'ERR_ABORTED' ||
              errLike?.errno === -3 ||
              ((errLike?.code === 'ERR_FAILED' || errLike?.errno === -2) &&
                hasRecentUserAgentHandoff(postFlowWc))
            ) {
              return;
            }
            throw error;
          });
          const docsSettled = await waitFor(
            () =>
              !postFlowWc.isLoading() &&
              postFlowWc.getURL() === `${baseUrl}/document/u/0/` &&
              postFlowWc.getTitle() === 'Mock Google Docs Loaded',
            6000,
            50,
          );
          await delay(200);
          const docsNavUa = docsSettled
            ? await evaluate<string>(postFlowWc, 'window.__DOCS_NAV_UA || navigator.userAgent')
            : '';

          // 2. Direct cross-boundary POST -> 200 OK (OIDC response_mode=form_post) without 302
          const oidcStartUrl = `${baseUrl}/mock-google-auth/oidc-form-post-start`;
          prepareWebContentsForUrl(postFlowWc, oidcStartUrl);
          await postFlowWc.loadURL(oidcStartUrl).catch((error: unknown) => {
            const errLike = error as { code?: unknown; errno?: unknown } | null;
            if (errLike?.code === 'ERR_ABORTED' || errLike?.errno === -3) return;
            throw error;
          });
          const oidcSettled = await waitFor(
            () =>
              !postFlowWc.isLoading() &&
              postFlowWc.getURL() === `${baseUrl}/oidc-form-post-callback` &&
              postFlowWc.getTitle() === 'Mock OIDC Form Post Complete',
            6000,
            50,
          );
          await delay(250);
          const oidcPostWcUa = postFlowWc.getUserAgent();

          const ph = googleAuthFlowHits.headers;
          googleAuthCrossBoundaryPostPreserved = Boolean(
            docsSettled &&
              oidcSettled &&
              postFlowFailures.length === 0 &&
              googleAuthFlowHits.docsStart === 1 &&
              googleAuthFlowHits.docsServiceLogin === 1 &&
              googleAuthFlowHits.setOsid === 1 &&
              googleAuthFlowHits.setOsidMethod === 'POST' &&
              googleAuthFlowHits.setOsidStatus === 302 &&
              googleAuthFlowHits.setOsidBody.includes('osidt=smoke-osid-token-42') &&
              googleAuthFlowHits.docsDocument === 1 &&
              googleAuthFlowHits.docsDocumentCookie.includes('OSID=smoke_osid_cookie_ok') &&
              ph.docsStart?.ua === expectedIdentity.userAgent &&
              ph.docsStart?.hasSecCh === true &&
              ph.docsServiceLogin?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              ph.docsServiceLogin?.hasSecCh === false &&
              ph.setOsid?.ua === expectedIdentity.userAgent &&
              ph.setOsid?.hasSecCh === true &&
              ph.docsDocument?.ua === expectedIdentity.userAgent &&
              ph.docsDocument?.hasSecCh === true &&
              docsNavUa === expectedIdentity.userAgent &&
              googleAuthFlowHits.oidcFormPage === 1 &&
              googleAuthFlowHits.oidcFormPost === 1 &&
              googleAuthFlowHits.oidcFormPostMethod === 'POST' &&
              googleAuthFlowHits.oidcFormPostStatus === 200 &&
              googleAuthFlowHits.oidcFormPostBody.includes('code=oidc-smoke-code-99') &&
              ph.oidcFormPage?.ua === GOOGLE_AUTH_SAFARI_USER_AGENT &&
              ph.oidcFormPage?.hasSecCh === false &&
              ph.oidcFormPost?.ua === expectedIdentity.userAgent &&
              ph.oidcFormPost?.hasSecCh === true &&
              oidcPostWcUa === expectedIdentity.userAgent,
          );
          googleAuthCrossBoundaryPostReport = {
            ok: googleAuthCrossBoundaryPostPreserved,
            docsSettled,
            oidcSettled,
            failures: postFlowFailures,
            docsStart: googleAuthFlowHits.docsStart,
            docsServiceLogin: googleAuthFlowHits.docsServiceLogin,
            setOsid: {
              hits: googleAuthFlowHits.setOsid,
              method: googleAuthFlowHits.setOsidMethod,
              status: googleAuthFlowHits.setOsidStatus,
              body: googleAuthFlowHits.setOsidBody,
              headers: ph.setOsid,
            },
            docsDocument: {
              hits: googleAuthFlowHits.docsDocument,
              cookie: googleAuthFlowHits.docsDocumentCookie,
              headers: ph.docsDocument,
              navUa: docsNavUa,
            },
            oidcFormPost: {
              pageHits: googleAuthFlowHits.oidcFormPage,
              postHits: googleAuthFlowHits.oidcFormPost,
              method: googleAuthFlowHits.oidcFormPostMethod,
              status: googleAuthFlowHits.oidcFormPostStatus,
              body: googleAuthFlowHits.oidcFormPostBody,
              headers: ph.oidcFormPost,
              restoredWcUa: oidcPostWcUa,
            },
          };
        } finally {
          try {
            if (!postFlowWc.isDestroyed()) postFlowWc.close();
          } catch {
            // ignore
          }
        }
      }
        endSuite('identity', identityT0);
      }

      // -----------------------------------------------------------------------
      // Multi-hop HTTP 302 redirect stability verification (/redirect-a -> /redirect-b -> /redirect-final)
      // Ensures synchronous resilience refresh/sync ticks NEVER abort or ping-pong redirects.
      // -----------------------------------------------------------------------
      if (hasSuite('browsing')) {
      {
        const redirectStartUrl = `${baseUrl}/redirect-a`;
        const redirectFinalUrl = `${baseUrl}/redirect-final`;
        const redirectSnapBefore = await getShellState();
        const redirectPane = redirectSnapBefore.panes[0];
        if (redirectPane) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.navigatePane(${JSON.stringify(redirectPane.id)}, ${JSON.stringify(redirectStartUrl)})`,
          );
          const redirectWc = await waitForPaneWebContents(mainWindow!, redirectPane.id, 4000);
          if (redirectWc) {
            const settled = await waitFor(
              () =>
                !redirectWc.isLoading() &&
                redirectWc.getURL() === redirectFinalUrl &&
                redirectWc.getTitle() === 'Redirect Final Target',
              8000,
              50,
            );
            // Brief settle window to confirm zero delayed ping-pong reloads after commit/finish.
            await delay(300);
            const afterRedirectSnap = await getShellState();
            const updatedPane = afterRedirectSnap.panes.find((p) => p.id === redirectPane.id);
            const finalUrl = redirectWc.getURL();

            // Also verify SPA history.pushState (e.g. clicking a YouTube video thumbnail)
            // followed by Cmd+R reload stays on the pushed URL without bouncing to previous URL.
            const spaUrl = `${baseUrl}/redirect-final?v=2`;
            await evaluate<void>(
              redirectWc,
              `history.pushState({ v: 2 }, '', '/redirect-final?v=2'); document.title = 'Redirect SPA Video 2';`,
            );
            const spaSynced = await waitForAsync(async () => {
              const s = await getShellState();
              const p = s.panes.find((entry) => entry.id === redirectPane.id);
              return redirectWc.getURL() === spaUrl && p?.url === spaUrl;
            }, 4000, 50);
            await delay(250);
            await evaluate<void>(
              chromeWc,
              `window.tilde.reloadPane(${JSON.stringify(redirectPane.id)})`,
            );
            const spaReloaded = await waitFor(
              () =>
                !redirectWc.isLoading() &&
                redirectWc.getURL() === spaUrl &&
                redirectHits.spaReload === 1,
              6000,
              50,
            );
            await delay(250);
            const afterSpaReloadSnap = await getShellState();
            const afterSpaPane = afterSpaReloadSnap.panes.find((p) => p.id === redirectPane.id);
            multiHopRedirectNoLoop = Boolean(
              settled &&
                finalUrl === redirectFinalUrl &&
                updatedPane?.url === redirectFinalUrl &&
                spaSynced &&
                spaReloaded &&
                redirectWc.getURL() === spaUrl &&
                afterSpaPane?.url === spaUrl &&
                redirectHits.a === 1 &&
                redirectHits.b === 1 &&
                redirectHits.final === 1 &&
                redirectHits.spaReload === 1,
            );
            multiHopRedirectReport = {
              ok: multiHopRedirectNoLoop,
              finalUrl,
              snapshotUrl: updatedPane?.url ?? null,
              spaUrl: redirectWc.getURL(),
              spaSnapshotUrl: afterSpaPane?.url ?? null,
              hits: { ...redirectHits },
            };
          }
        }
      }

      // -----------------------------------------------------------------------
      // Permanent real-click E2E navigation stability gate (real built UI, real
      // sendInputEvent clicks & Meta+R keyboard reload):
      //   1. Regular <a href="/e2e-nav-b"> click (full document nav)
      //   2. SPA history.pushState('/e2e-nav-c') click + async title update
      //   3. Second SPA history.pushState('/e2e-nav-d') click + async title update
      //   4. Real Meta+R keyboard reload -> must reload /e2e-nav-d (never revert)
      //   5. Real click on multi-hop 302 redirect link -> settles on /e2e-redirect-final
      // Verifies 0 unexpected loadUrl calls, 0 URL reversions/ping-pong, 0 pane
      // WebContentsView unmount/remount flicker cycles, and PaneHeader URL sync.
      // -----------------------------------------------------------------------
      {
        const e2eSnapBefore = await getShellState();
        const e2ePane = e2eSnapBefore.panes[0];
        const wasAutoHide = e2eSnapBefore.paneHeaderAutoHide === true;
        if (e2ePane) {
          const e2eStartUrl = `${baseUrl}/e2e-nav-start`;
          const e2ePageBUrl = `${baseUrl}/e2e-nav-b`;
          const e2ePageCUrl = `${baseUrl}/e2e-nav-c`;
          const e2ePageDUrl = `${baseUrl}/e2e-nav-d`;
          const e2eRedirectFinalUrl = `${baseUrl}/e2e-redirect-final`;

          // Pin pane headers temporarily so rendered PaneHeader URL bar DOM is visible in chromeView.
          if (wasAutoHide) {
            await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
            await waitForAsync(
              async () => (await getShellState()).paneHeaderAutoHide === false,
              3000,
              40,
            );
          }

          const paneViewsAny = mainWindow!.paneViews as unknown as {
            loadUrl: (record: { paneId: string }, url: string) => void;
          };
          const origLoadUrl = paneViewsAny.loadUrl.bind(mainWindow!.paneViews);
          const contentView = mainWindow!.window.contentView;
          const origAddChildView = contentView.addChildView.bind(contentView);
          const origRemoveChildView = contentView.removeChildView.bind(contentView);

          const unexpectedLoadUrls: Array<{ phase: string; url: string }> = [];
          const viewChurnOps: Array<{ phase: string; op: string }> = [];
          const urlReversions: Array<{ phase: string; expected: string; actual: string }> = [];
          let currentPhase = 'init';
          let trackingActive = false;

          paneViewsAny.loadUrl = (record: { paneId: string }, url: string) => {
            if (trackingActive && record.paneId === e2ePane.id) {
              unexpectedLoadUrls.push({ phase: currentPhase, url });
            }
            return origLoadUrl(record, url);
          };
          contentView.addChildView = ((view: Parameters<typeof origAddChildView>[0], index?: number) => {
            if (
              trackingActive &&
              (view === mainWindow!.paneViews.getHostView(e2ePane.id) ||
                view === mainWindow!.paneViews.getView(e2ePane.id))
            ) {
              viewChurnOps.push({ phase: currentPhase, op: 'addChildView' });
            }
            return index === undefined ? origAddChildView(view) : origAddChildView(view, index);
          }) as typeof origAddChildView;
          contentView.removeChildView = ((view: Parameters<typeof origRemoveChildView>[0]) => {
            if (
              trackingActive &&
              (view === mainWindow!.paneViews.getHostView(e2ePane.id) ||
                view === mainWindow!.paneViews.getView(e2ePane.id))
            ) {
              viewChurnOps.push({ phase: currentPhase, op: 'removeChildView' });
            }
            return origRemoveChildView(view);
          }) as typeof origRemoveChildView;

          try {
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(e2ePane.id)}, ${JSON.stringify(e2eStartUrl)})`,
            );
            const e2eWc = await waitForPaneWebContents(mainWindow!, e2ePane.id, 4000);
            if (e2eWc) {
              const startSettled = await waitFor(
                () =>
                  !e2eWc.isLoading() &&
                  e2eWc.getURL() === e2eStartUrl &&
                  e2eWc.getTitle() === 'E2E Nav Start',
                6000,
                50,
              );
              await delay(150);

              const e2eDebuggerWasAttached = e2eWc.debugger.isAttached();
              try {
                if (!e2eDebuggerWasAttached) e2eWc.debugger.attach('1.3');
                await e2eWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
                await delay(50);
              } catch {
                // ignore
              }

              const readRenderedHeaderUrl = async (): Promise<string | null> =>
                evaluate<string | null>(
                  chromeWc,
                  `(() => {
                    const el = document.querySelector('.pane-island.is-active .pane-title') || document.querySelector('.pane-title');
                    return el ? el.getAttribute('title') : null;
                  })()`,
                );

              const clickElementReal = async (selector: string): Promise<boolean> => {
                const rect = await evaluate<{ x: number; y: number } | null>(
                  e2eWc,
                  `(() => {
                    const el = document.querySelector(${JSON.stringify(selector)});
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0) return null;
                    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  })()`,
                );
                if (!rect) return false;
                e2eWc.focus();
                e2eWc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y });
                e2eWc.sendInputEvent({
                  type: 'mouseDown',
                  x: rect.x,
                  y: rect.y,
                  button: 'left',
                  clickCount: 1,
                });
                e2eWc.sendInputEvent({
                  type: 'mouseUp',
                  x: rect.x,
                  y: rect.y,
                  button: 'left',
                  clickCount: 1,
                });
                return true;
              };

              const verifyNoReversionFor = async (phase: string, expectedUrl: string): Promise<boolean> => {
                for (let i = 0; i < 6; i += 1) {
                  await delay(60);
                  const live = e2eWc.getURL();
                  if (live !== expectedUrl) {
                    urlReversions.push({ phase, expected: expectedUrl, actual: live });
                    return false;
                  }
                }
                return true;
              };

              trackingActive = true;

              // Step 1: Regular <a href="/e2e-nav-b"> click (full document nav)
              currentPhase = 'regular-link-b';
              const clickedB = await clickElementReal('#nav-link-b');
              const settledB =
                clickedB &&
                (await waitForAsync(async () => {
                  const s = await getShellState();
                  const p = s.panes.find((entry) => entry.id === e2ePane.id);
                  const headerUrl = await readRenderedHeaderUrl();
                  return (
                    !e2eWc.isLoading() &&
                    e2eWc.getURL() === e2ePageBUrl &&
                    p?.url === e2ePageBUrl &&
                    headerUrl === e2ePageBUrl
                  );
                }, 6000, 50));
              const stableB = settledB && (await verifyNoReversionFor('regular-link-b', e2ePageBUrl));

              // Step 2: First SPA click (/e2e-nav-c) + async title update
              currentPhase = 'spa-click-c';
              const clickedC = stableB && (await clickElementReal('#spa-link-c'));
              const settledC =
                clickedC &&
                (await waitForAsync(async () => {
                  const s = await getShellState();
                  const p = s.panes.find((entry) => entry.id === e2ePane.id);
                  const headerUrl = await readRenderedHeaderUrl();
                  return (
                    e2eWc.getURL() === e2ePageCUrl &&
                    e2eWc.getTitle() === 'E2E SPA Page C' &&
                    p?.url === e2ePageCUrl &&
                    headerUrl === e2ePageCUrl
                  );
                }, 6000, 50));
              const stableC = settledC && (await verifyNoReversionFor('spa-click-c', e2ePageCUrl));

              // Step 3: Second SPA click (/e2e-nav-d) + async title update
              currentPhase = 'spa-click-d';
              const clickedD = stableC && (await clickElementReal('#spa-link-d'));
              const settledD =
                clickedD &&
                (await waitForAsync(async () => {
                  const s = await getShellState();
                  const p = s.panes.find((entry) => entry.id === e2ePane.id);
                  const headerUrl = await readRenderedHeaderUrl();
                  return (
                    e2eWc.getURL() === e2ePageDUrl &&
                    e2eWc.getTitle() === 'E2E SPA Page D' &&
                    p?.url === e2ePageDUrl &&
                    headerUrl === e2ePageDUrl
                  );
                }, 6000, 50));
              const stableD = settledD && (await verifyNoReversionFor('spa-click-d', e2ePageDUrl));

              // Step 4: Real keyboard Meta+R reload -> must reload /e2e-nav-d, NEVER revert
              currentPhase = 'cmd-r-reload-d';
              mainWindow!.paneViews.focusPaneView(e2ePane.id, { allowUnfocusedWindow: true });
              await delay(60);
              e2eWc.sendInputEvent({ type: 'keyDown', keyCode: 'r', modifiers: ['meta'] });
              e2eWc.sendInputEvent({ type: 'keyUp', keyCode: 'r', modifiers: ['meta'] });
              const settledReloadD =
                stableD &&
                (await waitForAsync(async () => {
                  const s = await getShellState();
                  const p = s.panes.find((entry) => entry.id === e2ePane.id);
                  const headerUrl = await readRenderedHeaderUrl();
                  return (
                    !e2eWc.isLoading() &&
                    e2eNavHits.pageD === 1 &&
                    e2eWc.getURL() === e2ePageDUrl &&
                    p?.url === e2ePageDUrl &&
                    headerUrl === e2ePageDUrl
                  );
                }, 6000, 50));
              const stableReloadD =
                settledReloadD && (await verifyNoReversionFor('cmd-r-reload-d', e2ePageDUrl));

              // Step 5: Real click on multi-hop 302 redirect link (/e2e-redirect-1 -> 2 -> final)
              currentPhase = 'redirect-link-click';
              const clickedRedirect = stableReloadD && (await clickElementReal('#redirect-link'));
              const settledRedirect =
                clickedRedirect &&
                (await waitForAsync(async () => {
                  const s = await getShellState();
                  const p = s.panes.find((entry) => entry.id === e2ePane.id);
                  const headerUrl = await readRenderedHeaderUrl();
                  return (
                    !e2eWc.isLoading() &&
                    e2eWc.getURL() === e2eRedirectFinalUrl &&
                    e2eWc.getTitle() === 'E2E Redirect Final' &&
                    p?.url === e2eRedirectFinalUrl &&
                    headerUrl === e2eRedirectFinalUrl
                  );
                }, 6000, 50));
              const stableRedirect =
                settledRedirect &&
                (await verifyNoReversionFor('redirect-link-click', e2eRedirectFinalUrl));

              realClickE2eNavigationStable = Boolean(
                startSettled &&
                  stableB &&
                  stableC &&
                  stableD &&
                  stableReloadD &&
                  stableRedirect &&
                  unexpectedLoadUrls.length === 0 &&
                  viewChurnOps.length === 0 &&
                  urlReversions.length === 0 &&
                  e2eNavHits.start === 1 &&
                  e2eNavHits.pageB === 1 &&
                  e2eNavHits.pageC === 0 &&
                  e2eNavHits.pageD === 1 &&
                  e2eNavHits.redirectHop1 === 1 &&
                  e2eNavHits.redirectHop2 === 1 &&
                  e2eNavHits.redirectFinal === 1,
              );
              realClickE2eNavigationReport = {
                ok: realClickE2eNavigationStable,
                startSettled,
                stableB,
                stableC,
                stableD,
                stableReloadD,
                stableRedirect,
                unexpectedLoadUrls,
                viewChurnOps,
                urlReversions,
                hits: { ...e2eNavHits },
              };
              try {
                await e2eWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
              } catch {
                // ignore
              }
              if (!e2eDebuggerWasAttached && e2eWc.debugger.isAttached()) {
                e2eWc.debugger.detach();
              }
            }
          } finally {
            trackingActive = false;
            paneViewsAny.loadUrl = origLoadUrl;
            contentView.addChildView = origAddChildView;
            contentView.removeChildView = origRemoveChildView;
            if (wasAutoHide) {
              const snapAfter = await getShellState();
              if (snapAfter.paneHeaderAutoHide === false) {
                await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
                await waitForAsync(
                  async () => (await getShellState()).paneHeaderAutoHide === true,
                  3000,
                  40,
                );
              }
            }
          }
        }
      }

      // 9. Workspace save + fresh controller/window reload restores full state
      // Switch back to the primary split tab, adjust split ratio,
      // add a floating pane, set tab-bar mode to 'side' + custom sidebar width, and pin headers.
      const snapForPersistPrep = await getShellState();
      const primaryTab =
        snapForPersistPrep.tabs.find((t) => t.id !== snapForPersistPrep.activeTabId) ??
        snapForPersistPrep.tabs[0];
      if (primaryTab) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.selectTab(${JSON.stringify(primaryTab.id)})`,
        );
      }
      } // end browsing redirects & real-click nav

      // -----------------------------------------------------------------------
      // Track 3: MV3 extension lifecycle, popup host, active-pane tracking, &
      // pane-aware DevTools (companion split + detached + bidirectional cleanup)
      // -----------------------------------------------------------------------
      if (hasSuite('extensions')) {
        const extT0 = beginSuite('extensions');
      {
        const sampleExtDir = path.resolve(__dirname, '../../test/fixtures/sample-mv3-ext');
        const sampleExtExists = existsSync(path.join(sampleExtDir, 'manifest.json'));
        let loadedExtId: string | null = null;
        let loadedExtMeta: ExtensionSnapshot | null = null;
        let popupMeasuredBounds: { width: number; height: number } | null = null;
        let popupTargetPaneId: string | null = null;
        let contentScriptInjected = false;
        let shellViewIsolated = false;
        let companionCloseCleanedDevTools = false;
        let inspectedCloseCleanedCompanion = false;

        if (sampleExtExists) {
          // 3.1 Load unpacked MV3 fixture via shell IPC and verify manifest metadata.
          const loadRes = await evaluate<ExtensionLoadResult>(
            chromeWc,
            `window.tilde.loadExtension(${JSON.stringify(sampleExtDir)})`,
          );
          loadedExtMeta = loadRes?.extension ?? null;
          loadedExtId = loadedExtMeta?.id ?? null;
          const snapWithExt = await getShellState();
          const listedExt = snapWithExt.extensions?.find((item) => item.id === loadedExtId);
          track3ExtensionLoadAndMetadata = Boolean(
            !loadRes?.error &&
              loadedExtMeta &&
              loadedExtId &&
              loadedExtMeta.enabled === true &&
              loadedExtMeta.loaded === true &&
              loadedExtMeta.manifestVersion === 3 &&
              loadedExtMeta.name === 'Tilde Sample MV3 Extension' &&
              loadedExtMeta.version === '1.2.3' &&
              loadedExtMeta.defaultPopup === 'popup.html' &&
              loadedExtMeta.hasPopup === true &&
              loadedExtMeta.actionTitle === 'Tilde Sample Action' &&
              loadedExtMeta.optionsPage === 'options.html' &&
              loadedExtMeta.hasOptionsPage === true &&
              Boolean(loadedExtMeta.popupUrl?.startsWith(`chrome-extension://${loadedExtId}/`)) &&
              listedExt?.name === 'Tilde Sample MV3 Extension',
          );

          // 3.2 Verify MV3 content script injects into a local HTTP browsing pane
          //     and does NOT inject into the isolated shell chrome view.
          const snapForExtPane = await getShellState();
          const extTestPane = snapForExtPane.panes[0];
          if (extTestPane && loadedExtId) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.focusPane(${JSON.stringify(extTestPane.id)})`,
            );
            const extTestUrl = `${alphaUrl}?ext=1`;
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(extTestPane.id)}, ${JSON.stringify(extTestUrl)})`,
            );
            const extPaneWc = await waitForPaneWebContents(mainWindow, extTestPane.id, 6000);
            if (extPaneWc) {
              contentScriptInjected = await waitForAsync(async () => {
                try {
                  const res = await evaluate<{ injected: string | null; version: string | null }>(
                    extPaneWc,
                    '({ injected: document.documentElement.dataset.tildeSampleExtInjected || null, version: document.documentElement.dataset.tildeSampleExtVersion || null })',
                  );
                  return res.injected === '1' && res.version === '1.2.3';
                } catch {
                  return false;
                }
              }, 6000, 100);
            }
            shellViewIsolated = await evaluate<boolean>(
              chromeWc,
              'document.documentElement.dataset.tildeSampleExtInjected === undefined',
            );
            track3ContentScriptAndIsolation = contentScriptInjected && shellViewIsolated;

            // 3.2b Verify top-layer Extensions Manager popover mounts ABOVE all pane views
            //      in window.contentView.children so it is never occluded by live web pages.
            await evaluate<void>(
              chromeWc,
              `window.tilde.toggleExtensionsManager(${JSON.stringify({ x: 1320, y: 8, width: 28, height: 28 })}, 'top')`,
            );
            const extMgrMounted = await waitFor(
              () => mainWindow?.extensionsManagerOverlay.isMounted() === true,
              4000,
              50,
            );
            const childrenWhileMgrOpen = mainWindow.window.contentView.children;
            const mgrView = mainWindow.extensionsManagerOverlay.getView();
            const mgrIdx = mgrView ? childrenWhileMgrOpen.indexOf(mgrView) : -1;
            const allPanesBelowMgr =
              mgrIdx > 0 &&
              (await getShellState()).panes.every((pane) => {
                const pv = mainWindow?.paneViews.getHostView(pane.id);
                return !pv || childrenWhileMgrOpen.indexOf(pv) < mgrIdx;
              });
            await evaluate<void>(chromeWc, 'window.tilde.closeExtensionsManager()');
            const extMgrDetached = await waitFor(
              () => mainWindow?.extensionsManagerOverlay.isMounted() === false,
              3000,
              50,
            );
            track3ExtensionsManagerAbovePanes = Boolean(
              extMgrMounted && allPanesBelowMgr && extMgrDetached,
            );

            // 3.3 Open extension action popup anchored to toolbar rect, verify
            //     chrome-extension:// popup load, auto-size, active pane targeting,
            //     and clean dismissal.
            await evaluate<void>(
              chromeWc,
              `window.tilde.openExtensionPopup(${JSON.stringify(loadedExtId)}, ${JSON.stringify({ x: 1120, y: 10, width: 28, height: 28 })})`,
            );
            const popupReady = await waitForAsync(async () => {
              const popupWc = mainWindow?.extensionPopup.getWebContents();
              if (!popupWc || popupWc.isDestroyed()) return false;
              try {
                const state = await evaluate<{ ready: string | null; version: string | null }>(
                  popupWc,
                  '({ ready: document.documentElement.dataset.tildeExtPopupReady || null, version: document.documentElement.dataset.tildeExtPopupVersion || null })',
                );
                return state.ready === '1' && state.version === '1.2.3';
              } catch {
                return false;
              }
            }, 6000, 100);

            // 3.3b Verify full MV3 service worker <-> popup <-> content script Chrome API bridge:
            //      exits "Loading, please wait", resolves active browsing pane via chrome.tabs.query,
            //      reads chrome.extension.isAllowedFileSchemeAccess / chrome.commands / chrome.fontSettings /
            //      chrome.windows, and toggles live pane DOM via chrome.tabs.sendMessage.
            const bridgeReady = await waitForAsync(async () => {
              const popupWc = mainWindow?.extensionPopup.getWebContents();
              if (!popupWc || popupWc.isDestroyed()) return false;
              try {
                const state = await evaluate<{
                  bridgeReady: string | null;
                  activeTabUrl: string | null;
                  fileAccess: string | null;
                  cmdCount: number;
                  fontCount: number;
                  winCount: number;
                }>(
                  popupWc,
                  `({
                    bridgeReady: document.documentElement.dataset.tildeExtBridgeReady || null,
                    activeTabUrl: document.documentElement.dataset.tildeExtActiveTabUrl || null,
                    fileAccess: document.documentElement.dataset.tildeExtFileAccess || null,
                    cmdCount: Number(document.documentElement.dataset.tildeExtCommandCount || 0),
                    fontCount: Number(document.documentElement.dataset.tildeExtFontCount || 0),
                    winCount: Number(document.documentElement.dataset.tildeExtWindowCount || 0),
                  })`,
                );
                return Boolean(
                  state.bridgeReady === '1' &&
                    state.activeTabUrl === extTestUrl &&
                    state.fileAccess === 'true' &&
                    state.cmdCount >= 1 &&
                    state.fontCount > 0 &&
                    state.winCount >= 1,
                );
              } catch {
                return false;
              }
            }, 6000, 100);

            let liveDomMutated = false;
            if (bridgeReady && extPaneWc && !extPaneWc.isDestroyed()) {
              const popupWc = mainWindow?.extensionPopup.getWebContents();
              if (popupWc && !popupWc.isDestroyed()) {
                await evaluate<void>(popupWc, "document.getElementById('ext-toggle-theme')?.click()");
                liveDomMutated = await waitForAsync(async () => {
                  try {
                    const theme = await evaluate<string | null>(
                      extPaneWc,
                      'document.documentElement.dataset.tildeExtTheme || null',
                    );
                    return theme === 'dark';
                  } catch {
                    return false;
                  }
                }, 5000, 80);
              }
            }
            track3ExtensionRuntimeBridge = Boolean(bridgeReady && liveDomMutated);
            await delay(120);
            const popupState = mainWindow.extensionPopup.getState();
            popupMeasuredBounds = popupState
              ? { width: popupState.bounds.width, height: popupState.bounds.height }
              : null;
            popupTargetPaneId = popupState?.targetPaneId ?? null;

            const autoSizedOk = Boolean(
              popupState &&
                popupState.bounds.width >= 300 &&
                popupState.bounds.width <= 360 &&
                popupState.bounds.height >= 200 &&
                popupState.bounds.height <= 260,
            );
            await evaluate<void>(chromeWc, 'window.tilde.closeExtensionPopup()');
            const popupClosed = await waitFor(
              () => mainWindow?.extensionPopup.isOpen() === false,
              3000,
              50,
            );
            track3ExtensionPopupLifecycle = Boolean(
              popupReady &&
                popupState?.extensionId === loadedExtId &&
                popupState?.targetPaneId === extTestPane.id &&
                autoSizedOk &&
                popupClosed,
            );
          }

          // 3.4 Toggle disable -> re-enable -> remove/unload extension cleanly.
          if (loadedExtId) {
            const disabled = await evaluate<ExtensionSnapshot | null>(
              chromeWc,
              `window.tilde.setExtensionEnabled(${JSON.stringify(loadedExtId)}, false)`,
            );
            const reenabled = await evaluate<ExtensionSnapshot | null>(
              chromeWc,
              `window.tilde.setExtensionEnabled(${JSON.stringify(loadedExtId)}, true)`,
            );
            const removed = await evaluate<boolean>(
              chromeWc,
              `window.tilde.removeExtension(${JSON.stringify(loadedExtId)})`,
            );
            const remaining = await evaluate<ExtensionSnapshot[]>(
              chromeWc,
              'window.tilde.listExtensions()',
            );
            const runtimeStillLoaded = Boolean(
              session.defaultSession.extensions?.getExtension?.(loadedExtId),
            );
            track3ExtensionUnload = Boolean(
              disabled &&
                disabled.enabled === false &&
                disabled.loaded === false &&
                reenabled &&
                reenabled.enabled === true &&
                reenabled.loaded === true &&
                removed === true &&
                !remaining.some((item) => item.id === loadedExtId) &&
                !runtimeStillLoaded,
            );
          }
        }

        // 3.5 Pane-aware DevTools: companion split toggle, linked close cleanup,
        //     and detached DevTools toggle.
        const dtBaseSnap = await getShellState();
        const dtTargetPane = dtBaseSnap.panes[0];
        if (dtTargetPane) {
          const basePaneCount = dtBaseSnap.panes.length;
          const dtTargetWc = await waitForPaneWebContents(mainWindow, dtTargetPane.id, 6000);
          if (dtTargetWc) {
            const winCountBeforeCompanion = BaseWindow.getAllWindows().length;
            // Open companion-split DevTools via shell IPC.
            await evaluate<void>(
              chromeWc,
              `window.tilde.toggleDevTools(${JSON.stringify(dtTargetPane.id)}, 'companion-split')`,
            );
            const companionOpened = await waitFor(
              () => {
                const cId = mainWindow?.paneViews.getDevToolsCompanionPaneId(dtTargetPane.id);
                if (!cId) return false;
                const cWc = mainWindow?.paneViews.getWebContents(cId);
                return Boolean(cWc && !cWc.isDestroyed() && cWc.getURL().startsWith('devtools://'));
              },
              6000,
              80,
            );
            const companionId = mainWindow.paneViews.getDevToolsCompanionPaneId(dtTargetPane.id);
            const companionWc = companionId
              ? mainWindow.paneViews.getWebContents(companionId)
              : null;
            const noExtraWindowOpened =
              BaseWindow.getAllWindows().length === winCountBeforeCompanion;
            const snapOpen = await getShellState();
            const targetSnapOpen = snapOpen.panes.find((p) => p.id === dtTargetPane.id);
            const companionSnap = companionId
              ? snapOpen.panes.find((p) => p.id === companionId)
              : undefined;

            // Toggle OFF using the companion pane ID (mirrors pressing ⌥⌘I inside DevTools).
            await evaluate<void>(
              chromeWc,
              `window.tilde.toggleDevTools(${JSON.stringify(companionId ?? dtTargetPane.id)}, 'companion-split')`,
            );
            const companionToggledOff = await waitFor(
              () =>
                (!companionWc || companionWc.isDestroyed()) &&
                mainWindow?.paneViews.getDevToolsCompanionPaneId(dtTargetPane.id) === null,
              5000,
              80,
            );
            const snapClosed = await getShellState();
            const targetSnapClosed = snapClosed.panes.find((p) => p.id === dtTargetPane.id);

            track3CompanionDevToolsToggle = Boolean(
              companionOpened &&
                noExtraWindowOpened &&
                companionId &&
                snapOpen.panes.length === basePaneCount + 1 &&
                targetSnapOpen?.devToolsOpen === true &&
                targetSnapOpen?.devToolsMode === 'companion-split' &&
                companionSnap?.isDevToolsPane === true &&
                companionSnap.title.startsWith('DevTools —') &&
                mainWindow.paneViews.getInspectedPaneIdForCompanion(companionId) === null &&
                companionToggledOff &&
                snapClosed.panes.length === basePaneCount &&
                targetSnapClosed?.devToolsOpen === false,
            );

            // Linked cleanup A: closing the companion pane closes DevTools cleanly.
            await evaluate<void>(
              chromeWc,
              `window.tilde.openDevTools(${JSON.stringify(dtTargetPane.id)}, 'companion-split')`,
            );
            await waitFor(
              () => {
                const cId = mainWindow?.paneViews.getDevToolsCompanionPaneId(dtTargetPane.id);
                if (!cId) return false;
                const cWc = mainWindow?.paneViews.getWebContents(cId);
                return Boolean(cWc && !cWc.isDestroyed() && cWc.getURL().startsWith('devtools://'));
              },
              5000,
              80,
            );
            const companionId2 = mainWindow.paneViews.getDevToolsCompanionPaneId(dtTargetPane.id);
            const companionWc2 = companionId2
              ? mainWindow.paneViews.getWebContents(companionId2)
              : null;
            if (companionId2) {
              await evaluate<void>(
                chromeWc,
                `window.tilde.closePane(${JSON.stringify(companionId2)})`,
              );
              companionCloseCleanedDevTools = await waitFor(
                () =>
                  (!companionWc2 || companionWc2.isDestroyed()) &&
                  mainWindow?.paneViews.getDevToolsState(dtTargetPane.id).open === false &&
                  (mainWindow?.getPresentedSnapshot().panes.length ?? 0) === basePaneCount,
                5000,
                80,
              );
            }

            // Linked cleanup B: closing an inspected pane cleans up its companion DevTools pane.
            const beforeTempIds = new Set((await getShellState()).panes.map((p) => p.id));
            await evaluate<void>(
              chromeWc,
              `window.tilde.splitPane(${JSON.stringify(dtTargetPane.id)}, 'right', ${JSON.stringify(betaUrl)})`,
            );
            await delay(100);
            const tempInspected = (await getShellState()).panes.find(
              (p) => !beforeTempIds.has(p.id),
            );
            if (tempInspected) {
              const tempWc = await waitForPaneWebContents(mainWindow, tempInspected.id, 6000);
              if (tempWc) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.openDevTools(${JSON.stringify(tempInspected.id)}, 'companion-split')`,
                );
                const tempCompanionOpened = await waitFor(
                  () => {
                    const cId = mainWindow?.paneViews.getDevToolsCompanionPaneId(tempInspected.id);
                    if (!cId) return false;
                    const cWc = mainWindow?.paneViews.getWebContents(cId);
                    return Boolean(cWc && !cWc.isDestroyed() && cWc.getURL().startsWith('devtools://'));
                  },
                  5000,
                  80,
                );
                const tempCompanionId = mainWindow.paneViews.getDevToolsCompanionPaneId(
                  tempInspected.id,
                );
                if (tempCompanionOpened && tempCompanionId) {
                  await evaluate<void>(
                    chromeWc,
                    `window.tilde.closePane(${JSON.stringify(tempInspected.id)})`,
                  );
                  inspectedCloseCleanedCompanion = await waitFor(
                    () => {
                      const currentPanes = mainWindow?.getPresentedSnapshot().panes ?? [];
                      return (
                        currentPanes.length === basePaneCount &&
                        !currentPanes.some((p) => p.id === tempInspected.id) &&
                        !currentPanes.some((p) => p.id === tempCompanionId)
                      );
                    },
                    5000,
                    80,
                  );
                }
              }
            }
            track3CompanionDevToolsCleanup =
              companionCloseCleanedDevTools && inspectedCloseCleanedCompanion;

            // Detached DevTools open & close cleanly.
            await evaluate<void>(
              chromeWc,
              `window.tilde.openDevTools(${JSON.stringify(dtTargetPane.id)}, 'detached')`,
            );
            const detachedOpened = await waitFor(
              () =>
                dtTargetWc.isDevToolsOpened() &&
                mainWindow?.paneViews.getDevToolsState(dtTargetPane.id).mode === 'detached',
              5000,
              80,
            );
            await evaluate<void>(
              chromeWc,
              `window.tilde.closeDevTools(${JSON.stringify(dtTargetPane.id)})`,
            );
            const detachedClosed = await waitFor(
              () =>
                !dtTargetWc.isDevToolsOpened() &&
                mainWindow?.paneViews.getDevToolsState(dtTargetPane.id).open === false,
              5000,
              80,
            );
            track3DetachedDevToolsToggle = detachedOpened && detachedClosed;
          }
        }

        // 3.6 Strict Chrome Web Store origin-lock on live non-CWS http://127.0.0.1 pane
        //     and main-process IPC_CHANNELS.webstore.* sender rejection.
        let cwsOriginLockDetails: Record<string, unknown> = {};
        {
          const originSnap = await getShellState();
          const originPane = originSnap.panes[0];
          if (originPane && baseUrl) {
            const originUrl = `${baseUrl}/alpha?cws-origin-lock=1`;
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(originPane.id)}, ${JSON.stringify(originUrl)})`,
            );
            const originWc = await waitForPaneWebContents(mainWindow, originPane.id, 6000);
            if (originWc) {
              await waitFor(
                () => !originWc.isDestroyed() && originWc.getURL() === originUrl,
                5000,
                50,
              );
              await delay(100);
              const pageGlobals = await evaluate<{
                webstorePrivateType: string;
                managementType: string;
                url: string;
              }>(
                originWc,
                `({
                  webstorePrivateType: typeof (window.chrome && window.chrome.webstorePrivate),
                  managementType: typeof (window.chrome && window.chrome.management),
                  url: window.location.href,
                })`,
              );
              const nonCwsGlobalsAbsent =
                pageGlobals.webstorePrivateType === 'undefined' &&
                pageGlobals.managementType === 'undefined';

              // Prove main-process assertChromeWebStoreIpcEvent & every registered
              // IPC_CHANNELS.webstore.* handler reject non-CWS live WebContents senders.
              let paneSenderRejected = false;
              try {
                assertChromeWebStoreIpcEvent({
                  sender: originWc,
                  senderFrame: originWc.mainFrame,
                });
              } catch (err) {
                paneSenderRejected = /disallowed-origin/i.test(String(err));
              }

              let chromeSenderRejected = false;
              try {
                assertChromeWebStoreIpcEvent({
                  sender: chromeWc,
                  senderFrame: chromeWc.mainFrame,
                });
              } catch (err) {
                chromeSenderRejected = /disallowed-origin/i.test(String(err));
              }

              const invokeHandlersMap = (
                ipcMain as unknown as {
                  _invokeHandlers?: Map<
                    string,
                    (event: unknown, ...args: unknown[]) => unknown
                  >;
                }
              )._invokeHandlers;
              const wsInvokeChannels = [
                IPC_CHANNELS.webstore.getExtensionStatus,
                IPC_CHANNELS.webstore.beginInstall,
                IPC_CHANNELS.webstore.completeInstall,
                IPC_CHANNELS.webstore.managementGetAll,
                IPC_CHANNELS.webstore.managementGet,
                IPC_CHANNELS.webstore.managementSetEnabled,
                IPC_CHANNELS.webstore.managementUninstall,
              ];
              const rejectedChannels: string[] = [];
              for (const channel of wsInvokeChannels) {
                const handler = invokeHandlersMap?.get(channel);
                if (!handler) continue;
                try {
                  await Promise.resolve(
                    handler(
                      { sender: originWc, senderFrame: originWc.mainFrame },
                      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                    ),
                  );
                } catch (err) {
                  if (/Rejected Chrome Web Store IPC/i.test(String(err))) {
                    rejectedChannels.push(channel);
                  }
                }
              }
              const allRegisteredHandlersRejected =
                !invokeHandlersMap || rejectedChannels.length === wsInvokeChannels.length;

              cwsOriginLockOk = Boolean(
                nonCwsGlobalsAbsent &&
                  paneSenderRejected &&
                  chromeSenderRejected &&
                  allRegisteredHandlersRejected,
              );
              cwsOriginLockDetails = {
                pageGlobals,
                nonCwsGlobalsAbsent,
                paneSenderRejected,
                chromeSenderRejected,
                rejectedChannelCount: rejectedChannels.length,
                expectedChannelCount: wsInvokeChannels.length,
              };
            }
          }
        }

        // 3.7 Live Chrome Web Store install flow via loopback mock Omaha CRX3 server:
        //     fetching -> confirm -> #top-popover z-order above tiled & floating panes ->
        //     TopExtensionInstallSheet DOM -> real sendInputEvent confirmation ->
        //     per-profile isolation -> clean detach -> cancel & temp file cleanup.
        {
          const cwsDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-cws-'));
          const fixture1 = generateSmokeCrx3Fixture({
            name: 'Tilde Smoke CWS Fixture',
            version: '2.4.1',
            description: 'Key-verified CRX3 fixture for live Electron CWS install E2E.',
            permissions: ['storage', 'tabs'],
            hostPermissions: ['https://example.com/*'],
          });
          const fixture2 = generateSmokeCrx3Fixture({
            name: 'Tilde Smoke CWS Cancel Fixture',
            version: '1.0.9',
            description: 'Cancel and temp cleanup CRX3 fixture.',
            permissions: ['storage'],
            hostPermissions: ['https://cancel.example.com/*'],
          });
          const crxFixtures = new Map<string, Buffer>([
            [fixture1.extensionId, fixture1.crxBuffer],
            [fixture2.extensionId, fixture2.crxBuffer],
          ]);

          let holdSecondChunk = false;
          let releaseChunkGate: (() => void) | null = null;
          let chunk1SentCount = 0;
          let abortedStreamCount = 0;
          let omahaRequestsSeen = 0;
          let omahaServer: http.Server | null = null;
          let cwsProfileStore: ProfileStore | null = null;
          let cwsSettingsStore: SettingsStore | null = null;
          let cwsRuntimeManager: ProfileRuntimeManager | null = null;
          let cwsWindow: MainWindow | null = null;
          const previousMainWindow = mainWindow;

          try {
            log('e2e: CWS install flow (loopback Omaha CRX3, #top-popover z-order, profile isolation, cancel cleanup)');
            omahaServer = http.createServer((req, res) => {
              omahaRequestsSeen += 1;
              const parsedReqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
              const xParam = parsedReqUrl.searchParams.get('x') ?? '';
              const idMatch = /(?:^|&)id=([a-p]{32})(?:&|$)/i.exec(xParam);
              const extId = idMatch?.[1]?.toLowerCase() ?? '';
              const crxBuf = crxFixtures.get(extId);
              if (!crxBuf) {
                res.writeHead(204);
                res.end();
                return;
              }
              const splitAt = Math.max(16, Math.floor(crxBuf.length / 2));
              const chunk1 = crxBuf.subarray(0, splitAt);
              const chunk2 = crxBuf.subarray(splitAt);

              res.writeHead(200, {
                'Content-Type': 'application/x-chrome-extension',
                'Content-Length': String(crxBuf.length),
                'Cache-Control': 'no-store',
              });
              res.write(chunk1);
              chunk1SentCount += 1;

              let finished = false;
              req.on('close', () => {
                if (!finished) {
                  abortedStreamCount += 1;
                }
              });

              const sendRest = (): void => {
                if (res.destroyed || res.writableEnded) return;
                finished = true;
                res.end(chunk2);
              };

              if (holdSecondChunk) {
                releaseChunkGate = sendRest;
              } else {
                setTimeout(sendRest, 40);
              }
            });

            const omahaPort = await new Promise<number>((resolve, reject) => {
              omahaServer!.once('error', reject);
              omahaServer!.listen(0, '127.0.0.1', () => {
                const addr = omahaServer!.address() as net.AddressInfo | null;
                if (!addr || typeof addr.port !== 'number') {
                  reject(new Error('Failed to bind mock Omaha server'));
                  return;
                }
                resolve(addr.port);
              });
            });

            const loopbackFetchImpl: WebStoreFetchLike = async (rawUrl, init) => {
              const parsed = new URL(rawUrl);
              const targetUrl = `http://127.0.0.1:${omahaPort}${parsed.pathname}${parsed.search}`;
              const resp = await globalThis.fetch(targetUrl, {
                method: init?.method,
                redirect: init?.redirect,
                signal: init?.signal,
                headers: init?.headers,
              });
              return resp as unknown as WebStoreResponseLike;
            };

            cwsSettingsStore = createSettingsStore({ dataDir: cwsDataDir, log });
            cwsProfileStore = createProfileStore({ dataDir: cwsDataDir, log });
            const personalProfile = cwsProfileStore.get(DEFAULT_PROFILE_ID)!;
            const workProfile = cwsProfileStore.create({
              name: 'Work',
              icon: 'briefcase',
            });
            cwsRuntimeManager = createProfileRuntimeManager({
              dataDir: cwsDataDir,
              settingsStore: cwsSettingsStore,
              shellSession: session.fromPartition(SHELL_SESSION_PARTITION),
              resolvePaneId: (webContents, profileId) => {
                if (!webContents) return null;
                const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
                if (!match || match.window.profileId !== profileId) return null;
                return match.paneId;
              },
              log,
            });

            const personalRuntime = await cwsRuntimeManager.ensureProfileInitialized(
              personalProfile.id,
            );
            const workRuntime = await cwsRuntimeManager.ensureProfileInitialized(workProfile.id);

            const cwsController = createTilingCoreWorkspaceController({
              initialUrl: 'about:blank',
            });
            for (const pane of cwsController.getSnapshot().panes) {
              cwsController.navigatePane(pane.id, 'about:blank');
            }

            const buildProfileSummaries = (): ProfileSummary[] =>
              cwsProfileStore!.list().map((p) => ({
                id: p.id,
                name: p.name,
                icon: normalizeProfileAvatarIcon(p.icon),
                isDefault: p.isDefault,
                openWindowCount: p.id === personalProfile.id ? 1 : 0,
                tabCount: 1,
                lastUsedAt: 0,
              }));

            cwsWindow = new MainWindow({
              controller: cwsController,
              preloadPath: options.preloadPath,
              overlayPreloadPath: options.overlayPreloadPath,
              commandPreloadPath: options.commandPreloadPath,
              panePreloadPath: options.panePreloadPath,
              userAgent: drm.userAgent,
              profileId: personalProfile.id,
              browsingSession: personalRuntime.session as ElectronSession,
              browsingStore: personalRuntime.browsingStore,
              extensionManager: personalRuntime.extensionManager,
              settingsStore: cwsSettingsStore,
              getProfilesSnapshot: buildProfileSummaries,
              webStoreDownloadOptions: { fetchImpl: loopbackFetchImpl },
              show: false,
              animateLayout: false,
              log,
            });
            setActiveMainWindow(cwsWindow);
            await withTimeout(cwsWindow.chromeReady, 8000, undefined);
            const cwsChromeWc = cwsWindow.chromeView.webContents;
            await waitForAsync(
              async () =>
                (await evaluate<string>(cwsChromeWc, 'typeof window.tilde')) === 'object' &&
                (await evaluate<number>(
                  cwsChromeWc,
                  "document.querySelectorAll('.pane-island').length",
                )) > 0,
              6000,
              50,
            );

            const getCwsState = async (): Promise<WorkspaceSnapshot> =>
              evaluate<WorkspaceSnapshot>(cwsChromeWc, 'window.tilde.getState()');

            // Mount BOTH a tiled live web pane AND a floating live web pane so we prove
            // #top-popover mounts strictly above every tiled and floating WebContentsView.
            const initCwsSnap = await getCwsState();
            const tiledPaneId = initCwsSnap.panes[0]?.id;
            if (tiledPaneId && baseUrl) {
              await evaluate<void>(
                cwsChromeWc,
                `window.tilde.navigatePane(${JSON.stringify(tiledPaneId)}, ${JSON.stringify(`${baseUrl}/alpha`)})`,
              );
              await evaluate<void>(
                cwsChromeWc,
                `window.tilde.splitPane(${JSON.stringify(tiledPaneId)}, 'right', ${JSON.stringify(`${baseUrl}/beta`)})`,
              );
              await delay(80);
              const afterSplitCws = await getCwsState();
              const secondPane = afterSplitCws.panes.find((p) => p.id !== tiledPaneId);
              if (secondPane) {
                await evaluate<void>(
                  cwsChromeWc,
                  `window.tilde.floatPane(${JSON.stringify(secondPane.id)})`,
                );
                await delay(80);
              }
            }

            const checkTopPopoverAboveAllPanes = async (): Promise<{
              mounted: boolean;
              topPopoverIdx: number;
              maxPaneIdx: number;
              tiledCount: number;
              floatingCount: number;
            }> => {
              const snap = await getCwsState();
              const children = cwsWindow!.window.contentView.children;
              const tpView = cwsWindow!.topPopoverOverlay.getView();
              const tpIdx = tpView ? children.indexOf(tpView) : -1;
              const indices: number[] = [];
              for (const p of snap.panes) {
                const v = cwsWindow!.paneViews.getHostView(p.id);
                if (v) indices.push(children.indexOf(v));
              }
              for (const fp of snap.floatingPanes) {
                const webV = cwsWindow!.paneViews.getHostView(fp.id);
                const chromeV = cwsWindow!.floatingChrome.getView(fp.id);
                if (webV) indices.push(children.indexOf(webV));
                if (chromeV) indices.push(children.indexOf(chromeV));
              }
              const maxPaneIdx = indices.length > 0 ? Math.max(...indices) : -1;
              return {
                mounted: cwsWindow!.topPopoverOverlay.isMounted(),
                topPopoverIdx: tpIdx,
                maxPaneIdx,
                tiledCount: snap.panes.length,
                floatingCount: snap.floatingPanes.length,
              };
            };

            // Step A: Trigger CWS install with chunk 2 gated to observe `fetching` -> `confirm`.
            holdSecondChunk = true;
            releaseChunkGate = null;
            const cwsDetailUrl = `https://chromewebstore.google.com/detail/tilde-smoke-cws-fixture/${fixture1.extensionId}`;
            await evaluate<void>(
              cwsChromeWc,
              `window.__cwsInstallPromise = window.tilde.installExtensionFromWebStore(${JSON.stringify(cwsDetailUrl)}, { source: 'pane-header' }); void 0;`,
            );

            const fetchingObserved = await waitForAsync(async () => {
              const snap = await getCwsState();
              return (
                snap.pendingExtensionInstall?.stage === 'fetching' &&
                cwsWindow!.topPopoverOverlay.isMounted()
              );
            }, 5000, 30);
            const zOrderDuringFetching = await checkTopPopoverAboveAllPanes();
            const tpWc = cwsWindow.topPopoverOverlay.getWebContents();
            const fetchingSheetRendered = tpWc
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      tpWc,
                      "Boolean(document.querySelector('.tilde-ext-install-sheet') && document.querySelector('.tilde-ext-install-progress'))",
                    ),
                  4000,
                  40,
                )
              : false;

            // Release chunk 2 -> transition cleanly to `confirm`.
            holdSecondChunk = false;
            if (releaseChunkGate) {
              const release = releaseChunkGate as () => void;
              releaseChunkGate = null;
              release();
            }

            const confirmObserved = await waitForAsync(async () => {
              const snap = await getCwsState();
              return snap.pendingExtensionInstall?.stage === 'confirm';
            }, 6000, 40);
            const zOrderDuringConfirm = await checkTopPopoverAboveAllPanes();

            let sheetDom = {
              title: '',
              version: '',
              subtitle: '',
              note: '',
              permissionsText: '',
              confirmBtnText: '',
              confirmBtnRect: null as { x: number; y: number } | null,
            };
            if (tpWc && !tpWc.isDestroyed()) {
              await waitForAsync(async () => {
                sheetDom = await evaluate<typeof sheetDom>(
                  tpWc,
                  `(() => {
                    const sheet = document.querySelector('.tilde-ext-install-sheet');
                    if (!sheet) {
                      return { title: '', version: '', subtitle: '', note: '', permissionsText: '', confirmBtnText: '', confirmBtnRect: null };
                    }
                    const title = (sheet.querySelector('.tilde-ext-install-title')?.textContent || '').trim();
                    const version = (sheet.querySelector('.tilde-ext-install-version')?.textContent || '').trim();
                    const subtitle = (sheet.querySelector('.tilde-ext-install-subtitle')?.textContent || '').trim();
                    const note = (sheet.querySelector('.tilde-ext-install-note')?.textContent || '').trim();
                    const permissionsText = (sheet.querySelector('.tilde-ext-install-card')?.textContent || '').trim();
                    const buttons = Array.from(sheet.querySelectorAll('.tilde-ext-install-actions button'));
                    const confirmBtn = buttons.find((b) => (b.textContent || '').trim() === 'Add Extension') || null;
                    const r = confirmBtn ? confirmBtn.getBoundingClientRect() : null;
                    return {
                      title,
                      version,
                      subtitle,
                      note,
                      permissionsText,
                      confirmBtnText: confirmBtn ? (confirmBtn.textContent || '').trim() : '',
                      confirmBtnRect: r && r.width > 0 && r.height > 0
                        ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
                        : null,
                    };
                  })()`,
                );
                return Boolean(
                  sheetDom.title === 'Tilde Smoke CWS Fixture' &&
                    sheetDom.confirmBtnRect !== null,
                );
              }, 4000, 40);
            }

            const sheetDomValid = Boolean(
              sheetDom.title === 'Tilde Smoke CWS Fixture' &&
                sheetDom.version === 'v2.4.1' &&
                sheetDom.subtitle.includes('Personal') &&
                sheetDom.note.includes('Personal') &&
                /example\.com/i.test(sheetDom.permissionsText) &&
                /storage|tabs|browsing|data/i.test(sheetDom.permissionsText) &&
                sheetDom.confirmBtnText === 'Add Extension' &&
                sheetDom.confirmBtnRect !== null,
            );

            // Confirm via real sendInputEvent mouse click on "Add Extension" inside #top-popover.
            if (tpWc && !tpWc.isDestroyed() && sheetDom.confirmBtnRect) {
              const { x, y } = sheetDom.confirmBtnRect;
              tpWc.sendInputEvent({ type: 'mouseMove', x, y });
              tpWc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
              tpWc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
            }

            const installResult = await evaluate<WebStoreInstallResult | null>(
              cwsChromeWc,
              'window.__cwsInstallPromise',
            );
            const detachedAfterInstall = await waitFor(
              () =>
                !cwsWindow!.topPopoverOverlay.isMounted() &&
                !cwsWindow!.window.contentView.children.includes(
                  cwsWindow!.topPopoverOverlay.getView()!,
                ),
              4000,
              40,
            );
            const snapAfterInstall = await getCwsState();
            const installedInPersonalMgr = Boolean(
              personalRuntime.extensionManager.getExtensionById(fixture1.extensionId)?.loaded,
            );
            const installedInPersonalSession = Boolean(
              personalRuntime.session.extensions?.getExtension?.(fixture1.extensionId),
            );
            const absentFromWorkMgr =
              !workRuntime.extensionManager.getExtensionById(fixture1.extensionId) &&
              !workRuntime.extensionManager
                .listExtensions()
                .some((item) => item.id === fixture1.extensionId);
            const absentFromWorkSession = !workRuntime.session.extensions?.getExtension?.(
              fixture1.extensionId,
            );

            cwsInstallTopLayerAndProfileIsolationOk = Boolean(
              fetchingObserved &&
                fetchingSheetRendered &&
                zOrderDuringFetching.mounted &&
                zOrderDuringFetching.floatingCount >= 1 &&
                zOrderDuringFetching.topPopoverIdx > zOrderDuringFetching.maxPaneIdx &&
                zOrderDuringFetching.maxPaneIdx > 0 &&
                confirmObserved &&
                zOrderDuringConfirm.mounted &&
                zOrderDuringConfirm.topPopoverIdx > zOrderDuringConfirm.maxPaneIdx &&
                sheetDomValid &&
                installResult?.ok === true &&
                installResult.extension?.id === fixture1.extensionId &&
                installResult.extension?.name === 'Tilde Smoke CWS Fixture' &&
                installResult.extension?.version === '2.4.1' &&
                installedInPersonalMgr &&
                installedInPersonalSession &&
                absentFromWorkMgr &&
                absentFromWorkSession &&
                detachedAfterInstall &&
                snapAfterInstall.pendingExtensionInstall === null,
            );

            // Step B1: Cancel at `confirm` stage -> verifies staged extracted temp dir is deleted.
            const stagePrefix2 = `tilde-crx-${fixture2.extensionId.slice(0, 8)}-`;
            const listStageDirs2 = (): string[] =>
              readdirSync(tmpdir()).filter((entry) => entry.startsWith(stagePrefix2));

            holdSecondChunk = false;
            await evaluate<void>(
              cwsChromeWc,
              `window.__cwsCancelConfirmPromise = window.tilde.installExtensionFromWebStore(${JSON.stringify(fixture2.extensionId)}, { source: 'extensions-manager' }); void 0;`,
            );
            const confirm2Observed = await waitForAsync(async () => {
              const snap = await getCwsState();
              return (
                snap.pendingExtensionInstall?.stage === 'confirm' &&
                snap.pendingExtensionInstall?.extensionId === fixture2.extensionId
              );
            }, 5000, 40);
            const stagedDirsBeforeCancel = listStageDirs2();
            const confirm2ReqId = (await getCwsState()).pendingExtensionInstall?.requestId ?? '';
            const cancelConfirmIpcOk = confirm2ReqId
              ? await evaluate<boolean>(
                  cwsChromeWc,
                  `window.tilde.cancelWebStoreInstall(${JSON.stringify(confirm2ReqId)})`,
                )
              : false;
            const cancelConfirmResult = await evaluate<WebStoreInstallResult | null>(
              cwsChromeWc,
              'window.__cwsCancelConfirmPromise',
            );
            const detachedAfterCancelConfirm = await waitFor(
              () => !cwsWindow!.topPopoverOverlay.isMounted(),
              3000,
              40,
            );
            if (tpWc && !tpWc.isDestroyed()) {
              await waitForAsync(
                async () =>
                  evaluate<boolean>(tpWc, "!document.querySelector('.tilde-ext-install-sheet')"),
                3000,
                30,
              );
            }
            const stagedDirsAfterCancelConfirm = listStageDirs2();
            const cancelConfirmOk = Boolean(
              confirm2Observed &&
                stagedDirsBeforeCancel.length > 0 &&
                cancelConfirmIpcOk === true &&
                cancelConfirmResult?.ok === false &&
                cancelConfirmResult?.cancelled === true &&
                detachedAfterCancelConfirm &&
                stagedDirsAfterCancelConfirm.length === 0 &&
                !personalRuntime.extensionManager.getExtensionById(fixture2.extensionId),
            );

            // Step B2: Cancel during `fetching` via real Cancel button click inside #top-popover
            //          -> aborts in-flight Omaha HTTP stream and leaves zero staged temp files.
            holdSecondChunk = true;
            releaseChunkGate = null;
            const chunk1BeforeFetchCancel = chunk1SentCount;
            const abortedBeforeFetchCancel = abortedStreamCount;
            await evaluate<void>(
              cwsChromeWc,
              `window.__cwsCancelFetchPromise = window.tilde.installExtensionFromWebStore(${JSON.stringify(fixture2.extensionId)}, { source: 'extensions-manager' }); void 0;`,
            );
            const fetching2Observed = await waitForAsync(async () => {
              const snap = await getCwsState();
              return (
                snap.pendingExtensionInstall?.stage === 'fetching' &&
                chunk1SentCount > chunk1BeforeFetchCancel &&
                cwsWindow!.topPopoverOverlay.isMounted()
              );
            }, 5000, 30);

            let cancelFetchBtnRect: { x: number; y: number } | null = null;
            if (tpWc && !tpWc.isDestroyed()) {
              await waitForAsync(async () => {
                cancelFetchBtnRect = await evaluate<typeof cancelFetchBtnRect>(
                  tpWc,
                  `(() => {
                    if (!document.querySelector('.tilde-ext-install-progress')) return null;
                    const buttons = Array.from(document.querySelectorAll('.tilde-ext-install-actions button'));
                    if (buttons.some((b) => (b.textContent || '').trim() === 'Add Extension')) return null;
                    const btn = buttons.find((b) => (b.textContent || '').trim() === 'Cancel') || null;
                    const r = btn ? btn.getBoundingClientRect() : null;
                    return r && r.width > 0 && r.height > 0
                      ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
                      : null;
                  })()`,
                );
                return cancelFetchBtnRect !== null;
              }, 3000, 40);
            }
            if (tpWc && !tpWc.isDestroyed() && cancelFetchBtnRect) {
              const { x, y } = cancelFetchBtnRect;
              tpWc.sendInputEvent({ type: 'mouseMove', x, y });
              tpWc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
              tpWc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
            }
            const cancelFetchResult = await withTimeout(
              evaluate<WebStoreInstallResult | null>(
                cwsChromeWc,
                'window.__cwsCancelFetchPromise',
                6000,
              ).catch(() => null),
              6500,
              null,
            );
            const detachedAfterCancelFetch = await waitFor(
              () => !cwsWindow!.topPopoverOverlay.isMounted(),
              3000,
              40,
            );
            const streamAbortedOk = await waitFor(
              () => abortedStreamCount > abortedBeforeFetchCancel,
              3000,
              30,
            );
            const stagedDirsAfterCancelFetch = listStageDirs2();
            const cancelFetchOk = Boolean(
              fetching2Observed &&
                cancelFetchBtnRect !== null &&
                cancelFetchResult?.ok === false &&
                cancelFetchResult?.cancelled === true &&
                detachedAfterCancelFetch &&
                streamAbortedOk &&
                stagedDirsAfterCancelFetch.length === 0,
            );

            cwsCancelCleansStagedTempOk = cancelConfirmOk && cancelFetchOk;

            // Cleanly remove installed fixture1 from personal profile before teardown.
            try {
              personalRuntime.extensionManager.removeExtension(fixture1.extensionId);
            } catch {
              // ignore
            }

            cwsReport = {
              originLock: cwsOriginLockDetails,
              omahaRequestsSeen,
              fixture1Id: fixture1.extensionId,
              fetchingObserved,
              fetchingSheetRendered,
              zOrderDuringFetching,
              confirmObserved,
              zOrderDuringConfirm,
              sheetDom,
              installResult,
              installedInPersonalMgr,
              installedInPersonalSession,
              absentFromWorkMgr,
              absentFromWorkSession,
              detachedAfterInstall,
              cancelConfirmOk,
              stagedDirsBeforeCancel,
              stagedDirsAfterCancelConfirm,
              cancelFetchOk,
              streamAbortedOk,
              stagedDirsAfterCancelFetch,
            };
          } catch (error) {
            notes.push(`CWS install E2E failed: ${String(error)}`);
          } finally {
            if (cwsWindow) {
              cwsE2eDiagnostics = {
                consoleErrors: [
                  ...cwsWindow.diagnostics.consoleErrors,
                  ...cwsWindow.topPopoverOverlay.diagnostics.consoleErrors,
                ],
                pageCrashes: [
                  ...cwsWindow.diagnostics.pageCrashes,
                  ...cwsWindow.topPopoverOverlay.diagnostics.pageCrashes,
                ],
                loadFailures: [
                  ...cwsWindow.diagnostics.loadFailures,
                  ...cwsWindow.topPopoverOverlay.diagnostics.loadFailures,
                ],
              };
              try {
                if (!cwsWindow.window.isDestroyed()) {
                  cwsWindow.window.destroy();
                }
              } catch {
                // ignore
              }
            }
            setActiveMainWindow(previousMainWindow);
            if (omahaServer) {
              try {
                omahaServer.closeAllConnections?.();
                omahaServer.close();
              } catch {
                // ignore
              }
            }
            try {
              cwsRuntimeManager?.dispose();
            } catch {
              // ignore
            }
            try {
              cwsProfileStore?.dispose();
            } catch {
              // ignore
            }
            try {
              cwsSettingsStore?.dispose();
            } catch {
              // ignore
            }
            try {
              rmSync(cwsDataDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }
        }

        // 3.7 Full Chrome Extension Runtime E2E (silent multi-profile):
        //     chrome.action dynamic badge/title/setPopup('')+onClicked,
        //     chrome.contextMenus -> buildPaneContextMenuTemplate -> onClicked,
        //     chrome.cookies CRUD + onChanged + strict Profile A vs Profile B isolation,
        //     chrome.webNavigation onCommitted/onCompleted/getAllFrames,
        //     chrome.notifications create/getAll/update/clear (silent mock Notification),
        //     expanded chrome.tabs (captureVisibleTab, getZoom/setZoom, goBack/goForward, duplicate),
        //     chrome.commands.onCommand + chrome.runtime.openOptionsPage().
        if (sampleExtExists && baseUrl) {
          const extRtDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-ext-runtime-'));
          let extRtProfileStore: ProfileStore | null = null;
          let extRtSettingsStore: SettingsStore | null = null;
          let extRtManager: ProfileRuntimeManager | null = null;
          let profileAWin: MainWindow | null = null;
          let profileBWin: MainWindow | null = null;
          const previousMainWindowForRt = mainWindow;

          const mockNotifRecords: Array<{
            title: string;
            body: string;
            shown: boolean;
            closed: boolean;
          }> = [];
          class SilentMockNotification extends EventEmitter implements ElectronNotificationLike {
            private readonly record: {
              title: string;
              body: string;
              shown: boolean;
              closed: boolean;
            };
            static isSupported(): boolean {
              return true;
            }
            constructor(opts: { title: string; body: string }) {
              super();
              this.record = { title: opts.title, body: opts.body, shown: false, closed: false };
              mockNotifRecords.push(this.record);
            }
            show(): void {
              this.record.shown = true;
              this.emit('show');
            }
            close(): void {
              this.record.closed = true;
              this.emit('close');
            }
          }

          try {
            log('e2e: Full Chrome Extension Runtime (action, contextMenus, cookies isolation, webNavigation, notifications, tabs, commands, openOptionsPage)');
            extRtSettingsStore = createSettingsStore({ dataDir: extRtDataDir, log });
            extRtProfileStore = createProfileStore({ dataDir: extRtDataDir, log });
            const profileA = extRtProfileStore.get(DEFAULT_PROFILE_ID)!;
            const profileB = extRtProfileStore.create({ name: 'Work Ext Isolation', icon: 'briefcase' });

            extRtManager = createProfileRuntimeManager({
              dataDir: extRtDataDir,
              settingsStore: extRtSettingsStore,
              shellSession: session.fromPartition(SHELL_SESSION_PARTITION),
              extensionNotificationCtor:
                SilentMockNotification as unknown as ElectronNotificationConstructor,
              resolvePaneId: (webContents, profileId) => {
                if (!webContents) return null;
                const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
                if (!match || match.window.profileId !== profileId) return null;
                return match.paneId;
              },
              resolveProfileTabIds: (profileId) => {
                const ids: number[] = [];
                for (const win of mainWindowRegistry.getWindowsByProfile(profileId)) {
                  for (const tab of win.getChromeTabs()) {
                    ids.push(tab.id);
                  }
                }
                return ids;
              },
              log,
            });

            const rtA = await extRtManager.ensureProfileInitialized(profileA.id);
            const rtB = await extRtManager.ensureProfileInitialized(profileB.id);

            const ctrlA = createTilingCoreWorkspaceController({
              initialUrl: `${baseUrl}/alpha`,
            });
            const ctrlB = createTilingCoreWorkspaceController({
              initialUrl: `${baseUrl}/alpha`,
            });

            profileAWin = new MainWindow({
              controller: ctrlA,
              preloadPath: options.preloadPath,
              overlayPreloadPath: options.overlayPreloadPath,
              commandPreloadPath: options.commandPreloadPath,
              panePreloadPath: options.panePreloadPath,
              userAgent: drm.userAgent,
              profileId: profileA.id,
              browsingSession: rtA.session as ElectronSession,
              browsingStore: rtA.browsingStore,
              extensionManager: rtA.extensionManager,
              extensionActionStore: rtA.extensionActionStore,
              extensionContextMenus: rtA.extensionContextMenus,
              extensionWebNavigation: rtA.extensionWebNavigation,
              settingsStore: extRtSettingsStore,
              show: false,
              animateLayout: false,
              log,
            });
            profileBWin = new MainWindow({
              controller: ctrlB,
              preloadPath: options.preloadPath,
              overlayPreloadPath: options.overlayPreloadPath,
              commandPreloadPath: options.commandPreloadPath,
              panePreloadPath: options.panePreloadPath,
              userAgent: drm.userAgent,
              profileId: profileB.id,
              browsingSession: rtB.session as ElectronSession,
              browsingStore: rtB.browsingStore,
              extensionManager: rtB.extensionManager,
              extensionActionStore: rtB.extensionActionStore,
              extensionContextMenus: rtB.extensionContextMenus,
              extensionWebNavigation: rtB.extensionWebNavigation,
              settingsStore: extRtSettingsStore,
              show: false,
              animateLayout: false,
              log,
            });

            await Promise.all([
              withTimeout(profileAWin.chromeReady, 8000, undefined),
              withTimeout(profileBWin.chromeReady, 8000, undefined),
            ]);
            const chromeWcA = profileAWin.chromeView.webContents;
            const chromeWcB = profileBWin.chromeView.webContents;
            await Promise.all([
              waitForAsync(
                async () => (await evaluate<string>(chromeWcA, 'typeof window.tilde')) === 'object',
                6000,
                50,
              ),
              waitForAsync(
                async () => (await evaluate<string>(chromeWcB, 'typeof window.tilde')) === 'object',
                6000,
                50,
              ),
            ]);

            const getStateA = (): Promise<WorkspaceSnapshot> =>
              evaluate<WorkspaceSnapshot>(chromeWcA, 'window.tilde.getState()');
            const getStateB = (): Promise<WorkspaceSnapshot> =>
              evaluate<WorkspaceSnapshot>(chromeWcB, 'window.tilde.getState()');

            // Load sample-mv3-ext into BOTH Profile A and Profile B
            setActiveMainWindow(profileAWin);
            const loadA = await rtA.extensionManager.loadExtension(sampleExtDir);
            const loadB = await rtB.extensionManager.loadExtension(sampleExtDir);
            const extIdA = loadA?.id ?? null;
            const extIdB = loadB?.id ?? null;

            const initSnapA = await getStateA();
            const paneAId = initSnapA.activePaneId;
            const paneAWc = await waitForPaneWebContents(profileAWin, paneAId, 6000);
            await waitForAsync(
              async () =>
                Boolean(
                  paneAWc &&
                    !paneAWc.isDestroyed() &&
                    paneAWc.getURL().startsWith(`${baseUrl}/alpha`) &&
                    (await evaluate<boolean>(paneAWc, "document.readyState === 'complete'")),
                ),
              6000,
              50,
            );

            // Open popup in Profile A to establish a live MV3 service worker messaging channel
            const openPopupAndWait = async (
              win: MainWindow,
              extId: string,
            ): Promise<WebContents | null> => {
              setActiveMainWindow(win);
              await win.openExtensionPopup(extId, { x: 1100, y: 10, width: 28, height: 28 });
              const ready = await waitForAsync(async () => {
                const wc = win.extensionPopup.getWebContents();
                if (!wc || wc.isDestroyed()) return false;
                try {
                  return await evaluate<boolean>(
                    wc,
                    "document.documentElement.dataset.tildeExtBridgeReady === '1' && typeof window.__tildeExtSendMessage === 'function'",
                  );
                } catch {
                  return false;
                }
              }, 8000, 80);
              return ready ? win.extensionPopup.getWebContents() : null;
            };

            const sendSwMsg = async <T = Record<string, unknown>>(
              extPageWc: WebContents,
              payload: Record<string, unknown>,
            ): Promise<T> =>
              evaluate<T>(
                extPageWc,
                `window.__tildeExtSendMessage(${JSON.stringify(payload)})`,
              );

            const popupWcA = extIdA ? await openPopupAndWait(profileAWin, extIdA) : null;
            const popupWcB = extIdB ? await openPopupAndWait(profileBWin, extIdB) : null;
            setActiveMainWindow(profileAWin);

            let actionDetails: Record<string, unknown> = {};
            let ctxMenuDetails: Record<string, unknown> = {};
            let cookieDetails: Record<string, unknown> = {};
            let webNavDetails: Record<string, unknown> = {};
            let notifDetails: Record<string, unknown> = {};
            let tabsDetails: Record<string, unknown> = {};
            let cmdOptDetails: Record<string, unknown> = {};
            let nativeMsgDetails: Record<string, unknown> = {};

            if (extIdA && extIdB && popupWcA && popupWcB && paneAWc) {
              await sendSwMsg(popupWcA, { type: 'reset-events' });
              await sendSwMsg(popupWcB, { type: 'reset-events' });

              // (1) chrome.runtime.openOptionsPage() -> opens options.html in a live pane
              //     (also gives us a persistent extension page in Profile A after clearing popup)
              const openOptRes = await sendSwMsg<{ ok: boolean; error?: string }>(popupWcA, {
                type: 'test-open-options',
              });
              const optionsUrlA = `chrome-extension://${extIdA}/options.html`;
              const optionsPaneOpened = await waitForAsync(async () => {
                const snap = await getStateA();
                return snap.panes.some((p) => p.url === optionsUrlA);
              }, 6000, 50);
              const snapWithOptions = await getStateA();
              const optionsPane = snapWithOptions.panes.find((p) => p.url === optionsUrlA) ?? null;
              const optionsWcA = optionsPane
                ? await waitForPaneWebContents(profileAWin, optionsPane.id, 6000)
                : null;
              const optionsPageReady = optionsWcA
                ? await waitForAsync(async () => {
                    try {
                      return await evaluate<boolean>(
                        optionsWcA,
                        "document.documentElement.dataset.tildeExtOptionsReady === '1' && typeof window.__tildeExtSendMessage === 'function'",
                      );
                    } catch {
                      return false;
                    }
                  }, 6000, 60)
                : false;

              // Re-focus our HTTP web pane A for active-tab APIs
              await evaluate<void>(
                chromeWcA,
                `window.tilde.focusPane(${JSON.stringify(paneAId)})`,
              );
              await delay(60);

              const swChannelA = optionsPageReady && optionsWcA ? optionsWcA : popupWcA;

              // (2) chrome.action dynamic badgeText, badgeBackgroundColor, title -> WorkspaceSnapshot.extensions
              //     + setPopup({ popup: '' }) -> toolbar click dispatches chrome.action.onClicked!
              const actionSetRes = await sendSwMsg<{
                ok: boolean;
                badgeText?: string;
                badgeColor?: number[];
                actionTitle?: string;
                error?: string;
              }>(swChannelA, {
                type: 'test-action-state',
                text: '42',
                color: '#FF3B30',
                title: 'Dynamic Title 42',
              });
              const snapActionSynced = await waitForAsync(async () => {
                const s = await getStateA();
                const item = s.extensions?.find((e) => e.id === extIdA);
                return Boolean(
                  item?.badge?.text === '42' &&
                    item?.actionTitle === 'Dynamic Title 42' &&
                    Boolean(item?.badge?.backgroundColor),
                );
              }, 4000, 50);
              const snapAAfterBadge = await getStateA();
              const extSnapA = snapAAfterBadge.extensions?.find((e) => e.id === extIdA);
              const snapBAfterBadge = await getStateB();
              const extSnapB = snapBAfterBadge.extensions?.find((e) => e.id === extIdB);
              const badgeIsolatedFromB =
                extSnapB?.badge?.text !== '42' && extSnapB?.actionTitle !== 'Dynamic Title 42';

              // Clear popup -> close open popup -> click toolbar icon -> must fire chrome.action.onClicked
              const clearPopupRes = await sendSwMsg<{ ok: boolean; popup?: string }>(swChannelA, {
                type: 'test-action-set-popup',
                popup: '',
              });
              profileAWin.closeExtensionPopup(false);
              await waitFor(() => !profileAWin!.extensionPopup.isOpen(), 2000, 40);
              const snapAfterClearPopup = await getStateA();
              const extSnapNoPopup = snapAfterClearPopup.extensions?.find((e) => e.id === extIdA);

              setActiveMainWindow(profileAWin);
              const toolbarClickRes = await profileAWin.openExtensionPopup(extIdA, {
                x: 1100,
                y: 10,
                width: 28,
                height: 28,
              });
              await delay(100);
              const popupStayedClosedOnClick = !profileAWin.extensionPopup.isOpen();
              const actionClickedObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: { actionClicked?: Array<{ tabId: number | null; url: string | null }> };
                }>(swChannelA, { type: 'get-events' });
                return Boolean(ev?.events?.actionClicked && ev.events.actionClicked.length >= 1);
              }, 4000, 60);
              const actionEvents = await sendSwMsg<{
                ok: boolean;
                events?: { actionClicked?: Array<{ tabId: number | null; url: string | null }> };
              }>(swChannelA, { type: 'get-events' });
              const firstActionClick = actionEvents?.events?.actionClicked?.[0] ?? null;

              // Restore default popup path
              await sendSwMsg(swChannelA, { type: 'test-action-set-popup', popup: 'popup.html' });

              extRuntimeDynamicActionAndOnClickedOk = Boolean(
                actionSetRes?.ok === true &&
                  actionSetRes.badgeText === '42' &&
                  actionSetRes.actionTitle === 'Dynamic Title 42' &&
                  snapActionSynced &&
                  extSnapA?.badge?.text === '42' &&
                  Boolean(extSnapA?.badge?.backgroundColor) &&
                  extSnapA?.actionTitle === 'Dynamic Title 42' &&
                  badgeIsolatedFromB &&
                  clearPopupRes?.ok === true &&
                  clearPopupRes.popup === '' &&
                  extSnapNoPopup?.hasPopup === false &&
                  toolbarClickRes === true &&
                  popupStayedClosedOnClick &&
                  actionClickedObserved &&
                  firstActionClick?.tabId === paneAWc.id &&
                  Boolean(firstActionClick?.url?.startsWith(`${baseUrl}/alpha`)),
              );
              actionDetails = {
                actionSetRes,
                extSnapA: extSnapA ? { badge: extSnapA.badge, actionTitle: extSnapA.actionTitle } : null,
                badgeIsolatedFromB,
                clearPopupRes,
                extSnapNoPopupHasPopup: extSnapNoPopup?.hasPopup,
                toolbarClickRes,
                popupStayedClosedOnClick,
                firstActionClick,
              };

              // (3) chrome.contextMenus.create -> buildPaneContextMenuTemplate -> click -> onClicked
              const ctxCreateRes = await sendSwMsg<{ ok: boolean; id?: string; error?: string }>(
                swChannelA,
                {
                  type: 'test-context-menu-create',
                  id: 'tilde-e2e-ctx-item',
                  title: 'Sample E2E Inspect',
                  contexts: ['page', 'selection'],
                },
              );
              const pageUrlA = paneAWc.getURL();
              const matchedCtxItemsA = rtA.extensionContextMenus.getMenuItemsForContext({
                pageUrl: pageUrlA,
                selectionText: 'selected-sample-text',
                isEditable: false,
                isFrame: false,
              });
              const matchedCtxItemsB = rtB.extensionContextMenus.getMenuItemsForContext({
                pageUrl: pageUrlA,
                selectionText: 'selected-sample-text',
                isEditable: false,
                isFrame: false,
              });
              const builtTemplate = buildPaneContextMenuTemplate(
                {
                  linkURL: '',
                  mediaType: 'none',
                  srcURL: '',
                  isEditable: false,
                  selectionText: 'selected-sample-text',
                  x: 40,
                  y: 40,
                },
                {
                  canGoBack: false,
                  canGoForward: false,
                  openLinkInSplitRight: () => undefined,
                  openLinkInSplitBelow: () => undefined,
                  openLinkInNewTab: () => undefined,
                  copyText: () => undefined,
                  saveImage: () => undefined,
                  copyImageAt: () => undefined,
                  goBack: () => undefined,
                  goForward: () => undefined,
                  reload: () => undefined,
                  inspectElement: () => undefined,
                  extensionMenuItems: matchedCtxItemsA,
                  onExtensionMenuItemClick: (targetExtId, info) => {
                    const tabInfo = chromeExtensionBridgeRegistry.findTabById(rtA.session, paneAWc.id);
                    chromeExtensionBridgeRegistry.dispatchContextMenuClicked(
                      rtA.session,
                      targetExtId,
                      info,
                      tabInfo,
                    );
                  },
                },
              );
              const findTemplateItem = (
                items: Electron.MenuItemConstructorOptions[],
                label: string,
              ): Electron.MenuItemConstructorOptions | null => {
                for (const it of items) {
                  if (it.label === label) return it;
                  if (Array.isArray(it.submenu)) {
                    const nested = findTemplateItem(
                      it.submenu as Electron.MenuItemConstructorOptions[],
                      label,
                    );
                    if (nested) return nested;
                  }
                }
                return null;
              };
              const ctxTemplateItem = findTemplateItem(builtTemplate, 'Sample E2E Inspect');
              if (ctxTemplateItem && typeof ctxTemplateItem.click === 'function') {
                (ctxTemplateItem.click as () => void)();
              }
              const ctxClickedObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: {
                    contextMenuClicked?: Array<{
                      menuItemId: string | null;
                      selectionText: string | null;
                      pageUrl: string | null;
                      tabId: number | null;
                    }>;
                  };
                }>(swChannelA, { type: 'get-events' });
                return Boolean(
                  ev?.events?.contextMenuClicked?.some(
                    (c) => c.menuItemId === 'tilde-e2e-ctx-item',
                  ),
                );
              }, 4000, 60);
              const ctxEventsAfter = await sendSwMsg<{
                ok: boolean;
                events?: {
                  contextMenuClicked?: Array<{
                    menuItemId: string | null;
                    selectionText: string | null;
                    pageUrl: string | null;
                    tabId: number | null;
                  }>;
                };
              }>(swChannelA, { type: 'get-events' });
              const matchedCtxClick =
                ctxEventsAfter?.events?.contextMenuClicked?.find(
                  (c) => c.menuItemId === 'tilde-e2e-ctx-item',
                ) ?? null;
              extRuntimeContextMenusOk = Boolean(
                ctxCreateRes?.ok === true &&
                  matchedCtxItemsA.some((i) => i.menuItemId === 'tilde-e2e-ctx-item') &&
                  !matchedCtxItemsB.some((i) => i.menuItemId === 'tilde-e2e-ctx-item') &&
                  ctxTemplateItem !== null &&
                  ctxClickedObserved &&
                  matchedCtxClick?.selectionText === 'selected-sample-text' &&
                  matchedCtxClick?.pageUrl === pageUrlA &&
                  matchedCtxClick?.tabId === paneAWc.id,
              );
              ctxMenuDetails = {
                ctxCreateRes,
                matchedCtxCountA: matchedCtxItemsA.length,
                matchedCtxCountB: matchedCtxItemsB.length,
                templateFound: ctxTemplateItem !== null,
                matchedCtxClick,
              };

              // (4) chrome.cookies set/get/getAll/remove + onChanged in Profile A,
              //     strictly invisible from Profile B!
              const cookieUrl = `${baseUrl}/alpha`;
              const cookieSetRes = await sendSwMsg<{
                ok: boolean;
                cookie?: { name?: string; value?: string } | null;
                error?: string;
              }>(swChannelA, {
                type: 'test-cookies-set',
                url: cookieUrl,
                name: 'tilde_ext_iso',
                value: 'profile-a-secret-99',
              });
              const cookieGetA = await sendSwMsg<{
                ok: boolean;
                cookie?: { name?: string; value?: string } | null;
                all?: Array<{ name?: string; value?: string }>;
              }>(swChannelA, {
                type: 'test-cookies-get',
                url: cookieUrl,
                name: 'tilde_ext_iso',
              });
              const cookieGetB = await sendSwMsg<{
                ok: boolean;
                cookie?: { name?: string; value?: string } | null;
                all?: Array<{ name?: string; value?: string }>;
              }>(popupWcB, {
                type: 'test-cookies-get',
                url: cookieUrl,
                name: 'tilde_ext_iso',
              });
              const cookieChangedSetObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: {
                    cookieChanged?: Array<{
                      removed: boolean;
                      name: string | null;
                      value: string | null;
                    }>;
                  };
                }>(swChannelA, { type: 'get-events' });
                return Boolean(
                  ev?.events?.cookieChanged?.some(
                    (c) =>
                      c.removed === false &&
                      c.name === 'tilde_ext_iso' &&
                      c.value === 'profile-a-secret-99',
                  ),
                );
              }, 4000, 60);
              const cookieRemoveA = await sendSwMsg<{
                ok: boolean;
                removed?: { name?: string } | null;
                after?: { name?: string } | null;
              }>(swChannelA, {
                type: 'test-cookies-remove',
                url: cookieUrl,
                name: 'tilde_ext_iso',
              });
              const cookieChangedRemoveObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: {
                    cookieChanged?: Array<{
                      removed: boolean;
                      name: string | null;
                    }>;
                  };
                }>(swChannelA, { type: 'get-events' });
                return Boolean(
                  ev?.events?.cookieChanged?.some(
                    (c) => c.removed === true && c.name === 'tilde_ext_iso',
                  ),
                );
              }, 4000, 60);
              const eventsB = await sendSwMsg<{
                ok: boolean;
                events?: { cookieChanged?: Array<{ name: string | null }> };
              }>(popupWcB, { type: 'get-events' });
              const cookieBNeverSawA = !eventsB?.events?.cookieChanged?.some(
                (c) => c.name === 'tilde_ext_iso',
              );
              extRuntimeCookiesIsolationOk = Boolean(
                cookieSetRes?.ok === true &&
                  cookieSetRes.cookie?.value === 'profile-a-secret-99' &&
                  cookieGetA?.ok === true &&
                  cookieGetA.cookie?.value === 'profile-a-secret-99' &&
                  cookieGetA.all?.some(
                    (c) => c.name === 'tilde_ext_iso' && c.value === 'profile-a-secret-99',
                  ) &&
                  cookieGetB?.ok === true &&
                  cookieGetB.cookie == null &&
                  !cookieGetB.all?.some((c) => c.name === 'tilde_ext_iso') &&
                  cookieChangedSetObserved &&
                  cookieRemoveA?.ok === true &&
                  cookieRemoveA.after == null &&
                  cookieChangedRemoveObserved &&
                  cookieBNeverSawA,
              );
              cookieDetails = {
                cookieSetRes,
                cookieGetA: { single: cookieGetA?.cookie, count: cookieGetA?.all?.length },
                cookieGetB: { single: cookieGetB?.cookie, count: cookieGetB?.all?.length },
                cookieChangedSetObserved,
                cookieChangedRemoveObserved,
                cookieBNeverSawA,
              };

              // (5) chrome.webNavigation onCommitted + onCompleted + getAllFrames
              const webNavTargetUrl = `${baseUrl}/beta?webnav=e2e`;
              await evaluate<void>(
                chromeWcA,
                `window.tilde.navigatePane(${JSON.stringify(paneAId)}, ${JSON.stringify(webNavTargetUrl)})`,
              );
              const webNavEventsObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: {
                    webNavCommitted?: Array<{ tabId: number | null; frameId: number | null; url: string | null }>;
                    webNavCompleted?: Array<{ tabId: number | null; frameId: number | null; url: string | null }>;
                  };
                }>(swChannelA, { type: 'get-events' });
                const hasCommitted = Boolean(
                  ev?.events?.webNavCommitted?.some(
                    (e) => e.tabId === paneAWc.id && e.frameId === 0 && e.url === webNavTargetUrl,
                  ),
                );
                const hasCompleted = Boolean(
                  ev?.events?.webNavCompleted?.some(
                    (e) => e.tabId === paneAWc.id && e.frameId === 0 && e.url === webNavTargetUrl,
                  ),
                );
                return hasCommitted && hasCompleted;
              }, 6000, 60);
              const framesRes = await sendSwMsg<{
                ok: boolean;
                frames?: Array<{ frameId: number; url: string }>;
                error?: string;
              }>(swChannelA, {
                type: 'test-webnav-get-all-frames',
                tabId: paneAWc.id,
              });
              extRuntimeWebNavigationOk = Boolean(
                webNavEventsObserved &&
                  framesRes?.ok === true &&
                  Array.isArray(framesRes.frames) &&
                  framesRes.frames.some((f) => f.frameId === 0 && f.url === webNavTargetUrl),
              );
              webNavDetails = { webNavTargetUrl, webNavEventsObserved, framesRes };

              // (6) chrome.notifications create / getAll / update / clear (silent mock ctor)
              const notifRes = await sendSwMsg<{
                ok: boolean;
                createdId?: string;
                allBefore?: Record<string, true>;
                updated?: boolean;
                cleared?: boolean;
                allAfter?: Record<string, true>;
                error?: string;
              }>(swChannelA, {
                type: 'test-notifications',
                id: 'tilde-e2e-notif-1',
                title: 'Tilde E2E Notice',
                message: 'Silent notification check',
              });
              extRuntimeNotificationsOk = Boolean(
                notifRes?.ok === true &&
                  notifRes.createdId === 'tilde-e2e-notif-1' &&
                  notifRes.allBefore?.['tilde-e2e-notif-1'] === true &&
                  notifRes.updated === true &&
                  notifRes.cleared === true &&
                  !notifRes.allAfter?.['tilde-e2e-notif-1'] &&
                  mockNotifRecords.some((r) => r.shown && r.closed),
              );
              notifDetails = { notifRes, mockNotifCount: mockNotifRecords.length };

              // (7) Expanded chrome.tabs: captureVisibleTab, getZoom/setZoom, goBack/goForward, duplicate
              await evaluate<void>(
                chromeWcA,
                `window.tilde.focusPane(${JSON.stringify(paneAId)})`,
              );
              try {
                paneAWc.setBackgroundThrottling(false);
                await evaluate<boolean>(
                  paneAWc,
                  'new Promise((r) => { const t = setTimeout(() => r(true), 120); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(true); })); })',
                  1500,
                );
                paneAWc.invalidate();
              } catch {
                // ignore
              }
              await delay(140);
              const captureRes = await sendSwMsg<{
                ok: boolean;
                dataUrl?: string;
                error?: string;
              }>(swChannelA, { type: 'test-tabs-capture' });
              const capturePngOk = Boolean(
                captureRes?.ok === true &&
                  typeof captureRes.dataUrl === 'string' &&
                  captureRes.dataUrl.startsWith('data:image/png;base64,') &&
                  Buffer.from(
                    captureRes.dataUrl.slice('data:image/png;base64,'.length),
                    'base64',
                  )
                    .subarray(0, 8)
                    .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
              );

              const zoomRes = await sendSwMsg<{
                ok: boolean;
                initialZoom?: number;
                updatedZoom?: number;
                restoredZoom?: number;
                error?: string;
              }>(swChannelA, {
                type: 'test-tabs-zoom',
                tabId: paneAWc.id,
                zoomFactor: 1.25,
              });
              const zoomOk = Boolean(
                zoomRes?.ok === true &&
                  typeof zoomRes.updatedZoom === 'number' &&
                  Math.abs(zoomRes.updatedZoom - 1.25) < 0.05 &&
                  typeof zoomRes.restoredZoom === 'number' &&
                  Math.abs(zoomRes.restoredZoom - 1.0) < 0.05,
              );

              const goBackRes = await sendSwMsg<{ ok: boolean; error?: string }>(swChannelA, {
                type: 'test-tabs-go-back',
                tabId: paneAWc.id,
              });
              const wentBackOk = await waitFor(
                () => !paneAWc.isDestroyed() && paneAWc.getURL().startsWith(`${baseUrl}/alpha`),
                4000,
                50,
              );
              const goForwardRes = await sendSwMsg<{ ok: boolean; error?: string }>(swChannelA, {
                type: 'test-tabs-go-forward',
                tabId: paneAWc.id,
              });
              const wentForwardOk = await waitFor(
                () => !paneAWc.isDestroyed() && paneAWc.getURL() === webNavTargetUrl,
                4000,
                50,
              );

              const paneCountBeforeDup = (await getStateA()).panes.length;
              const dupRes = await sendSwMsg<{
                ok: boolean;
                tab?: { id?: number; url?: string } | null;
                error?: string;
              }>(swChannelA, {
                type: 'test-tabs-duplicate',
                tabId: paneAWc.id,
              });
              const paneCountAfterDup = (await getStateA()).panes.length;
              const dupOk = Boolean(
                dupRes?.ok === true &&
                  typeof dupRes.tab?.id === 'number' &&
                  dupRes.tab.id !== paneAWc.id &&
                  paneCountAfterDup === paneCountBeforeDup + 1,
              );
              // Let the duplicated pane finish loading before teardown so no aborted load warning is logged.
              if (dupOk) {
                await delay(150);
              }

              extRuntimeTabsExpandedOk = Boolean(
                capturePngOk && zoomOk && goBackRes?.ok && wentBackOk && goForwardRes?.ok && wentForwardOk && dupOk,
              );
              tabsDetails = {
                capturePngOk,
                capturePrefix: captureRes?.dataUrl?.slice(0, 32) ?? null,
                captureError: captureRes?.error ?? null,
                zoomRes,
                wentBackOk,
                wentForwardOk,
                dupRes,
                paneCountBeforeDup,
                paneCountAfterDup,
              };

              // (8) chrome.commands.onCommand (Alt+Shift+T -> 'toggle-theme') + openOptionsPage
              await evaluate<void>(
                chromeWcA,
                `window.tilde.focusPane(${JSON.stringify(paneAId)})`,
              );
              await delay(60);
              paneAWc.sendInputEvent({
                type: 'keyDown',
                keyCode: 'T',
                modifiers: ['alt', 'shift'],
              });
              paneAWc.sendInputEvent({
                type: 'keyUp',
                keyCode: 'T',
                modifiers: ['alt', 'shift'],
              });
              const commandEventObserved = await waitForAsync(async () => {
                const ev = await sendSwMsg<{
                  ok: boolean;
                  events?: { commands?: Array<{ command: string; tabId: number | null }> };
                }>(swChannelA, { type: 'get-events' });
                return Boolean(
                  ev?.events?.commands?.some((c) => c.command === 'toggle-theme'),
                );
              }, 4000, 60);

              extRuntimeCommandsAndOptionsPageOk = Boolean(
                openOptRes?.ok === true &&
                  optionsPaneOpened &&
                  optionsPageReady &&
                  commandEventObserved,
              );
              cmdOptDetails = {
                openOptRes,
                optionsPaneOpened,
                optionsPageReady,
                commandEventObserved,
              };

              // (9) Live Chrome Native Messaging E2E:
              //     Isolated temp TILDE_NATIVE_MESSAGING_DIRS manifest + real executable Node stdio
              //     echo host script -> MV3 service worker sendNativeMessage round-trip,
              //     connectNative multi-message bidirectional exchange + clean disconnect,
              //     unauthorized extension rejection, and zero orphan child PIDs.
              const nativeHostDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-native-msg-'));
              const prevNativeMsgDirs = process.env.TILDE_NATIVE_MESSAGING_DIRS;
              try {
                const resolveSmokeNodeBinary = (): { bin: string; runAsNode: boolean } => {
                  const pathEntries = (process.env.PATH ?? '')
                    .split(path.delimiter)
                    .filter((entry) => entry.length > 0);
                  const candidates = [
                    ...pathEntries.map((dir) => path.join(dir, 'node')),
                    '/opt/homebrew/bin/node',
                    '/usr/local/bin/node',
                    '/usr/bin/node',
                  ];
                  for (const candidate of candidates) {
                    try {
                      if (existsSync(candidate)) {
                        return { bin: candidate, runAsNode: false };
                      }
                    } catch {
                      // ignore
                    }
                  }
                  return { bin: process.execPath, runAsNode: true };
                };
                const isPidAlive = (pid: number): boolean => {
                  if (!Number.isInteger(pid) || pid <= 0) return false;
                  try {
                    process.kill(pid, 0);
                    return true;
                  } catch (err) {
                    const code = (err as NodeJS.ErrnoException | undefined)?.code;
                    return code !== 'ESRCH';
                  }
                };

                const echoScriptPath = path.join(nativeHostDir, 'tilde-smoke-echo-host.cjs');
                const echoLauncherPath = path.join(nativeHostDir, 'tilde-smoke-echo-host.sh');
                const echoHostJs = `'use strict';
const os = require('node:os');
const isBE = os.endianness() === 'BE';
let buf = Buffer.alloc(0);
let seq = 0;
function writeMsg(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  if (isBE) header.writeUInt32BE(payload.length, 0);
  else header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = isBE ? buf.readUInt32BE(0) : buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const body = buf.subarray(4, 4 + len).toString('utf8');
    buf = buf.subarray(4 + len);
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = { parseError: true }; }
    seq += 1;
    writeMsg({ ok: true, seq, pid: process.pid, echo: parsed, argv: process.argv.slice(2) });
  }
});
process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;
                writeFileSync(echoScriptPath, echoHostJs, { encoding: 'utf8', mode: 0o644 });
                const escapeSh = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
                const nodeTarget = resolveSmokeNodeBinary();
                const launcherBody = nodeTarget.runAsNode
                  ? `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${escapeSh(nodeTarget.bin)} ${escapeSh(echoScriptPath)} "$@"\n`
                  : `#!/bin/sh\nexec ${escapeSh(nodeTarget.bin)} ${escapeSh(echoScriptPath)} "$@"\n`;
                writeFileSync(echoLauncherPath, launcherBody, { encoding: 'utf8', mode: 0o755 });
                chmodSync(echoLauncherPath, 0o755);

                const echoHostName = 'com.tilde.smoke.echo_host';
                const forbiddenHostName = 'com.tilde.smoke.forbidden_host';
                writeFileSync(
                  path.join(nativeHostDir, `${echoHostName}.json`),
                  JSON.stringify(
                    {
                      name: echoHostName,
                      description: 'Tilde silent E2E native messaging echo host',
                      path: echoLauncherPath,
                      type: 'stdio',
                      allowed_origins: [`chrome-extension://${extIdA}/`],
                    },
                    null,
                    2,
                  ),
                  'utf8',
                );
                writeFileSync(
                  path.join(nativeHostDir, `${forbiddenHostName}.json`),
                  JSON.stringify(
                    {
                      name: forbiddenHostName,
                      description: 'Tilde silent E2E unauthorized native messaging host',
                      path: echoLauncherPath,
                      type: 'stdio',
                      allowed_origins: ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'],
                    },
                    null,
                    2,
                  ),
                  'utf8',
                );

                process.env.TILDE_NATIVE_MESSAGING_DIRS = nativeHostDir;

                // 9a. One-shot sendNativeMessage round-trip + child exit verification
                const sendRes = await sendSwMsg<{
                  ok: boolean;
                  response?: { ok?: boolean; seq?: number; pid?: number; echo?: { ping?: string; n?: number } } | null;
                  error?: string | null;
                  lastError?: string | null;
                }>(swChannelA, {
                  type: 'test-native-send-message',
                  hostName: echoHostName,
                  payload: { ping: 'tilde-native-e2e', n: 42 },
                });
                const sendPid = typeof sendRes?.response?.pid === 'number' ? sendRes.response.pid : 0;
                await withTimeout(rtA.nativeMessagingManager.waitForPendingExits(), 3000, undefined);
                const sendPidExited = sendPid > 0 && (await waitFor(() => !isPidAlive(sendPid), 3000, 40));
                extRuntimeNativeMessagingSendOk = Boolean(
                  sendRes?.ok === true &&
                    sendRes.response?.ok === true &&
                    sendRes.response?.seq === 1 &&
                    sendRes.response?.echo?.ping === 'tilde-native-e2e' &&
                    sendRes.response?.echo?.n === 42 &&
                    sendPidExited &&
                    rtA.nativeMessagingManager.getActivePortCount() === 0,
                );

                // 9b. Persistent connectNative multi-message bidirectional exchange + clean disconnect
                const connectRes = await sendSwMsg<{
                  ok: boolean;
                  portName?: string;
                  responses?: Array<{ ok?: boolean; seq?: number; pid?: number; echo?: { step?: number; text?: string } }>;
                  disconnected?: boolean;
                  disconnectError?: string | null;
                  error?: string;
                }>(swChannelA, {
                  type: 'test-native-connect',
                  hostName: echoHostName,
                  messages: [
                    { step: 1, text: 'alpha' },
                    { step: 2, text: 'beta' },
                    { step: 3, text: 'gamma' },
                  ],
                });
                const connectReplies = Array.isArray(connectRes?.responses) ? connectRes.responses : [];
                const connectPid = typeof connectReplies[0]?.pid === 'number' ? connectReplies[0].pid : 0;
                const samePersistentPid =
                  connectPid > 0 &&
                  connectReplies.length === 3 &&
                  connectReplies.every((reply, idx) => reply.pid === connectPid && reply.seq === idx + 1);
                await withTimeout(rtA.nativeMessagingManager.waitForPendingExits(), 3000, undefined);
                const connectPortCleared = await waitFor(
                  () => rtA.nativeMessagingManager.getActivePortCount() === 0,
                  3000,
                  40,
                );
                const connectPidExited =
                  connectPid > 0 && (await waitFor(() => !isPidAlive(connectPid), 3000, 40));
                extRuntimeNativeMessagingConnectAndCleanupOk = Boolean(
                  connectRes?.ok === true &&
                    connectRes.portName === echoHostName &&
                    connectRes.disconnected === true &&
                    samePersistentPid &&
                    connectReplies[0]?.echo?.text === 'alpha' &&
                    connectReplies[1]?.echo?.text === 'beta' &&
                    connectReplies[2]?.echo?.text === 'gamma' &&
                    connectPortCleared &&
                    connectPidExited,
                );

                // 9c. Unauthorized extension rejection (sendNativeMessage + connectNative)
                const forbiddenSendRes = await sendSwMsg<{
                  ok: boolean;
                  error?: string | null;
                  lastError?: string | null;
                }>(swChannelA, {
                  type: 'test-native-send-message',
                  hostName: forbiddenHostName,
                  payload: { attempt: 'unauthorized' },
                });
                const forbiddenConnectRes = await sendSwMsg<{
                  ok: boolean;
                  disconnected?: boolean;
                  disconnectError?: string | null;
                }>(swChannelA, {
                  type: 'test-native-connect',
                  hostName: forbiddenHostName,
                  messages: [{ attempt: 'unauthorized-port' }],
                  expectError: true,
                });
                const forbiddenSendDenied =
                  forbiddenSendRes?.ok === false &&
                  /forbidden/i.test(String(forbiddenSendRes.error || forbiddenSendRes.lastError || ''));
                const forbiddenConnectDenied =
                  forbiddenConnectRes?.disconnected === true &&
                  /forbidden/i.test(String(forbiddenConnectRes.disconnectError || ''));
                extRuntimeNativeMessagingUnauthorizedRejectedOk = Boolean(
                  forbiddenSendDenied &&
                    forbiddenConnectDenied &&
                    rtA.nativeMessagingManager.getActivePortCount() === 0,
                );

                nativeMsgDetails = {
                  send: {
                    ok: extRuntimeNativeMessagingSendOk,
                    sendRes,
                    sendPid,
                    sendPidExited,
                  },
                  connect: {
                    ok: extRuntimeNativeMessagingConnectAndCleanupOk,
                    connectRes,
                    connectPid,
                    samePersistentPid,
                    connectPortCleared,
                    connectPidExited,
                  },
                  unauthorized: {
                    ok: extRuntimeNativeMessagingUnauthorizedRejectedOk,
                    forbiddenSendRes,
                    forbiddenConnectRes,
                  },
                };
              } finally {
                if (prevNativeMsgDirs === undefined) {
                  delete process.env.TILDE_NATIVE_MESSAGING_DIRS;
                } else {
                  process.env.TILDE_NATIVE_MESSAGING_DIRS = prevNativeMsgDirs;
                }
                try {
                  rmSync(nativeHostDir, { recursive: true, force: true });
                } catch {
                  // ignore
                }
              }
            }

            extRuntimeReport = {
              extIdA,
              extIdB,
              dynamicActionAndOnClicked: {
                ok: extRuntimeDynamicActionAndOnClickedOk,
                ...actionDetails,
              },
              contextMenus: {
                ok: extRuntimeContextMenusOk,
                ...ctxMenuDetails,
              },
              cookiesIsolation: {
                ok: extRuntimeCookiesIsolationOk,
                ...cookieDetails,
              },
              webNavigation: {
                ok: extRuntimeWebNavigationOk,
                ...webNavDetails,
              },
              notifications: {
                ok: extRuntimeNotificationsOk,
                ...notifDetails,
              },
              tabsExpanded: {
                ok: extRuntimeTabsExpandedOk,
                ...tabsDetails,
              },
              commandsAndOptionsPage: {
                ok: extRuntimeCommandsAndOptionsPageOk,
                ...cmdOptDetails,
              },
              nativeMessaging: {
                sendOk: extRuntimeNativeMessagingSendOk,
                connectAndCleanupOk: extRuntimeNativeMessagingConnectAndCleanupOk,
                unauthorizedRejectedOk: extRuntimeNativeMessagingUnauthorizedRejectedOk,
                ...nativeMsgDetails,
              },
            };
          } catch (error) {
            notes.push(`Full extension runtime E2E failed: ${String(error)}`);
          } finally {
            for (const w of [profileAWin, profileBWin]) {
              if (!w) continue;
              extRuntimeE2eDiagnostics.consoleErrors.push(
                ...w.diagnostics.consoleErrors,
                ...w.extensionPopup.diagnostics.consoleErrors,
              );
              extRuntimeE2eDiagnostics.pageCrashes.push(
                ...w.diagnostics.pageCrashes,
                ...w.extensionPopup.diagnostics.pageCrashes,
              );
              extRuntimeE2eDiagnostics.loadFailures.push(
                ...w.diagnostics.loadFailures,
                ...w.extensionPopup.diagnostics.loadFailures,
              );
              try {
                if (!w.window.isDestroyed()) {
                  w.window.destroy();
                }
              } catch {
                // ignore
              }
            }
            setActiveMainWindow(previousMainWindowForRt);
            try {
              extRtManager?.dispose();
            } catch {
              // ignore
            }
            try {
              extRtProfileStore?.dispose();
            } catch {
              // ignore
            }
            try {
              extRtSettingsStore?.dispose();
            } catch {
              // ignore
            }
            try {
              rmSync(extRtDataDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }
        }

        track3Report = {
          sampleExtExists,
          loadedExtId,
          extensionLoadAndMetadata: track3ExtensionLoadAndMetadata,
          contentScriptAndIsolation: {
            ok: track3ContentScriptAndIsolation,
            contentScriptInjected,
            shellViewIsolated,
          },
          extensionsManagerAbovePanes: track3ExtensionsManagerAbovePanes,
          extensionPopupLifecycle: {
            ok: track3ExtensionPopupLifecycle,
            bounds: popupMeasuredBounds,
            targetPaneId: popupTargetPaneId,
          },
          extensionRuntimeBridge: track3ExtensionRuntimeBridge,
          extensionUnload: track3ExtensionUnload,
          companionDevToolsToggle: track3CompanionDevToolsToggle,
          companionDevToolsCleanup: {
            ok: track3CompanionDevToolsCleanup,
            companionCloseCleanedDevTools,
            inspectedCloseCleanedCompanion,
          },
          detachedDevToolsToggle: track3DetachedDevToolsToggle,
          cws: {
            originLockOk: cwsOriginLockOk,
            installTopLayerAndProfileIsolationOk: cwsInstallTopLayerAndProfileIsolationOk,
            cancelCleansStagedTempOk: cwsCancelCleansStagedTempOk,
            details: cwsReport,
          },
          runtime: extRuntimeReport,
        };
      }
        // Restore shared harness permission handlers on defaultSession after
        // isolated multi-profile extension runtimes finish disposing.
        if (permissionManager) {
          detachPermissionSession?.();
          detachPermissionSession = permissionManager.attachToSession(
            session.defaultSession,
            (wc) => {
              if (!wc || !mainWindow || mainWindow.isDestroyed()) return null;
              return mainWindow.paneViews.getPaneIdForWebContents(wc as WebContents);
            },
          );
        }
        endSuite('extensions', extT0);
      }

      // -----------------------------------------------------------------------
      // HTML5 Fullscreen (Element.requestFullscreen): full-bleed takeover in a
      // multi-pane split window, 0pt corner radius, top z-order, suppressed
      // overlays, and clean restoration on exit.
      // -----------------------------------------------------------------------
      if (hasSuite('fullscreen')) {
        const fsT0 = beginSuite('fullscreen');
      {
        const fsStartSnap = await getShellState();
        let fsPane: WorkspaceSnapshot['panes'][number] | undefined = fsStartSnap.panes[0];
        let siblingPane: WorkspaceSnapshot['panes'][number] | undefined = fsStartSnap.panes[1];
        if (fsPane && !siblingPane) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.splitPane(${JSON.stringify(fsPane.id)}, 'right', ${JSON.stringify(betaUrl)})`,
          );
          const splitSnap = await getShellState();
          fsPane = splitSnap.panes[0] ?? fsPane;
          siblingPane = splitSnap.panes.find((p) => p.id !== fsPane?.id);
        }
        if (fsPane && siblingPane) {
          const fsVideoUrl = `${baseUrl}/fullscreen-video`;
          const fsPaneWc = await navigateAndWait(fsPane.id, fsVideoUrl, 'Fullscreen Video Stage');
          const siblingWcIdBefore = mainWindow.paneViews.getWebContents(siblingPane.id)?.id ?? null;
          const radiusBefore = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);

          if (fsPaneWc) {
            // Open Find bar first to verify entering HTML5 fullscreen suppresses overlays.
            await evaluate<void>(chromeWc, `window.tilde.openFindInPage(${JSON.stringify(fsPane.id)})`);
            await delay(40);
            const findMountedBeforeFs = mainWindow.findBar.isMounted();

            // Trigger real HTML5 fullscreen with user gesture.
            let winEnteredFs = win.isFullScreen();
            const onWinEnterFs = (): void => {
              winEnteredFs = true;
            };
            win.once('enter-full-screen', onWinEnterFs);

            const enteredDom = await withTimeout(
              evaluate<boolean>(
                fsPaneWc,
                '(async () => { const el = document.getElementById("video-stage") || document.documentElement; await el.requestFullscreen(); return document.fullscreenElement !== null; })()',
              ),
              5000,
              false,
            );

            const fsActive = await waitFor(
              () => mainWindow?.getHtmlFullScreenPaneId() === fsPane!.id,
              5000,
              50,
            );
            // Wait for macOS's native fullscreen enter transition to finish
            // before checking bounds and exiting (calling exitFullscreen
            // mid-NSWindow transition causes AppKit to defer exit).
            await waitFor(() => winEnteredFs, 2000, 50);
            win.off('enter-full-screen', onWinEnterFs);
            await delay(120);

            const duringFsSnap = await getShellState();
            const contentDuringFs = win.getContentBounds();
            const fsBoundsDuring = mainWindow.paneViews.getAppliedBounds(fsPane.id);
            const fsRadiusDuring = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);
            const fsViewDuring = mainWindow.paneViews.getHostView(fsPane.id);
            const childrenDuringFs = win.contentView.children;
            const siblingMountedDuringFs = mainWindow.paneViews.isMounted(siblingPane.id);
            const siblingWcIdDuringFs = mainWindow.paneViews.getWebContents(siblingPane.id)?.id ?? null;

            const fullBleedBoundsOk =
              fsBoundsDuring !== null &&
              fsBoundsDuring.x === 0 &&
              fsBoundsDuring.y === 0 &&
              fsBoundsDuring.width === Math.max(0, Math.round(contentDuringFs.width)) &&
              fsBoundsDuring.height === Math.max(0, Math.round(contentDuringFs.height));
            const radiusZeroDuringFs =
              !paneCapabilities.borderRadiusSupported ||
              (fsRadiusDuring === 0 &&
                mainWindow.paneViews.getAppliedCornerClipMode(fsPane.id) === 'none' &&
                mainWindow.paneViews.getAppliedBottomBorderRadius(fsPane.id) === 0 &&
                mainWindow.paneViews.getBottomClipViews(fsPane.id) === null);
            const topZOrderDuringFs =
              fsViewDuring !== null &&
              childrenDuringFs.length >= 2 &&
              childrenDuringFs[childrenDuringFs.length - 1] === fsViewDuring;
            const overlaysSuppressedDuringFs =
              !mainWindow.findBar.isMounted() &&
              !mainWindow.commandBar.isMounted() &&
              !mainWindow.extensionsManagerOverlay.isMounted() &&
              !mainWindow.swipeIndicator.isMounted() &&
              mainWindow.header.getView() === null;
            const siblingHiddenButAlive =
              !siblingMountedDuringFs &&
              siblingWcIdBefore !== null &&
              siblingWcIdDuringFs === siblingWcIdBefore;

            // Exit HTML5 fullscreen via document.exitFullscreen()
            let exitError: string | null = null;
            try {
              await withTimeout(
                evaluate<void>(
                  fsPaneWc,
                  '(async () => { if (document.fullscreenElement) { await document.exitFullscreen(); } })()',
                ),
                5000,
                undefined,
              );
            } catch (error) {
              exitError = String(error);
            }
            const exitedDom = await waitForAsync(
              async () =>
                evaluate<boolean>(
                  fsPaneWc,
                  'document.fullscreenElement === null',
                ),
              5000,
              50,
            );
            const fsCleared = await waitFor(
              () => mainWindow?.getHtmlFullScreenPaneId() === null,
              5000,
              50,
            );
            // Wait for macOS's native fullscreen exit transition to settle.
            await waitFor(() => !win.isFullScreen() && !mainWindow?.isFullScreenActive(), 4000, 50);
            await delay(150);

            const afterFsSnap = await getShellState();
            const restoredFsPane = afterFsSnap.panes.find((p) => p.id === fsPane!.id);
            const restoredSiblingPane = afterFsSnap.panes.find((p) => p.id === siblingPane!.id);
            const fsBoundsAfter = mainWindow.paneViews.getAppliedBounds(fsPane.id);
            const siblingBoundsAfter = mainWindow.paneViews.getAppliedBounds(siblingPane.id);
            const fsRadiusAfter = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);
            const siblingWcIdAfter = mainWindow.paneViews.getWebContents(siblingPane.id)?.id ?? null;

            const boundsRestoredOk = Boolean(
              restoredFsPane &&
                restoredSiblingPane &&
                mainWindow.paneViews.isMounted(fsPane.id) &&
                mainWindow.paneViews.isMounted(siblingPane.id) &&
                rectMatches(fsBoundsAfter, paneViewBoundsFor(restoredFsPane)) &&
                rectMatches(siblingBoundsAfter, paneViewBoundsFor(restoredSiblingPane)) &&
                siblingWcIdAfter === siblingWcIdBefore,
            );
            const radiusRestoredOk =
              !paneCapabilities.borderRadiusSupported ||
              fsRadiusAfter ===
                resolvePaneViewBorderRadius({
                  isFloating: false,
                  paneHeaderAutoHide: afterFsSnap.paneHeaderAutoHide === true,
                  isHtmlFullScreen: false,
                  pane: restoredFsPane,
                  islandRadius: paneCapabilities.borderRadiusRadius,
                });

            htmlFullScreenTakeoverAndRestore = Boolean(
              enteredDom &&
                fsActive &&
                duringFsSnap.htmlFullScreenPaneId === fsPane.id &&
                fullBleedBoundsOk &&
                radiusZeroDuringFs &&
                topZOrderDuringFs &&
                overlaysSuppressedDuringFs &&
                siblingHiddenButAlive &&
                exitedDom &&
                fsCleared &&
                afterFsSnap.htmlFullScreenPaneId === undefined &&
                afterFsSnap.isFullScreen === false &&
                boundsRestoredOk &&
                radiusRestoredOk,
            );
            htmlFullScreenReport = {
              ok: htmlFullScreenTakeoverAndRestore,
              enteredDom,
              fsActive,
              findMountedBeforeFs,
              fullBleedBoundsOk,
              fsBoundsDuring,
              contentDuringFs,
              radiusBefore,
              fsRadiusDuring,
              fsRadiusAfter,
              radiusZeroDuringFs,
              topZOrderDuringFs,
              overlaysSuppressedDuringFs,
              siblingHiddenButAlive,
              exitedDom,
              exitError,
              isFullScreenAfter: afterFsSnap.isFullScreen,
              fsCleared,
              boundsRestoredOk,
              radiusRestoredOk,
            };

            // Verify floating pane HTML5 fullscreen enter & exit keeps radius === 0
            // (never blindly restores 11 after fullscreen exit while autoHide=true).
            await evaluate<void>(
              chromeWc,
              `window.tilde.floatPane(${JSON.stringify(fsPane.id)}, ${JSON.stringify({
                x: 200,
                y: 120,
                width: 520,
                height: 360,
              })})`,
            );
            await delay(60);
            const floatRadiusBeforeFs = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);
            let floatWinEnteredFs = win.isFullScreen();
            const onFloatWinEnterFs = (): void => {
              floatWinEnteredFs = true;
            };
            win.once('enter-full-screen', onFloatWinEnterFs);
            await withTimeout(
              evaluate<boolean>(
                fsPaneWc,
                '(async () => { const el = document.getElementById("video-stage") || document.documentElement; await el.requestFullscreen(); return document.fullscreenElement !== null; })()',
              ),
              5000,
              false,
            );
            await waitFor(() => mainWindow?.getHtmlFullScreenPaneId() === fsPane!.id, 5000, 50);
            await waitFor(() => floatWinEnteredFs, 2000, 50);
            win.off('enter-full-screen', onFloatWinEnterFs);
            await delay(100);
            const floatRadiusDuringFs = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);
            try {
              await withTimeout(
                evaluate<void>(
                  fsPaneWc,
                  '(async () => { if (document.fullscreenElement) { await document.exitFullscreen(); } })()',
                ),
                5000,
                undefined,
              );
            } catch {
              // ignore
            }
            await waitFor(() => mainWindow?.getHtmlFullScreenPaneId() === null, 5000, 50);
            await waitFor(
              () => !win.isFullScreen() && !mainWindow?.isFullScreenActive(),
              4000,
              50,
            );
            await delay(120);
            const floatRadiusAfterFs = mainWindow.paneViews.getAppliedBorderRadius(fsPane.id);
            const siblingRadiusAfterFloatFs = mainWindow.paneViews.getAppliedBorderRadius(
              siblingPane.id,
            );
            postFullscreenFloatingRadiusZero =
              !paneCapabilities.borderRadiusSupported ||
              (floatRadiusBeforeFs === 0 &&
                floatRadiusDuringFs === 0 &&
                floatRadiusAfterFs === 0 &&
                mainWindow.paneViews.getAppliedCornerClipMode(fsPane.id) === 'bottom-only' &&
                mainWindow.paneViews.getAppliedBottomBorderRadius(fsPane.id) ===
                  paneCapabilities.borderRadiusRadius &&
                mainWindow.paneViews.getBottomClipViews(fsPane.id) !== null &&
                siblingRadiusAfterFloatFs === paneCapabilities.borderRadiusRadius);
            // Dock the floating pane back so downstream checks start with the same tiled grid.
            await evaluate<void>(
              chromeWc,
              `window.tilde.dockFloatingPane(${JSON.stringify(fsPane.id)}, ${JSON.stringify(siblingPane.id)}, 'left')`,
            );
            await delay(60);
          }
        }
        // macOS exiting native HTML5 fullscreen can leave a previously hidden BaseWindow visible;
        // re-hide immediately in silent mode so downstream suites observe a strictly hidden host.
        if (!allowVisibleWindows && !win.isDestroyed()) {
          win.hide();
        }
      }
        endSuite('fullscreen', fsT0);
      }

      // -----------------------------------------------------------------------
      // Daily-Driver & Polish Milestone verification:
      // Settings & live search template, per-site & ranged clear data,
      // persistent PermissionManager + auto-allow, resilience & hover URL,
      // tiling ergonomics, Memory Saver sleep/wake, and #settings / #top-popover
      // top-layer overlay z-order + clean detach.
      // -----------------------------------------------------------------------
      {
        const dismissAllToasts = async (): Promise<void> => {
          const snap = await getShellState();
          for (const toast of snap.toasts ?? []) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.dismissToast(${JSON.stringify(toast.id)})`,
            );
          }
          await delay(30);
        };

        const ddOriginA = baseUrl;
        const ddOriginB = baseUrl.replace('127.0.0.1', 'localhost');
        const ddSiteDataUrlA = `${ddOriginA}/site-data`;
        const ddSiteDataUrlB = `${ddOriginB}/site-data`;
        const ddHoverUrl = `${ddOriginA}/hover-page`;
        const ddHoverDestUrl = `${ddOriginA}/hover-destination`;
        const ddOldHistoryUrl = `${ddOriginA}/old-history-entry`;

        // Ensure we start from a clean 2-pane split tab on alphaUrl / betaUrl.
        const ddStartSnap = await getShellState();
        const ddPaneA = ddStartSnap.panes[0];
        let ddPaneB: WorkspaceSnapshot['panes'][number] | undefined = ddStartSnap.panes[1];
        if (ddPaneA && !ddPaneB) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.splitPane(${JSON.stringify(ddPaneA.id)}, 'right', ${JSON.stringify(betaUrl)})`,
          );
          const splitSnap = await getShellState();
          ddPaneB = splitSnap.panes.find((p) => p.id !== ddPaneA.id);
        }

        if (ddPaneA && ddPaneB) {
          // Shared silent hover verification (zero visible windows, zero focus theft).
          const runSilentHoverCheck = async (): Promise<{
            hoverPropagated: boolean;
            hoverNoTopPopoverMount: boolean;
            hoverPassiveHudClickThrough: boolean;
            hoverCleared: boolean;
            hoverPassiveHudCleared: boolean;
          }> => {
            let hoverPropagated = false;
            let hoverNoTopPopoverMount = false;
            let hoverPassiveHudClickThrough = false;
            let hoverCleared = false;
            let hoverPassiveHudCleared = false;
            const hoverWc = await navigateAndWait(ddPaneA.id, ddHoverUrl, 'Hover Target Lab');
            if (hoverWc && mainWindow) {
              await evaluate<void>(
                chromeWc,
                `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
              );
              // 1. While hidden/unfocused, update-target-url must be suppressed (zero focus steal).
              const emitHover = (targetUrl: string): void => {
                (hoverWc as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
                  'update-target-url',
                  {},
                  targetUrl,
                );
              };
              emitHover(ddHoverDestUrl);
              await delay(60);
              const suppressedWhileUnfocused = Boolean(
                mainWindow.getHoveredLinkUrl() === null &&
                  !mainWindow.passiveHud.isVisible() &&
                  !mainWindow.topPopoverOverlay.isMounted(),
              );

              // 2. Simulate focused host predicate without showing any OS window or stealing focus;
              //    PassiveHudController still checks hostVisible === false so zero OS windows appear.
              const winObj = mainWindow.window as unknown as { isFocused: () => boolean };
              const origIsFocused = winObj.isFocused.bind(mainWindow.window);
              const hadOwnIsFocused = Object.prototype.hasOwnProperty.call(winObj, 'isFocused');
              try {
                winObj.isFocused = () => true;
                emitHover(ddHoverDestUrl);
                hoverPropagated = await waitFor(
                  () => Boolean(mainWindow && mainWindow.getHoveredLinkUrl() === ddHoverDestUrl),
                  1500,
                );
                hoverNoTopPopoverMount = Boolean(
                  suppressedWhileUnfocused &&
                    hoverPropagated &&
                    !mainWindow.topPopoverOverlay.isMounted(),
                );
                hoverPassiveHudClickThrough = Boolean(
                  hoverPropagated &&
                    mainWindow.passiveHud.isClickThrough() &&
                    !mainWindow.passiveHud.isVisible() &&
                    mainWindow.passiveHud.getState().hoveredLinkUrl === ddHoverDestUrl,
                );
                emitHover('');
                hoverCleared = await waitFor(
                  () => Boolean(mainWindow && mainWindow.getHoveredLinkUrl() === null),
                  1500,
                );
                hoverPassiveHudCleared = Boolean(
                  hoverCleared && mainWindow.passiveHud.getState().hoveredLinkUrl === null,
                );
              } finally {
                if (hadOwnIsFocused) {
                  winObj.isFocused = origIsFocused;
                } else {
                  delete (winObj as unknown as { isFocused?: () => boolean }).isFocused;
                }
              }
              await navigateAndWait(ddPaneA.id, alphaUrl, 'Alpha Research Hub');
            }
            return {
              hoverPropagated,
              hoverNoTopPopoverMount,
              hoverPassiveHudClickThrough,
              hoverCleared,
              hoverPassiveHudCleared,
            };
          };

          let settingsT0 = 0;
          let autoAllowOk = false;
          let persistedAllow = false;
          let persistedDeny = false;
          let liveAllowOk = false;
          let liveDenyOk = false;
          let livePromptRememberOk = false;
          let loadErrorDetected = false;
          let loadErrorRecovered = false;
          let hoverPropagated = false;
          let hoverCleared = false;
          if (hasSuite('settings')) {
            settingsT0 = beginSuite('settings');
          // 1. Settings persistence & live search template updates
          log('daily-driver: 1/7 settings & live search template');
          const customTemplate = `${ddOriginA}/search?q=%s`;
          const updatedSettings = await evaluate<TildeSettings>(
            chromeWc,
            `window.tilde.updateSettings(${JSON.stringify({
              searchEngine: 'custom',
              customSearchUrl: customTemplate,
              memorySaverIdleMinutes: 45,
              defaultZoomLevel: 1.1,
            })})`,
          );
          const fetchedSettings = await evaluate<TildeSettings>(
            chromeWc,
            'window.tilde.getSettings()',
          );
          const customSuggestions = await evaluate<UrlSuggestion[]>(
            chromeWc,
            "window.tilde.queryUrlSuggestions('tilde layout')",
          );
          const customSearchSuggestion = customSuggestions.find((s) => s.kind === 'search');

          const freshSettingsCheck = createSettingsStore({ dataDir: tempDataDir, log });
          const persistedSettings = freshSettingsCheck.get();
          freshSettingsCheck.dispose();

          await evaluate<TildeSettings>(
            chromeWc,
            `window.tilde.updateSettings(${JSON.stringify({ searchEngine: 'duckduckgo' })})`,
          );
          const ddgSuggestions = await evaluate<UrlSuggestion[]>(
            chromeWc,
            "window.tilde.queryUrlSuggestions('tilde layout')",
          );
          const ddgSearchSuggestion = ddgSuggestions.find((s) => s.kind === 'search');

          const resetSettings = await evaluate<TildeSettings>(
            chromeWc,
            'window.tilde.resetSettings()',
          );
          const settingsAfterReset = await getShellState();
          dailyDriverSettingsAndSearch = Boolean(
            updatedSettings.searchEngine === 'custom' &&
              updatedSettings.customSearchUrl === customTemplate &&
              updatedSettings.memorySaverIdleMinutes === 45 &&
              fetchedSettings.searchEngine === 'custom' &&
              fetchedSettings.customSearchUrl === customTemplate &&
              customSearchSuggestion?.url === `${ddOriginA}/search?q=tilde%20layout` &&
              persistedSettings.general.searchEngine === 'custom' &&
              persistedSettings.general.customSearchUrl === customTemplate &&
              persistedSettings.memorySaver.idleTimeoutMinutes === 45 &&
              ddgSearchSuggestion?.url === 'https://duckduckgo.com/?q=tilde%20layout' &&
              resetSettings.searchEngine === 'google' &&
              settingsAfterReset.settings?.searchEngine === 'google',
          );

          // 2. Per-site clearSiteData and ranged clearBrowsingData (preserves bookmarks, workspace, extensions)
          log('daily-driver: 2/7 per-site & ranged clear browsing data');
          const ddSampleExtDir = path.resolve(__dirname, '../../test/fixtures/sample-mv3-ext');
          let ddExtId: string | null = null;
          if (existsSync(path.join(ddSampleExtDir, 'manifest.json'))) {
            const extLoad = await evaluate<ExtensionLoadResult>(
              chromeWc,
              `window.tilde.loadExtension(${JSON.stringify(ddSampleExtDir)})`,
            );
            ddExtId = extLoad?.extension?.id ?? null;
          }
          if (!browsingStore.isBookmarked(alphaUrl)) {
            browsingStore.addBookmark({ url: alphaUrl, title: 'Alpha Research Hub' });
          }
          browsingStore.recordVisit({
            url: ddOldHistoryUrl,
            title: 'Old History Entry',
            visitedAt: Date.now() - 48 * 3_600_000,
          });

          const snapBeforeClear = await getShellState();
          const tabsCountBeforeClear = snapBeforeClear.tabs.length;
          const panesCountBeforeClear = snapBeforeClear.panes.length;

          const ddWcA = await navigateAndWait(ddPaneA.id, ddSiteDataUrlA, 'Site Data Lab');
          const ddWcB = await navigateAndWait(ddPaneB.id, ddSiteDataUrlB, 'Site Data Lab');
          if (ddWcA && ddWcB) {
            await evaluate<void>(
              ddWcA,
              "document.cookie = 'tilde_site_a=1; path=/'; localStorage.setItem('tilde_ls_a', 'alive');",
            );
            await evaluate<void>(
              ddWcB,
              "document.cookie = 'tilde_site_b=1; path=/'; localStorage.setItem('tilde_ls_b', 'alive');",
            );
            await delay(60);

            const cookiesABefore = await session.defaultSession.cookies.get({ url: ddOriginA });
            const cookiesBBefore = await session.defaultSession.cookies.get({ url: ddOriginB });
            const siteInfoA = await evaluate<SiteInfoSnapshot | null>(
              chromeWc,
              `window.tilde.getSiteInfo(${JSON.stringify(ddPaneA.id)})`,
            );

            const siteClearRes = await evaluate<ClearBrowsingDataResult>(
              chromeWc,
              `window.tilde.clearSiteData(${JSON.stringify(ddOriginA)}, ${JSON.stringify(ddPaneA.id)})`,
            );
            await waitFor(() => !ddWcA.isLoading(), 5000, 50);
            await delay(60);

            const cookiesAAfterSiteClear = await session.defaultSession.cookies.get({
              url: ddOriginA,
            });
            const cookiesBAfterSiteClear = await session.defaultSession.cookies.get({
              url: ddOriginB,
            });
            const lsAAfterSiteClear = await evaluate<string | null>(
              ddWcA,
              "localStorage.getItem('tilde_ls_a')",
            );
            const lsBAfterSiteClear = await evaluate<string | null>(
              ddWcB,
              "localStorage.getItem('tilde_ls_b')",
            );
            const snapAfterSiteClear = await getShellState();
            const extPreservedAfterSiteClear =
              !ddExtId || Boolean(extensionManager?.listExtensions().some((ext) => ext.id === ddExtId));

            dailyDriverClearSiteData = Boolean(
              cookiesABefore.length >= 1 &&
                cookiesBBefore.length >= 1 &&
                (siteInfoA?.cookieCount ?? 0) >= 1 &&
                siteClearRes.ok === true &&
                cookiesAAfterSiteClear.length === 0 &&
                lsAAfterSiteClear === null &&
                cookiesBAfterSiteClear.length >= 1 &&
                lsBAfterSiteClear === 'alive' &&
                browsingStore.isBookmarked(alphaUrl) &&
                snapAfterSiteClear.tabs.length === tabsCountBeforeClear &&
                snapAfterSiteClear.panes.length === panesCountBeforeClear &&
                extPreservedAfterSiteClear,
            );

            const rangeClearRes = await evaluate<ClearBrowsingDataResult>(
              chromeWc,
              `window.tilde.clearBrowsingData(${JSON.stringify({
                range: 'hour',
                categories: {
                  cookiesAndSiteData: true,
                  history: true,
                  cache: true,
                },
              })})`,
            );
            // Check history deletion BEFORE reloading ddPaneB (reloading records a fresh visit).
            const recentHistoryWiped =
              !browsingStore.getHistoryEntry(ddSiteDataUrlB) &&
              !browsingStore.getHistoryEntry(ddSiteDataUrlA);
            const oldHistoryPreserved = Boolean(browsingStore.getHistoryEntry(ddOldHistoryUrl));

            await evaluate<void>(
              chromeWc,
              `window.tilde.reloadPane(${JSON.stringify(ddPaneB.id)})`,
            );
            await waitFor(() => !ddWcB.isLoading(), 5000, 50);
            await delay(60);

            const cookiesBAfterRangeClear = await session.defaultSession.cookies.get({
              url: ddOriginB,
            });
            const lsBAfterRangeClear = await evaluate<string | null>(
              ddWcB,
              "localStorage.getItem('tilde_ls_b')",
            );
            const snapAfterRangeClear = await getShellState();
            const extPreservedAfterRangeClear =
              !ddExtId || Boolean(extensionManager?.listExtensions().some((ext) => ext.id === ddExtId));

            dailyDriverClearBrowsingData = Boolean(
              rangeClearRes.ok === true &&
                rangeClearRes.clearedHistoryCount > 0 &&
                cookiesBAfterRangeClear.length === 0 &&
                lsBAfterRangeClear === null &&
                recentHistoryWiped &&
                oldHistoryPreserved &&
                browsingStore.isBookmarked(alphaUrl) &&
                snapAfterRangeClear.tabs.length === tabsCountBeforeClear &&
                snapAfterRangeClear.panes.length === panesCountBeforeClear &&
                extPreservedAfterRangeClear,
            );
          }

          if (ddExtId) {
            await evaluate<boolean>(
              chromeWc,
              `window.tilde.removeExtension(${JSON.stringify(ddExtId)})`,
            );
            await delay(40);
          }

          // Restore alphaUrl & betaUrl into panes + browsing history for remaining checks & reload.
          const ddRestoredWcA = await navigateAndWait(ddPaneA.id, alphaUrl, 'Alpha Research Hub');
          const ddRestoredWcB = await navigateAndWait(ddPaneB.id, betaUrl, 'Beta Design Spec');

          // 3. Persistent PermissionManager allow / deny / prompt / auto-allow (mediaKeySystem, fullscreen)
          log('daily-driver: 3/7 permission manager allow/deny/prompt/auto-allow');
          autoAllowOk =
            isAutoAllowedElectronPermission('mediaKeySystem') &&
            isAutoAllowedElectronPermission('fullscreen') &&
            (!hasSuite('drm') || emeResult.supported === true) &&
            (!hasSuite('fullscreen') || htmlFullScreenTakeoverAndRestore === true);

          await evaluate<void>(
            chromeWc,
            `window.tilde.setSitePermission(${JSON.stringify(ddOriginA)}, 'notifications', 'allow')`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.setSitePermission(${JSON.stringify(ddOriginA)}, 'geolocation', 'deny')`,
          );
          const listedPerms = await evaluate<SitePermissionEntry[]>(
            chromeWc,
            'window.tilde.listSitePermissions()',
          );
          const freshPermsStore = createPermissionsStore({ dataDir: tempDataDir, log });
          persistedAllow = freshPermsStore.getDecision(ddOriginA, 'notifications') === 'allow';
          persistedDeny = freshPermsStore.getDecision(ddOriginA, 'geolocation') === 'deny';
          freshPermsStore.dispose();

          if (ddRestoredWcA) {
            const permWhenAllowed = await withTimeout(
              evaluate<string>(ddRestoredWcA, 'Notification.requestPermission()'),
              4000,
              'timeout',
            );
            liveAllowOk = permWhenAllowed === 'granted';

            await evaluate<void>(
              chromeWc,
              `window.tilde.setSitePermission(${JSON.stringify(ddOriginA)}, 'notifications', 'deny')`,
            );
            const permWhenDenied = await withTimeout(
              evaluate<string>(ddRestoredWcA, 'Notification.requestPermission()'),
              4000,
              'timeout',
            );
            liveDenyOk = permWhenDenied === 'denied';

            await evaluate<void>(
              chromeWc,
              `window.tilde.clearSitePermissions(${JSON.stringify(ddOriginA)})`,
            );
            const pendingReqPromise = evaluate<string>(
              ddRestoredWcA,
              'Notification.requestPermission()',
            );
            const promptAppeared = await waitForAsync(async () => {
              const s = await getShellState();
              return Boolean(
                s.pendingPermission && s.pendingPermission.permission === 'notifications',
              );
            }, 3000, 40);
            const promptSnap = await getShellState();
            const promptId = promptSnap.pendingPermission?.id ?? '';
            const permOverlayBounds = mainWindow.topPopoverOverlay.getAppliedBounds();
            const permOverlayCompactOk = Boolean(
              promptAppeared &&
                mainWindow.topPopoverOverlay.isMounted() &&
                permOverlayBounds &&
                permOverlayBounds.height > 0 &&
                permOverlayBounds.height <= 140 &&
                permOverlayBounds.width > 0 &&
                permOverlayBounds.width < mainContentWidth,
            );
            if (promptAppeared && promptId) {
              await evaluate<void>(
                chromeWc,
                `window.tilde.respondPermissionPrompt(${JSON.stringify(promptId)}, 'allow', true)`,
              );
            }
            const permAfterPrompt = await withTimeout(pendingReqPromise, 3000, 'timeout');
            livePromptRememberOk = Boolean(
              promptAppeared &&
                permOverlayCompactOk &&
                permAfterPrompt === 'granted' &&
                permissionsStore?.getDecision(ddOriginA, 'notifications') === 'allow',
            );
          }
          await evaluate<void>(chromeWc, 'window.tilde.clearSitePermissions()');
          dailyDriverPermissions = Boolean(
            autoAllowOk &&
              listedPerms.some(
                (p) =>
                  p.origin === ddOriginA &&
                  p.permission === 'notifications' &&
                  p.decision === 'allow',
              ) &&
              listedPerms.some(
                (p) =>
                  p.origin === ddOriginA &&
                  p.permission === 'geolocation' &&
                  p.decision === 'deny',
              ) &&
              persistedAllow &&
              persistedDeny &&
              liveAllowOk &&
              liveDenyOk &&
              livePromptRememberOk,
          );

          // 4. Pane resilience load error / recovery state and update-target-url hover propagation
          log('daily-driver: 4/7 pane resilience load error/recovery & hover URL');

          if (ddRestoredWcB) {
            const recoveryPort = await reserveUnusedLoopbackPort();
            const recoveryUrl = `http://127.0.0.1:${recoveryPort}/flaky-recover`;
            let recoveryServer: http.Server | null = null;
            try {
              // Port is closed -> deterministic ERR_CONNECTION_REFUSED load error.
              await evaluate<void>(
                chromeWc,
                `window.tilde.navigatePane(${JSON.stringify(ddPaneB.id)}, ${JSON.stringify(recoveryUrl)})`,
              );
              loadErrorDetected = await waitForAsync(async () => {
                const s = await getShellState();
                const err = s.panes.find((p) => p.id === ddPaneB.id)?.error;
                return Boolean(err && err.url.includes('/flaky-recover'));
              }, 5000, 50);

              // Bring up HTTP server on the exact port and trigger retryPane -> clean recovery.
              recoveryServer = http.createServer((_req, res) => {
                res.writeHead(200, {
                  'Content-Type': 'text/html; charset=utf-8',
                  'Cache-Control': 'no-store',
                });
                res.end(
                  '<!doctype html><html><head><meta charset="utf-8"><title>Recovered Page</title></head><body><h1>Recovered Page</h1></body></html>',
                );
              });
              await new Promise<void>((resolve, reject) => {
                recoveryServer!.once('error', reject);
                recoveryServer!.listen(recoveryPort, '127.0.0.1', () => resolve());
              });

              await evaluate<void>(
                chromeWc,
                `window.tilde.retryPane(${JSON.stringify(ddPaneB.id)})`,
              );
              loadErrorRecovered = await waitForAsync(async () => {
                const s = await getShellState();
                const paneState = s.panes.find((p) => p.id === ddPaneB.id);
                return Boolean(
                  paneState &&
                    paneState.error == null &&
                    !ddRestoredWcB.isLoading() &&
                    ddRestoredWcB.getTitle() === 'Recovered Page',
                );
              }, 5000, 50);
            } finally {
              try {
                recoveryServer?.close();
              } catch {
                // ignore
              }
            }
            await navigateAndWait(ddPaneB.id, betaUrl, 'Beta Design Spec');
          }

          const silentHover = await runSilentHoverCheck();
          hoverPropagated = silentHover.hoverPropagated;
          hoverCleared = silentHover.hoverCleared;
          dailyDriverResilienceAndHover =
            loadErrorDetected &&
            loadErrorRecovered &&
            silentHover.hoverPropagated &&
            silentHover.hoverNoTopPopoverMount &&
            silentHover.hoverPassiveHudClickThrough &&
            silentHover.hoverCleared &&
            silentHover.hoverPassiveHudCleared;
          } // end settings daily-driver part 1 (Memory Saver & Appearance run below)

          // 4b. Verify newly opened split pane focus + click-to-focus without wc.on('focus')
          // and that passive toasts never mount full-window #top-popover.
          let overlaysT0 = 0;
          if (hasSuite('overlays')) {
            overlaysT0 = beginSuite('overlays');
            const overlayHover = await runSilentHoverCheck();
          let newSplitPaneFocusedOk = false;
          let clickToFocusWithoutNativeEventOk = false;
          let clickToFocusAboutBlankOk = false;
          let clickToFocusIframeOk = false;
          let backgroundFocusStealBlockedOk = false;
          let toastNoTopPopoverMountOk = false;
          {
            const toastId = mainWindow.pushToast('Click-through toast check', 'neutral', 4000);
            await delay(40);
            toastNoTopPopoverMountOk = Boolean(
              !mainWindow.topPopoverOverlay.isMounted() &&
                mainWindow.passiveHud.isClickThrough() &&
                mainWindow.passiveHud.getState().toasts.some((t) => t.id === toastId),
            );
            mainWindow.dismissToast(toastId);
            await delay(30);

            const beforeSplitSnap = await getShellState();
            const beforeIds = new Set(beforeSplitSnap.panes.map((p) => p.id));
            await evaluate<void>(
              chromeWc,
              `window.tilde.splitPane(${JSON.stringify(ddPaneA.id)}, 'right', ${JSON.stringify(betaUrl)})`,
            );
            await delay(120);
            const afterSplitSnap = await getShellState();
            const openedSplitPane = afterSplitSnap.panes.find((p) => !beforeIds.has(p.id));
            newSplitPaneFocusedOk = Boolean(
              openedSplitPane &&
                afterSplitSnap.activePaneId === openedSplitPane.id &&
                mainWindow.paneViews.isMounted(openedSplitPane.id),
            );
            if (openedSplitPane) {
              const sendRealClick = (targetWc: WebContents): void => {
                targetWc.sendInputEvent({ type: 'mouseMove', x: 60, y: 60 });
                targetWc.sendInputEvent({
                  type: 'mouseDown',
                  x: 60,
                  y: 60,
                  button: 'left',
                  clickCount: 1,
                });
                targetWc.sendInputEvent({
                  type: 'mouseUp',
                  x: 60,
                  y: 60,
                  button: 'left',
                  clickCount: 1,
                });
              };

              // Move focus away to ddPaneA, then send a real Chromium mouseDown/mouseUp
              // click directly into the newly opened split pane's WebContentsView.
              await evaluate<void>(
                chromeWc,
                `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
              );
              await delay(60);
              const focusedBackSnap = await getShellState();
              const openedWc = mainWindow.paneViews.getWebContents(openedSplitPane.id);
              if (openedWc) {
                sendRealClick(openedWc);
              }
              await delay(80);
              const afterPointerDownSnap = await getShellState();
              clickToFocusWithoutNativeEventOk = Boolean(
                focusedBackSnap.activePaneId === ddPaneA.id &&
                  afterPointerDownSnap.activePaneId === openedSplitPane.id,
              );

              // Simulate an unsolicited background wc.on('focus') from ddPaneA right after
              // clicking openedSplitPane: it must NOT steal activePaneId back.
              const ddPaneAWc = mainWindow.paneViews.getWebContents(ddPaneA.id);
              if (ddPaneAWc) {
                (ddPaneAWc as unknown as { emit(event: string): void }).emit('focus');
              }
              await delay(40);
              backgroundFocusStealBlockedOk =
                (await getShellState()).activePaneId === openedSplitPane.id;

              // Verify real mouseDown click focuses a newly created `about:blank` pane.
              const beforeBlankIds = new Set((await getShellState()).panes.map((p) => p.id));
              await evaluate<void>(
                chromeWc,
                `window.tilde.splitPane(${JSON.stringify(openedSplitPane.id)}, 'down', 'about:blank')`,
              );
              await delay(140);
              const blankPane = (await getShellState()).panes.find(
                (p) => !beforeBlankIds.has(p.id),
              );
              if (blankPane) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
                );
                await delay(60);
                const blankWc = mainWindow.paneViews.getWebContents(blankPane.id);
                if (blankWc) sendRealClick(blankWc);
                await delay(80);
                clickToFocusAboutBlankOk = Boolean(
                  blankWc &&
                    blankWc.getURL() === 'about:blank' &&
                    (await getShellState()).activePaneId === blankPane.id,
                );
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.closePane(${JSON.stringify(blankPane.id)})`,
                );
                await delay(60);
              }

              // Verify real mouseDown click inside an <iframe> focuses the owning pane.
              const iframeUrl =
                'data:text/html;charset=utf-8,' +
                encodeURIComponent(
                  '<html><body style="margin:0"><iframe srcdoc="<div style=\'width:100vw;height:100vh\'>frame</div>" style="width:100vw;height:100vh;border:0"></iframe></body></html>',
                );
              await navigateAndWait(openedSplitPane.id, iframeUrl, '');
              await evaluate<void>(
                chromeWc,
                `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
              );
              await delay(60);
              const iframeWc = mainWindow.paneViews.getWebContents(openedSplitPane.id);
              if (iframeWc) sendRealClick(iframeWc);
              await delay(80);
              clickToFocusIframeOk =
                (await getShellState()).activePaneId === openedSplitPane.id;

              await evaluate<void>(
                chromeWc,
                `window.tilde.closePane(${JSON.stringify(openedSplitPane.id)})`,
              );
              await delay(60);
            }
          }
          pointerFocusAndHoverZeroOcclusion = Boolean(
            overlayHover.hoverNoTopPopoverMount &&
              overlayHover.hoverPassiveHudClickThrough &&
              overlayHover.hoverPassiveHudCleared &&
              toastNoTopPopoverMountOk &&
              newSplitPaneFocusedOk &&
              clickToFocusWithoutNativeEventOk &&
              clickToFocusAboutBlankOk &&
              clickToFocusIframeOk &&
              backgroundFocusStealBlockedOk,
          );
          pointerFocusAndHoverReport = {
            hoverNoTopPopoverMount: overlayHover.hoverNoTopPopoverMount,
            hoverPassiveHudClickThrough: overlayHover.hoverPassiveHudClickThrough,
            hoverPassiveHudCleared: overlayHover.hoverPassiveHudCleared,
            toastNoTopPopoverMountOk,
            newSplitPaneFocusedOk,
            clickToFocusWithoutNativeEventOk,
            clickToFocusAboutBlankOk,
            clickToFocusIframeOk,
            backgroundFocusStealBlockedOk,
          };
          } // end overlays part 1

          // 5. Tiling ergonomics: toggleZoomPane, equalizeSplits, rotateSplit, swapPane,
          // setTabPinned, duplicatePane, duplicateTab
          let zoomOnOk = false;
          let zoomOffOk = false;
          let equalizeOk = false;
          let rotateOk = false;
          let swapOk = false;
          let tabPinnedOk = false;
          let duplicatePaneOk = false;
          let duplicateTabOk = false;
          if (hasSuite('core')) {
          log('daily-driver: 5/7 tiling ergonomics');
          const ergoUrlA = baseUrl ? alphaUrl : 'data:text/html,<title>ErgoA</title>';
          const ergoUrlB = baseUrl ? betaUrl : 'data:text/html,<title>ErgoB</title>';
          const tabBeforeErgonomics = (await getShellState()).activeTabId;
          await evaluate<void>(
            chromeWc,
            `window.tilde.createTab(${JSON.stringify({ url: ergoUrlA })})`,
          );
          const ergoTabSnap0 = await getShellState();
          const ergoTabId = ergoTabSnap0.activeTabId;
          const ergoPaneA = ergoTabSnap0.panes[0];

          if (ergoPaneA) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.splitPane(${JSON.stringify(ergoPaneA.id)}, 'right', ${JSON.stringify(ergoUrlB)})`,
            );
            const ergoSplitSnap = await getShellState();
            const ergoPaneB = ergoSplitSnap.panes.find((p) => p.id !== ergoPaneA.id);

            if (ergoPaneB) {
              await evaluate<void>(
                chromeWc,
                `window.tilde.toggleZoomPane(${JSON.stringify(ergoPaneA.id)})`,
              );
              const zoomedSnap = await getShellState();
              zoomOnOk = Boolean(
                zoomedSnap.zoomedPaneId === ergoPaneA.id &&
                  zoomedSnap.panes.find((p) => p.id === ergoPaneA.id)?.isZoomed === true &&
                  mainWindow.paneViews.isMounted(ergoPaneA.id) === true &&
                  mainWindow.paneViews.isMounted(ergoPaneB.id) === false &&
                  mainWindow.paneViews.getWebContents(ergoPaneB.id) !== null,
              );
              await evaluate<void>(
                chromeWc,
                `window.tilde.toggleZoomPane(${JSON.stringify(ergoPaneA.id)})`,
              );
              const unzoomedSnap = await getShellState();
              zoomOffOk = Boolean(
                unzoomedSnap.zoomedPaneId == null &&
                  mainWindow.paneViews.isMounted(ergoPaneA.id) === true &&
                  mainWindow.paneViews.isMounted(ergoPaneB.id) === true,
              );

              const gutterBeforeEq = unzoomedSnap.gutters[0];
              if (gutterBeforeEq) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.resizeGutter(${JSON.stringify(gutterBeforeEq.splitPath)}, 120)`,
                );
                const skewedSnap = await getShellState();
                const skewedRatio = skewedSnap.gutters[0]?.ratio ?? 0.5;
                await evaluate<void>(chromeWc, 'window.tilde.equalizeSplits()');
                const equalizedSnap = await getShellState();
                const equalizedRatio = equalizedSnap.gutters[0]?.ratio ?? 0;
                equalizeOk =
                  Math.abs(skewedRatio - 0.5) > 0.04 && Math.abs(equalizedRatio - 0.5) < 0.01;

                const dirBeforeRotate = equalizedSnap.gutters[0]?.direction;
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.rotateSplit(${JSON.stringify(ergoPaneA.id)})`,
                );
                const rotatedSnap = await getShellState();
                const dirAfterRotate = rotatedSnap.gutters[0]?.direction;
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.rotateSplit(${JSON.stringify(ergoPaneA.id)})`,
                );
                const restoredRotateSnap = await getShellState();
                rotateOk = Boolean(
                  dirBeforeRotate &&
                    dirAfterRotate &&
                    dirAfterRotate !== dirBeforeRotate &&
                    restoredRotateSnap.gutters[0]?.direction === dirBeforeRotate,
                );
              }

              const beforeSwapSnap = await getShellState();
              const swapA = beforeSwapSnap.panes.find((p) => p.id === ergoPaneA.id);
              const swapB = beforeSwapSnap.panes.find((p) => p.id === ergoPaneB.id);
              if (swapA && swapB) {
                const dir =
                  swapB.rect.x > swapA.rect.x
                    ? 'right'
                    : swapB.rect.x < swapA.rect.x
                      ? 'left'
                      : swapB.rect.y > swapA.rect.y
                        ? 'down'
                        : 'up';
                const reverseDir =
                  dir === 'right'
                    ? 'left'
                    : dir === 'left'
                      ? 'right'
                      : dir === 'down'
                        ? 'up'
                        : 'down';
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.swapPane(${JSON.stringify(dir)}, ${JSON.stringify(ergoPaneA.id)})`,
                );
                const afterSwapSnap = await getShellState();
                const swappedA = afterSwapSnap.panes.find((p) => p.id === ergoPaneA.id);
                const swappedB = afterSwapSnap.panes.find((p) => p.id === ergoPaneB.id);
                swapOk = Boolean(
                  swappedA &&
                    swappedB &&
                    rectMatches(swappedA.rect, swapB.rect) &&
                    rectMatches(swappedB.rect, swapA.rect),
                );
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.swapPane(${JSON.stringify(reverseDir)}, ${JSON.stringify(ergoPaneA.id)})`,
                );
              }

              await evaluate<void>(
                chromeWc,
                `window.tilde.setTabPinned(${JSON.stringify(ergoTabId)}, true)`,
              );
              const pinnedTabSnap = await getShellState();
              await evaluate<void>(
                chromeWc,
                `window.tilde.setTabPinned(${JSON.stringify(ergoTabId)}, false)`,
              );
              const unpinnedTabSnap = await getShellState();
              tabPinnedOk = Boolean(
                pinnedTabSnap.tabs.find((t) => t.id === ergoTabId)?.pinned === true &&
                  unpinnedTabSnap.tabs.find((t) => t.id === ergoTabId)?.pinned !== true,
              );

              const beforeDupPane = await getShellState();
              const beforeDupPaneIds = new Set(beforeDupPane.panes.map((p) => p.id));
              await evaluate<void>(
                chromeWc,
                `window.tilde.duplicatePane(${JSON.stringify(ergoPaneA.id)})`,
              );
              const afterDupPane = await getShellState();
              const duplicatedPane = afterDupPane.panes.find((p) => !beforeDupPaneIds.has(p.id));
              duplicatePaneOk = Boolean(
                duplicatedPane &&
                  duplicatedPane.url === ergoUrlA &&
                  afterDupPane.panes.length === beforeDupPane.panes.length + 1,
              );
              if (duplicatedPane) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.closePane(${JSON.stringify(duplicatedPane.id)})`,
                );
              }

              const beforeDupTab = await getShellState();
              const beforeDupTabIds = new Set(beforeDupTab.tabs.map((t) => t.id));
              await evaluate<void>(
                chromeWc,
                `window.tilde.duplicateTab(${JSON.stringify(ergoTabId)})`,
              );
              const afterDupTab = await getShellState();
              const duplicatedTab = afterDupTab.tabs.find((t) => !beforeDupTabIds.has(t.id));
              duplicateTabOk = Boolean(
                duplicatedTab &&
                  afterDupTab.tabs.length === beforeDupTab.tabs.length + 1 &&
                  afterDupTab.panes.length === beforeDupTab.panes.length,
              );
              if (duplicatedTab) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.closeTab(${JSON.stringify(duplicatedTab.id)})`,
                );
              }
            }
          }
          await evaluate<void>(
            chromeWc,
            `window.tilde.closeTab(${JSON.stringify(ergoTabId)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.selectTab(${JSON.stringify(tabBeforeErgonomics)})`,
          );
          dailyDriverTilingErgonomics =
            zoomOnOk &&
            zoomOffOk &&
            equalizeOk &&
            rotateOk &&
            swapOk &&
            tabPinnedOk &&
            duplicatePaneOk &&
            duplicateTabOk;
            endSuite('core', coreT0);
          } // end core tiling ergonomics

          // 5b. Real sendInputEvent E2E keyboard navigation:
          //   - Ctrl+Tab / Ctrl+Shift+Tab tab cycling (with wrap-around) from live web pane
          //   - Cmd+1 / Cmd+2 / Cmd+9 tab jump (and out-of-range digit no-op)
          //   - Opt+Cmd+Left/Right/Up/Down directional pane focus in an asymmetric 3-pane split
          //     proving closest + most overlapping selection & real native WebContents focus transfer
          if (hasSuite('navigation')) {
            const navT0 = beginSuite('navigation');
          log('daily-driver: 5b keyboard navigation E2E (sendInputEvent)');
          const navSavedTabId = (await getShellState()).activeTabId;
          const navSavedTabBarMode = (await getShellState()).tabBarMode;
          // Simulate focused host predicate without showing any OS window or stealing focus,
          // matching silent E2E conventions so focusPaneView() exercises real WebContents focus.
          const navWinObj = mainWindow.window as unknown as { isFocused: () => boolean };
          const navOrigIsFocused = navWinObj.isFocused.bind(mainWindow.window);
          const navHadOwnIsFocused = Object.prototype.hasOwnProperty.call(navWinObj, 'isFocused');
          navWinObj.isFocused = () => true;
          await evaluate<void>(chromeWc, "window.tilde.setTabBarMode('top')");
          await delay(40);
          const navTempTabs: string[] = [];
          try {
            // Ensure at least 3 tabs exist in top-bar order for wrap-around and Cmd+1/2/9 checks.
            const snapBeforeNavTabs = await getShellState();
            const neededTabs = Math.max(2, 3 - snapBeforeNavTabs.tabs.length);
            for (let i = 0; i < neededTabs; i += 1) {
              const beforeIds = new Set((await getShellState()).tabs.map((t) => t.id));
              await evaluate<void>(
                chromeWc,
                `window.tilde.createTab(${JSON.stringify({ url: i % 2 === 0 ? alphaUrl : betaUrl })})`,
              );
              await delay(40);
              const afterSnap = await getShellState();
              const created = afterSnap.tabs.find((t) => !beforeIds.has(t.id));
              if (created) navTempTabs.push(created.id);
            }
            const navTabSnap = await getShellState();
            const navTabIds = navTabSnap.tabs.map((t) => t.id);

            const sendShortcut = (
              targetWc: WebContents,
              keyCode: string,
              modifiers: Array<'control' | 'shift' | 'meta' | 'alt'>,
            ): void => {
              targetWc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
              targetWc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
            };

            const activeLivePaneWc = async (): Promise<{
              paneId: string;
              wc: WebContents | null;
            }> => {
              const s = await getShellState();
              const paneId = s.activePaneId;
              const wc = paneId ? await waitForPaneWebContents(mainWindow!, paneId, 3000) : null;
              return { paneId, wc };
            };

            // Start on first tab with live web pane focused.
            await evaluate<void>(
              chromeWc,
              `window.tilde.selectTab(${JSON.stringify(navTabIds[0])})`,
            );
            await delay(60);
            let cur = await activeLivePaneWc();
            if (cur.paneId) mainWindow.paneViews.focusPaneView(cur.paneId);
            await delay(40);

            // Ctrl+Tab: tab[0] -> tab[1]
            let ctrlTabForwardOk = false;
            let ctrlTabWrapForwardOk = false;
            let ctrlShiftTabWrapBackOk = false;
            let ctrlShiftTabBackOk = false;
            let cmd1Ok = false;
            let cmd2Ok = false;
            let cmd9LastOk = false;
            let cmdOutOfRangeNoopOk = false;
            let tabSwitchFocusOk = false;
            const requireOsWcFocus = allowVisibleWindows && mainWindow.window.isVisible();

            if (cur.wc && navTabIds.length >= 3) {
              sendShortcut(cur.wc, 'Tab', ['control']);
              ctrlTabForwardOk = await waitForAsync(
                async () => (await getShellState()).activeTabId === navTabIds[1],
                2000,
                30,
              );
              const tab1State = await getShellState();
              tabSwitchFocusOk = Boolean(
                tab1State.activePaneId &&
                  mainWindow.paneViews.getPaneActivity(tab1State.activePaneId)?.isFocused === true &&
                  mainWindow.paneViews.getPendingFocusPaneId() === null &&
                  (!requireOsWcFocus ||
                    mainWindow.paneViews.isPaneFocused(tab1State.activePaneId) === true),
              );

              // Jump to last tab via Cmd+9 from live web pane
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, '9', ['meta']);
                cmd9LastOk = await waitForAsync(
                  async () =>
                    (await getShellState()).activeTabId === navTabIds[navTabIds.length - 1],
                  2000,
                  30,
                );
              }

              // Ctrl+Tab from last tab wraps to first tab
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, 'Tab', ['control']);
                ctrlTabWrapForwardOk = await waitForAsync(
                  async () => (await getShellState()).activeTabId === navTabIds[0],
                  2000,
                  30,
                );
              }

              // Ctrl+Shift+Tab from first tab wraps back to last tab
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, 'Tab', ['control', 'shift']);
                ctrlShiftTabWrapBackOk = await waitForAsync(
                  async () =>
                    (await getShellState()).activeTabId === navTabIds[navTabIds.length - 1],
                  2000,
                  30,
                );
              }

              // Ctrl+Shift+Tab from last tab moves to second-to-last tab
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, 'Tab', ['control', 'shift']);
                ctrlShiftTabBackOk = await waitForAsync(
                  async () =>
                    (await getShellState()).activeTabId === navTabIds[navTabIds.length - 2],
                  2000,
                  30,
                );
              }

              // Cmd+1 jumps to 1st tab
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, '1', ['meta']);
                cmd1Ok = await waitForAsync(
                  async () => (await getShellState()).activeTabId === navTabIds[0],
                  2000,
                  30,
                );
              }

              // Cmd+2 jumps to 2nd tab
              cur = await activeLivePaneWc();
              if (cur.wc) {
                sendShortcut(cur.wc, '2', ['meta']);
                cmd2Ok = await waitForAsync(
                  async () => (await getShellState()).activeTabId === navTabIds[1],
                  2000,
                  30,
                );
              }

              // Out-of-range digit (when < 8 tabs) is a clean no-op
              cur = await activeLivePaneWc();
              if (cur.wc && navTabIds.length < 8) {
                const outOfRangeDigit = String(navTabIds.length + 1);
                sendShortcut(cur.wc, outOfRangeDigit, ['meta']);
                await delay(100);
                cmdOutOfRangeNoopOk = (await getShellState()).activeTabId === navTabIds[1];
              } else {
                cmdOutOfRangeNoopOk = true;
              }
            }

            // Directional pane focus (Opt+Cmd+Arrow) in an asymmetric 3-pane split layout:
            // Left pane (full height) bordering Top-Right (~70% height) and Bottom-Right (~30% height).
            let asymmetricLayoutOk = false;
            let optCmdRightPicksLargerOverlapOk = false;
            let optCmdDownOk = false;
            let optCmdUpOk = false;
            let optCmdLeftOk = false;
            let nativeFocusTransferOk = false;
            const focusDiagnostics: Record<string, unknown> = {};

            const beforeSplitTabIds = new Set((await getShellState()).tabs.map((t) => t.id));
            await evaluate<void>(
              chromeWc,
              `window.tilde.createTab(${JSON.stringify({ url: alphaUrl })})`,
            );
            await delay(60);
            const splitTabSnap0 = await getShellState();
            const navSplitTabId = splitTabSnap0.tabs.find((t) => !beforeSplitTabIds.has(t.id))?.id;
            if (navSplitTabId) navTempTabs.push(navSplitTabId);
            const paneLeft = splitTabSnap0.panes[0];

            if (paneLeft) {
              await evaluate<void>(
                chromeWc,
                `window.tilde.splitPane(${JSON.stringify(paneLeft.id)}, 'right', ${JSON.stringify(betaUrl)})`,
              );
              await delay(60);
              const snap2 = await getShellState();
              const paneTopRight = snap2.panes.find((p) => p.id !== paneLeft.id);
              if (paneTopRight) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.splitPane(${JSON.stringify(paneTopRight.id)}, 'bottom', ${JSON.stringify(alphaUrl)})`,
                );
                await delay(60);
                const snap3 = await getShellState();
                const paneBotRight = snap3.panes.find(
                  (p) => p.id !== paneLeft.id && p.id !== paneTopRight.id,
                );
                const verticalGutter = snap3.gutters.find((g) => g.direction === 'vertical');
                if (paneBotRight && verticalGutter) {
                  // Resize vertical gutter downward so Top-Right is much taller (~70%) than Bottom-Right (~30%).
                  await evaluate<void>(
                    chromeWc,
                    `window.tilde.resizeGutter(${JSON.stringify(verticalGutter.splitPath)}, 140)`,
                  );
                  await delay(60);
                  const asymSnap = await getShellState();
                  const asymLeft = asymSnap.panes.find((p) => p.id === paneLeft.id);
                  const asymTopR = asymSnap.panes.find((p) => p.id === paneTopRight.id);
                  const asymBotR = asymSnap.panes.find((p) => p.id === paneBotRight.id);
                  asymmetricLayoutOk = Boolean(
                    asymLeft &&
                      asymTopR &&
                      asymBotR &&
                      asymTopR.rect.height > asymBotR.rect.height + 60,
                  );

                  const leftWc = await waitForPaneWebContents(mainWindow, paneLeft.id, 3000);
                  const topRWc = await waitForPaneWebContents(mainWindow, paneTopRight.id, 3000);
                  const botRWc = await waitForPaneWebContents(mainWindow, paneBotRight.id, 3000);

                  if (leftWc && topRWc && botRWc) {
                    // Focus Bottom-Right first so it is more recently focused than Top-Right,
                    // then focus Left so Opt+Cmd+Right must prove larger-overlap beats MRU.
                    await evaluate<void>(
                      chromeWc,
                      `window.tilde.focusPane(${JSON.stringify(paneBotRight.id)})`,
                    );
                    mainWindow.paneViews.focusPaneView(paneBotRight.id);
                    await delay(30);
                    await evaluate<void>(
                      chromeWc,
                      `window.tilde.focusPane(${JSON.stringify(paneLeft.id)})`,
                    );
                    mainWindow.paneViews.focusPaneView(paneLeft.id);
                    await delay(50);

                    // Opt+Cmd+Right from Left -> picks Top-Right (larger overlap, even though Bot-Right was MRU)
                    sendShortcut(leftWc, 'Right', ['meta', 'alt']);
                    optCmdRightPicksLargerOverlapOk = await waitForAsync(
                      async () => (await getShellState()).activePaneId === paneTopRight.id,
                      2000,
                      30,
                    );
                    const focusAfterRight = Boolean(
                      mainWindow.paneViews.getPaneActivity(paneTopRight.id)?.isFocused === true &&
                        mainWindow.paneViews.getPaneActivity(paneLeft.id)?.isFocused === false &&
                        mainWindow.paneViews.getPendingFocusPaneId() === null &&
                        (!requireOsWcFocus ||
                          (mainWindow.paneViews.isPaneFocused(paneTopRight.id) === true &&
                            mainWindow.paneViews.isPaneFocused(paneLeft.id) === false)) &&
                        mainWindow.paneViews.getWebContents(paneTopRight.id) === topRWc,
                    );
                    focusDiagnostics.afterRight = {
                      activityFocused:
                        mainWindow.paneViews.getPaneActivity(paneTopRight.id)?.isFocused,
                      wcFocused: mainWindow.paneViews.isPaneFocused(paneTopRight.id),
                    };

                    // Opt+Cmd+Down from Top-Right -> moves to Bottom-Right
                    sendShortcut(topRWc, 'Down', ['meta', 'alt']);
                    optCmdDownOk = await waitForAsync(
                      async () => (await getShellState()).activePaneId === paneBotRight.id,
                      2000,
                      30,
                    );
                    const focusAfterDown = Boolean(
                      mainWindow.paneViews.getPaneActivity(paneBotRight.id)?.isFocused === true &&
                        mainWindow.paneViews.getPaneActivity(paneTopRight.id)?.isFocused === false &&
                        mainWindow.paneViews.getPendingFocusPaneId() === null &&
                        (!requireOsWcFocus ||
                          (mainWindow.paneViews.isPaneFocused(paneBotRight.id) === true &&
                            mainWindow.paneViews.isPaneFocused(paneTopRight.id) === false)),
                    );

                    // Opt+Cmd+Up from Bottom-Right -> moves back to Top-Right
                    sendShortcut(botRWc, 'Up', ['meta', 'alt']);
                    optCmdUpOk = await waitForAsync(
                      async () => (await getShellState()).activePaneId === paneTopRight.id,
                      2000,
                      30,
                    );
                    const focusAfterUp = Boolean(
                      mainWindow.paneViews.getPaneActivity(paneTopRight.id)?.isFocused === true &&
                        mainWindow.paneViews.getPaneActivity(paneBotRight.id)?.isFocused === false &&
                        mainWindow.paneViews.getPendingFocusPaneId() === null &&
                        (!requireOsWcFocus ||
                          (mainWindow.paneViews.isPaneFocused(paneTopRight.id) === true &&
                            mainWindow.paneViews.isPaneFocused(paneBotRight.id) === false)),
                    );

                    // Opt+Cmd+Left from Top-Right -> moves back to Left
                    sendShortcut(topRWc, 'Left', ['meta', 'alt']);
                    optCmdLeftOk = await waitForAsync(
                      async () => (await getShellState()).activePaneId === paneLeft.id,
                      2000,
                      30,
                    );
                    const focusAfterLeft = Boolean(
                      mainWindow.paneViews.getPaneActivity(paneLeft.id)?.isFocused === true &&
                        mainWindow.paneViews.getPaneActivity(paneTopRight.id)?.isFocused === false &&
                        mainWindow.paneViews.getPendingFocusPaneId() === null &&
                        (!requireOsWcFocus ||
                          (mainWindow.paneViews.isPaneFocused(paneLeft.id) === true &&
                            mainWindow.paneViews.isPaneFocused(paneTopRight.id) === false)),
                    );

                    nativeFocusTransferOk =
                      focusAfterRight && focusAfterDown && focusAfterUp && focusAfterLeft;
                  }
                }
              }
            }

            keyboardNavigationE2e = Boolean(
              ctrlTabForwardOk &&
                ctrlTabWrapForwardOk &&
                ctrlShiftTabWrapBackOk &&
                ctrlShiftTabBackOk &&
                cmd1Ok &&
                cmd2Ok &&
                cmd9LastOk &&
                cmdOutOfRangeNoopOk &&
                tabSwitchFocusOk &&
                asymmetricLayoutOk &&
                optCmdRightPicksLargerOverlapOk &&
                optCmdDownOk &&
                optCmdUpOk &&
                optCmdLeftOk &&
                nativeFocusTransferOk,
            );
            keyboardNavigationE2eReport = {
              ok: keyboardNavigationE2e,
              ctrlTabForwardOk,
              ctrlTabWrapForwardOk,
              ctrlShiftTabWrapBackOk,
              ctrlShiftTabBackOk,
              cmd1Ok,
              cmd2Ok,
              cmd9LastOk,
              cmdOutOfRangeNoopOk,
              tabSwitchFocusOk,
              asymmetricLayoutOk,
              optCmdRightPicksLargerOverlapOk,
              optCmdDownOk,
              optCmdUpOk,
              optCmdLeftOk,
              nativeFocusTransferOk,
              focusDiagnostics,
            };

            // 5c. Top tab bar horizontal scrolling E2E (real mouseWheel sendInputEvent)
            log('daily-driver: 5c top tab bar horizontal scrolling E2E');
            const scrollTempTabs: string[] = [];
            let chromeFocusEmulationAttached = false;
            let overflowDetectedOk = false;
            let activeEndRevealedOk = false;
            let activeStartRevealedOk = false;
            let wheelHorizLeftOk = false;
            let wheelHorizRightOk = false;
            let wheelVertLeftOk = false;
            let wheelVertRightOk = false;
            let overflowClearedOk = false;
            const scrollDiagnostics: Record<string, unknown> = {};
            try {
              // Enable hidden-window focus emulation on chromeView so Chromium's compositor
              // pumps BeginMainFrames for real sendInputEvent({ type: 'mouseWheel' }) without
              // showing any OS window.
              try {
                if (!chromeWc.debugger.isAttached()) {
                  chromeWc.debugger.attach('1.3');
                  chromeFocusEmulationAttached = true;
                }
                await chromeWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
                  enabled: true,
                });
                await delay(40);
              } catch {
                // ignore if debugger unavailable
              }
              type TopTabsMetrics = {
                scrollWidth: number;
                clientWidth: number;
                scrollLeft: number;
                hasOverflowClass: boolean;
                appRegion: string;
                stripRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
                activeTabRect: { left: number; right: number; top: number; bottom: number } | null;
                pillPoint: { x: number; y: number } | null;
                gapPoint: { x: number; y: number } | null;
                tabCount: number;
              };
              const readTopTabsMetrics = (): Promise<TopTabsMetrics | null> =>
                evaluate<TopTabsMetrics | null>(
                  chromeWc,
                  `(() => {
                    const strip = document.querySelector('.top-tabs');
                    if (!strip) return null;
                    const cs = getComputedStyle(strip);
                    const appRegion = (cs.getPropertyValue('-webkit-app-region') || cs.webkitAppRegion || '').trim();
                    const sr = strip.getBoundingClientRect();
                    const active = strip.querySelector('[role="tab"][aria-selected="true"]');
                    const ar = active ? active.getBoundingClientRect() : null;
                    const tabs = Array.from(strip.querySelectorAll('[role="tab"]'));
                    const visibleRects = tabs
                      .map((el) => el.getBoundingClientRect())
                      .filter((r) => r.right > sr.left + 8 && r.left < sr.right - 8);
                    let pillPoint = null;
                    for (const r of visibleRects) {
                      const visLeft = Math.max(r.left, sr.left + 4);
                      const visRight = Math.min(r.right, sr.right - 4);
                      if (visRight - visLeft >= 24) {
                        pillPoint = { x: Math.round((visLeft + visRight) / 2), y: Math.round((sr.top + sr.bottom) / 2) };
                        break;
                      }
                    }
                    let gapPoint = null;
                    for (let i = 0; i < visibleRects.length - 1; i += 1) {
                      const a = visibleRects[i];
                      const b = visibleRects[i + 1];
                      const midX = (a.right + b.left) / 2;
                      if (b.left > a.right && midX > sr.left + 4 && midX < sr.right - 4) {
                        gapPoint = { x: Math.round(midX), y: Math.round((sr.top + sr.bottom) / 2) };
                        break;
                      }
                    }
                    return {
                      scrollWidth: strip.scrollWidth,
                      clientWidth: strip.clientWidth,
                      scrollLeft: strip.scrollLeft,
                      hasOverflowClass: strip.classList.contains('is-overflowing'),
                      appRegion,
                      stripRect: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, width: sr.width, height: sr.height },
                      activeTabRect: ar ? { left: ar.left, right: ar.right, top: ar.top, bottom: ar.bottom } : null,
                      pillPoint,
                      gapPoint,
                      tabCount: tabs.length,
                    };
                  })()`,
                );

              const sendWheelSteps = async (
                point: { x: number; y: number },
                deltaX: number,
                deltaY: number,
                steps = 4,
              ): Promise<void> => {
                chromeWc.sendInputEvent({
                  type: 'mouseMove',
                  x: point.x,
                  y: point.y,
                });
                await delay(20);
                for (let s = 0; s < steps; s += 1) {
                  chromeWc.sendInputEvent({
                    type: 'mouseWheel',
                    x: point.x,
                    y: point.y,
                    deltaX,
                    deltaY,
                    canScroll: true,
                  });
                  await delay(25);
                }
              };

              const beforeScrollSnap = await getShellState();
              const targetScrollTabCount = Math.max(14, beforeScrollSnap.tabs.length + 10);
              const tabsToCreate = Math.max(0, targetScrollTabCount - beforeScrollSnap.tabs.length);
              for (let i = 0; i < tabsToCreate; i += 1) {
                const beforeIds = new Set((await getShellState()).tabs.map((t) => t.id));
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.createTab(${JSON.stringify({ url: i % 2 === 0 ? alphaUrl : betaUrl })})`,
                );
                await delay(25);
                const afterSnap = await getShellState();
                const created = afterSnap.tabs.find((t) => !beforeIds.has(t.id));
                if (created) scrollTempTabs.push(created.id);
              }

              // Wait for overflow state and active end-tab auto-reveal
              overflowDetectedOk = await waitForAsync(async () => {
                const m = await readTopTabsMetrics();
                return Boolean(
                  m &&
                    m.scrollWidth > m.clientWidth + 1 &&
                    m.hasOverflowClass &&
                    m.appRegion === 'no-drag',
                );
              }, 3000, 40);

              const afterOpenMetrics = await readTopTabsMetrics();
              scrollDiagnostics.afterOpen = afterOpenMetrics;
              activeEndRevealedOk = Boolean(
                afterOpenMetrics &&
                  afterOpenMetrics.scrollLeft > 0 &&
                  afterOpenMetrics.activeTabRect &&
                  afterOpenMetrics.activeTabRect.left >= afterOpenMetrics.stripRect.left - 1 &&
                  afterOpenMetrics.activeTabRect.right <= afterOpenMetrics.stripRect.right + 1,
              );

              // Selecting the first tab scrolls it into view; selecting the last tab scrolls back to the end
              const allScrollTabIds = (await getShellState()).tabs.map((t) => t.id);
              const firstScrollTabId = allScrollTabIds[0];
              const lastScrollTabId = allScrollTabIds[allScrollTabIds.length - 1];
              if (firstScrollTabId && lastScrollTabId && firstScrollTabId !== lastScrollTabId) {
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.selectTab(${JSON.stringify(firstScrollTabId)})`,
                );
                activeStartRevealedOk = await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(
                    m &&
                      m.activeTabRect &&
                      m.activeTabRect.left >= m.stripRect.left - 1 &&
                      m.activeTabRect.right <= m.stripRect.right + 1 &&
                      m.scrollLeft < (afterOpenMetrics?.scrollLeft ?? 1),
                  );
                }, 2000, 40);

                // Jump back to last tab so we start near the far right end for wheel tests
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.selectTab(${JSON.stringify(lastScrollTabId)})`,
                );
                await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(m && m.scrollLeft > 40);
                }, 2000, 40);
              }

              // 1) Horizontal mouseWheel (deltaX) over a tab pill -> scroll left (scrollLeft decreases)
              const mBeforeHLeft = await readTopTabsMetrics();
              if (mBeforeHLeft?.pillPoint && mBeforeHLeft.scrollLeft > 0) {
                await sendWheelSteps(mBeforeHLeft.pillPoint, 120, 0);
                wheelHorizLeftOk = await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(m && m.scrollLeft < mBeforeHLeft.scrollLeft - 5);
                }, 2000, 40);
              }
              const mAfterHLeft = await readTopTabsMetrics();
              scrollDiagnostics.afterHorizLeft = mAfterHLeft;

              // 2) Horizontal mouseWheel (deltaX) over an inter-tab gap -> scroll right (scrollLeft increases)
              if (mAfterHLeft?.gapPoint) {
                await sendWheelSteps(mAfterHLeft.gapPoint, -120, 0);
                wheelHorizRightOk = await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(m && m.scrollLeft > mAfterHLeft.scrollLeft + 5);
                }, 2000, 40);
              }
              const mAfterHRight = await readTopTabsMetrics();
              scrollDiagnostics.afterHorizRight = mAfterHRight;

              // 3) Vertical mouseWheel (deltaY) over an inter-tab gap -> scroll left (scrollLeft decreases)
              if (mAfterHRight?.gapPoint && mAfterHRight.scrollLeft > 0) {
                await sendWheelSteps(mAfterHRight.gapPoint, 0, 120);
                wheelVertLeftOk = await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(m && m.scrollLeft < mAfterHRight.scrollLeft - 5);
                }, 2000, 40);
              }
              const mAfterVLeft = await readTopTabsMetrics();
              scrollDiagnostics.afterVertLeft = mAfterVLeft;

              // 4) Vertical mouseWheel (deltaY) over a tab pill -> scroll right (scrollLeft increases)
              if (mAfterVLeft?.pillPoint) {
                await sendWheelSteps(mAfterVLeft.pillPoint, 0, -120);
                wheelVertRightOk = await waitForAsync(async () => {
                  const m = await readTopTabsMetrics();
                  return Boolean(m && m.scrollLeft > mAfterVLeft.scrollLeft + 5);
                }, 2000, 40);
              }
              scrollDiagnostics.afterVertRight = await readTopTabsMetrics();

              // Close extra scroll tabs and verify .is-overflowing clears (restoring -webkit-app-region: drag)
              while (scrollTempTabs.length > 0) {
                const id = scrollTempTabs.pop()!;
                await evaluate<void>(chromeWc, `window.tilde.closeTab(${JSON.stringify(id)})`);
              }
              overflowClearedOk = await waitForAsync(async () => {
                const m = await readTopTabsMetrics();
                return Boolean(
                  m &&
                    m.scrollWidth <= m.clientWidth + 1 &&
                    !m.hasOverflowClass &&
                    m.appRegion === 'drag',
                );
              }, 3000, 40);
              scrollDiagnostics.afterClose = await readTopTabsMetrics();
            } finally {
              while (scrollTempTabs.length > 0) {
                const id = scrollTempTabs.pop()!;
                await evaluate<void>(chromeWc, `window.tilde.closeTab(${JSON.stringify(id)})`);
              }
              try {
                if (!chromeWc.isDestroyed() && chromeWc.debugger.isAttached()) {
                  await chromeWc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
                    enabled: false,
                  });
                  if (chromeFocusEmulationAttached) {
                    chromeWc.debugger.detach();
                  }
                }
              } catch {
                // ignore
              }
            }

            topTabBarHorizontalScrollE2e = Boolean(
              overflowDetectedOk &&
                activeEndRevealedOk &&
                activeStartRevealedOk &&
                wheelHorizLeftOk &&
                wheelHorizRightOk &&
                wheelVertLeftOk &&
                wheelVertRightOk &&
                overflowClearedOk,
            );
            topTabBarHorizontalScrollE2eReport = {
              ok: topTabBarHorizontalScrollE2e,
              overflowDetectedOk,
              activeEndRevealedOk,
              activeStartRevealedOk,
              wheelHorizLeftOk,
              wheelHorizRightOk,
              wheelVertLeftOk,
              wheelVertRightOk,
              overflowClearedOk,
              scrollDiagnostics,
            };

            // 5d. Hard Reload Pane (⇧⌘R & bridge reloadPane({ ignoreCache: true }))
            //     verifies HTTP cache bypass (Cache-Control: public, max-age=3600 + ETag)
            //     updates DOM cleanly from Hit #1 -> #2 (⇧⌘R) -> #3 (bridge ignoreCache).
            log('daily-driver: 5d hard reload cache bypass E2E (⇧⌘R & bridge)');
            const hardReloadUrl = `${baseUrl}/hard-reload-cache-test`;
            const beforeHrTabIds = new Set((await getShellState()).tabs.map((t) => t.id));
            let hrTabId: string | null = null;
            let hrInitialHitOk = false;
            let hrShortcutHitOk = false;
            let hrShortcutBypassHeaderOk = false;
            let hrBridgeHitOk = false;
            let hrBridgeBypassHeaderOk = false;
            const hrDomHits: Array<string | null> = [];
            try {
              await evaluate<void>(
                chromeWc,
                `window.tilde.createTab(${JSON.stringify({ url: hardReloadUrl })})`,
              );
              await waitForAsync(async () => {
                const s = await getShellState();
                const created = s.tabs.find((t) => !beforeHrTabIds.has(t.id));
                if (created) {
                  hrTabId = created.id;
                  return true;
                }
                return false;
              }, 3000, 40);

              const hrSnap = await getShellState();
              const hrPaneId = hrSnap.activePaneId;
              const hrWc = hrPaneId
                ? await waitForPaneWebContents(mainWindow!, hrPaneId, 4000)
                : null;

              const readCacheHitAttr = async (wc: WebContents): Promise<string | null> => {
                try {
                  const val = await wc.executeJavaScript(
                    `document.getElementById('cache-hit')?.getAttribute('data-hit') ?? null`,
                    true,
                  );
                  return typeof val === 'string' ? val : null;
                } catch {
                  return null;
                }
              };

              if (hrPaneId && hrWc) {
                // 1. Initial load fetches hit #1
                hrInitialHitOk = await waitForAsync(async () => {
                  if (hrWc.isLoading()) return false;
                  const hitAttr = await readCacheHitAttr(hrWc);
                  return hitAttr === '1' && hardReloadCacheHits.count === 1;
                }, 6000, 50);
                hrDomHits.push(await readCacheHitAttr(hrWc));

                // 2. Real ⇧⌘R keyboard input bypasses HTTP cache -> hit #2
                mainWindow.paneViews.focusPaneView(hrPaneId);
                await delay(40);
                sendShortcut(hrWc, 'R', ['meta', 'shift']);
                hrShortcutHitOk = await waitForAsync(async () => {
                  if (hrWc.isLoading()) return false;
                  const hitAttr = await readCacheHitAttr(hrWc);
                  return hitAttr === '2' && hardReloadCacheHits.count === 2;
                }, 6000, 50);
                hrDomHits.push(await readCacheHitAttr(hrWc));
                const req2 = hardReloadCacheHits.requests[1];
                hrShortcutBypassHeaderOk = Boolean(
                  req2 &&
                    (req2.cacheControl.toLowerCase().includes('no-cache') ||
                      req2.pragma.toLowerCase().includes('no-cache')) &&
                    req2.ifNoneMatch === '',
                );

                // 3. Bridge reloadPane(paneId, { ignoreCache: true }) (⇧-click path) -> hit #3
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.reloadPane(${JSON.stringify(hrPaneId)}, { ignoreCache: true })`,
                );
                hrBridgeHitOk = await waitForAsync(async () => {
                  if (hrWc.isLoading()) return false;
                  const hitAttr = await readCacheHitAttr(hrWc);
                  return hitAttr === '3' && hardReloadCacheHits.count === 3;
                }, 6000, 50);
                hrDomHits.push(await readCacheHitAttr(hrWc));
                const req3 = hardReloadCacheHits.requests[2];
                hrBridgeBypassHeaderOk = Boolean(
                  req3 &&
                    (req3.cacheControl.toLowerCase().includes('no-cache') ||
                      req3.pragma.toLowerCase().includes('no-cache')) &&
                    req3.ifNoneMatch === '',
                );
              }
            } finally {
              if (hrTabId) {
                await evaluate<void>(chromeWc, `window.tilde.closeTab(${JSON.stringify(hrTabId)})`);
                await delay(40);
              }
            }

            hardReloadCacheBypassE2e = Boolean(
              hrInitialHitOk &&
                hrShortcutHitOk &&
                hrShortcutBypassHeaderOk &&
                hrBridgeHitOk &&
                hrBridgeBypassHeaderOk,
            );
            hardReloadCacheBypassE2eReport = {
              ok: hardReloadCacheBypassE2e,
              hrInitialHitOk,
              hrShortcutHitOk,
              hrShortcutBypassHeaderOk,
              hrBridgeHitOk,
              hrBridgeBypassHeaderOk,
              hrDomHits,
              serverHits: {
                count: hardReloadCacheHits.count,
                requests: [...hardReloadCacheHits.requests],
              },
            };
          } finally {
            if (navHadOwnIsFocused) {
              navWinObj.isFocused = navOrigIsFocused;
            } else {
              delete (navWinObj as unknown as { isFocused?: () => boolean }).isFocused;
            }
            for (const tempId of navTempTabs) {
              await evaluate<void>(chromeWc, `window.tilde.closeTab(${JSON.stringify(tempId)})`);
            }
            await evaluate<void>(
              chromeWc,
              `window.tilde.setTabBarMode(${JSON.stringify(navSavedTabBarMode)})`,
            );
            await evaluate<void>(
              chromeWc,
              `window.tilde.selectTab(${JSON.stringify(navSavedTabId)})`,
            );
            await delay(40);
          }
            endSuite('navigation', navT0);
          }

          // 6. Memory Saver: sleepPane discards WebContentsView, wakePane restores cleanly
          let sleptOk = false;
          let wokeOk = false;
          if (hasSuite('settings')) {
          log('daily-driver: 6/7 memory saver sleepPane & wakePane');
          await navigateAndWait(ddPaneB.id, betaUrl, 'Beta Design Spec');
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
          );
          await delay(40);
          const sleepWcBefore = mainWindow.paneViews.getWebContents(ddPaneB.id);
          const sleepViewBefore = mainWindow.paneViews.getHostView(ddPaneB.id);
          const sleepWcIdBefore = sleepWcBefore?.id ?? null;

          await evaluate<void>(
            chromeWc,
            `window.tilde.sleepPane(${JSON.stringify(ddPaneB.id)})`,
          );
          const sleptSnap = await getShellState();
          sleptOk = Boolean(
            sleepWcIdBefore !== null &&
              sleptSnap.panes.find((p) => p.id === ddPaneB.id)?.isSleeping === true &&
              mainWindow.paneViews.isSleeping(ddPaneB.id) === true &&
              mainWindow.paneViews.getView(ddPaneB.id) === null &&
              mainWindow.paneViews.getWebContents(ddPaneB.id) === null &&
              (!sleepViewBefore || !win.contentView.children.includes(sleepViewBefore)),
          );

          await evaluate<void>(
            chromeWc,
            `window.tilde.wakePane(${JSON.stringify(ddPaneB.id)})`,
          );
          const wokenWc = await waitForPaneWebContents(mainWindow, ddPaneB.id, 4000);
          const wokenLoaded = wokenWc
            ? await waitFor(
                () => !wokenWc.isLoading() && wokenWc.getURL() === betaUrl,
                6000,
                50,
              )
            : false;
          const wokenSnap = await getShellState();
          wokeOk = Boolean(
            wokenWc &&
              wokenLoaded &&
              wokenWc.id !== sleepWcIdBefore &&
              wokenSnap.panes.find((p) => p.id === ddPaneB.id)?.isSleeping !== true &&
              mainWindow.paneViews.isSleeping(ddPaneB.id) === false &&
              mainWindow.paneViews.isMounted(ddPaneB.id) === true,
          );
          postWakeAutoHideRadius11 =
            !paneCapabilities.borderRadiusSupported ||
            mainWindow.paneViews.getAppliedBorderRadius(ddPaneB.id) ===
              paneCapabilities.borderRadiusRadius;

          // Also verify sleep -> wake under pinned titlebars (paneHeaderAutoHide = false)
          // keeps radius === 0 on the recreated WebContentsView.
          await evaluate<void>(chromeWc, 'window.tilde.setPaneHeaderAutoHide(false)');
          await delay(40);
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.sleepPane(${JSON.stringify(ddPaneB.id)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.wakePane(${JSON.stringify(ddPaneB.id)})`,
          );
          await waitForPaneWebContents(mainWindow, ddPaneB.id, 4000);
          await delay(40);
          postWakePinnedRadiusZero =
            !paneCapabilities.borderRadiusSupported ||
            mainWindow.paneViews.getAppliedBorderRadius(ddPaneB.id) === 0;
          await evaluate<void>(chromeWc, 'window.tilde.setPaneHeaderAutoHide(true)');
          await delay(40);

          // And sleep -> wake on a floating pane (while autoHide=true) must wake with radius === 0.
          await evaluate<void>(
            chromeWc,
            `window.tilde.floatPane(${JSON.stringify(ddPaneB.id)}, ${JSON.stringify({ x: 220, y: 140, width: 460, height: 300 })})`,
          );
          await delay(40);
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.sleepPane(${JSON.stringify(ddPaneB.id)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.wakePane(${JSON.stringify(ddPaneB.id)})`,
          );
          await waitForPaneWebContents(mainWindow, ddPaneB.id, 4000);
          await delay(40);
          postWakeFloatingRadiusZero =
            !paneCapabilities.borderRadiusSupported ||
            mainWindow.paneViews.getAppliedBorderRadius(ddPaneB.id) === 0;
          await evaluate<void>(
            chromeWc,
            `window.tilde.dockFloatingPane(${JSON.stringify(ddPaneB.id)}, ${JSON.stringify(ddPaneA.id)}, 'right')`,
          );
          await delay(40);
          dailyDriverMemorySaver = sleptOk && wokeOk;
          endSuite('settings', settingsT0);
          }

          // 7. #settings and #top-popover top-layer WebContentsViews mount strictly above
          // all tiled and floating web panes and detach cleanly on close.
          let topPopoverIdleDetached = false;
          let topPopoverAboveAllPanes = false;
          let topPopoverUrlOk = false;
          let topPopoverRendered = false;
          let topPopoverDetachedOnClose = false;
          let topTabContextMenuOk = false;
          let topPaneDevToolsMenuOk = false;
          let topPaneOverflowMenuOk = false;
          let topTabBarOverflowMenuOk = false;
          let settingsIdleDetached = false;
          let settingsAboveAllPanes = false;
          let settingsUrlOk = false;
          let settingsRendered = false;
          let settingsDetachedOnClose = false;
          if (hasSuite('overlays') || hasSuite('autocomplete')) {
          log('daily-driver: 7/7 #settings & #top-popover top-layer overlays');
          await dismissAllToasts();
          const beforeOverlayIds = new Set((await getShellState()).panes.map((p) => p.id));
          await evaluate<void>(
            chromeWc,
            `window.tilde.splitPane(${JSON.stringify(ddPaneB.id)}, 'right', ${JSON.stringify(floatNoteUrl)})`,
          );
          const afterTempSplit = await getShellState();
          const tempFloatCandidate = afterTempSplit.panes.find((p) => !beforeOverlayIds.has(p.id));
          if (tempFloatCandidate) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.floatPane(${JSON.stringify(tempFloatCandidate.id)}, ${JSON.stringify({
                x: 240,
                y: 160,
                width: 420,
                height: 280,
              })})`,
            );
          }
          await delay(60);
          const overlayBaseSnap = await getShellState();
          const maxPaneViewChildIndex = (): number => {
            const children = win.contentView.children;
            const indices: number[] = [];
            for (const pane of overlayBaseSnap.panes) {
              const v = mainWindow?.paneViews.getHostView(pane.id) ?? null;
              if (v) indices.push(children.indexOf(v));
            }
            for (const fp of overlayBaseSnap.floatingPanes) {
              const webV = mainWindow?.paneViews.getHostView(fp.id) ?? null;
              const chromeV = mainWindow?.floatingChrome.getView(fp.id) ?? null;
              if (webV) indices.push(children.indexOf(webV));
              if (chromeV) indices.push(children.indexOf(chromeV));
            }
            return indices.length > 0 ? Math.max(...indices) : -1;
          };

          if (hasSuite('overlays')) {
          topPopoverIdleDetached = !mainWindow.topPopoverOverlay.isMounted();
          await evaluate<void>(
            chromeWc,
            `window.tilde.openTopPopover(${JSON.stringify({
              kind: 'site-info',
              paneId: ddPaneA.id,
              anchorRect: { x: 140, y: 48, width: 24, height: 24 },
              placement: 'below',
            })})`,
          );
          await delay(80);
          const topPopoverView = mainWindow.topPopoverOverlay.getView();
          const topPopoverWc = mainWindow.topPopoverOverlay.getWebContents();
          const topPopoverChildren = win.contentView.children;
          const topPopoverIdx = topPopoverView ? topPopoverChildren.indexOf(topPopoverView) : -1;
          topPopoverAboveAllPanes =
            topPopoverIdx > maxPaneViewChildIndex() && maxPaneViewChildIndex() > 0;
          topPopoverUrlOk = Boolean(topPopoverWc?.getURL().endsWith('#top-popover'));
          topPopoverRendered = topPopoverWc
            ? await waitForAsync(
                async () =>
                  evaluate<boolean>(
                    topPopoverWc,
                    "Boolean(document.querySelector('.tilde-top-popover-host[data-popover-kind=\"site-info\"]'))",
                  ),
                4000,
                50,
              )
            : false;
          await evaluate<void>(chromeWc, 'window.tilde.closeTopPopover()');
          await delay(50);
          topPopoverDetachedOnClose = Boolean(
            !mainWindow.topPopoverOverlay.isMounted() &&
              (!topPopoverView || !win.contentView.children.includes(topPopoverView)),
          );

          // Verify migrated shell menus (tab-context-menu, pane-devtools-menu, pane-overflow-menu, tabbar-overflow-menu)
          // mount strictly ABOVE all tiled and floating pane WebContentsViews and detach cleanly.
          const verifyTopMenuPopover = async (
            payload: Record<string, unknown>,
            expectedKind: string,
          ): Promise<boolean> => {
            await evaluate<void>(
              chromeWc,
              `window.tilde.openTopPopover(${JSON.stringify(payload)})`,
            );
            await delay(80);
            const view = mainWindow?.topPopoverOverlay.getView() ?? null;
            const wc = mainWindow?.topPopoverOverlay.getWebContents() ?? null;
            const children = win.contentView.children;
            const idx = view ? children.indexOf(view) : -1;
            const maxPaneIdx = maxPaneViewChildIndex();
            const aboveAllPanes = idx > maxPaneIdx && maxPaneIdx > 0;
            const rendered = wc
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      wc,
                      `Boolean(document.querySelector('.tilde-top-popover-host[data-popover-kind=${JSON.stringify(expectedKind)}] [role="menu"]'))`,
                    ),
                  4000,
                  50,
                )
              : false;
            await evaluate<void>(chromeWc, 'window.tilde.closeTopPopover()');
            await delay(50);
            const detached = Boolean(
              !mainWindow?.topPopoverOverlay.isMounted() &&
                (!view || !win.contentView.children.includes(view)),
            );
            return Boolean(aboveAllPanes && rendered && detached);
          };

          topTabContextMenuOk = await verifyTopMenuPopover(
            {
              kind: 'tab-context-menu',
              tabId: overlayBaseSnap.activeTabId,
              anchorRect: { x: 180, y: 24, width: 1, height: 1 },
              placement: 'top',
            },
            'tab-context-menu',
          );
          topPaneDevToolsMenuOk = await verifyTopMenuPopover(
            {
              kind: 'pane-devtools-menu',
              paneId: ddPaneA.id,
              anchorRect: { x: 420, y: 48, width: 24, height: 24 },
              placement: 'below',
            },
            'pane-devtools-menu',
          );
          topPaneOverflowMenuOk = await verifyTopMenuPopover(
            {
              kind: 'pane-overflow-menu',
              paneId: ddPaneA.id,
              anchorRect: { x: 448, y: 48, width: 24, height: 24 },
              placement: 'below',
            },
            'pane-overflow-menu',
          );
          topTabBarOverflowMenuOk = await verifyTopMenuPopover(
            {
              kind: 'tabbar-overflow-menu',
              anchorRect: { x: 1120, y: 8, width: 24, height: 24 },
              placement: 'top',
            },
            'tabbar-overflow-menu',
          );
          } // end overlays top-popover menus

          // Live URL autocomplete verification:
          // 1. Opening URL edit via focusActiveUrlBar keeps keyboard focus on .pane-url-input
          //    while #top-popover mounts strictly above all tiled & floating pane views.
          // 2. ArrowDown / ArrowUp keys in the URL input sync aria-selected rows in #top-popover.
          // 3. Escape closes #top-popover AND exits URL editing mode cleanly.
          // 4. Clicking a suggestion (while URL input blurs!) navigates the pane, exits edit mode,
          //    and detaches #top-popover cleanly.
          if (hasSuite('autocomplete')) {
            const acT0 = beginSuite('autocomplete');
            // Seed deterministic history, bookmark, and open-pane targets for autocomplete ranking.
            await navigateAndWait(ddPaneA.id, alphaUrl, 'Alpha Research Hub');
            await navigateAndWait(ddPaneB.id, betaUrl, 'Beta Design Spec');
            browsingStore?.recordVisit({ url: alphaUrl, title: 'Alpha Research Hub' });
            browsingStore?.recordVisit({ url: alphaNoteUrl, title: 'Alpha Plain Note' });
            browsingStore?.recordVisit({ url: betaUrl, title: 'Beta Design Spec' });
            if (browsingStore && !browsingStore.isBookmarked(alphaUrl)) {
              browsingStore.addBookmark({ url: alphaUrl, title: 'Alpha Research Hub' });
            }
            sharedCommandWc = sharedCommandWc ?? (await ensureCommandBarReady());
            const alphaSuggestions = await evaluate<UrlSuggestion[]>(
              chromeWc,
              `window.tilde.queryUrlSuggestions('Alpha', ${JSON.stringify(ddPaneA.id)})`,
            );
            const bmIdx = alphaSuggestions.findIndex(
              (s) => s.kind === 'bookmark' && s.url === alphaUrl,
            );
            const histIdx = alphaSuggestions.findIndex(
              (s) => s.kind === 'history' && s.url === alphaNoteUrl,
            );
            const zeroMatchSuggestions = await evaluate<UrlSuggestion[]>(
              chromeWc,
              `window.tilde.queryUrlSuggestions('zzz_no_match_omnibox_probe', ${JSON.stringify(ddPaneA.id)})`,
            );
            const searchPlacementOk =
              bmIdx === 0 &&
              alphaSuggestions[1]?.kind === 'search' &&
              zeroMatchSuggestions.length === 1 &&
              zeroMatchSuggestions[0]?.kind === 'search';
            const betaSuggestions = sharedCommandWc
              ? await evaluate<UrlSuggestion[]>(
                  sharedCommandWc,
                  "window.tildeCommand.queryUrlSuggestions('Beta')",
                )
              : [];
            const openPaneTop =
              betaSuggestions[0]?.kind === 'pane' && betaSuggestions[0]?.url === betaUrl;
            const directUrlSuggestions = await evaluate<UrlSuggestion[]>(
              chromeWc,
              "window.tilde.queryUrlSuggestions('example.com')",
            );
            const directUrlTop =
              directUrlSuggestions[0]?.kind === 'url' &&
              directUrlSuggestions[0]?.url === 'https://example.com';
            track2AutocompleteRanking = Boolean(
              bmIdx !== -1 &&
                histIdx !== -1 &&
                bmIdx < histIdx &&
                searchPlacementOk &&
                openPaneTop &&
                directUrlTop,
            );
          try {
            // Seed a fresh history entry (daily-driver 2/7 cleared recent history)
            // so autocomplete always has a concrete history row to click.
            browsingStore?.recordVisit({ url: alphaNoteUrl, title: 'Alpha Plain Note' });
            browsingStore?.recordVisit({ url: betaUrl, title: 'Beta Design Spec' });
            await delay(20);
            await evaluate<void>(
              chromeWc,
              `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
            );
            await delay(40);
            mainWindow.focusActiveUrlBar();

            const resolveUrlEditorWc = () =>
              mainWindow?.isPaneHeaderAutoHide()
                ? (mainWindow.header.getView()?.webContents ?? chromeWc)
                : chromeWc;

            const urlInputReady = await waitForAsync(
              async () =>
                evaluate<boolean>(
                  resolveUrlEditorWc(),
                  "Boolean(document.querySelector('.pane-url-input') && document.activeElement?.classList.contains('pane-url-input'))",
                ),
              4000,
              50,
            );
            const acView = mainWindow.topPopoverOverlay.getView();
            const acWc = mainWindow.topPopoverOverlay.getWebContents();
            const acIdx = acView ? win.contentView.children.indexOf(acView) : -1;
            const acAboveAllPanes = acIdx > maxPaneViewChildIndex() && maxPaneViewChildIndex() > 0;
            const acListRendered = acWc
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      acWc,
                      "Boolean(document.querySelectorAll('.tilde-top-popover-host[data-popover-kind=\"url-autocomplete\"] [role=\"option\"]').length >= 2)",
                    ),
                  4000,
                  50,
                )
              : false;
            const acNoSlopChrome = acWc
              ? await evaluate<boolean>(
                  acWc,
                  "document.querySelectorAll('.url-ac__footer, .url-ac__badge').length === 0",
                )
              : false;

            // ArrowDown -> index 0, ArrowDown -> index 1, ArrowUp -> index 0
            const readSelectedIdx = async (): Promise<number> => {
              if (!acWc) return -2;
              return evaluate<number>(
                acWc,
                "Array.from(document.querySelectorAll('.url-ac__item')).findIndex((el) => el.getAttribute('aria-selected') === 'true')",
              );
            };
            const editorWc1 = resolveUrlEditorWc();
            editorWc1.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
            editorWc1.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
            const acArrowDown0 = await waitForAsync(
              async () => (await readSelectedIdx()) === 0,
              3000,
              40,
            );
            editorWc1.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
            editorWc1.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
            const acArrowDown1 = await waitForAsync(
              async () => (await readSelectedIdx()) === 1,
              3000,
              40,
            );
            editorWc1.sendInputEvent({ type: 'keyDown', keyCode: 'Up' });
            editorWc1.sendInputEvent({ type: 'keyUp', keyCode: 'Up' });
            const acArrowUp0 = await waitForAsync(
              async () => (await readSelectedIdx()) === 0,
              3000,
              40,
            );

            // Escape closes #top-popover AND exits URL editing in chromeWc.
            editorWc1.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
            editorWc1.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
            const acEscClosed = await waitForAsync(
              async () => {
                if (mainWindow?.topPopoverOverlay.isMounted()) return false;
                const stillEditing = await evaluate<boolean>(
                  resolveUrlEditorWc(),
                  "Boolean(document.querySelector('.pane-url-input'))",
                );
                return !stillEditing;
              },
              3000,
              40,
            );

            // Re-open URL edit, filter for Alpha Plain Note (history entry), then simulate
            // real cross-view blur + pointerdown click in #top-popover and verify navigation.
            mainWindow.focusActiveUrlBar();
            const acReopened = await waitForAsync(
              async () =>
                evaluate<boolean>(
                  resolveUrlEditorWc(),
                  "Boolean(document.querySelector('.pane-url-input'))",
                ),
              3000,
              40,
            );
            if (acReopened) {
              await evaluate<void>(
                resolveUrlEditorWc(),
                `(() => {
                  const input = document.querySelector('.pane-url-input');
                  if (!input) return;
                  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
                  setter?.call(input, 'Alpha Plain Note');
                  input.dispatchEvent(new Event('input', { bubbles: true }));
                })()`,
              );
            }
            const acNoteOptionReady = acWc
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      acWc,
                      "Array.from(document.querySelectorAll('.url-ac__item[data-suggestion-kind=\"history\"]')).some((el) => (el.textContent || '').includes('Alpha Plain Note'))",
                    ),
                  4000,
                  50,
                )
              : false;

            let acClickNavigated = false;
            if (acNoteOptionReady && acWc) {
              // Blur the URL input first (mirroring macOS AppKit focus shift on mousedown),
              // then immediately dispatch pointerdown on the history row in #top-popover.
              await evaluate<void>(
                resolveUrlEditorWc(),
                "document.querySelector('.pane-url-input')?.blur()",
              );
              await evaluate<void>(
                acWc,
                `(() => {
                  const btn = Array.from(document.querySelectorAll('.url-ac__item[data-suggestion-kind="history"]'))
                    .find((el) => (el.textContent || '').includes('Alpha Plain Note'));
                  if (!btn) return;
                  btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
                })()`,
              );
              acClickNavigated = await waitForAsync(
                async () => {
                  const snap = await getShellState();
                  const pane = snap.panes.find((p) => p.id === ddPaneA.id);
                  const editing = await evaluate<boolean>(
                    resolveUrlEditorWc(),
                    "Boolean(document.querySelector('.pane-url-input'))",
                  );
                  return Boolean(
                    pane?.url === alphaNoteUrl &&
                      !mainWindow?.topPopoverOverlay.isMounted() &&
                      !editing,
                  );
                },
                4000,
                50,
              );
            }

            // 5. Multi-keystroke "n" -> "ne" + real mouseMove sweeps across "Switch to Tab"
            //    rows on the real built packages/ui bundle: verify row count never grows,
            //    at most 1 row is selected on every move, no stale "n"-only rows survive,
            //    duplicate-title Netflix history entries collapse, and 0 re-queries fire.
            let acHoverSweepOk = false;
            let acHoverSweepDetails: Record<string, unknown> = {};
            const originalActiveTabId = (await getShellState()).activeTabId;
            let multiPaneInactiveTabId: string | null = null;
            try {
              browsingStore?.recordVisit({
                url: 'https://www.netflix.com/',
                title: 'Netflix',
              });
              browsingStore?.recordVisit({
                url: 'https://www.netflix.com/browse',
                title: 'Netflix',
              });
              browsingStore?.recordVisit({
                url: 'https://www.netflix.com/jp-en/',
                title: 'Netflix Japan - Watch TV Shows Online, Watch Movies Online',
              });

              mainWindow.controller.createTab({ url: 'about:blank' });
              const tempSnap = mainWindow.controller.getSnapshot();
              multiPaneInactiveTabId = tempSnap.activeTabId;
              const ghPane1 = tempSnap.activePaneId;
              mainWindow.controller.renameTab(multiPaneInactiveTabId, 'Bebacaan');
              mainWindow.controller.setTabPinned(multiPaneInactiveTabId, true);
              mainWindow.controller.updatePaneMetadata(ghPane1, {
                title: 'Sign in to GitHub · GitHub',
                url: 'https://github.com/login',
              });
              const hnPane = mainWindow.controller.splitPane(ghPane1, 'right', 'about:blank');
              if (hnPane) {
                mainWindow.controller.updatePaneMetadata(hnPane, {
                  title: 'Hacker News',
                  url: 'https://news.ycombinator.com/',
                });
              }
              const ghPane2 = mainWindow.controller.splitPane(
                hnPane ?? ghPane1,
                'bottom',
                'about:blank',
              );
              if (ghPane2) {
                mainWindow.controller.updatePaneMetadata(ghPane2, {
                  title: 'Sign in to GitHub · GitHub',
                  url: 'https://github.com/session',
                });
              }

              mainWindow.controller.selectTab(originalActiveTabId);
              mainWindow.controller.focusPane(ddPaneA.id);
              await delay(80);

              const setDraftValue = async (val: string): Promise<void> => {
                await evaluate<void>(
                  resolveUrlEditorWc(),
                  `(() => {
                    const input = document.querySelector('.pane-url-input');
                    if (!input) return;
                    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
                    setter?.call(input, ${JSON.stringify(val)});
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                  })()`,
                );
              };

              type AcRowMetrics = {
                i: number;
                kind: string | null;
                selected: boolean;
                title: string;
                url: string;
                cx: number;
                cy: number;
              };
              const readAcRows = async (): Promise<AcRowMetrics[]> => {
                if (!acWc) return [];
                return evaluate<AcRowMetrics[]>(
                  acWc,
                  `Array.from(document.querySelectorAll('.url-ac__item')).map((el, i) => {
                    const r = el.getBoundingClientRect();
                    return {
                      i,
                      kind: el.getAttribute('data-suggestion-kind'),
                      selected: el.classList.contains('is-selected'),
                      title: el.querySelector('.url-ac__title')?.textContent || '',
                      url: el.querySelector('.url-ac__url')?.textContent || '',
                      cx: Math.round(r.left + r.width / 2),
                      cy: Math.round(r.top + r.height / 2),
                    };
                  })`,
                );
              };

              mainWindow.focusActiveUrlBar();
              const hoverInputReady = await waitForAsync(
                async () =>
                  evaluate<boolean>(
                    resolveUrlEditorWc(),
                    "Boolean(document.querySelector('.pane-url-input'))",
                  ),
                3000,
                40,
              );
              if (hoverInputReady && acWc) {
                await setDraftValue('n');
                await waitForAsync(async () => (await readAcRows()).length >= 3, 3000, 40);
                const rowsN = await readAcRows();
                const hoverAcPoint = async (cx: number, cy: number): Promise<void> => {
                  acWc.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
                  await evaluate<void>(
                    acWc,
                    `(() => {
                      const hit = document.elementFromPoint(${cx}, ${cy});
                      hit?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: ${cx}, clientY: ${cy} }));
                    })()`,
                  );
                };
                for (let pass = 0; pass < 2; pass += 1) {
                  for (const row of rowsN) {
                    await hoverAcPoint(row.cx, row.cy);
                    await delay(15);
                  }
                }

                await setDraftValue('ne');
                const neRowsReady = await waitForAsync(async () => {
                  const rows = await readAcRows();
                  return (
                    rows.some((r) => r.kind === 'tab' && r.title === 'Hacker News') &&
                    rows.some((r) => r.title === 'Netflix') &&
                    !rows.some((r) => r.title.includes('Sign in to GitHub'))
                  );
                }, 3000, 40);

                const rowsNeBefore = await readAcRows();
                const origQueryFn = mainWindow.queryUrlSuggestions.bind(mainWindow);
                let sweepQueryCalls = 0;
                mainWindow.queryUrlSuggestions = (q: string, ex?: string) => {
                  sweepQueryCalls += 1;
                  return origQueryFn(q, ex);
                };
                const errCountBefore = mainWindow.topPopoverOverlay.diagnostics.consoleErrors.length;
                let maxRowCount = rowsNeBefore.length;
                let minRowCount = rowsNeBefore.length;
                let maxSelectedCount = 0;
                let totalMoves = 0;
                const seenSelectedIndices = new Set<number>();

                try {
                  for (let pass = 0; pass < 6; pass += 1) {
                    const order =
                      pass % 2 === 0
                        ? rowsNeBefore.map((_, idx) => idx)
                        : rowsNeBefore.map((_, idx) => rowsNeBefore.length - 1 - idx);
                    for (const idx of order) {
                      const target = rowsNeBefore[idx]!;
                      await hoverAcPoint(target.cx, target.cy);
                      totalMoves += 1;
                      await delay(18);
                      const snap = await readAcRows();
                      if (snap.length > maxRowCount) maxRowCount = snap.length;
                      if (snap.length < minRowCount) minRowCount = snap.length;
                      const selected = snap.filter((r) => r.selected);
                      if (selected.length > maxSelectedCount) maxSelectedCount = selected.length;
                      for (const row of selected) seenSelectedIndices.add(row.i);
                    }
                  }
                } finally {
                  mainWindow.queryUrlSuggestions = origQueryFn;
                }

                const rowsNeAfter = await readAcRows();
                const netflixExactCount = rowsNeAfter.filter((r) => r.title === 'Netflix').length;
                const hasStaleGithub = rowsNeAfter.some((r) =>
                  r.title.includes('Sign in to GitHub'),
                );
                const hasSwitchToTab = rowsNeAfter.some(
                  (r) => r.kind === 'tab' && r.title === 'Hacker News',
                );
                const errCountDelta =
                  mainWindow.topPopoverOverlay.diagnostics.consoleErrors.length - errCountBefore;

                acHoverSweepOk = Boolean(
                  neRowsReady &&
                    totalMoves >= 20 &&
                    rowsNeBefore.length >= 3 &&
                    rowsNeBefore.length <= 8 &&
                    maxRowCount === rowsNeBefore.length &&
                    minRowCount === rowsNeBefore.length &&
                    rowsNeAfter.length === rowsNeBefore.length &&
                    maxSelectedCount <= 1 &&
                    seenSelectedIndices.size >= 2 &&
                    netflixExactCount === 1 &&
                    !hasStaleGithub &&
                    hasSwitchToTab &&
                    sweepQueryCalls === 0 &&
                    errCountDelta === 0,
                );
                acHoverSweepDetails = {
                  neRowsReady,
                  totalMoves,
                  initialCount: rowsNeBefore.length,
                  finalCount: rowsNeAfter.length,
                  maxRowCount,
                  minRowCount,
                  maxSelectedCount,
                  seenSelectedCount: seenSelectedIndices.size,
                  netflixExactCount,
                  hasStaleGithub,
                  hasSwitchToTab,
                  sweepQueryCalls,
                  errCountDelta,
                };
              }
            } finally {
              const edWc = resolveUrlEditorWc();
              edWc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
              edWc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
              await delay(60);
              if (multiPaneInactiveTabId) {
                mainWindow.controller.closeTab(multiPaneInactiveTabId);
              }
              mainWindow.controller.selectTab(originalActiveTabId);
              mainWindow.controller.focusPane(ddPaneA.id);
              await delay(40);
            }

            topUrlAutocompleteOk = Boolean(
              urlInputReady &&
                acAboveAllPanes &&
                acListRendered &&
                acNoSlopChrome &&
                acArrowDown0 &&
                acArrowDown1 &&
                acArrowUp0 &&
                acEscClosed &&
                acClickNavigated &&
                acHoverSweepOk,
            );
            if (!topUrlAutocompleteOk) {
              notes.push(
                `url-autocomplete smoke details: ${JSON.stringify({
                  urlInputReady,
                  acAboveAllPanes,
                  acListRendered,
                  acNoSlopChrome,
                  acArrowDown0,
                  acArrowDown1,
                  acArrowUp0,
                  acEscClosed,
                  acNoteOptionReady,
                  acClickNavigated,
                  acHoverSweepOk,
                  acHoverSweepDetails,
                })}`,
              );
            }
            // Restore ddPaneA back to alphaUrl for subsequent checks.
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(ddPaneA.id)}, ${JSON.stringify(alphaUrl)})`,
            );
            await delay(60);
          } catch (error) {
            notes.push(`url-autocomplete smoke failed: ${String(error)}`);
          }

          // -----------------------------------------------------------------
          // Live castLabs Electron E2E: Omnibox recommendation-first Return,
          // index-1 opt-in search, and inline prefix autocompletion (real
          // sendInputEvent keystrokes).
          // -----------------------------------------------------------------
          try {
            const omniboxFixtureUrl = `${ddOriginA}/alpha-note`;
            browsingStore?.recordVisit({
              url: 'https://www.youtube.com/',
              title: 'YouTube',
            });
            browsingStore?.recordVisit({
              url: omniboxFixtureUrl,
              title: 'Omnibox Target Guide',
            });
            await evaluate<void>(
              chromeWc,
              `window.tilde.focusPane(${JSON.stringify(ddPaneA.id)})`,
            );
            await delay(50);

            const resolveOmniboxEditorWc = () =>
              mainWindow?.isPaneHeaderAutoHide()
                ? (mainWindow.header.getView()?.webContents ?? chromeWc)
                : chromeWc;

            const sendRealText = async (targetWc: Electron.WebContents, text: string): Promise<void> => {
              for (const ch of text) {
                targetWc.sendInputEvent({ type: 'keyDown', keyCode: ch });
                targetWc.sendInputEvent({ type: 'char', keyCode: ch });
                targetWc.sendInputEvent({ type: 'keyUp', keyCode: ch });
                await delay(25);
              }
            };

            // Trigger ⌘L via real sendInputEvent on the active pane WebContents.
            const activePaneWcForCmdL = mainWindow.paneViews.getWebContents(ddPaneA.id) ?? chromeWc;
            activePaneWcForCmdL.sendInputEvent({
              type: 'keyDown',
              keyCode: 'l',
              modifiers: ['meta'],
            });
            activePaneWcForCmdL.sendInputEvent({
              type: 'keyUp',
              keyCode: 'l',
              modifiers: ['meta'],
            });

            const cmdLReady = await waitForAsync(
              async () =>
                evaluate<boolean>(
                  resolveOmniboxEditorWc(),
                  "Boolean(document.activeElement?.classList.contains('pane-url-input'))",
                ),
              4000,
              40,
            );

            // Type "youtu" using real sendInputEvent keystrokes.
            const editorWcOmnibox = resolveOmniboxEditorWc();
            await sendRealText(editorWcOmnibox, 'youtu');

            const readOmniboxInputState = async () =>
              evaluate<{
                value: string;
                start: number | null;
                end: number | null;
                activeClass: string;
              } | null>(
                editorWcOmnibox,
                `(() => {
                  const el = document.querySelector('.pane-url-input');
                  if (!(el instanceof HTMLInputElement)) return null;
                  return {
                    value: el.value,
                    start: el.selectionStart,
                    end: el.selectionEnd,
                    activeClass: document.activeElement?.className || '',
                  };
                })()`,
              );

            const inlineCompletedState = await waitForAsync(
              async () => {
                const inputState = await readOmniboxInputState();
                return Boolean(
                  inputState &&
                    inputState.value === 'youtube.com' &&
                    inputState.start === 5 &&
                    inputState.end === 11,
                );
              },
              4000,
              40,
            );
            const afterYoutuInputState = await readOmniboxInputState();
            const afterYoutuTopPopover = mainWindow.getTopPopoverState();
            const afterYoutuEditorFocused = editorWcOmnibox.isFocused();
            const afterYoutuPaneFocused = mainWindow.paneViews.isPaneFocused(ddPaneA.id);
            const acWcOmnibox = mainWindow.topPopoverOverlay.getWebContents();

            const youtuRows = acWcOmnibox
              ? await evaluate<
                  Array<{ kind: string | null; selected: boolean; title: string; url: string }>
                >(
                  acWcOmnibox,
                  `Array.from(document.querySelectorAll('.url-ac__item')).map((el) => ({
                    kind: el.getAttribute('data-suggestion-kind'),
                    selected: el.getAttribute('aria-selected') === 'true',
                    title: el.querySelector('.url-ac__title')?.textContent || '',
                    url: el.querySelector('.url-ac__url')?.textContent || '',
                  }))`,
                )
              : [];
            const row0IsYoutubeSelected = Boolean(
              youtuRows[0] &&
                youtuRows[0].selected &&
                youtuRows[0].kind !== 'search' &&
                youtuRows[0].url.includes('youtube.com'),
            );
            const row1IsOptInSearch = Boolean(
              youtuRows[1] &&
                !youtuRows[1].selected &&
                youtuRows[1].kind === 'search' &&
                youtuRows[1].title === 'youtu' &&
                youtuRows[1].url.includes('Google Search'),
            );

            // Backspace deletes inline completion cleanly without fighting / re-completing.
            editorWcOmnibox.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
            editorWcOmnibox.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
            const backspaceCleanOk = await waitForAsync(
              async () => {
                const st = await evaluate<{ value: string; start: number | null; end: number | null } | null>(
                  editorWcOmnibox,
                  `(() => {
                    const el = document.querySelector('.pane-url-input');
                    if (!(el instanceof HTMLInputElement)) return null;
                    return { value: el.value, start: el.selectionStart, end: el.selectionEnd };
                  })()`,
                );
                return Boolean(st && st.value === 'youtu' && st.start === 5 && st.end === 5);
              },
              3000,
              40,
            );

            // ArrowDown once moves selection 0 -> 1 (opt-in search), Return navigates to search URL for raw "youtu".
            editorWcOmnibox.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
            editorWcOmnibox.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
            const arrowDownSelectedSearch = acWcOmnibox
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      acWcOmnibox,
                      "document.querySelectorAll('.url-ac__item')[1]?.getAttribute('aria-selected') === 'true'",
                    ),
                  3000,
                  40,
                )
              : false;
            editorWcOmnibox.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
            editorWcOmnibox.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
            const arrowDownReturnSearched = await waitForAsync(
              async () => {
                const snap = await getShellState();
                const p = snap.panes.find((candidate) => candidate.id === ddPaneA.id);
                return Boolean(
                  p?.url === 'https://www.google.com/search?q=youtu' &&
                    !mainWindow?.topPopoverOverlay.isMounted(),
                );
              },
              4000,
              50,
            );

            // Now verify Return opens row 0 by default (no ArrowDown!) using local loopback recommendation.
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(ddPaneA.id)}, ${JSON.stringify(alphaUrl)})`,
            );
            await delay(80);
            mainWindow.focusActiveUrlBar();
            const returnDefaultInputReady = await waitForAsync(
              async () =>
                evaluate<boolean>(
                  resolveOmniboxEditorWc(),
                  "Boolean(document.activeElement?.classList.contains('pane-url-input'))",
                ),
              4000,
              40,
            );
            const editorWcOmnibox2 = resolveOmniboxEditorWc();
            await sendRealText(editorWcOmnibox2, 'omnibox');
            const acWcOmnibox2 = mainWindow.topPopoverOverlay.getWebContents();
            const omniboxRow0Ready = acWcOmnibox2
              ? await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      acWcOmnibox2,
                      `(() => {
                        const rows = Array.from(document.querySelectorAll('.url-ac__item'));
                        return Boolean(
                          rows[0]?.getAttribute('aria-selected') === 'true' &&
                            (rows[0]?.querySelector('.url-ac__title')?.textContent || '').includes('Omnibox Target Guide') &&
                            rows[1]?.getAttribute('data-suggestion-kind') === 'search' &&
                            (rows[1]?.querySelector('.url-ac__title')?.textContent || '') === 'omnibox',
                        );
                      })()`,
                    ),
                  4000,
                  40,
                )
              : false;
            editorWcOmnibox2.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
            editorWcOmnibox2.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
            const returnOpenedRow0 = await waitForAsync(
              async () => {
                const snap = await getShellState();
                const p = snap.panes.find((candidate) => candidate.id === ddPaneA.id);
                return Boolean(
                  p?.url === omniboxFixtureUrl && !mainWindow?.topPopoverOverlay.isMounted(),
                );
              },
              4000,
              50,
            );

            omniboxRecommendationFirstE2eOk = Boolean(
              cmdLReady &&
                inlineCompletedState &&
                row0IsYoutubeSelected &&
                row1IsOptInSearch &&
                backspaceCleanOk &&
                arrowDownSelectedSearch &&
                arrowDownReturnSearched &&
                returnDefaultInputReady &&
                omniboxRow0Ready &&
                returnOpenedRow0,
            );
            omniboxRecommendationFirstReport = {
              cmdLReady,
              inlineCompletedState,
              row0IsYoutubeSelected,
              row1IsOptInSearch,
              backspaceCleanOk,
              arrowDownSelectedSearch,
              arrowDownReturnSearched,
              returnDefaultInputReady,
              omniboxRow0Ready,
              returnOpenedRow0,
              afterYoutuInputState,
              afterYoutuTopPopover,
              afterYoutuEditorFocused,
              afterYoutuPaneFocused,
              youtuRows,
            };
            if (!omniboxRecommendationFirstE2eOk) {
              notes.push(
                `omnibox recommendation-first E2E failed: ${JSON.stringify(omniboxRecommendationFirstReport)}`,
              );
            }

            // Restore ddPaneA back to alphaUrl.
            await evaluate<void>(
              chromeWc,
              `window.tilde.navigatePane(${JSON.stringify(ddPaneA.id)}, ${JSON.stringify(alphaUrl)})`,
            );
            await delay(60);
          } catch (error) {
            notes.push(`omnibox recommendation-first E2E threw: ${String(error)}`);
          }

          // -----------------------------------------------------------------
          // Live castLabs Electron E2E: Auto-focus address bar on ⌘T (new tab)
          // and ⌘D (new split pane) in BOTH pinned & auto-hide header modes,
          // plus explicit-URL opens MUST NOT hijack focus into the address bar.
          // -----------------------------------------------------------------
          try {
            const origAutoHide = mainWindow.isPaneHeaderAutoHide();
            const origTabId = (await getShellState()).activeTabId;
            const createdTabIds: string[] = [];
            const modeResults: Record<string, Record<string, unknown>> = {};

            const sendRealChars = async (targetWc: Electron.WebContents, text: string): Promise<void> => {
              for (const ch of text) {
                targetWc.sendInputEvent({ type: 'keyDown', keyCode: ch });
                targetWc.sendInputEvent({ type: 'char', keyCode: ch });
                targetWc.sendInputEvent({ type: 'keyUp', keyCode: ch });
                await delay(25);
              }
            };

            try {
              for (const autoHideMode of [false, true] as const) {
                const modeKey = autoHideMode ? 'autoHide' : 'pinned';
                if (mainWindow.isPaneHeaderAutoHide() !== autoHideMode) {
                  await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
                  await waitForAsync(
                    async () => mainWindow?.isPaneHeaderAutoHide() === autoHideMode,
                    3000,
                    40,
                  );
                }

                const resolveEditorWc = () =>
                  autoHideMode
                    ? (mainWindow?.header.getView()?.webContents ?? chromeWc)
                    : chromeWc;

                // Focus a regular web pane before pressing ⌘T.
                mainWindow.controller.selectTab(origTabId);
                mainWindow.paneViews.focusPaneView(ddPaneA.id);
                await delay(60);
                const sourceWc = mainWindow.paneViews.getWebContents(ddPaneA.id) ?? chromeWc;
                const tabsBeforeCmdT = (await getShellState()).tabs.length;

                // 1. Real ⌘T -> new blank tab, address bar focused & ready to type immediately.
                sourceWc.sendInputEvent({ type: 'keyDown', keyCode: 't', modifiers: ['meta'] });
                sourceWc.sendInputEvent({ type: 'keyUp', keyCode: 't', modifiers: ['meta'] });

                const cmdTCreatedTab = await waitForAsync(
                  async () => (await getShellState()).tabs.length === tabsBeforeCmdT + 1,
                  3000,
                  40,
                );
                const afterCmdTSnap = await getShellState();
                const newTabId = afterCmdTSnap.activeTabId;
                const newTabPaneId = afterCmdTSnap.activePaneId;
                if (newTabId && newTabId !== origTabId) {
                  createdTabIds.push(newTabId);
                }

                const cmdTInputFocused = await waitForAsync(
                  async () => {
                    const edWc = resolveEditorWc();
                    if (autoHideMode && !mainWindow?.header.getView()) return false;
                    return evaluate<boolean>(
                      edWc,
                      "Boolean(document.activeElement?.classList.contains('pane-url-input') && document.activeElement instanceof HTMLInputElement && document.activeElement.value === '')",
                    );
                  },
                  4000,
                  40,
                );
                const edWcCmdT = resolveEditorWc();
                await sendRealChars(edWcCmdT, 'abc');
                const cmdTTypedInUrlBar = await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      edWcCmdT,
                      "Boolean(document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains('pane-url-input') && document.activeElement.value.startsWith('abc'))",
                    ),
                  3000,
                  40,
                );
                // Escape exits editing cleanly.
                edWcCmdT.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
                edWcCmdT.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
                const cmdTEscExited = await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      edWcCmdT,
                      "!document.querySelector('.pane-url-input')",
                    ),
                  3000,
                  40,
                );

                // 2. Real ⌘D -> new split pane, address bar focused & ready to type immediately.
                const panesBeforeCmdD = (await getShellState()).panes.length;
                const splitSourceWc =
                  mainWindow.paneViews.getWebContents(newTabPaneId) ?? chromeWc;
                splitSourceWc.sendInputEvent({ type: 'keyDown', keyCode: 'd', modifiers: ['meta'] });
                splitSourceWc.sendInputEvent({ type: 'keyUp', keyCode: 'd', modifiers: ['meta'] });

                const cmdDCreatedSplit = await waitForAsync(
                  async () => (await getShellState()).panes.length === panesBeforeCmdD + 1,
                  3000,
                  40,
                );
                const cmdDInputFocused = await waitForAsync(
                  async () => {
                    const edWc = resolveEditorWc();
                    if (autoHideMode && !mainWindow?.header.getView()) return false;
                    return evaluate<boolean>(
                      edWc,
                      "Boolean(document.activeElement?.classList.contains('pane-url-input'))",
                    );
                  },
                  4000,
                  40,
                );
                const edWcCmdD = resolveEditorWc();
                await sendRealChars(edWcCmdD, 'xyz');
                const cmdDTypedInUrlBar = await waitForAsync(
                  async () =>
                    evaluate<boolean>(
                      edWcCmdD,
                      "Boolean(document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains('pane-url-input') && document.activeElement.value.startsWith('xyz'))",
                    ),
                  3000,
                  40,
                );
                edWcCmdD.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
                edWcCmdD.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
                await waitForAsync(
                  async () =>
                    evaluate<boolean>(edWcCmdD, "!document.querySelector('.pane-url-input')"),
                  3000,
                  40,
                );

                // 3. Explicit URL open in new tab & split MUST NOT hijack focus into address bar.
                await evaluate<void>(
                  chromeWc,
                  `window.tilde.createTab(${JSON.stringify({ url: alphaNoteUrl })})`,
                );
                await delay(140);
                const explicitTabSnap = await getShellState();
                if (explicitTabSnap.activeTabId && explicitTabSnap.activeTabId !== origTabId) {
                  createdTabIds.push(explicitTabSnap.activeTabId);
                }
                const explicitTabNoHijack = await evaluate<boolean>(
                  resolveEditorWc(),
                  "!document.querySelector('.pane-url-input')",
                );

                await evaluate<void>(
                  chromeWc,
                  `window.tilde.splitPane(${JSON.stringify(explicitTabSnap.activePaneId)}, 'right', ${JSON.stringify(betaUrl)})`,
                );
                await delay(140);
                const explicitSplitNoHijack = await evaluate<boolean>(
                  resolveEditorWc(),
                  "!document.querySelector('.pane-url-input')",
                );

                modeResults[modeKey] = {
                  cmdTCreatedTab,
                  cmdTInputFocused,
                  cmdTTypedInUrlBar,
                  cmdTEscExited,
                  cmdDCreatedSplit,
                  cmdDInputFocused,
                  cmdDTypedInUrlBar,
                  explicitTabNoHijack,
                  explicitSplitNoHijack,
                  ok: Boolean(
                    cmdTCreatedTab &&
                      cmdTInputFocused &&
                      cmdTTypedInUrlBar &&
                      cmdTEscExited &&
                      cmdDCreatedSplit &&
                      cmdDInputFocused &&
                      cmdDTypedInUrlBar &&
                      explicitTabNoHijack &&
                      explicitSplitNoHijack,
                  ),
                };
              }
            } finally {
              for (const tabId of new Set(createdTabIds)) {
                mainWindow.controller.closeTab(tabId);
              }
              mainWindow.controller.selectTab(origTabId);
              mainWindow.controller.focusPane(ddPaneA.id);
              if (mainWindow.isPaneHeaderAutoHide() !== origAutoHide) {
                await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
                await waitForAsync(
                  async () => mainWindow?.isPaneHeaderAutoHide() === origAutoHide,
                  3000,
                  40,
                );
              }
              await delay(60);
            }

            newPaneTabAddressBarFocusE2eOk = Boolean(
              modeResults.pinned?.ok === true && modeResults.autoHide?.ok === true,
            );
            newPaneTabAddressBarFocusReport = modeResults;
            if (!newPaneTabAddressBarFocusE2eOk) {
              notes.push(
                `new pane/tab address-bar auto-focus E2E failed: ${JSON.stringify(modeResults)}`,
              );
            }
          } catch (error) {
            notes.push(`new pane/tab address-bar auto-focus E2E threw: ${String(error)}`);
          }

          // -----------------------------------------------------------------
          // Live castLabs Electron E2E: Authoritative pane-anchored URL
          // autocomplete positioning & pane-width sizing under real 130ms
          // layout animations (`animateLayout: true`) across new tab,
          // horizontal right split, vertical bottom split (both pinned and
          // auto-hide header modes), and floating pane.
          // -----------------------------------------------------------------
          try {
            const acPosController = createTilingCoreWorkspaceController({
              initialUrl: 'about:blank',
            });
            for (const p of acPosController.getSnapshot().panes) {
              acPosController.navigatePane(p.id, 'about:blank');
            }
            const acPosWindow = new MainWindow({
              controller: acPosController,
              preloadPath: options.preloadPath,
              overlayPreloadPath: options.overlayPreloadPath,
              commandPreloadPath: options.commandPreloadPath,
              panePreloadPath: options.panePreloadPath,
              userAgent: drm.userAgent,
              browsingStore,
              settingsStore,
              show: false,
              animateLayout: true,
              log,
            });
            setActiveMainWindow(acPosWindow);
            const posScenarios: Record<string, Record<string, unknown>> = {};
            try {
              await withTimeout(acPosWindow.chromeReady, 8000, undefined);
              const posChromeWc = acPosWindow.chromeView.webContents;
              await waitForAsync(
                async () =>
                  evaluate<boolean>(
                    posChromeWc,
                    "Boolean(window.tilde && document.querySelector('.pane-island'))",
                  ),
                4000,
                40,
              );
              await delay(160);

              const measurePosScenario = async (
                label: string,
                expectWideAbove680: boolean,
              ): Promise<boolean> => {
                const posAcWc = acPosWindow.topPopoverOverlay.getWebContents();
                const rendered = posAcWc
                  ? await waitForAsync(
                      async () =>
                        evaluate<boolean>(
                          posAcWc,
                          "Boolean(document.querySelector('.tilde-top-popover-ac'))",
                        ),
                      4000,
                      30,
                    )
                  : false;
                // Wait past the 130ms split layout animation to verify settled geometry.
                await delay(240);
                const snap = await evaluate<WorkspaceSnapshot>(posChromeWc, 'window.tilde.getState()');
                const targetPane =
                  snap.panes.find((p) => p.id === snap.activePaneId) ??
                  (snap.floatingPanes ?? []).find((p) => p.id === snap.activePaneId) ??
                  null;
                const acRect = posAcWc
                  ? await evaluate<{
                      left: number;
                      top: number;
                      width: number;
                      height: number;
                      bottom: number;
                    } | null>(
                      posAcWc,
                      `(() => {
                        const el = document.querySelector('.tilde-top-popover-ac');
                        if (!el) return null;
                        const r = el.getBoundingClientRect();
                        return {
                          left: Math.round(r.left),
                          top: Math.round(r.top),
                          width: Math.round(r.width),
                          height: Math.round(r.height),
                          bottom: Math.round(r.bottom),
                        };
                      })()`,
                    )
                  : null;

                const activeFloatingHeader =
                  targetPane &&
                  snap.floatingHeader?.visible &&
                  snap.floatingHeader.paneId === targetPane.id
                    ? snap.floatingHeader.rect
                    : null;
                const expectedHeaderBottom = activeFloatingHeader
                  ? activeFloatingHeader.y + activeFloatingHeader.height
                  : targetPane
                    ? targetPane.headerRect.y + targetPane.headerRect.height
                    : 0;
                const expectedTop = expectedHeaderBottom + 4;
                const expectedLeft = targetPane ? targetPane.rect.x + 6 : 0;
                const expectedWidth = targetPane ? targetPane.rect.width - 12 : 0;

                const acViewPos = acPosWindow.topPopoverOverlay.getView();
                const posChildren = acPosWindow.window.contentView.children;
                const acZIdx = acViewPos ? posChildren.indexOf(acViewPos) : -1;
                const paneZIndices: number[] = [];
                for (const p of snap.panes) {
                  const v = acPosWindow.paneViews.getHostView(p.id);
                  if (v) paneZIndices.push(posChildren.indexOf(v));
                }
                for (const fp of snap.floatingPanes ?? []) {
                  const webV = acPosWindow.paneViews.getHostView(fp.id);
                  const chromeV = acPosWindow.floatingChrome.getView(fp.id);
                  if (webV) paneZIndices.push(posChildren.indexOf(webV));
                  if (chromeV) paneZIndices.push(posChildren.indexOf(chromeV));
                }
                const maxPaneZIdx = paneZIndices.length > 0 ? Math.max(...paneZIndices) : -1;
                const abovePanes = acZIdx > maxPaneZIdx && maxPaneZIdx >= 0;

                const topOk = Boolean(acRect && Math.abs(acRect.top - expectedTop) <= 3);
                const leftOk = Boolean(acRect && Math.abs(acRect.left - expectedLeft) <= 2);
                const widthOk = Boolean(acRect && Math.abs(acRect.width - expectedWidth) <= 2);
                const wideOk = !expectWideAbove680 || Boolean(acRect && acRect.width > 680);
                const ok = Boolean(rendered && targetPane && acRect && abovePanes && topOk && leftOk && widthOk && wideOk);

                posScenarios[label] = {
                  ok,
                  rendered,
                  abovePanes,
                  topOk,
                  leftOk,
                  widthOk,
                  wideOk,
                  paneRect: targetPane?.rect ?? null,
                  expectedTop,
                  expectedLeft,
                  expectedWidth,
                  actualRect: acRect,
                };
                acPosWindow.closeTopPopover();
                await waitForAsync(
                  async () => !acPosWindow.topPopoverOverlay.isMounted(),
                  2000,
                  30,
                );
                await delay(80);
                return ok;
              };

              for (const autoHideMode of [false, true] as const) {
                const modeTag = autoHideMode ? 'autoHide' : 'pinned';
                if (acPosWindow.isPaneHeaderAutoHide() !== autoHideMode) {
                  await evaluate<void>(posChromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
                  await waitForAsync(
                    async () => acPosWindow.isPaneHeaderAutoHide() === autoHideMode,
                    3000,
                    30,
                  );
                }

                acPosWindow.createTab();
                await measurePosScenario(`${modeTag}:new-tab`, true);

                const rightTarget = (await evaluate<WorkspaceSnapshot>(posChromeWc, 'window.tilde.getState()')).activePaneId;
                acPosWindow.splitPane(rightTarget, 'right');
                await measurePosScenario(`${modeTag}:split-right`, true);

                const bottomTarget = (await evaluate<WorkspaceSnapshot>(posChromeWc, 'window.tilde.getState()')).activePaneId;
                acPosWindow.splitPane(bottomTarget, 'bottom');
                await measurePosScenario(`${modeTag}:split-bottom`, true);
              }

              const beforeFloatSnap = await evaluate<WorkspaceSnapshot>(posChromeWc, 'window.tilde.getState()');
              const floatPaneId = beforeFloatSnap.panes[0]?.id;
              if (floatPaneId) {
                acPosWindow.controller.floatPane(floatPaneId, { x: 260, y: 140, width: 780, height: 420 });
                await delay(220);
                acPosWindow.controller.focusFloatingPane(floatPaneId);
                await delay(60);
                acPosWindow.focusActiveUrlBar();
                await measurePosScenario('floating-pane', true);
              }

              const scenarioEntries = Object.values(posScenarios);
              autocompletePaneAnchoredPositioningE2eOk =
                scenarioEntries.length === 7 && scenarioEntries.every((entry) => entry.ok === true);
              autocompletePaneAnchoredPositioningReport = posScenarios;
              if (!autocompletePaneAnchoredPositioningE2eOk) {
                notes.push(
                  `autocomplete pane-anchored positioning E2E failed: ${JSON.stringify(posScenarios)}`,
                );
              }
            } finally {
              try {
                if (!acPosWindow.window.isDestroyed()) {
                  acPosWindow.window.destroy();
                }
              } catch {
                // ignore
              }
              setActiveMainWindow(mainWindow);
            }
          } catch (error) {
            notes.push(`autocomplete pane-anchored positioning E2E threw: ${String(error)}`);
          }
            endSuite('autocomplete', acT0);
          } // end autocomplete

          if (hasSuite('overlays')) {
          settingsIdleDetached =
            !mainWindow.settingsOverlay.isOpen() && !mainWindow.settingsOverlay.isMounted();
          await evaluate<void>(chromeWc, "window.tilde.openSettings('privacy')");
          await delay(80);
          const settingsOpenSnap = await getShellState();
          const settingsView = mainWindow.settingsOverlay.getView();
          const settingsWc = mainWindow.settingsOverlay.getWebContents();
          const settingsChildren = win.contentView.children;
          const settingsIdx = settingsView ? settingsChildren.indexOf(settingsView) : -1;
          settingsAboveAllPanes =
            settingsIdx > maxPaneViewChildIndex() && maxPaneViewChildIndex() > 0;
          settingsUrlOk = Boolean(settingsWc?.getURL().endsWith('#settings'));
          settingsRendered = settingsWc
            ? await waitForAsync(
                async () =>
                  evaluate<boolean>(
                    settingsWc,
                    "Boolean(document.querySelector('.tilde-settings-dialog'))",
                  ),
                4000,
                50,
              )
            : false;
          await evaluate<void>(chromeWc, 'window.tilde.closeSettings()');
          await delay(50);
          const settingsAfterCloseSnap = await getShellState();
          settingsDetachedOnClose = Boolean(
            !mainWindow.settingsOverlay.isOpen() &&
              !mainWindow.settingsOverlay.isMounted() &&
              settingsAfterCloseSnap.settingsOpen !== true &&
              (!settingsView || !win.contentView.children.includes(settingsView)),
          );
          await dismissAllToasts();

          dailyDriverTopLayerOverlays = Boolean(
            overlayBaseSnap.floatingPanes.length >= 1 &&
              topPopoverIdleDetached &&
              topPopoverAboveAllPanes &&
              topPopoverUrlOk &&
              topPopoverRendered &&
              topPopoverDetachedOnClose &&
              topTabContextMenuOk &&
              topPaneDevToolsMenuOk &&
              topPaneOverflowMenuOk &&
              topTabBarOverflowMenuOk &&
              (!hasSuite('autocomplete') || topUrlAutocompleteOk) &&
              settingsIdleDetached &&
              settingsOpenSnap.settingsOpen === true &&
              settingsOpenSnap.settingsSection === 'privacy' &&
              settingsAboveAllPanes &&
              settingsUrlOk &&
              settingsRendered &&
              settingsDetachedOnClose,
          );
            endSuite('overlays', overlaysT0);
          } // end overlays #settings modal check

          if (tempFloatCandidate) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(tempFloatCandidate.id)})`,
            );
            await delay(40);
          }
          } // end overlays / autocomplete block

          // 8. Automatic tab naming from live page <title> + manual renameTab locking + reset
          let blankStartsNewTabOk = false;
          let singleAutoTitleOk = false;
          let multiFollowActiveOk = false;
          let focusSwitchFollowsOk = false;
          let customRenameSetOk = false;
          let customRenameLockedOk = false;
          let resetAutoNamingOk = false;
          if (hasSuite('browsing')) {
          log('daily-driver: 8/8 automatic tab naming and manual renameTab');
          const tabBeforeNamingCheck = (await getShellState()).activeTabId;
          await evaluate<void>(chromeWc, 'window.tilde.createTab({})');
          const namingInitialSnap = await getShellState();
          const namingTabId = namingInitialSnap.activeTabId;
          const namingPaneA = namingInitialSnap.activePaneId;
          const namingInitialTab = namingInitialSnap.tabs.find((t) => t.id === namingTabId);
          blankStartsNewTabOk = Boolean(
            namingInitialTab &&
              namingInitialTab.title === 'New Tab' &&
              namingInitialTab.hasCustomTitle !== true,
          );

          // Load /alpha and verify live <title> ("Alpha Research Hub") propagates onto the tab
          await evaluate<void>(
            chromeWc,
            `window.tilde.navigatePane(${JSON.stringify(namingPaneA)}, ${JSON.stringify(alphaUrl)})`,
          );
          singleAutoTitleOk = await waitForAsync(async () => {
            const snap = await getShellState();
            const tab = snap.tabs.find((t) => t.id === namingTabId);
            return Boolean(tab && tab.title === 'Alpha Research Hub' && tab.hasCustomTitle !== true);
          }, 8000, 80);

          // Split with /beta -> multi-pane unrenamed tab follows active pane <title>
          await evaluate<void>(
            chromeWc,
            `window.tilde.splitPane(${JSON.stringify(namingPaneA)}, 'right', ${JSON.stringify(betaUrl)})`,
          );
          const splitNamingSnap = await getShellState();
          const namingPaneB = splitNamingSnap.activePaneId;
          multiFollowActiveOk = await waitForAsync(async () => {
            const snap = await getShellState();
            const tab = snap.tabs.find((t) => t.id === namingTabId);
            return Boolean(tab && tab.title === 'Beta Design Spec' && tab.paneCount === 2);
          }, 8000, 80);

          // Focus back to pane A -> tab immediately follows pane A's title
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusPane(${JSON.stringify(namingPaneA)})`,
          );
          focusSwitchFollowsOk = await waitForAsync(async () => {
            const snap = await getShellState();
            const tab = snap.tabs.find((t) => t.id === namingTabId);
            return Boolean(tab && tab.title === 'Alpha Research Hub');
          }, 4000, 60);

          // Manual renameTab locks custom title across navigation and splits
          await evaluate<void>(
            chromeWc,
            `window.tilde.renameTab(${JSON.stringify(namingTabId)}, 'Research Workspace')`,
          );
          const renamedSnap = await getShellState();
          const renamedTab = renamedSnap.tabs.find((t) => t.id === namingTabId);
          customRenameSetOk = Boolean(
            renamedTab &&
              renamedTab.title === 'Research Workspace' &&
              renamedTab.hasCustomTitle === true,
          );

          await evaluate<void>(
            chromeWc,
            `window.tilde.navigatePane(${JSON.stringify(namingPaneA)}, ${JSON.stringify(alphaNoteUrl)})`,
          );
          await waitForAsync(async () => {
            const snap = await getShellState();
            const pane = snap.panes.find((p) => p.id === namingPaneA);
            return Boolean(pane && pane.title === 'Alpha Plain Note');
          }, 8000, 80);
          await evaluate<void>(
            chromeWc,
            `window.tilde.splitPane(${JSON.stringify(namingPaneB)}, 'bottom', ${JSON.stringify(alphaUrl)})`,
          );
          await delay(150);
          const lockedSnap = await getShellState();
          const lockedTab = lockedSnap.tabs.find((t) => t.id === namingTabId);
          customRenameLockedOk = Boolean(
            lockedTab &&
              lockedTab.title === 'Research Workspace' &&
              lockedTab.hasCustomTitle === true &&
              lockedTab.paneCount === 3,
          );

          // Empty rename resets custom title and immediately restores live pane-title tracking
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusPane(${JSON.stringify(namingPaneA)})`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.renameTab(${JSON.stringify(namingTabId)}, '')`,
          );
          const resetNamingSnap = await getShellState();
          const resetNamingTab = resetNamingSnap.tabs.find((t) => t.id === namingTabId);
          resetAutoNamingOk = Boolean(
            resetNamingTab &&
              resetNamingTab.title === 'Alpha Plain Note' &&
              resetNamingTab.hasCustomTitle !== true,
          );

          await evaluate<void>(
            chromeWc,
            `window.tilde.closeTab(${JSON.stringify(namingTabId)})`,
          );
          if (tabBeforeNamingCheck) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.selectTab(${JSON.stringify(tabBeforeNamingCheck)})`,
            );
          }

          dailyDriverTabNamingAndRename = Boolean(
            blankStartsNewTabOk &&
              singleAutoTitleOk &&
              multiFollowActiveOk &&
              focusSwitchFollowsOk &&
              customRenameSetOk &&
              customRenameLockedOk &&
              resetAutoNamingOk,
          );
          } // end browsing tab naming & rename

          dailyDriverReport = {
            settingsAndSearch: dailyDriverSettingsAndSearch,
            clearSiteData: dailyDriverClearSiteData,
            clearBrowsingData: dailyDriverClearBrowsingData,
            permissions: {
              ok: dailyDriverPermissions,
              autoAllowOk,
              persistedAllow,
              persistedDeny,
              liveAllowOk,
              liveDenyOk,
              livePromptRememberOk,
            },
            resilienceAndHover: {
              ok: dailyDriverResilienceAndHover,
              loadErrorDetected,
              loadErrorRecovered,
              hoverPropagated,
              hoverCleared,
            },
            unfocusedHoverNoFocusSteal: unfocusedHoverNoFocusStealReport,
            tilingErgonomics: {
              ok: dailyDriverTilingErgonomics,
              zoomOnOk,
              zoomOffOk,
              equalizeOk,
              rotateOk,
              swapOk,
              tabPinnedOk,
              duplicatePaneOk,
              duplicateTabOk,
            },
            keyboardNavigationE2e: keyboardNavigationE2eReport,
            memorySaver: {
              ok: dailyDriverMemorySaver,
              sleptOk,
              wokeOk,
            },
            topLayerOverlays: {
              ok: dailyDriverTopLayerOverlays,
              topPopoverIdleDetached,
              topPopoverAboveAllPanes,
              topPopoverUrlOk,
              topPopoverRendered,
              topPopoverDetachedOnClose,
              topTabContextMenuOk,
              topPaneDevToolsMenuOk,
              topPaneOverflowMenuOk,
              topTabBarOverflowMenuOk,
              settingsIdleDetached,
              settingsAboveAllPanes,
              settingsUrlOk,
              settingsRendered,
              settingsDetachedOnClose,
            },
            tabNamingAndRename: {
              ok: dailyDriverTabNamingAndRename,
              blankStartsNewTabOk,
              singleAutoTitleOk,
              multiFollowActiveOk,
              focusSwitchFollowsOk,
              customRenameSetOk,
              customRenameLockedOk,
              resetAutoNamingOk,
            },
          };
        }
      }

      if (hasSuite('browsing')) {
      // Ensure browsingStore has canonical alpha/beta history + bookmark before reload test.
      browsingStore?.recordVisit({ url: alphaUrl, title: 'Alpha Research Hub' });
      browsingStore?.recordVisit({ url: betaUrl, title: 'Beta Design Spec' });
      if (browsingStore && !browsingStore.isBookmarked(alphaUrl)) {
        browsingStore.addBookmark({ url: alphaUrl, title: 'Alpha Research Hub' });
      }
      const reloadPrepSnap = await getShellState();
      if (reloadPrepSnap.panes.length < 2 && reloadPrepSnap.panes[0]) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.splitPane(${JSON.stringify(reloadPrepSnap.panes[0].id)}, 'right', ${JSON.stringify(betaUrl)})`,
        );
        await delay(50);
      }
      // Create a floating pane with deterministic URL and geometry
      const snapForFloat = await getShellState();
      const floatCandidate =
        snapForFloat.panes.find((p) => p.url === popupSplitUrl) ??
        snapForFloat.panes[snapForFloat.panes.length - 1];
      if (floatCandidate && snapForFloat.panes.length >= 2) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.navigatePane(${JSON.stringify(floatCandidate.id)}, ${JSON.stringify(floatNoteUrl)})`,
        );
        await evaluate<void>(
          chromeWc,
          `window.tilde.floatPane(${JSON.stringify(floatCandidate.id)}, ${JSON.stringify({ x: 220, y: 160, width: 460, height: 320 })})`,
        );
      }

      // Resize the remaining tiled split gutter so ratio is non-default
      const snapForRatio = await getShellState();
      if (snapForRatio.gutters[0]) {
        await evaluate<void>(
          chromeWc,
          `window.tilde.resizeGutter(${JSON.stringify(snapForRatio.gutters[0].splitPath)}, 64)`,
        );
      }

      // Set side tab bar + custom sidebar width + pinned pane headers (auto-hide = false)
      await evaluate<void>(chromeWc, "window.tilde.setTabBarMode('side')");
      await evaluate<void>(chromeWc, 'window.tilde.resizeSidebar(268)');
      await evaluate<void>(chromeWc, 'window.tilde.setPaneHeaderAutoHide(false)');
      await delay(60);

      const savedSnap = await getShellState();
      const savedState = controller.getWorkspaceState?.();
      if (savedState) {
        workspaceStore.saveNow(savedState, {
          paneHeaderAutoHide: mainWindow.isPaneHeaderAutoHide(),
          windowBounds: mainWindow.getWindowBounds(),
        });
      }
      browsingStore.flush();

      // Capture first-window diagnostics before tearing it down for reload
      shellDiagnostics = {
        consoleErrors: [...mainWindow.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.diagnostics.loadFailures],
      };
      overlayDiagnostics = {
        consoleErrors: [...mainWindow.overlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.overlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.overlay.diagnostics.loadFailures],
      };
      commandDiagnostics = {
        consoleErrors: [...mainWindow.commandBar.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.commandBar.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.commandBar.diagnostics.loadFailures],
      };
      findBarDiagnostics = {
        consoleErrors: [...findBarDiag.consoleErrors],
        pageCrashes: [...findBarDiag.pageCrashes],
        loadFailures: [...findBarDiag.loadFailures],
      };
      extensionPopupDiagnostics = {
        consoleErrors: [...mainWindow.extensionPopup.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.extensionPopup.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.extensionPopup.diagnostics.loadFailures],
      };
      settingsDiagnostics = {
        consoleErrors: [...mainWindow.settingsOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.settingsOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.settingsOverlay.diagnostics.loadFailures],
      };
      topPopoverDiagnostics = {
        consoleErrors: [...mainWindow.topPopoverOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.topPopoverOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.topPopoverOverlay.diagnostics.loadFailures],
      };
      primaryDiagnosticsCaptured = true;

      // Capture overlay metrics before destroying the first window
      const overlayWinBeforeReload = mainWindow.overlay.getWindow();
      overlayCreated = overlayWinBeforeReload !== null && !overlayWinBeforeReload.isDestroyed();
      if (overlayWinBeforeReload && overlayCreated) {
        overlayIgnoreMouseEventsAvailable =
          typeof (overlayWinBeforeReload as unknown as { setIgnoreMouseEvents?: unknown })
            .setIgnoreMouseEvents === 'function';
        const overlayBounds = overlayWinBeforeReload.getBounds();
        overlayWidth = overlayBounds.width;
        overlayHeight = overlayBounds.height;
        notes.push(
          `Overlay child BrowserWindow created (transparent, hasShadow=false, focusable=false, resizable=false, movable=false, skipTaskbar=true, click-through at rest and input shield while dragging); bounds ${overlayWidth}x${overlayHeight} vs main content ${mainContentWidth}x${mainContentHeight}.`,
        );
      }

      // Tear down first window and stores cleanly
      setActiveMainWindow(null);
      if (!mainWindow.window.isDestroyed()) {
        mainWindow.window.destroy();
      }
      mainWindow = null;
      workspaceStore.dispose();
      workspaceStore = null;
      browsingStore.dispose();
      browsingStore = null;
      await delay(80);

      // Boot fresh stores, controller, and MainWindow from isolated TILDE_DATA_DIR
      reloadedWorkspaceStore = createWorkspaceStore({
        debounceMs: 25,
        autoBindBeforeQuit: false,
        log,
      });
      reloadedBrowsingStore = createBrowsingStore({
        historySaveDebounceMs: 25,
        autoBindBeforeQuit: false,
        log,
      });
      reloadedSettingsStore = createSettingsStore({
        dataDir: tempDataDir,
        log,
      });
      const restoredWorkspace = reloadedWorkspaceStore.load();
      if (restoredWorkspace) {
        const reloadedController = createTilingCoreWorkspaceController({
          initialState: restoredWorkspace.state,
        });
        reloadedWindow = new MainWindow({
          controller: reloadedController,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          browsingStore: reloadedBrowsingStore,
          settingsStore: reloadedSettingsStore,
          initialWindowBounds: restoredWorkspace.windowBounds,
          show: false,
          animateLayout: false,
          log,
        });
        setActiveMainWindow(reloadedWindow);
        await withTimeout(reloadedWindow.chromeReady, 8000, undefined);
        const reloadedChromeWc = reloadedWindow.chromeView.webContents;
        await waitForAsync(
          async () => (await evaluate<string>(reloadedChromeWc, 'typeof window.tilde')) === 'object',
          6000,
          100,
        );
        await delay(100);

        const reloadedSnap = await evaluate<WorkspaceSnapshot>(
          reloadedChromeWc,
          'window.tilde.getState()',
        );

        const tabsRestored =
          reloadedSnap.tabs.length === savedSnap.tabs.length &&
          reloadedSnap.activeTabId === savedSnap.activeTabId &&
          savedSnap.tabs.every((savedTab) =>
            reloadedSnap.tabs.some(
              (candidate) =>
                candidate.id === savedTab.id && candidate.title === savedTab.title,
            ),
          );
        const ratiosRestored =
          reloadedSnap.gutters.length === savedSnap.gutters.length &&
          savedSnap.gutters.length > 0 &&
          savedSnap.gutters.every((savedGutter) => {
            const match = reloadedSnap.gutters.find(
              (g) => g.splitPath === savedGutter.splitPath,
            );
            return match !== undefined && Math.abs(match.ratio - savedGutter.ratio) < 0.001;
          });
        const savedFp = savedSnap.floatingPanes[0];
        const reloadedFp = savedFp
          ? reloadedSnap.floatingPanes.find((fp) => fp.id === savedFp.id)
          : undefined;
        const floatingRestored = Boolean(
          savedFp &&
            reloadedFp &&
            reloadedSnap.floatingPanes.length === savedSnap.floatingPanes.length &&
            reloadedFp.url === savedFp.url &&
            reloadedFp.rect.x === savedFp.rect.x &&
            reloadedFp.rect.y === savedFp.rect.y &&
            reloadedFp.rect.width === savedFp.rect.width &&
            reloadedFp.rect.height === savedFp.rect.height &&
            reloadedWindow.paneViews.isMounted(reloadedFp.id) &&
            reloadedWindow.floatingChrome.getView(reloadedFp.id) !== null,
        );
        const tabBarRestored =
          reloadedSnap.tabBarMode === 'side' && reloadedSnap.sidebarWidth === 268;
        const headerAutoHideRestored =
          reloadedSnap.paneHeaderAutoHide === false &&
          reloadedSnap.panes.length > 0 &&
          reloadedSnap.panes.every((pane) => {
            const applied = reloadedWindow?.paneViews.getAppliedBounds(pane.id) ?? null;
            return (
              applied !== null &&
              applied.y === pane.rect.y + pane.headerRect.height
            );
          });
        reloadedPinnedAndFloatingRadiusZero = Boolean(
          reloadedFp &&
            reloadedSnap.panes.length > 0 &&
            (!paneCapabilities.borderRadiusSupported ||
              (reloadedWindow.paneViews.getAppliedBorderRadius(reloadedFp.id) === 0 &&
                reloadedSnap.panes.every(
                  (pane) => reloadedWindow?.paneViews.getAppliedBorderRadius(pane.id) === 0,
                ))),
        );
        const browsingPersisted =
          reloadedBrowsingStore.isBookmarked(alphaUrl) &&
          reloadedBrowsingStore.getHistoryEntry(alphaUrl)?.title === 'Alpha Research Hub' &&
          reloadedBrowsingStore.getHistoryEntry(betaUrl)?.title === 'Beta Design Spec' &&
          Boolean(reloadedSnap.bookmarks?.some((b) => b.url === alphaUrl)) &&
          Boolean(reloadedSnap.history?.some((h) => h.url === alphaUrl));

        track2WorkspaceSaveAndReload =
          tabsRestored &&
          ratiosRestored &&
          floatingRestored &&
          tabBarRestored &&
          headerAutoHideRestored &&
          browsingPersisted;

        track2Report = {
          isolatedDataDir: track2IsolatedDataDir,
          historyRecorded: track2HistoryRecorded,
          bookmarkToggle: track2BookmarkToggle,
          autocompleteRanking: track2AutocompleteRanking,
          pageZoom: track2PageZoom,
          pinchToZoom: track2PinchToZoomReport,
          audioMuteToggle: track2AudioMuteToggle,
          findInPageLifecycle: track2FindInPageLifecycle,
          popupRouting: track2PopupRouting,
          reopenLastClosed: track2ReopenLastClosed,
          workspaceSaveAndReload: {
            ok: track2WorkspaceSaveAndReload,
            tabsRestored,
            ratiosRestored,
            floatingRestored,
            tabBarRestored,
            headerAutoHideRestored,
            browsingPersisted,
          },
        };
      }
        endSuite('browsing', browsingT0);
      } // end browsing workspace save & reload
    } else {
      notes.push('Track 2 smoke checks required at least 2 tiled panes.');
    }

    // Capture reloadedWindow diagnostics and destroy it so the multi-profile &
    // flat-sidebar E2E suite starts with a clean MainWindow registry.
    if (reloadedWindow) {
      reloadedShellDiagnostics = {
        consoleErrors: [...reloadedWindow.diagnostics.consoleErrors],
        pageCrashes: [...reloadedWindow.diagnostics.pageCrashes],
        loadFailures: [...reloadedWindow.diagnostics.loadFailures],
      };
      reloadedDiagnosticsCaptured = true;
      try {
        if (!reloadedWindow.window.isDestroyed()) {
          reloadedWindow.window.destroy();
        }
      } catch {
        // ignore
      }
      reloadedWindow = null;
      await delay(80);
    }
    if (mainWindow && !primaryDiagnosticsCaptured) {
      shellDiagnostics = {
        consoleErrors: [...mainWindow.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.diagnostics.loadFailures],
      };
      overlayDiagnostics = {
        consoleErrors: [...mainWindow.overlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.overlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.overlay.diagnostics.loadFailures],
      };
      commandDiagnostics = {
        consoleErrors: [...mainWindow.commandBar.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.commandBar.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.commandBar.diagnostics.loadFailures],
      };
      findBarDiagnostics = {
        consoleErrors: [...findBarDiag.consoleErrors],
        pageCrashes: [...findBarDiag.pageCrashes],
        loadFailures: [...findBarDiag.loadFailures],
      };
      extensionPopupDiagnostics = {
        consoleErrors: [...mainWindow.extensionPopup.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.extensionPopup.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.extensionPopup.diagnostics.loadFailures],
      };
      settingsDiagnostics = {
        consoleErrors: [...mainWindow.settingsOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.settingsOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.settingsOverlay.diagnostics.loadFailures],
      };
      topPopoverDiagnostics = {
        consoleErrors: [...mainWindow.topPopoverOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.topPopoverOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.topPopoverOverlay.diagnostics.loadFailures],
      };
      primaryDiagnosticsCaptured = true;
      const overlayWinBeforeCleanup = mainWindow.overlay.getWindow();
      overlayCreated = overlayWinBeforeCleanup !== null && !overlayWinBeforeCleanup.isDestroyed();
      if (overlayWinBeforeCleanup && overlayCreated) {
        overlayIgnoreMouseEventsAvailable =
          typeof (overlayWinBeforeCleanup as unknown as { setIgnoreMouseEvents?: unknown })
            .setIgnoreMouseEvents === 'function';
        const overlayBounds = overlayWinBeforeCleanup.getBounds();
        overlayWidth = overlayBounds.width;
        overlayHeight = overlayBounds.height;
      }
      setActiveMainWindow(null);
      try {
        if (!mainWindow.window.isDestroyed()) {
          mainWindow.window.destroy();
        }
      } catch {
        // ignore
      }
      mainWindow = null;
      await delay(50);
    }
    } // end if (needsMainWindow)

    // -------------------------------------------------------------------------
    // Opt-in OS-level visible-window focus-steal & z-order check (`window-focus-os`)
    // Skipped by default; requires explicit `--allow-visible-windows` gate.
    // -------------------------------------------------------------------------
    if (hasSuite('window-focus-os') && allowVisibleWindows) {
      const focusOsT0 = beginSuite('window-focus-os');
      try {
        const focusOsResult = await runWindowFocusOsSuite({
          allowVisibleWindows,
          baseUrl,
          userAgent: drm.userAgent,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          log,
        });
        unfocusedHoverNoFocusSteal = focusOsResult.unfocusedHoverNoFocusSteal;
        unfocusedHoverNoFocusStealReport = focusOsResult.report;
      } catch (error) {
        notes.push(`window-focus-os E2E failed: ${String(error)}`);
      }
      endSuite('window-focus-os', focusOsT0);
    }

    // -------------------------------------------------------------------------
    // Flat Sidebar, Legacy Migration & Multi-Profile Isolated Sessions E2E
    // -------------------------------------------------------------------------
    if (hasSuite('profiles')) {
    const profilesT0 = beginSuite('profiles');
    log('e2e: flat sidebar, legacy workspace.json migration & multi-profile session isolation');
    const legacyMigrationDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-legacy-'));
    const profileDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-profiles-'));
    const resolvedProfileDataDir = path.resolve(profileDataDir);
    const profileE2eAlphaUrl = `${baseUrl}/alpha`;
    const profileE2eBetaUrl = `${baseUrl}/beta`;
    const profileE2eNoteUrl = `${baseUrl}/alpha-note`;
    const profileE2ePersonalUrl = `${baseUrl}/alpha?profile=personal`;
    const profileE2eWorkUrl = `${baseUrl}/beta?profile=work`;
    const profileE2eSiteDataUrl = `${baseUrl}/site-data`;
    const profileE2eWindows = new Set<MainWindow>();
    let profileSettingsStore: SettingsStore | null = null;
    let profileStore: ProfileStore | null = null;
    let profileRuntimes: ProfileRuntimeManager | null = null;
    let reloadedProfileSettingsStore: SettingsStore | null = null;
    let reloadedProfileStore: ProfileStore | null = null;
    let reloadedProfileRuntimes: ProfileRuntimeManager | null = null;
    const collectDiag = (diag: RendererDiagnosticsSnapshot): void => {
      multiProfileDiagnostics.consoleErrors.push(...diag.consoleErrors);
      multiProfileDiagnostics.pageCrashes.push(...diag.pageCrashes);
      multiProfileDiagnostics.loadFailures.push(...diag.loadFailures);
    };
    const captureWindowDiagnostics = (targetWin: MainWindow): void => {
      collectDiag(targetWin.diagnostics);
      collectDiag(targetWin.topPopoverOverlay.diagnostics);
      collectDiag(targetWin.settingsOverlay.diagnostics);
    };
    const clickSelectorReal = async (
      targetWc: WebContents,
      selector: string,
    ): Promise<boolean> => {
      const point = await evaluate<{ x: number; y: number } | null>(
        targetWc,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
      );
      if (!point) return false;
      targetWc.focus();
      targetWc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
      await delay(16);
      targetWc.sendInputEvent({
        type: 'mouseDown',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await delay(16);
      targetWc.sendInputEvent({
        type: 'mouseUp',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      return true;
    };
    const clickByTextReal = async (
      targetWc: WebContents,
      selector: string,
      textIncludes: string,
    ): Promise<boolean> => {
      const point = await evaluate<{ x: number; y: number } | null>(
        targetWc,
        `(() => {
          const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
          const el = els.find((node) => (node.textContent || '').includes(${JSON.stringify(textIncludes)}));
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
      );
      if (!point) return false;
      targetWc.focus();
      targetWc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
      await delay(16);
      targetWc.sendInputEvent({
        type: 'mouseDown',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await delay(16);
      targetWc.sendInputEvent({
        type: 'mouseUp',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      return true;
    };
    const typeTextReal = async (targetWc: WebContents, text: string): Promise<void> => {
      for (const ch of text) {
        targetWc.sendInputEvent({ type: 'keyDown', keyCode: ch });
        targetWc.sendInputEvent({ type: 'char', keyCode: ch });
        targetWc.sendInputEvent({ type: 'keyUp', keyCode: ch });
        await delay(15);
      }
    };
    const sendKeyShortcut = (
      targetWc: WebContents,
      keyCode: string,
      modifiers: Array<'meta' | 'control' | 'shift' | 'alt'> = [],
    ): void => {
      targetWc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      targetWc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    };

    try {
      // 1. Legacy workspace.json migration (groups, nextGroupSeq, tab.group)
      const legacyFile = path.join(legacyMigrationDir, 'workspace.json');
      const legacyWindowPayload = {
        tabBarMode: 'side',
        lastVisibleTabBarMode: 'side',
        sidebarWidth: 240,
        activeTabId: 'tab-2',
        activePaneId: 'pane-2',
        nextTabSeq: 4,
        nextPaneSeq: 4,
        nextGroupSeq: 3,
        groups: [
          { id: 'grp-1', name: 'Work', collapsed: false },
          { id: 'grp-2', name: 'Research', collapsed: true },
        ],
        tabs: [
          {
            id: 'tab-1',
            title: 'Alpha Research Hub',
            group: 'grp-1',
            isPinned: true,
            activePaneId: 'pane-1',
            root: { type: 'leaf', paneId: 'pane-1' },
          },
          {
            id: 'tab-2',
            title: 'Beta Design Spec',
            group: 'grp-1',
            isPinned: false,
            activePaneId: 'pane-2',
            root: { type: 'leaf', paneId: 'pane-2' },
          },
          {
            id: 'tab-3',
            title: 'Alpha Plain Note',
            group: 'grp-2',
            isPinned: false,
            activePaneId: 'pane-3',
            root: { type: 'leaf', paneId: 'pane-3' },
          },
        ],
        panes: {
          'pane-1': { id: 'pane-1', url: profileE2eAlphaUrl, title: 'Alpha Research Hub' },
          'pane-2': { id: 'pane-2', url: profileE2eBetaUrl, title: 'Beta Design Spec' },
          'pane-3': { id: 'pane-3', url: profileE2eNoteUrl, title: 'Alpha Plain Note' },
        },
        floatingPanes: [],
      };
      const legacyPayload = {
        version: 1,
        savedAt: Date.now(),
        workspace: legacyWindowPayload,
        windows: [legacyWindowPayload],
      };
      writeFileSync(legacyFile, JSON.stringify(legacyPayload, null, 2), 'utf8');
      const legacyStore = createWorkspaceStore({
        dataDir: legacyMigrationDir,
        autoBindBeforeQuit: false,
        log,
      });
      try {
        const migrated = legacyStore.load();
        const dirEntriesAfterLoad = readdirSync(legacyMigrationDir);
        const noQuarantineFiles = !dirEntriesAfterLoad.some((name) => name.includes('corrupt'));
        const migratedTabs = migrated?.state.tabs ?? [];
        const migratedTabIds = migratedTabs.map((t) => t.id);
        const migratedController = migrated
          ? createTilingCoreWorkspaceController({ initialState: migrated.state })
          : null;
        const migratedSnapTabs = migratedController?.getSnapshot().tabs ?? [];
        let rewrittenStrippedGroups = false;
        if (migrated) {
          legacyStore.saveNow(migrated.state);
          const rewrittenRaw = JSON.parse(readFileSync(legacyFile, 'utf8')) as {
            workspace?: Record<string, unknown>;
            windows?: Array<Record<string, unknown>>;
          };
          const win0 = rewrittenRaw.windows?.[0] ?? rewrittenRaw.workspace ?? {};
          const win0Tabs = Array.isArray(win0.tabs)
            ? (win0.tabs as Array<Record<string, unknown>>)
            : [];
          rewrittenStrippedGroups =
            !('groups' in win0) &&
            !('nextGroupSeq' in win0) &&
            win0Tabs.length === 3 &&
            win0Tabs.every((t) => !('group' in t));
        }
        legacyWorkspaceMigrationOk = Boolean(
          migrated &&
            noQuarantineFiles &&
            migratedTabIds.length === 3 &&
            migratedTabIds[0] === 'tab-1' &&
            migratedTabIds[1] === 'tab-2' &&
            migratedTabIds[2] === 'tab-3' &&
            migratedTabs[0]?.isPinned === true &&
            migrated.state.activeTabId === 'tab-2' &&
            migrated.state.panes['pane-1']?.url === profileE2eAlphaUrl &&
            migrated.state.panes['pane-2']?.url === profileE2eBetaUrl &&
            migrated.state.panes['pane-3']?.url === profileE2eNoteUrl &&
            migratedSnapTabs.length === 3 &&
            rewrittenStrippedGroups,
        );
      } finally {
        legacyStore.dispose();
      }

      // 2. Boot production-equivalent multi-profile stack in isolated profileDataDir
      const shellSessionRef = session.fromPartition(SHELL_SESSION_PARTITION);
      const shellUaBefore = shellSessionRef.getUserAgent();
      profileSettingsStore = createSettingsStore({ dataDir: profileDataDir, log });
      profileStore = createProfileStore({ dataDir: profileDataDir, log });
      profileRuntimes = createProfileRuntimeManager({
        dataDir: profileDataDir,
        settingsStore: profileSettingsStore,
        shellSession: shellSessionRef,
        resolvePaneId: (webContents, profileId) => {
          if (!webContents) return null;
          const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
          if (!match || match.window.profileId !== profileId) return null;
          return match.paneId;
        },
        log,
      });

      let activeStoreRef: ProfileStore = profileStore;
      let activeRuntimesRef: ProfileRuntimeManager = profileRuntimes;
      let activeSettingsRef: SettingsStore = profileSettingsStore;
      const buildProfileSummariesE2e = (): ProfileSummary[] => {
        const openWindows = mainWindowRegistry.getAllWindows();
        const winCount = new Map<string, number>();
        const tabCount = new Map<string, number>();
        for (const w of openWindows) {
          if (w.isDestroyed()) continue;
          winCount.set(w.profileId, (winCount.get(w.profileId) ?? 0) + 1);
          tabCount.set(
            w.profileId,
            (tabCount.get(w.profileId) ?? 0) + w.controller.getSnapshot().tabs.length,
          );
        }
        return activeStoreRef.list().map((rec) => ({
          id: rec.id,
          name: rec.name,
          icon: normalizeProfileAvatarIcon(rec.icon),
          isDefault: rec.isDefault,
          openWindowCount: winCount.get(rec.id) ?? 0,
          tabCount: tabCount.get(rec.id) ?? 0,
          lastUsedAt: 0,
        }));
      };
      const broadcastProfileUpdatesE2e = (): void => {
        for (const w of mainWindowRegistry.getAllWindows()) {
          if (!w.isDestroyed()) w.refreshProfileSnapshot();
        }
      };
      const createProfileMainWindowE2e = async (
        profileId: string,
        initialState?: ReturnType<
          NonNullable<ReturnType<typeof createTilingCoreWorkspaceController>['getWorkspaceState']>
        >,
      ): Promise<MainWindow> => {
        const rt = await activeRuntimesRef.ensureProfileInitialized(profileId);
        const ctrl = createTilingCoreWorkspaceController({
          ...(initialState ? { initialState } : { initialUrl: 'about:blank' }),
        });
        if (!initialState) {
          for (const p of ctrl.getSnapshot().panes) {
            ctrl.navigatePane(p.id, 'about:blank');
          }
        }
        const w = new MainWindow({
          controller: ctrl,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          profileId,
          browsingSession: rt.session as ElectronSession,
          browsingStore: rt.browsingStore,
          extensionManager: rt.extensionManager,
          downloadManager: rt.downloadManager,
          settingsStore: activeSettingsRef,
          siteDataManager: rt.siteDataManager,
          permissionManager: rt.permissionManager,
          getProfilesSnapshot: buildProfileSummariesE2e,
          show: false,
          animateLayout: false,
          log,
        });
        profileE2eWindows.add(w);
        await withTimeout(w.chromeReady, 8000, undefined);
        await waitForAsync(
          async () =>
            (await evaluate<string>(w.chromeView.webContents, 'typeof window.tilde')) === 'object' &&
            (await evaluate<number>(
              w.chromeView.webContents,
              "document.querySelectorAll('.pane-island').length",
            )) > 0,
          6000,
          60,
        );
        broadcastProfileUpdatesE2e();
        return w;
      };
      const closeWindowsForProfileE2e = async (profileId: string): Promise<void> => {
        const targets = mainWindowRegistry.getWindowsByProfile(profileId);
        for (const w of targets) {
          captureWindowDiagnostics(w);
          profileE2eWindows.delete(w);
          if (!w.window.isDestroyed()) {
            w.window.destroy();
          }
        }
        await delay(60);
      };

      setProfileIpcHandlers({
        listProfiles: () => buildProfileSummariesE2e(),
        createProfile: async (input: CreateProfileInput) => {
          const created = activeStoreRef.create({
            name: input.name,
            ...(input.icon ? { icon: input.icon } : {}),
          });
          if (input.openWindow) {
            await createProfileMainWindowE2e(created.id);
          } else {
            broadcastProfileUpdatesE2e();
          }
          return (
            buildProfileSummariesE2e().find((entry) => entry.id === created.id) ?? {
              id: created.id,
              name: created.name,
              icon: normalizeProfileAvatarIcon(created.icon),
              isDefault: created.isDefault,
              openWindowCount: 0,
              tabCount: 0,
              lastUsedAt: 0,
            }
          );
        },
        updateProfile: (profileId: string, patch: UpdateProfileInput) => {
          const updated = activeStoreRef.update(profileId, patch);
          broadcastProfileUpdatesE2e();
          return (
            buildProfileSummariesE2e().find((entry) => entry.id === updated.id) ?? {
              id: updated.id,
              name: updated.name,
              icon: normalizeProfileAvatarIcon(updated.icon),
              isDefault: updated.isDefault,
              openWindowCount: 0,
              tabCount: 0,
              lastUsedAt: 0,
            }
          );
        },
        deleteProfile: async (profileId: string) => {
          if (profileId === DEFAULT_PROFILE_ID) {
            throw new Error('Cannot delete the default profile.');
          }
          if (!activeStoreRef.get(profileId)) return false;
          await closeWindowsForProfileE2e(profileId);
          activeStoreRef.delete(profileId);
          await activeRuntimesRef.deleteProfileRuntime(profileId);
          broadcastProfileUpdatesE2e();
          return true;
        },
        switchProfile: async (profileId: string) => {
          if (!activeStoreRef.get(profileId)) return;
          activeStoreRef.setLastActiveProfileId(profileId);
          const existing = mainWindowRegistry.getWindowsByProfile(profileId);
          if (existing.length === 0) {
            await createProfileMainWindowE2e(profileId);
          } else {
            mainWindowRegistry.setFocused(existing[0]!);
          }
          broadcastProfileUpdatesE2e();
        },
        openProfileWindow: async (profileId: string) => {
          if (!activeStoreRef.get(profileId)) {
            throw new Error(`Profile "${profileId}" does not exist.`);
          }
          await createProfileMainWindowE2e(profileId);
        },
      });

      // 3. Default 'Personal' profile uses session.defaultSession and root <TILDE_DATA_DIR>
      const defaultRecord = profileStore.get(DEFAULT_PROFILE_ID);
      const personalRuntime = await profileRuntimes.ensureProfileInitialized(DEFAULT_PROFILE_ID);
      const personalWindow = await createProfileMainWindowE2e(DEFAULT_PROFILE_ID);
      const personalChromeWc = personalWindow.chromeView.webContents;
      const getPersonalState = (): Promise<WorkspaceSnapshot> =>
        evaluate<WorkspaceSnapshot>(personalChromeWc, 'window.tilde.getState()');

      const personalInitialSnap = await getPersonalState();
      const personalInitialPaneWc = personalInitialSnap.panes[0]
        ? await waitForPaneWebContents(personalWindow, personalInitialSnap.panes[0].id, 3000)
        : null;
      multiProfileDefaultPersonalOk = Boolean(
        defaultRecord &&
          defaultRecord.id === 'default' &&
          defaultRecord.name === 'Personal' &&
          defaultRecord.isDefault === true &&
          personalRuntime.isDefault === true &&
          personalRuntime.partition === null &&
          personalRuntime.dataDir === resolvedProfileDataDir &&
          personalRuntime.session === session.defaultSession &&
          personalRuntime.session !== shellSessionRef &&
          personalWindow.profileId === 'default' &&
          personalInitialPaneWc !== null &&
          personalInitialPaneWc.session === session.defaultSession,
      );

      // 4. Flat sidebar zero group headers / zero tab-group-menu + Top & Side flat keyboard nav
      await evaluate<void>(personalChromeWc, "window.tilde.setTabBarMode('side')");
      await evaluate<void>(
        personalChromeWc,
        `window.tilde.createTab(${JSON.stringify({ url: `${profileE2eNoteUrl}?flat=1` })})`,
      );
      await evaluate<void>(
        personalChromeWc,
        `window.tilde.createTab(${JSON.stringify({ url: `${profileE2eNoteUrl}?flat=2` })})`,
      );
      await evaluate<void>(
        personalChromeWc,
        `window.tilde.createTab(${JSON.stringify({ url: `${profileE2eNoteUrl}?flat=3` })})`,
      );
      const multiTabSnap = await getPersonalState();
      // Pin the second tab so pinned-first flat order is actively exercised
      if (multiTabSnap.tabs[1]) {
        await evaluate<void>(
          personalChromeWc,
          `window.tilde.setTabPinned(${JSON.stringify(multiTabSnap.tabs[1].id)}, true)`,
        );
      }
      await delay(80);
      const flatSideSnap = await getPersonalState();
      const sideDomCheck = await evaluate<{
        hasSideBar: boolean;
        tabItemCount: number;
        groupSelectorCount: number;
        groupHeaderTextCount: number;
      }>(
        personalChromeWc,
        `(() => {
          const sideBar = document.querySelector('.side-tab-bar');
          const tabItems = document.querySelectorAll('.side-tabs [role="tab"].tab-pill');
          const groupEls = document.querySelectorAll(
            '.tab-group, .side-group, .tab-group-header, .group-header, [class*="tab-group"], [data-group-id], [data-group]'
          );
          const groupRoleHeaders = Array.from(document.querySelectorAll('.side-tabs [role="button"], .side-tabs button'))
            .filter((el) => /group/i.test(el.getAttribute('aria-label') || ''));
          return {
            hasSideBar: Boolean(sideBar),
            tabItemCount: tabItems.length,
            groupSelectorCount: groupEls.length,
            groupHeaderTextCount: groupRoleHeaders.length,
          };
        })()`,
      );
      // Verify legacy 'tab-group-menu' popover kind is rejected/sanitized to 'none'
      await evaluate<void>(
        personalChromeWc,
        `window.tilde.openTopPopover({
          kind: 'tab-group-menu',
          anchorRect: { x: 40, y: 120, width: 120, height: 28 },
          placement: 'side',
        })`,
      );
      await delay(60);
      const afterRejectedGroupMenu = await getPersonalState();
      const tabGroupMenuRejected =
        !personalWindow.topPopoverOverlay.isMounted() &&
        (!afterRejectedGroupMenu.topPopover || afterRejectedGroupMenu.topPopover.kind === 'none');

      flatSidebarZeroGroupsOk = Boolean(
        flatSideSnap.tabBarMode === 'side' &&
          flatSideSnap.tabs.length >= 4 &&
          sideDomCheck.hasSideBar &&
          sideDomCheck.tabItemCount === flatSideSnap.tabs.length &&
          sideDomCheck.groupSelectorCount === 0 &&
          sideDomCheck.groupHeaderTextCount === 0 &&
          tabGroupMenuRejected,
      );

      // Real sendInputEvent Ctrl+Tab and Cmd+1..9 flat traversal in BOTH top and side tab bars
      const verifyFlatKeyboardNavInMode = async (
        mode: 'top' | 'side',
      ): Promise<{ ok: boolean; details: Record<string, unknown> }> => {
        await evaluate<void>(
          personalChromeWc,
          `window.tilde.setTabBarMode(${JSON.stringify(mode)})`,
        );
        await delay(80);
        const snap0 = await getPersonalState();
        const tabIds = snap0.tabs.map((t) => t.id);
        if (tabIds.length < 3) {
          return { ok: false, details: { mode, reason: 'insufficient tabs', count: tabIds.length } };
        }
        await evaluate<void>(
          personalChromeWc,
          `window.tilde.selectTab(${JSON.stringify(tabIds[0])})`,
        );
        await delay(50);

        const getActivePaneWc = async (): Promise<WebContents | null> => {
          const s = await getPersonalState();
          if (!s.activePaneId) return null;
          personalWindow.paneViews.focusPaneView(s.activePaneId);
          return waitForPaneWebContents(personalWindow, s.activePaneId, 3000);
        };

        // Walk every tab via real Ctrl+Tab in exact flat order + wrap back to tabIds[0]
        let ctrlTabCycleOk = true;
        for (let step = 1; step <= tabIds.length; step += 1) {
          const expectedId = tabIds[step % tabIds.length]!;
          const wc = await getActivePaneWc();
          if (!wc) {
            ctrlTabCycleOk = false;
            break;
          }
          sendKeyShortcut(wc, 'Tab', ['control']);
          const matched = await waitForAsync(
            async () => (await getPersonalState()).activeTabId === expectedId,
            2000,
            25,
          );
          if (!matched) {
            ctrlTabCycleOk = false;
            break;
          }
        }

        // Verify Cmd+1, Cmd+2, Cmd+3, Cmd+9 (last tab) in flat order
        const cmdDigitChecks: Record<string, boolean> = {};
        const digitTargets: Array<[string, string]> = [
          ['2', tabIds[1]!],
          ['3', tabIds[2]!],
          ['9', tabIds[tabIds.length - 1]!],
          ['1', tabIds[0]!],
        ];
        for (const [digit, expectedId] of digitTargets) {
          const wc = await getActivePaneWc();
          if (!wc) {
            cmdDigitChecks[`cmd${digit}`] = false;
            continue;
          }
          sendKeyShortcut(wc, digit, ['meta']);
          cmdDigitChecks[`cmd${digit}`] = await waitForAsync(
            async () => (await getPersonalState()).activeTabId === expectedId,
            2000,
            25,
          );
        }
        const digitsOk = Object.values(cmdDigitChecks).every(Boolean);
        return {
          ok: snap0.tabBarMode === mode && ctrlTabCycleOk && digitsOk,
          details: { mode, tabCount: tabIds.length, ctrlTabCycleOk, ...cmdDigitChecks },
        };
      };

      const topFlatNav = await verifyFlatKeyboardNavInMode('top');
      const sideFlatNav = await verifyFlatKeyboardNavInMode('side');
      flatTabKeyboardNavTopAndSideOk = topFlatNav.ok && sideFlatNav.ok;
      flatSidebarReport = {
        flatSidebarZeroGroupsOk,
        sideDomCheck,
        tabGroupMenuRejected,
        legacyWorkspaceMigrationOk,
        flatTabKeyboardNavTopAndSideOk,
        topFlatNav: topFlatNav.details,
        sideFlatNav: sideFlatNav.details,
      };

      // 5. Real sendInputEvent click on Profile Switcher trigger -> #top-popover mounts
      //    strictly above ALL tiled and floating pane WebContentsViews, then detaches on close.
      const preSwitcherSnap = await getPersonalState();
      const switcherSeedPaneId = preSwitcherSnap.panes[0]?.id;
      let switcherFloatPaneId: string | null = null;
      if (switcherSeedPaneId) {
        await evaluate<void>(
          personalChromeWc,
          `window.tilde.splitPane(${JSON.stringify(switcherSeedPaneId)}, 'right', ${JSON.stringify(profileE2eNoteUrl)})`,
        );
        const afterSplitForFloat = await getPersonalState();
        const floatTarget = afterSplitForFloat.panes.find((p) => p.id !== switcherSeedPaneId);
        if (floatTarget) {
          switcherFloatPaneId = floatTarget.id;
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.floatPane(${JSON.stringify(floatTarget.id)}, ${JSON.stringify({ x: 260, y: 150, width: 420, height: 280 })})`,
          );
        }
      }
      await delay(100);
      const withFloatSnap = await getPersonalState();
      const maxPersonalPaneChildIndex = (): number => {
        const children = personalWindow.window.contentView.children;
        let maxIdx = -1;
        for (const p of withFloatSnap.panes) {
          const v = personalWindow.paneViews.getHostView(p.id);
          if (v) maxIdx = Math.max(maxIdx, children.indexOf(v));
        }
        for (const fp of withFloatSnap.floatingPanes) {
          const cv = personalWindow.floatingChrome.getView(fp.id);
          const wv = personalWindow.paneViews.getHostView(fp.id);
          if (cv) maxIdx = Math.max(maxIdx, children.indexOf(cv));
          if (wv) maxIdx = Math.max(maxIdx, children.indexOf(wv));
        }
        return maxIdx;
      };

      const profileBtnClicked = await clickSelectorReal(
        personalChromeWc,
        '.profile-trigger-btn--side',
      );
      const switcherOpened = profileBtnClicked
        ? await waitForAsync(async () => {
            const snap = await getPersonalState();
            return (
              snap.topPopover?.kind === 'profile-switcher' &&
              personalWindow.topPopoverOverlay.isMounted()
            );
          }, 3000, 40)
        : false;
      const topPopView = personalWindow.topPopoverOverlay.getView();
      const topPopWc = personalWindow.topPopoverOverlay.getWebContents();
      const childrenWhenSwitcherOpen = personalWindow.window.contentView.children;
      const topPopIdx = topPopView ? childrenWhenSwitcherOpen.indexOf(topPopView) : -1;
      const maxPaneIdx = maxPersonalPaneChildIndex();
      const switcherAboveAllPanes =
        withFloatSnap.floatingPanes.length >= 1 &&
        maxPaneIdx > 0 &&
        topPopIdx > maxPaneIdx;
      const switcherMenuRendered = topPopWc
        ? await waitForAsync(
            async () =>
              evaluate<boolean>(
                topPopWc,
                "Boolean(document.querySelector('.tilde-profile-menu') && (document.querySelector('.tilde-profile-menu')?.textContent || '').includes('Personal'))",
              ),
            4000,
            40,
          )
        : false;

      // Close via real sendInputEvent Escape on #top-popover and verify clean detach
      if (topPopWc) {
        topPopWc.focus();
        sendKeyShortcut(topPopWc, 'Escape');
      }
      const switcherDetachedOnClose = await waitForAsync(async () => {
        const snap = await getPersonalState();
        return (
          (!snap.topPopover || snap.topPopover.kind === 'none') &&
          !personalWindow.topPopoverOverlay.isMounted() &&
          (!topPopView || !personalWindow.window.contentView.children.includes(topPopView))
        );
      }, 3000, 40);

      multiProfileSwitcherPopoverZOrderOk = Boolean(
        profileBtnClicked &&
          switcherOpened &&
          switcherAboveAllPanes &&
          switcherMenuRendered &&
          switcherDetachedOnClose,
      );

      if (switcherFloatPaneId) {
        await evaluate<void>(
          personalChromeWc,
          `window.tilde.closePane(${JSON.stringify(switcherFloatPaneId)})`,
        );
        await delay(40);
      }

      // 6. Re-open Profile Switcher via real click, create 'Work' profile via real UI input,
      //    open its window, verify isolated dir/session, and prove 100% storage/session isolation.
      const reopenedForCreate = await clickSelectorReal(
        personalChromeWc,
        '.profile-trigger-btn--side',
      );
      const readyForCreateClick = reopenedForCreate
        ? await waitForAsync(
            async () => {
              const wc = personalWindow.topPopoverOverlay.getWebContents();
              return Boolean(
                wc &&
                  personalWindow.topPopoverOverlay.isMounted() &&
                  (await evaluate<boolean>(
                    wc,
                    "Boolean(document.querySelector('.tilde-profile-menu'))",
                  )),
              );
            },
            3000,
            40,
          )
        : false;
      const createPopWc = personalWindow.topPopoverOverlay.getWebContents();
      let createMenuDebug: Record<string, unknown> = {};
      if (readyForCreateClick && createPopWc) {
        await delay(80);
        createMenuDebug = await evaluate<Record<string, unknown>>(
          createPopWc,
          `(() => {
            const els = Array.from(document.querySelectorAll('.tilde-profile-menu [role="menuitem"]'));
            const target = els.find((n) => (n.textContent || '').includes('New Profile'));
            const r = target ? target.getBoundingClientRect() : null;
            const hit = r ? document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)) : null;
            return {
              viewport: { w: window.innerWidth, h: window.innerHeight },
              itemCount: els.length,
              targetRect: r ? { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null,
              hitClass: hit ? hit.className : null,
              hitTag: hit ? hit.tagName : null,
            };
          })()`,
        );
      }
      const clickedNewProfile =
        readyForCreateClick && createPopWc
          ? await clickByTextReal(
              createPopWc,
              '.tilde-profile-menu [role="menuitem"]',
              'New Profile',
            )
          : false;
      const createFormVisible =
        clickedNewProfile && createPopWc
          ? await waitForAsync(
              async () =>
                evaluate<boolean>(
                  createPopWc,
                  'Boolean(document.querySelector(\'input[aria-label="New profile name"]\'))',
                ),
              3000,
              40,
            )
          : false;
      if (!createFormVisible && createPopWc) {
        createMenuDebug.afterClickPopover = (await getPersonalState()).topPopover ?? null;
        createMenuDebug.afterClickMounted = personalWindow.topPopoverOverlay.isMounted();
        createMenuDebug.afterClickMenuHtml = await evaluate<string>(
          createPopWc,
          "(document.querySelector('.tilde-profile-menu')?.outerHTML || '').slice(0, 400)",
        );
      }
      let workCreatedViaUi = false;
      if (createFormVisible && createPopWc) {
        await clickSelectorReal(createPopWc, 'input[aria-label="New profile name"]');
        await delay(40);
        await typeTextReal(createPopWc, 'Work');
        await delay(40);
        await clickSelectorReal(createPopWc, '.tilde-profile-menu__create button[type="submit"]');
        workCreatedViaUi = await waitForAsync(async () => {
          const rec = profileStore?.list().find((p) => p.name === 'Work');
          if (!rec) return false;
          return mainWindowRegistry.getWindowsByProfile(rec.id).length === 1;
        }, 8000, 60);
      }

      const workRecord = profileStore.list().find((p) => p.name === 'Work') ?? null;
      const workProfileId = workRecord?.id ?? '';
      const workRuntime = workProfileId ? profileRuntimes.getRuntime(workProfileId) : null;
      const workWindow = workProfileId
        ? mainWindowRegistry.getWindowsByProfile(workProfileId)[0] ?? null
        : null;
      const expectedWorkDir = workProfileId
        ? path.join(resolvedProfileDataDir, 'profiles', workProfileId)
        : '';
      const expectedWorkPartition = workProfileId ? `persist:profile-${workProfileId}` : '';
      const workSessionRef = expectedWorkPartition
        ? session.fromPartition(expectedWorkPartition)
        : null;

      let workIsolatedDirAndSessionOk = false;
      let cookieAndLocalStorageIsolationOk = false;
      let historyAndBookmarksIsolationOk = false;
      let permissionsIsolationOk = false;
      let shellPartitionUntouchedOk = false;

      if (workRecord && workRuntime && workWindow && workSessionRef) {
        const workChromeWc = workWindow.chromeView.webContents;
        const getWorkState = (): Promise<WorkspaceSnapshot> =>
          evaluate<WorkspaceSnapshot>(workChromeWc, 'window.tilde.getState()');

        const personalWorkSnap = await getPersonalState();
        const workSnap0 = await getWorkState();
        const pPaneId = personalWorkSnap.activePaneId;
        const wPaneId = workSnap0.activePaneId;
        const pPaneWc = pPaneId ? await waitForPaneWebContents(personalWindow, pPaneId, 4000) : null;
        const wPaneWc = wPaneId ? await waitForPaneWebContents(workWindow, wPaneId, 4000) : null;

        workIsolatedDirAndSessionOk = Boolean(
          workCreatedViaUi &&
            workRuntime.isDefault === false &&
            workRuntime.partition === expectedWorkPartition &&
            workRuntime.dataDir === expectedWorkDir &&
            workRuntime.session === workSessionRef &&
            workRuntime.session !== session.defaultSession &&
            workRuntime.session !== shellSessionRef &&
            wPaneWc !== null &&
            wPaneWc.session === workSessionRef &&
            pPaneWc !== null &&
            pPaneWc.session === session.defaultSession,
        );

        if (pPaneId && wPaneId && pPaneWc && wPaneWc) {
          // Navigate both profiles to local 127.0.0.1 /site-data and set distinct cookies & localStorage
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.navigatePane(${JSON.stringify(pPaneId)}, ${JSON.stringify(profileE2eSiteDataUrl)})`,
          );
          await evaluate<void>(
            workChromeWc,
            `window.tilde.navigatePane(${JSON.stringify(wPaneId)}, ${JSON.stringify(profileE2eSiteDataUrl)})`,
          );
          await waitForAsync(
            async () =>
              pPaneWc.getURL() === profileE2eSiteDataUrl &&
              !pPaneWc.isLoadingMainFrame() &&
              wPaneWc.getURL() === profileE2eSiteDataUrl &&
              !wPaneWc.isLoadingMainFrame(),
            8000,
            60,
          );
          await delay(80);

          await evaluate<void>(
            pPaneWc,
            `document.cookie = 'tilde_prof_cookie=personal_only; path=/'; localStorage.setItem('tilde_prof_ls', 'personal_secret');`,
          );
          await evaluate<void>(
            wPaneWc,
            `document.cookie = 'tilde_prof_cookie=work_only; path=/'; localStorage.setItem('tilde_prof_ls', 'work_secret');`,
          );

          const pStorageRead = await evaluate<{ cookie: string; ls: string | null }>(
            pPaneWc,
            `({ cookie: document.cookie, ls: localStorage.getItem('tilde_prof_ls') })`,
          );
          const wStorageRead = await evaluate<{ cookie: string; ls: string | null }>(
            wPaneWc,
            `({ cookie: document.cookie, ls: localStorage.getItem('tilde_prof_ls') })`,
          );
          const personalSessionCookies = await session.defaultSession.cookies.get({
            url: baseUrl,
            name: 'tilde_prof_cookie',
          });
          const workSessionCookies = await workSessionRef.cookies.get({
            url: baseUrl,
            name: 'tilde_prof_cookie',
          });
          const shellSessionCookies = await shellSessionRef.cookies.get({ url: baseUrl });

          cookieAndLocalStorageIsolationOk = Boolean(
            pStorageRead.cookie.includes('tilde_prof_cookie=personal_only') &&
              !pStorageRead.cookie.includes('work_only') &&
              pStorageRead.ls === 'personal_secret' &&
              wStorageRead.cookie.includes('tilde_prof_cookie=work_only') &&
              !wStorageRead.cookie.includes('personal_only') &&
              wStorageRead.ls === 'work_secret' &&
              personalSessionCookies.some((c) => c.value === 'personal_only') &&
              !personalSessionCookies.some((c) => c.value === 'work_only') &&
              workSessionCookies.some((c) => c.value === 'work_only') &&
              !workSessionCookies.some((c) => c.value === 'personal_only'),
          );
          shellPartitionUntouchedOk =
            shellSessionCookies.length === 0 && shellSessionRef.getUserAgent() === shellUaBefore;

          // Distinct history & bookmarks per profile
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.navigatePane(${JSON.stringify(pPaneId)}, ${JSON.stringify(profileE2ePersonalUrl)})`,
          );
          await evaluate<void>(
            workChromeWc,
            `window.tilde.navigatePane(${JSON.stringify(wPaneId)}, ${JSON.stringify(profileE2eWorkUrl)})`,
          );
          await waitForAsync(
            async () =>
              personalRuntime.browsingStore.getHistoryEntry(profileE2ePersonalUrl) !== null &&
              workRuntime.browsingStore.getHistoryEntry(profileE2eWorkUrl) !== null,
            8000,
            60,
          );
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.toggleBookmark(${JSON.stringify(pPaneId)})`,
          );
          await evaluate<void>(
            workChromeWc,
            `window.tilde.toggleBookmark(${JSON.stringify(wPaneId)})`,
          );
          personalRuntime.browsingStore.flush();
          workRuntime.browsingStore.flush();
          await delay(40);
          const pSnapHist = await getPersonalState();
          const wSnapHist = await getWorkState();

          historyAndBookmarksIsolationOk = Boolean(
            personalRuntime.browsingStore.isBookmarked(profileE2ePersonalUrl) &&
              !personalRuntime.browsingStore.isBookmarked(profileE2eWorkUrl) &&
              personalRuntime.browsingStore.getHistoryEntry(profileE2ePersonalUrl) !== null &&
              personalRuntime.browsingStore.getHistoryEntry(profileE2eWorkUrl) === null &&
              workRuntime.browsingStore.isBookmarked(profileE2eWorkUrl) &&
              !workRuntime.browsingStore.isBookmarked(profileE2ePersonalUrl) &&
              workRuntime.browsingStore.getHistoryEntry(profileE2eWorkUrl) !== null &&
              workRuntime.browsingStore.getHistoryEntry(profileE2ePersonalUrl) === null &&
              Boolean(pSnapHist.bookmarks?.some((b) => b.url === profileE2ePersonalUrl)) &&
              !pSnapHist.bookmarks?.some((b) => b.url === profileE2eWorkUrl) &&
              Boolean(wSnapHist.bookmarks?.some((b) => b.url === profileE2eWorkUrl)) &&
              !wSnapHist.bookmarks?.some((b) => b.url === profileE2ePersonalUrl),
          );

          // Distinct site permissions per profile on the same origin
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.setSitePermission(${JSON.stringify(baseUrl)}, 'notifications', 'allow')`,
          );
          await evaluate<void>(
            workChromeWc,
            `window.tilde.setSitePermission(${JSON.stringify(baseUrl)}, 'notifications', 'deny')`,
          );
          const pPerms = await evaluate<SitePermissionEntry[]>(
            personalChromeWc,
            `window.tilde.listSitePermissions(${JSON.stringify(baseUrl)})`,
          );
          const wPerms = await evaluate<SitePermissionEntry[]>(
            workChromeWc,
            `window.tilde.listSitePermissions(${JSON.stringify(baseUrl)})`,
          );
          permissionsIsolationOk = Boolean(
            personalRuntime.permissionsStore.getDecision(baseUrl, 'notifications') === 'allow' &&
              workRuntime.permissionsStore.getDecision(baseUrl, 'notifications') === 'deny' &&
              pPerms.some((e) => e.permission === 'notifications' && e.decision === 'allow') &&
              wPerms.some((e) => e.permission === 'notifications' && e.decision === 'deny') &&
              existsSync(expectedWorkDir),
          );
        }

        multiProfileCreateWorkAndIsolationOk = Boolean(
          workIsolatedDirAndSessionOk &&
            cookieAndLocalStorageIsolationOk &&
            historyAndBookmarksIsolationOk &&
            permissionsIsolationOk &&
            shellPartitionUntouchedOk,
        );

        // 7. Cross-profile drag boundary rejects dropping a 'Personal' tab into 'Work' window
        const personalDragMarkerTitle = 'Personal-Only-Drag-Marker';
        const personalPreRename = await getPersonalState();
        const personalDragTabId = personalPreRename.tabs[0]?.id ?? '';
        if (personalDragTabId) {
          await evaluate<void>(
            personalChromeWc,
            `window.tilde.renameTab(${JSON.stringify(personalDragTabId)}, ${JSON.stringify(personalDragMarkerTitle)})`,
          );
          await delay(30);
        }
        const personalBeforeDrag = await getPersonalState();
        const workBeforeDrag = await getWorkState();
        const workBounds = workWindow.getWindowBounds();
        const workCenterPoint = {
          x: Math.round(workBounds.x + workBounds.width / 2),
          y: Math.round(workBounds.y + workBounds.height / 2),
        };
        const registryBlocksCrossProfileTarget =
          mainWindowRegistry.findWindowAtScreenPoint(
            workCenterPoint,
            personalWindow.windowId,
            personalWindow.profileId,
          ) === null;
        personalWindow.startTabDrag(personalDragTabId);
        const directDropRejected = !workWindow.acceptCrossWindowTabDrop(
          personalWindow.windowId,
          personalDragTabId,
        );
        await evaluate<void>(
          workChromeWc,
          `window.tilde.acceptCrossWindowTabDrop(${personalWindow.windowId}, ${JSON.stringify(personalDragTabId)})`,
        );
        mainWindowRegistry.clearTabDrag(personalDragTabId);
        await delay(40);
        const personalAfterDrag = await getPersonalState();
        const workAfterDrag = await getWorkState();
        multiProfileCrossWindowDragRejectedOk = Boolean(
          personalDragTabId &&
            registryBlocksCrossProfileTarget &&
            directDropRejected &&
            personalAfterDrag.tabs.length === personalBeforeDrag.tabs.length &&
            workAfterDrag.tabs.length === workBeforeDrag.tabs.length &&
            personalAfterDrag.tabs.some(
              (t) => t.id === personalDragTabId && t.title === personalDragMarkerTitle,
            ) &&
            !workAfterDrag.tabs.some((t) => t.title === personalDragMarkerTitle),
        );

        // 8. Persistence reload restores profiles & per-profile workspaces cleanly,
        //    deleting 'default' is refused, and deleting 'Work' cleans up cleanly.
        const savedPersonalState = personalWindow.controller.getWorkspaceState?.();
        const savedWorkState = workWindow.controller.getWorkspaceState?.();
        if (savedPersonalState) {
          personalRuntime.workspaceStore.saveWindowsNow([{ state: savedPersonalState }]);
        }
        if (savedWorkState) {
          workRuntime.workspaceStore.saveWindowsNow([{ state: savedWorkState }]);
        }
        personalRuntime.browsingStore.flush();
        workRuntime.browsingStore.flush();
        session.defaultSession.flushStorageData();
        workSessionRef.flushStorageData();

        await closeWindowsForProfileE2e(DEFAULT_PROFILE_ID);
        await closeWindowsForProfileE2e(workProfileId);
        profileRuntimes.dispose({ flush: true });
        profileRuntimes = null;
        profileStore.dispose();
        profileStore = null;
        profileSettingsStore.dispose();
        profileSettingsStore = null;
        await delay(80);

        // Boot fresh stores, runtimes, and windows from profileDataDir
        reloadedProfileSettingsStore = createSettingsStore({ dataDir: profileDataDir, log });
        reloadedProfileStore = createProfileStore({ dataDir: profileDataDir, log });
        reloadedProfileRuntimes = createProfileRuntimeManager({
          dataDir: profileDataDir,
          settingsStore: reloadedProfileSettingsStore,
          shellSession: shellSessionRef,
          resolvePaneId: (webContents, profileId) => {
            if (!webContents) return null;
            const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
            if (!match || match.window.profileId !== profileId) return null;
            return match.paneId;
          },
          log,
        });
        activeStoreRef = reloadedProfileStore;
        activeRuntimesRef = reloadedProfileRuntimes;
        activeSettingsRef = reloadedProfileSettingsStore;

        const reloadedProfiles = reloadedProfileStore.list();
        const reloadedPersonalRt =
          await reloadedProfileRuntimes.ensureProfileInitialized(DEFAULT_PROFILE_ID);
        const reloadedWorkRt =
          await reloadedProfileRuntimes.ensureProfileInitialized(workProfileId);
        const reloadedPersonalWs = reloadedPersonalRt.workspaceStore.loadWindows()[0] ?? null;
        const reloadedWorkWs = reloadedWorkRt.workspaceStore.loadWindows()[0] ?? null;
        const reloadedPersonalWin = await createProfileMainWindowE2e(
          DEFAULT_PROFILE_ID,
          reloadedPersonalWs?.state,
        );
        const reloadedWorkWin = await createProfileMainWindowE2e(
          workProfileId,
          reloadedWorkWs?.state,
        );
        const reloadedPersonalSnap = await evaluate<WorkspaceSnapshot>(
          reloadedPersonalWin.chromeView.webContents,
          'window.tilde.getState()',
        );
        const reloadedWorkSnap = await evaluate<WorkspaceSnapshot>(
          reloadedWorkWin.chromeView.webContents,
          'window.tilde.getState()',
        );
        const reloadedPersonalCookies = await session.defaultSession.cookies.get({
          url: baseUrl,
          name: 'tilde_prof_cookie',
        });
        const reloadedWorkCookies = await workSessionRef.cookies.get({
          url: baseUrl,
          name: 'tilde_prof_cookie',
        });

        const reloadSubChecks = {
          profilesListOk:
            reloadedProfiles.some((p) => p.id === DEFAULT_PROFILE_ID && p.name === 'Personal') &&
            reloadedProfiles.some((p) => p.id === workProfileId && p.name === 'Work'),
          personalWsLoaded: reloadedPersonalWs !== null,
          workWsLoaded: reloadedWorkWs !== null,
          personalTabsMatch: reloadedPersonalSnap.tabs.length === personalBeforeDrag.tabs.length,
          workTabsMatch: reloadedWorkSnap.tabs.length === workBeforeDrag.tabs.length,
          personalBookmarkRestored:
            reloadedPersonalRt.browsingStore.isBookmarked(profileE2ePersonalUrl) &&
            !reloadedPersonalRt.browsingStore.isBookmarked(profileE2eWorkUrl),
          workBookmarkRestored:
            reloadedWorkRt.browsingStore.isBookmarked(profileE2eWorkUrl) &&
            !reloadedWorkRt.browsingStore.isBookmarked(profileE2ePersonalUrl),
          permissionsRestored:
            reloadedPersonalRt.permissionsStore.getDecision(baseUrl, 'notifications') === 'allow' &&
            reloadedWorkRt.permissionsStore.getDecision(baseUrl, 'notifications') === 'deny',
          cookiesRestored:
            reloadedPersonalCookies.some((c) => c.value === 'personal_only') &&
            reloadedWorkCookies.some((c) => c.value === 'work_only'),
        };
        const reloadRestoredOk = Object.values(reloadSubChecks).every(Boolean);

        // Refusing deletion of 'default' across store, runtime, and IPC
        let storeRefusedDefaultDelete = false;
        try {
          reloadedProfileStore.delete(DEFAULT_PROFILE_ID);
        } catch {
          storeRefusedDefaultDelete = true;
        }
        let runtimeRefusedDefaultDelete = false;
        try {
          await reloadedProfileRuntimes.deleteProfileRuntime(DEFAULT_PROFILE_ID);
        } catch {
          runtimeRefusedDefaultDelete = true;
        }
        const ipcRefusedDefaultDelete = await evaluate<boolean>(
          reloadedPersonalWin.chromeView.webContents,
          `(async () => {
            try {
              await window.tilde.deleteProfile('default');
              return false;
            } catch {
              return true;
            }
          })()`,
        );

        // Deleting 'Work' cleans up its windows, store entry, runtime, directory, and session
        const deleteWorkReturnedTrue = await evaluate<boolean>(
          reloadedPersonalWin.chromeView.webContents,
          `window.tilde.deleteProfile(${JSON.stringify(workProfileId)})`,
        );
        await delay(80);
        const workCookiesAfterDelete = await workSessionRef.cookies.get({
          url: baseUrl,
          name: 'tilde_prof_cookie',
        });
        const personalCookiesAfterDelete = await session.defaultSession.cookies.get({
          url: baseUrl,
          name: 'tilde_prof_cookie',
        });
        const shellCookiesAfterDelete = await shellSessionRef.cookies.get({ url: baseUrl });
        const deleteWorkCleanOk = Boolean(
          deleteWorkReturnedTrue === true &&
            mainWindowRegistry.getWindowsByProfile(workProfileId).length === 0 &&
            reloadedProfileStore.get(workProfileId) === null &&
            reloadedProfileStore.get(DEFAULT_PROFILE_ID) !== null &&
            !reloadedProfileRuntimes.hasRuntime(workProfileId) &&
            !existsSync(expectedWorkDir) &&
            workCookiesAfterDelete.length === 0 &&
            personalCookiesAfterDelete.some((c) => c.value === 'personal_only') &&
            shellCookiesAfterDelete.length === 0,
        );

        multiProfileReloadAndDeleteOk = Boolean(
          reloadRestoredOk &&
            storeRefusedDefaultDelete &&
            runtimeRefusedDefaultDelete &&
            ipcRefusedDefaultDelete &&
            deleteWorkCleanOk,
        );

        multiProfileReport = {
          multiProfileDefaultPersonalOk,
          multiProfileSwitcherPopoverZOrderOk,
          switcherDetails: {
            profileBtnClicked,
            switcherOpened,
            switcherAboveAllPanes,
            topPopIdx,
            maxPaneIdx,
            switcherMenuRendered,
            switcherDetachedOnClose,
          },
          multiProfileCreateWorkAndIsolationOk,
          isolationDetails: {
            workCreatedViaUi,
            workProfileId,
            workIsolatedDirAndSessionOk,
            cookieAndLocalStorageIsolationOk,
            historyAndBookmarksIsolationOk,
            permissionsIsolationOk,
            shellPartitionUntouchedOk,
          },
          multiProfileCrossWindowDragRejectedOk,
          crossWindowDetails: {
            registryBlocksCrossProfileTarget,
            directDropRejected,
            personalTabsBefore: personalBeforeDrag.tabs.length,
            personalTabsAfter: personalAfterDrag.tabs.length,
            workTabsBefore: workBeforeDrag.tabs.length,
            workTabsAfter: workAfterDrag.tabs.length,
          },
          multiProfileReloadAndDeleteOk,
          reloadAndDeleteDetails: {
            reloadRestoredOk,
            reloadSubChecks,
            storeRefusedDefaultDelete,
            runtimeRefusedDefaultDelete,
            ipcRefusedDefaultDelete,
            deleteWorkCleanOk,
          },
        };
      } else {
        multiProfileReport = {
          multiProfileDefaultPersonalOk,
          multiProfileSwitcherPopoverZOrderOk,
          switcherDetails: {
            profileBtnClicked,
            switcherOpened,
            switcherAboveAllPanes,
            topPopIdx,
            maxPaneIdx,
            switcherMenuRendered,
            switcherDetachedOnClose,
          },
          createDetails: {
            reopenedForCreate,
            readyForCreateClick,
            clickedNewProfile,
            createFormVisible,
            workCreatedViaUi,
            createMenuDebug,
          },
          workCreatedViaUi,
          workRecordFound: Boolean(workRecord),
          workRuntimeFound: Boolean(workRuntime),
          workWindowFound: Boolean(workWindow),
        };
      }
    } catch (error) {
      notes.push(`flat-sidebar/multi-profile E2E failed: ${String(error)}`);
    } finally {
      setProfileIpcHandlers(null);
      for (const w of Array.from(profileE2eWindows)) {
        try {
          captureWindowDiagnostics(w);
          if (!w.window.isDestroyed()) w.window.destroy();
        } catch {
          // ignore
        }
      }
      profileE2eWindows.clear();
      try {
        profileRuntimes?.dispose({ flush: false });
      } catch {
        // ignore
      }
      try {
        profileStore?.dispose();
      } catch {
        // ignore
      }
      try {
        profileSettingsStore?.dispose();
      } catch {
        // ignore
      }
      try {
        reloadedProfileRuntimes?.dispose({ flush: false });
      } catch {
        // ignore
      }
      try {
        reloadedProfileStore?.dispose();
      } catch {
        // ignore
      }
      try {
        reloadedProfileSettingsStore?.dispose();
      } catch {
        // ignore
      }
      try {
        rmSync(legacyMigrationDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        rmSync(profileDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
      endSuite('profiles', profilesT0);
    }

    // -------------------------------------------------------------------------
    // Live Electron E2E: Standard White Web Canvas Pixel Checks &
    // System-Adaptive Dark/Light Theme Across Shell + Overlays
    // -------------------------------------------------------------------------
    if (hasSuite('theme')) {
    const themeT0 = beginSuite('theme');
    const themeDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-theme-'));
    const initialNativeThemeSource = nativeTheme.themeSource;
    let themeSettingsStore: SettingsStore | null = null;
    let themeWindow: MainWindow | null = null;
    try {
      log('e2e: web canvas pixel checks & system-adaptive light/dark theme');
      themeSettingsStore = createSettingsStore({ dataDir: themeDataDir, log });
      const themeController = createTilingCoreWorkspaceController({
        initialUrl: 'about:blank',
      });
      for (const pane of themeController.getSnapshot().panes) {
        themeController.navigatePane(pane.id, 'about:blank');
      }

      themeWindow = new MainWindow({
        controller: themeController,
        preloadPath: options.preloadPath,
        overlayPreloadPath: options.overlayPreloadPath,
        commandPreloadPath: options.commandPreloadPath,
        panePreloadPath: options.panePreloadPath,
        userAgent: drm.userAgent,
        settingsStore: themeSettingsStore,
        show: false,
        animateLayout: false,
        log,
      });
      setActiveMainWindow(themeWindow);
      await withTimeout(themeWindow.chromeReady, 8000, undefined);
      await withTimeout(themeWindow.commandBar.waitForReady(), 8000, undefined);

      const themeChromeWc = themeWindow.chromeView.webContents;
      await waitForAsync(
        async () =>
          (await evaluate<string>(themeChromeWc, 'typeof window.tilde')) === 'object' &&
          (await evaluate<number>(themeChromeWc, "document.querySelectorAll('.pane-island').length")) > 0,
        6000,
        50,
      );

      const getThemeState = async (): Promise<WorkspaceSnapshot> =>
        evaluate<WorkspaceSnapshot>(themeChromeWc, 'window.tilde.getState()');

      interface SampledPixel {
        x: number;
        y: number;
        width: number;
        height: number;
        r: number;
        g: number;
        b: number;
        a: number;
      }

      const waitForPaint = async (wc: WebContents, settleMs = 120): Promise<void> => {
        try {
          wc.setBackgroundThrottling(false);
        } catch {
          // ignore
        }
        try {
          await evaluate<boolean>(
            wc,
            'new Promise((r) => { const t = setTimeout(() => r(true), 120); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(true); })); })',
            1000,
          );
        } catch {
          // ignore
        }
        await delay(settleMs);
      };

      const capturePixels = async (
        wc: WebContents,
        points: Array<{ xFrac: number; yPx?: number; yFrac?: number }>,
      ): Promise<SampledPixel[]> => {
        let img = nativeImage.createEmpty();
        let size = { width: 0, height: 0 };
        let bitmap: Uint8Array = Buffer.alloc(0);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await waitForPaint(wc, attempt === 0 ? 140 : 180);
          img = await withTimeout(wc.capturePage(), 4000, nativeImage.createEmpty());
          size = img.getSize();
          if (size.width > 0 && size.height > 0) {
            bitmap = img.toBitmap({ scaleFactor: 1 });
            if (bitmap.length >= size.width * size.height * 4) {
              break;
            }
          }
          // Nudge Chromium compositor to produce a fresh frame for static about:blank panes.
          try {
            wc.invalidate();
          } catch {
            // ignore
          }
        }
        const expectedBytes = size.width * size.height * 4;
        if (size.width <= 0 || size.height <= 0 || bitmap.length < expectedBytes) {
          return [];
        }
        const isLittleEndianBgra = process.platform === 'darwin' || process.platform === 'win32';
        return points.map((pt) => {
          const x = Math.max(1, Math.min(size.width - 2, Math.floor(size.width * pt.xFrac)));
          const rawY =
            typeof pt.yPx === 'number'
              ? pt.yPx
              : Math.floor(size.height * (pt.yFrac ?? 0.5));
          const y = Math.max(1, Math.min(size.height - 2, rawY));
          const offset = (y * size.width + x) * 4;
          const c0 = bitmap[offset] ?? 0;
          const c1 = bitmap[offset + 1] ?? 0;
          const c2 = bitmap[offset + 2] ?? 0;
          const a = bitmap[offset + 3] ?? 0;
          const r = isLittleEndianBgra ? c2 : c0;
          const g = c1;
          const b = isLittleEndianBgra ? c0 : c2;
          return { x, y, width: size.width, height: size.height, r, g, b, a };
        });
      };

      const isWhitePixel = (p: SampledPixel | undefined): boolean =>
        Boolean(p && p.r >= 250 && p.g >= 250 && p.b >= 250);
      const isDarkCanvasPixel = (p: SampledPixel | undefined): boolean =>
        Boolean(p && p.r < 60 && p.g < 60 && p.b < 60);
      const isDarkIslandPixel = (p: SampledPixel | undefined): boolean =>
        Boolean(p && Math.abs(p.r - 22) <= 18 && Math.abs(p.g - 23) <= 18 && Math.abs(p.b - 26) <= 18);
      const isLightIslandPixel = (p: SampledPixel | undefined): boolean =>
        Boolean(
          p &&
            Math.abs(p.r - 247) <= 10 &&
            Math.abs(p.g - 247) <= 10 &&
            Math.abs(p.b - 249) <= 10,
        );

      const navigateAndWait = async (
        paneId: string,
        targetUrl: string,
        expectedTitle?: string,
      ): Promise<WebContents | null> => {
        await evaluate<void>(
          themeChromeWc,
          `window.tilde.navigatePane(${JSON.stringify(paneId)}, ${JSON.stringify(targetUrl)})`,
        );
        const paneWc = await waitForPaneWebContents(themeWindow!, paneId, 5000);
        if (!paneWc) return null;
        await waitForAsync(
          async () => {
            if (paneWc.isDestroyed()) return false;
            if (paneWc.getURL() !== targetUrl || paneWc.isLoadingMainFrame()) return false;
            if (!expectedTitle) return true;
            return paneWc.getTitle() === expectedTitle;
          },
          6000,
          50,
        );
        await waitForPaint(paneWc, 160);
        return paneWc;
      };

      const setThemePref = async (pref: 'dark' | 'light' | 'system'): Promise<WorkspaceSnapshot> => {
        await evaluate<void>(
          themeChromeWc,
          `window.tilde.updateSettings({ theme: ${JSON.stringify(pref)} })`,
        );
        const expectedResolved: 'dark' | 'light' =
          pref === 'light'
            ? 'light'
            : pref === 'dark'
              ? 'dark'
              : nativeTheme.shouldUseDarkColors
                ? 'dark'
                : 'light';
        await waitForAsync(async () => {
          const snap = await getThemeState();
          const chromeAttr = await evaluate<string>(
            themeChromeWc,
            "document.documentElement.dataset.theme || ''",
          );
          return (
            nativeTheme.themeSource === pref &&
            snap.resolvedTheme === expectedResolved &&
            chromeAttr === expectedResolved
          );
        }, 4000, 40);
        await delay(100);
        return getThemeState();
      };

      const hnUrl = `${baseUrl}/hn-style`;
      const plainUrl = `${baseUrl}/unstyled-plain`;
      const darkSchemeUrl = `${baseUrl}/dark-scheme`;

      // 1. Unthemed webpage canvas pixel check (HN-style & unstyled black-text HTML)
      //    in BOTH Dark and Light themes -> outer canvas MUST be opaque white (#ffffff).
      const darkSnap = await setThemePref('dark');
      const primaryPaneId = darkSnap.activePaneId;
      const hnWc = await navigateAndWait(primaryPaneId, hnUrl, 'HN Style Unthemed');
      const hnDarkPixels = hnWc
        ? await capturePixels(hnWc, [
            { xFrac: 0.03, yPx: 20 },
            { xFrac: 0.97, yPx: 20 },
            { xFrac: 0.5, yFrac: 0.75 },
          ])
        : [];
      const hnDarkOuterWhiteOk =
        hnDarkPixels.length === 3 && hnDarkPixels.every((px) => isWhitePixel(px));

      const plainWc = await navigateAndWait(primaryPaneId, plainUrl, 'Unstyled Plain HTML');
      const plainDarkPixels = plainWc
        ? await capturePixels(plainWc, [
            { xFrac: 0.5, yFrac: 0.75 },
            { xFrac: 0.9, yFrac: 0.75 },
          ])
        : [];
      const plainDarkWhiteOk =
        plainDarkPixels.length === 2 && plainDarkPixels.every((px) => isWhitePixel(px));

      await setThemePref('light');
      const hnLightWc = await navigateAndWait(primaryPaneId, hnUrl, 'HN Style Unthemed');
      const hnLightPixels = hnLightWc
        ? await capturePixels(hnLightWc, [
            { xFrac: 0.03, yPx: 20 },
            { xFrac: 0.97, yPx: 20 },
            { xFrac: 0.5, yFrac: 0.75 },
          ])
        : [];
      const hnLightOuterWhiteOk =
        hnLightPixels.length === 3 && hnLightPixels.every((px) => isWhitePixel(px));

      unthemedWebCanvasWhiteOk = Boolean(
        hnDarkOuterWhiteOk && plainDarkWhiteOk && hnLightOuterWhiteOk,
      );

      // 2. `color-scheme: dark` webpage check in Dark theme -> Chromium MUST render dark canvas!
      await setThemePref('dark');
      const darkSchemeWc = await navigateAndWait(primaryPaneId, darkSchemeUrl, 'Dark Scheme Native');
      const darkSchemePixels = darkSchemeWc
        ? await capturePixels(darkSchemeWc, [
            { xFrac: 0.5, yFrac: 0.75 },
            { xFrac: 0.9, yFrac: 0.75 },
          ])
        : [];
      darkColorSchemeCanvasDarkOk =
        darkSchemePixels.length === 2 && darkSchemePixels.every((px) => isDarkCanvasPixel(px));

      // 3. `about:blank` theme-aware pane check:
      //    Dark about:blank (#16171a) -> switch to Light (#f7f7f9) -> navigate to /hn-style (#ffffff).
      const beforeBlankSplit = await getThemeState();
      await evaluate<void>(
        themeChromeWc,
        `window.tilde.splitPane(${JSON.stringify(primaryPaneId)}, 'right', 'about:blank')`,
      );
      const afterBlankSplit = await getThemeState();
      const blankPaneId =
        afterBlankSplit.panes.find(
          (pane) => !beforeBlankSplit.panes.some((prev) => prev.id === pane.id),
        )?.id ?? afterBlankSplit.activePaneId;
      const blankWc = await waitForPaneWebContents(themeWindow, blankPaneId, 5000);
      await waitFor(() => {
        const b = themeWindow?.paneViews.getAppliedBounds(blankPaneId);
        return Boolean(
          b &&
            b.width > 50 &&
            b.height > 50 &&
            blankWc &&
            !blankWc.isDestroyed() &&
            !blankWc.isLoadingMainFrame(),
        );
      }, 4000, 40);
      const nudgeBlankCompositor = async (wc: WebContents | null, seq: number): Promise<void> => {
        if (!wc || wc.isDestroyed()) return;
        try {
          wc.setBackgroundThrottling(false);
        } catch {
          // ignore
        }
        try {
          await evaluate<boolean>(
            wc,
            `(() => {
              let el = document.getElementById('__tilde_hidden_frame_nudge');
              if (!el) {
                el = document.createElement('div');
                el.id = '__tilde_hidden_frame_nudge';
                el.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;background:rgba(128,128,128,0.01);pointer-events:none;';
                document.body.appendChild(el);
              }
              el.style.transform = 'translateZ(0) translateX(' + (${seq} % 2) + 'px)';
              void el.offsetHeight;
              return true;
            })()`,
            3000,
          );
        } catch {
          // ignore
        }
      };
      await nudgeBlankCompositor(blankWc, 1);
      await delay(180);
      const blankDarkPixels = blankWc
        ? await capturePixels(blankWc, [
            { xFrac: 0.5, yFrac: 0.5 },
            { xFrac: 0.85, yFrac: 0.8 },
          ])
        : [];
      const blankDarkOk =
        blankDarkPixels.length === 2 && blankDarkPixels.every((px) => isDarkIslandPixel(px));

      await setThemePref('light');
      try {
        blankWc?.invalidate();
      } catch {
        // ignore
      }
      await nudgeBlankCompositor(blankWc, 2);
      await delay(180);
      const blankLightPixels = blankWc
        ? await capturePixels(blankWc, [
            { xFrac: 0.5, yFrac: 0.5 },
            { xFrac: 0.85, yFrac: 0.8 },
          ])
        : [];
      const blankLightOk =
        blankLightPixels.length === 2 && blankLightPixels.every((px) => isLightIslandPixel(px));

      // Switch back to Dark before navigating that about:blank pane to /hn-style so
      // white transition is proven even in Dark mode (and not relying on light theme).
      await setThemePref('dark');
      const blankToHnWc = await navigateAndWait(blankPaneId, hnUrl, 'HN Style Unthemed');
      const blankToHnPixels = blankToHnWc
        ? await capturePixels(blankToHnWc, [
            { xFrac: 0.03, yPx: 20 },
            { xFrac: 0.97, yPx: 20 },
          ])
        : [];
      const blankToHnWhiteOk =
        blankToHnPixels.length === 2 && blankToHnPixels.every((px) => isWhitePixel(px));

      aboutBlankThemeAwareOk = Boolean(blankDarkOk && blankLightOk && blankToHnWhiteOk);

      // 4. Live system-adaptive theme switching across chromeView, #pane-header,
      //    #settings, #top-popover, #command, and PassiveHudController.
      const inspectSurfaceTheme = async (
        wc: WebContents | null,
        selector: string,
      ): Promise<{ dataTheme: string; bg: string; exists: boolean }> => {
        if (!wc || wc.isDestroyed()) {
          return { dataTheme: '', bg: '', exists: false };
        }
        return evaluate<{ dataTheme: string; bg: string; exists: boolean }>(
          wc,
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            return {
              dataTheme: document.documentElement.dataset.theme || '',
              bg: el ? getComputedStyle(el).backgroundColor : '',
              exists: Boolean(el),
            };
          })()`,
        );
      };

      const expectedIslandBg = (theme: 'light' | 'dark'): string =>
        theme === 'light' ? 'rgb(247, 247, 249)' : 'rgb(22, 23, 26)';
      const expectedSurfaceBg = (theme: 'light' | 'dark'): string =>
        theme === 'light' ? 'rgba(249, 249, 251, 0.96)' : 'rgba(28, 29, 33, 0.96)';

      const verifyAllSurfacesForTheme = async (expected: 'light' | 'dark') => {
        const snap = await setThemePref(expected);
        const islandBg = expectedIslandBg(expected);
        const surfaceBg = expectedSurfaceBg(expected);

        // (a) chromeView
        const chromeCheck = await inspectSurfaceTheme(themeChromeWc, '.pane-island');
        const chromeOk =
          chromeCheck.exists &&
          chromeCheck.dataTheme === expected &&
          chromeCheck.bg === islandBg;

        // (b) #pane-header (auto-hide floating pane titlebar)
        themeWindow!.header.setWindowActive(true);
        themeWindow!.header.reveal(snap.activePaneId, 30_000);
        const headerWc = themeWindow!.header.getWebContents();
        let headerCheck = { dataTheme: '', bg: '', exists: false };
        if (headerWc && !headerWc.isDestroyed()) {
          await waitForAsync(async () => {
            headerCheck = await inspectSurfaceTheme(headerWc, '.floating-header');
            return headerCheck.exists && headerCheck.dataTheme === expected;
          }, 4000, 40);
        }
        const paneHeaderOk =
          headerCheck.exists &&
          headerCheck.dataTheme === expected &&
          headerCheck.bg === islandBg;

        // (c) #settings
        await evaluate<void>(themeChromeWc, "window.tilde.openSettings('appearance')");
        const settingsWc = themeWindow!.settingsOverlay.getWebContents();
        let settingsCheck = { dataTheme: '', bg: '', exists: false };
        if (settingsWc && !settingsWc.isDestroyed()) {
          await waitForAsync(async () => {
            settingsCheck = await inspectSurfaceTheme(settingsWc, '.tilde-settings-dialog');
            return settingsCheck.exists && settingsCheck.dataTheme === expected;
          }, 5000, 50);
        }
        const settingsOk =
          settingsCheck.exists &&
          settingsCheck.dataTheme === expected &&
          settingsCheck.bg === surfaceBg;
        await evaluate<void>(themeChromeWc, 'window.tilde.closeSettings()');
        await delay(50);

        // (d) #top-popover
        await evaluate<void>(
          themeChromeWc,
          "window.tilde.openTopPopover({ kind: 'tabbar-overflow-menu', anchorRect: { x: 1200, y: 8, width: 28, height: 28 }, placement: 'bottom-end' })",
        );
        const topPopWc = themeWindow!.topPopoverOverlay.getWebContents();
        let topPopoverCheck = { dataTheme: '', bg: '', exists: false };
        if (topPopWc && !topPopWc.isDestroyed()) {
          await waitForAsync(async () => {
            topPopoverCheck = await inspectSurfaceTheme(topPopWc, '.tilde-top-popover-menu');
            return topPopoverCheck.exists && topPopoverCheck.dataTheme === expected;
          }, 5000, 50);
        }
        const topPopoverOk =
          topPopoverCheck.exists &&
          topPopoverCheck.dataTheme === expected &&
          topPopoverCheck.bg === surfaceBg;
        await evaluate<void>(themeChromeWc, 'window.tilde.closeTopPopover()');
        await delay(50);

        // (e) #command
        await evaluate<void>(themeChromeWc, 'window.tilde.openCommandBar()');
        const cmdWc = themeWindow!.commandBar.getWebContents();
        let commandCheck = { dataTheme: '', bg: '', exists: false };
        if (cmdWc && !cmdWc.isDestroyed()) {
          await waitForAsync(async () => {
            commandCheck = await inspectSurfaceTheme(cmdWc, '.cmd-dialog');
            return commandCheck.exists && commandCheck.dataTheme === expected;
          }, 5000, 50);
        }
        const commandOk =
          commandCheck.exists &&
          commandCheck.dataTheme === expected &&
          commandCheck.bg === surfaceBg;
        await evaluate<void>(themeChromeWc, 'window.tilde.closeCommandBar()');
        await delay(50);

        // (f) PassiveHudController (inspected silently via hidden backing window; zero OS reveal)
        themeWindow!.passiveHud.prepareHiddenWindow();
        themeWindow!.passiveHud.setHoveredLinkUrl(`${baseUrl}/hn-style`, 0);
        let passiveHudCheck = { dataTheme: '', bg: '', exists: false };
        await waitForAsync(async () => {
          const hudWin = themeWindow!.passiveHud.getWindow();
          if (!hudWin || hudWin.isDestroyed()) return false;
          passiveHudCheck = await inspectSurfaceTheme(
            hudWin.webContents as unknown as WebContents,
            '#hover-pill',
          );
          return passiveHudCheck.exists && passiveHudCheck.dataTheme === expected;
        }, 5000, 50);
        const passiveHudOk =
          themeWindow!.passiveHud.getState().resolvedTheme === expected &&
          passiveHudCheck.exists &&
          passiveHudCheck.dataTheme === expected &&
          passiveHudCheck.bg === surfaceBg;
        themeWindow!.passiveHud.clearHover(true);

        const ok = Boolean(
          nativeTheme.themeSource === expected &&
            snap.resolvedTheme === expected &&
            chromeOk &&
            paneHeaderOk &&
            settingsOk &&
            topPopoverOk &&
            commandOk &&
            passiveHudOk,
        );
        return {
          ok,
          nativeThemeSource: nativeTheme.themeSource,
          snapshotResolvedTheme: snap.resolvedTheme,
          chromeOk,
          chromeCheck,
          paneHeaderOk,
          headerCheck,
          settingsOk,
          settingsCheck,
          topPopoverOk,
          topPopoverCheck,
          commandOk,
          commandCheck,
          passiveHudOk,
          passiveHudCheck,
        };
      };

      const lightSwitchReport = await verifyAllSurfacesForTheme('light');
      const darkSwitchReport = await verifyAllSurfacesForTheme('dark');
      const systemSnap = await setThemePref('system');
      const expectedSystemResolved: 'dark' | 'light' = nativeTheme.shouldUseDarkColors
        ? 'dark'
        : 'light';
      const systemChromeAttr = await evaluate<string>(
        themeChromeWc,
        "document.documentElement.dataset.theme || ''",
      );
      const systemModeOk = Boolean(
        nativeTheme.themeSource === 'system' &&
          systemSnap.resolvedTheme === expectedSystemResolved &&
          themeWindow.getResolvedTheme() === expectedSystemResolved &&
          themeWindow.passiveHud.getState().resolvedTheme === expectedSystemResolved &&
          systemChromeAttr === expectedSystemResolved,
      );

      liveThemeSwitchAllSurfacesOk = Boolean(
        lightSwitchReport.ok && darkSwitchReport.ok && systemModeOk,
      );

      webCanvasAndThemeReport = {
        unthemedWebCanvasWhiteOk,
        hnDarkOuterWhiteOk,
        hnDarkPixels,
        plainDarkWhiteOk,
        plainDarkPixels,
        hnLightOuterWhiteOk,
        hnLightPixels,
        darkColorSchemeCanvasDarkOk,
        darkSchemePixels,
        aboutBlankThemeAwareOk,
        blankDarkOk,
        blankDarkPixels,
        blankLightOk,
        blankLightPixels,
        blankToHnWhiteOk,
        blankToHnPixels,
        liveThemeSwitchAllSurfacesOk,
        lightSwitchReport,
        darkSwitchReport,
        systemModeOk,
        systemDetails: {
          nativeThemeSource: nativeTheme.themeSource,
          shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
          expectedSystemResolved,
          snapshotResolvedTheme: systemSnap.resolvedTheme,
          systemChromeAttr,
        },
      };
    } catch (error) {
      notes.push(`web canvas & theme E2E failed: ${String(error)}`);
    } finally {
      try {
        nativeTheme.themeSource = initialNativeThemeSource;
      } catch {
        // ignore
      }
      if (themeWindow) {
        themeE2eDiagnostics = {
          consoleErrors: [
            ...themeWindow.diagnostics.consoleErrors,
            ...themeWindow.settingsOverlay.diagnostics.consoleErrors,
            ...themeWindow.topPopoverOverlay.diagnostics.consoleErrors,
            ...themeWindow.commandBar.diagnostics.consoleErrors,
          ],
          pageCrashes: [
            ...themeWindow.diagnostics.pageCrashes,
            ...themeWindow.settingsOverlay.diagnostics.pageCrashes,
            ...themeWindow.topPopoverOverlay.diagnostics.pageCrashes,
            ...themeWindow.commandBar.diagnostics.pageCrashes,
          ],
          loadFailures: [
            ...themeWindow.diagnostics.loadFailures,
            ...themeWindow.settingsOverlay.diagnostics.loadFailures,
            ...themeWindow.topPopoverOverlay.diagnostics.loadFailures,
            ...themeWindow.commandBar.diagnostics.loadFailures,
          ],
        };
        try {
          if (!themeWindow.window.isDestroyed()) {
            themeWindow.window.destroy();
          }
        } catch {
          // ignore
        }
      }
      try {
        themeSettingsStore?.dispose();
      } catch {
        // ignore
      }
      try {
        rmSync(themeDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
      endSuite('theme', themeT0);
    }

    // -------------------------------------------------------------------------
    // Live Electron E2E: Squirrel.Mac Auto-Update Preload IPC, Settings -> About
    // (Dark & Light Themes + Z-Order), and autoCheckUpdates Persistence
    // -------------------------------------------------------------------------
    if (hasSuite('updater')) {
    const updaterT0 = beginSuite('updater');
    const autoUpdateDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-updater-'));
    const liveUpdateTempBaseDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-updater-dl-'));
    const autoUpdateInitialThemeSource = nativeTheme.themeSource;
    let autoUpdateSettingsStore: SettingsStore | null = null;
    let autoUpdateReloadedStoreDisabled: SettingsStore | null = null;
    let autoUpdateReloadedStoreRestored: SettingsStore | null = null;
    let autoUpdaterManager: AppUpdaterManager | null = null;
    let liveStreamUpdaterManager: AppUpdaterManager | null = null;
    let unsubLiveStreamUpdater: (() => void) | null = null;
    let unsubAutoUpdateSettings: (() => void) | null = null;
    let liveUpdateServer: http.Server | null = null;
    let autoUpdateWindow: MainWindow | null = null;
    try {
      log('e2e: auto-update preload IPC, Settings About (dark & light), and autoCheckUpdates persistence');
      autoUpdateSettingsStore = createSettingsStore({ dataDir: autoUpdateDataDir, log });
      autoUpdaterManager = createAppUpdaterManager({
        currentVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        autoCheckEnabled: autoUpdateSettingsStore.get().general.autoCheckUpdates,
        log,
      });
      unsubAutoUpdateSettings = autoUpdateSettingsStore.onChange((next) => {
        autoUpdaterManager?.setAutoCheckEnabled(next.general.autoCheckUpdates);
      });

      let activeUpdater: AppUpdaterManager = autoUpdaterManager;
      const updateHandlers = {
        getUpdateStatus: () => activeUpdater.getStatus(),
        checkForUpdates: () => activeUpdater.checkForUpdates({ manual: true }),
        quitAndInstallUpdate: () => activeUpdater.quitAndInstall(),
        cancelUpdateDownload: () => {
          const cancelled = activeUpdater.cancelUpdateDownload();
          if (cancelled && autoUpdateWindow && !autoUpdateWindow.isDestroyed()) {
            autoUpdateWindow.pushUpdateStatus(activeUpdater.getStatus());
          }
          return cancelled;
        },
      };
      setUpdateIpcHandlers(updateHandlers);

      const autoUpdateController = createTilingCoreWorkspaceController({
        initialUrl: 'about:blank',
      });
      for (const pane of autoUpdateController.getSnapshot().panes) {
        autoUpdateController.navigatePane(pane.id, 'about:blank');
      }

      autoUpdateWindow = new MainWindow({
        controller: autoUpdateController,
        preloadPath: options.preloadPath,
        overlayPreloadPath: options.overlayPreloadPath,
        commandPreloadPath: options.commandPreloadPath,
        panePreloadPath: options.panePreloadPath,
        userAgent: drm.userAgent,
        settingsStore: autoUpdateSettingsStore,
        updateCallbacks: updateHandlers,
        show: false,
        animateLayout: false,
        log,
      });
      setActiveMainWindow(autoUpdateWindow);
      await withTimeout(autoUpdateWindow.chromeReady, 8000, undefined);

      const autoUpdateChromeWc = autoUpdateWindow.chromeView.webContents;
      await waitForAsync(
        async () =>
          (await evaluate<string>(autoUpdateChromeWc, 'typeof window.tilde')) === 'object' &&
          (await evaluate<number>(
            autoUpdateChromeWc,
            "document.querySelectorAll('.pane-island').length",
          )) > 0,
        6000,
        50,
      );

      const getAutoUpdateState = async (): Promise<WorkspaceSnapshot> =>
        evaluate<WorkspaceSnapshot>(autoUpdateChromeWc, 'window.tilde.getState()');

      // Mount a live local web page in the active pane so we can prove #settings
      // mounts strictly above live pane WebContentsViews.
      const initialAutoUpdateSnap = await getAutoUpdateState();
      const livePaneId = initialAutoUpdateSnap.activePaneId;
      if (livePaneId && baseUrl) {
        await evaluate<void>(
          autoUpdateChromeWc,
          `window.tilde.navigatePane(${JSON.stringify(livePaneId)}, ${JSON.stringify(`${baseUrl}/alpha`)})`,
        );
        const livePaneWc = await waitForPaneWebContents(autoUpdateWindow, livePaneId, 5000);
        if (livePaneWc) {
          await waitFor(
            () => !livePaneWc.isDestroyed() && livePaneWc.getURL() === `${baseUrl}/alpha`,
            5000,
            50,
          );
        }
      }

      // 1. Preload IPC bridge verification: getUpdateStatus(), checkForUpdates(),
      //    quitAndInstallUpdate(), WorkspaceSnapshot.updateStatus, and expected GitHub feed URL.
      const expectedVersion = app.getVersion();
      const expectedArch = process.arch === 'x64' ? 'x64' : 'arm64';
      const expectedGitHubFeedUrl = `https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-${expectedArch}.json`;
      const resolvedGitHubFeedUrl = resolveUpdateFeedUrl({ arch: process.arch });

      const ipcUpdateRes = await evaluate<{
        status: UpdateStatusSnapshot | null;
        checked: UpdateStatusSnapshot | null;
        cancelled: boolean | null;
        installed: boolean | null;
        snapshotStatus: UpdateStatusSnapshot | null;
        error: string | null;
      }>(
        autoUpdateChromeWc,
        `(async () => {
          try {
            const status = await window.tilde.getUpdateStatus();
            const checked = await window.tilde.checkForUpdates();
            const cancelled = await window.tilde.cancelUpdateDownload();
            const installed = await window.tilde.quitAndInstallUpdate();
            const snap = await window.tilde.getState();
            return { status, checked, cancelled, installed, snapshotStatus: snap.updateStatus ?? null, error: null };
          } catch (err) {
            return { status: null, checked: null, cancelled: null, installed: null, snapshotStatus: null, error: String(err) };
          }
        })()`,
      );

      const validSemver = /^\d+\.\d+\.\d+/.test(expectedVersion);
      const feedUrlConsistent =
        resolvedGitHubFeedUrl === expectedGitHubFeedUrl &&
        (ipcUpdateRes.status?.feedUrl === null ||
          ipcUpdateRes.status?.feedUrl === expectedGitHubFeedUrl) &&
        (ipcUpdateRes.checked?.feedUrl === null ||
          ipcUpdateRes.checked?.feedUrl === expectedGitHubFeedUrl);

      autoUpdatePreloadIpcOk = Boolean(
        ipcUpdateRes.error === null &&
          validSemver &&
          ipcUpdateRes.status &&
          ipcUpdateRes.status.state === 'disabled' &&
          ipcUpdateRes.status.supported === false &&
          ipcUpdateRes.status.currentVersion === expectedVersion &&
          ipcUpdateRes.checked &&
          ipcUpdateRes.checked.state === 'disabled' &&
          ipcUpdateRes.checked.supported === false &&
          ipcUpdateRes.checked.currentVersion === expectedVersion &&
          ipcUpdateRes.cancelled === false &&
          ipcUpdateRes.installed === false &&
          ipcUpdateRes.snapshotStatus &&
          ipcUpdateRes.snapshotStatus.state === 'disabled' &&
          ipcUpdateRes.snapshotStatus.supported === false &&
          ipcUpdateRes.snapshotStatus.currentVersion === expectedVersion &&
          feedUrlConsistent,
      );

      // 2. Settings #settings ('about') mounts strictly above live panes and renders
      //    About & Updates UI cleanly in both Dark and Light themes.
      const inspectAboutInTheme = async (theme: 'dark' | 'light') => {
        const expectedBg =
          theme === 'light' ? 'rgba(249, 249, 251, 0.96)' : 'rgba(28, 29, 33, 0.96)';
        await evaluate<void>(
          autoUpdateChromeWc,
          `window.tilde.updateSettings({ theme: ${JSON.stringify(theme)} })`,
        );
        await waitForAsync(async () => {
          const snap = await getAutoUpdateState();
          return snap.resolvedTheme === theme && nativeTheme.themeSource === theme;
        }, 4000, 40);

        await evaluate<void>(autoUpdateChromeWc, "window.tilde.openSettings('about')");
        const settingsView = autoUpdateWindow!.settingsOverlay.getView();
        const settingsWc = autoUpdateWindow!.settingsOverlay.getWebContents();

        let uiDetails = {
          dataTheme: '',
          dialogBg: '',
          panelTitle: '',
          versionText: '',
          statusText: '',
          checkBtnText: '',
          checkBtnDisabled: false,
          switchExists: false,
          switchChecked: '',
        };

        if (settingsWc && !settingsWc.isDestroyed()) {
          await waitForAsync(async () => {
            uiDetails = await evaluate<typeof uiDetails>(
              settingsWc,
              `(() => {
                const dialog = document.querySelector('.tilde-settings-dialog');
                const title = document.querySelector('.tilde-settings-section-title');
                const version = document.querySelector('.tilde-settings-about-version');
                const statusRow = document.querySelector('.tilde-settings-about-status-row');
                const statusLabel = statusRow ? statusRow.querySelector('.tilde-settings-row-label') : null;
                const checkBtn = statusRow ? statusRow.querySelector('button') : null;
                const sw = document.querySelector('button[role="switch"][aria-label="Automatically check for updates"]');
                return {
                  dataTheme: document.documentElement.dataset.theme || '',
                  dialogBg: dialog ? getComputedStyle(dialog).backgroundColor : '',
                  panelTitle: title ? (title.textContent || '').trim() : '',
                  versionText: version ? (version.textContent || '').trim() : '',
                  statusText: statusLabel ? (statusLabel.textContent || '').trim() : '',
                  checkBtnText: checkBtn ? (checkBtn.textContent || '').trim() : '',
                  checkBtnDisabled: Boolean(checkBtn && checkBtn.disabled),
                  switchExists: Boolean(sw),
                  switchChecked: sw ? (sw.getAttribute('aria-checked') || '') : '',
                };
              })()`,
            );
            return (
              uiDetails.dataTheme === theme &&
              uiDetails.versionText === `v${expectedVersion}` &&
              uiDetails.switchExists
            );
          }, 5000, 50);
        }

        const children = autoUpdateWindow!.window.contentView.children;
        const settingsIdx = settingsView ? children.indexOf(settingsView) : -1;
        const currentSnap = await getAutoUpdateState();
        const paneIndices = currentSnap.panes.map((pane) => {
          const v = autoUpdateWindow!.paneViews.getHostView(pane.id);
          return v ? children.indexOf(v) : -1;
        });
        const maxPaneIdx = paneIndices.length > 0 ? Math.max(...paneIndices) : -1;
        const zOrderAbovePanes = settingsIdx > maxPaneIdx && maxPaneIdx >= 0;

        await evaluate<void>(autoUpdateChromeWc, 'window.tilde.closeSettings()');
        await delay(60);
        const detachedOnClose =
          !autoUpdateWindow!.settingsOverlay.isOpen() &&
          !autoUpdateWindow!.settingsOverlay.isMounted() &&
          (!settingsView || !autoUpdateWindow!.window.contentView.children.includes(settingsView));

        const ok = Boolean(
          zOrderAbovePanes &&
            detachedOnClose &&
            uiDetails.dataTheme === theme &&
            uiDetails.dialogBg === expectedBg &&
            uiDetails.panelTitle === 'About Tilde' &&
            uiDetails.versionText === `v${expectedVersion}` &&
            uiDetails.statusText.includes('Automatic updates are available in packaged builds') &&
            uiDetails.checkBtnText === 'Check for Updates' &&
            uiDetails.checkBtnDisabled === true &&
            uiDetails.switchExists &&
            uiDetails.switchChecked === 'true',
        );
        return { ok, zOrderAbovePanes, detachedOnClose, settingsIdx, maxPaneIdx, uiDetails };
      };

      const aboutDarkReport = await inspectAboutInTheme('dark');
      const aboutLightReport = await inspectAboutInTheme('light');
      autoUpdateAboutSettingsDarkAndLightOk = Boolean(aboutDarkReport.ok && aboutLightReport.ok);

      // 3. Toggle autoCheckUpdates via window.tilde.updateSettings({ autoCheckUpdates: false }),
      //    verify snapshot, UI switch, updater manager, and on-disk SettingsStore persistence,
      //    then restore cleanly to true.
      await evaluate<void>(autoUpdateChromeWc, "window.tilde.openSettings('about')");
      const autoUpdateSettingsWc = autoUpdateWindow.settingsOverlay.getWebContents();
      const readAboutSwitchChecked = async (): Promise<string> => {
        if (!autoUpdateSettingsWc || autoUpdateSettingsWc.isDestroyed()) return '';
        return evaluate<string>(
          autoUpdateSettingsWc,
          `(() => {
            const sw = document.querySelector('button[role="switch"][aria-label="Automatically check for updates"]');
            return sw ? (sw.getAttribute('aria-checked') || '') : '';
          })()`,
        );
      };

      const initialAutoCheckSnap = await getAutoUpdateState();
      const initialAutoCheckOk =
        initialAutoCheckSnap.settings?.autoCheckUpdates === true &&
        autoUpdateSettingsStore.get().general.autoCheckUpdates === true &&
        autoUpdaterManager.isAutoCheckEnabled() === true;

      const disabledSettingsRes = await evaluate<TildeSettings>(
        autoUpdateChromeWc,
        'window.tilde.updateSettings({ autoCheckUpdates: false })',
      );
      await waitForAsync(
        async () => (await readAboutSwitchChecked()) === 'false',
        4000,
        40,
      );
      const disabledSnap = await getAutoUpdateState();
      const disabledSwitchAttr = await readAboutSwitchChecked();
      const settingsJsonPath = path.join(autoUpdateDataDir, 'settings.json');
      const rawDiskDisabled = existsSync(settingsJsonPath)
        ? (JSON.parse(readFileSync(settingsJsonPath, 'utf8')) as {
            general?: { autoCheckUpdates?: unknown };
          })
        : null;
      autoUpdateReloadedStoreDisabled = createSettingsStore({ dataDir: autoUpdateDataDir, log });
      const disabledPersistedOk =
        disabledSettingsRes.autoCheckUpdates === false &&
        disabledSnap.settings?.autoCheckUpdates === false &&
        disabledSwitchAttr === 'false' &&
        autoUpdateSettingsStore.get().general.autoCheckUpdates === false &&
        autoUpdaterManager.isAutoCheckEnabled() === false &&
        rawDiskDisabled?.general?.autoCheckUpdates === false &&
        autoUpdateReloadedStoreDisabled.get().general.autoCheckUpdates === false;

      const restoredSettingsRes = await evaluate<TildeSettings>(
        autoUpdateChromeWc,
        'window.tilde.updateSettings({ autoCheckUpdates: true })',
      );
      await waitForAsync(
        async () => (await readAboutSwitchChecked()) === 'true',
        4000,
        40,
      );
      const restoredSnap = await getAutoUpdateState();
      const restoredSwitchAttr = await readAboutSwitchChecked();
      autoUpdateReloadedStoreRestored = createSettingsStore({ dataDir: autoUpdateDataDir, log });
      const restoredPersistedOk =
        restoredSettingsRes.autoCheckUpdates === true &&
        restoredSnap.settings?.autoCheckUpdates === true &&
        restoredSwitchAttr === 'true' &&
        autoUpdateSettingsStore.get().general.autoCheckUpdates === true &&
        autoUpdaterManager.isAutoCheckEnabled() === true &&
        autoUpdateReloadedStoreRestored.get().general.autoCheckUpdates === true;

      await evaluate<void>(autoUpdateChromeWc, 'window.tilde.closeSettings()');
      await delay(50);

      autoUpdateAutoCheckTogglePersistsOk = Boolean(
        initialAutoCheckOk && disabledPersistedOk && restoredPersistedOk,
      );

      // 4. Live loopback static JSON feed + streaming `.zip` download progress,
      //    real Cancel button click -> clean idle + temp file cleanup, and completed
      //    download -> `verifying` -> `downloaded` in #settings About UI.
      const syntheticZipChunkSize = 64 * 1024;
      const syntheticZipTotalBytes = syntheticZipChunkSize * 4;
      const syntheticZipChunk = Buffer.alloc(syntheticZipChunkSize, 0x5a);
      const targetVersion = '99.0.0';
      let holdUpdateStream = false;
      let updateZipRequests = 0;
      let updateZipAborts = 0;

      liveUpdateServer = http.createServer((req, res) => {
        const addr = liveUpdateServer!.address() as net.AddressInfo;
        const serverOrigin = `http://127.0.0.1:${addr.port}`;
        const reqPath = (req.url ?? '/').split('?', 1)[0];

        if (reqPath === '/releases-live.json') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(
            JSON.stringify({
              currentRelease: targetVersion,
              releases: [
                {
                  version: targetVersion,
                  updateTo: {
                    version: targetVersion,
                    name: `Tilde ${targetVersion}`,
                    notes: 'Live loopback E2E update release',
                    pub_date: new Date().toISOString(),
                    url: `${serverOrigin}/Tilde-${targetVersion}.zip`,
                  },
                },
              ],
            }),
          );
          return;
        }

        if (reqPath === `/Tilde-${targetVersion}.zip`) {
          updateZipRequests += 1;
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': String(syntheticZipTotalBytes),
            'Cache-Control': 'no-store',
          });
          let finished = false;
          let chunksSent = 0;
          let timer: ReturnType<typeof setTimeout> | null = null;
          req.on('close', () => {
            if (timer) clearTimeout(timer);
            if (!finished) {
              updateZipAborts += 1;
            }
          });
          const pump = (): void => {
            if (res.destroyed || res.writableEnded) return;
            res.write(syntheticZipChunk);
            chunksSent += 1;
            if (chunksSent >= 4) {
              finished = true;
              res.end();
              return;
            }
            if (holdUpdateStream && chunksSent >= 2) {
              // Hold stream open at 50% until cancelled.
              return;
            }
            timer = setTimeout(pump, 25);
          };
          pump();
          return;
        }

        res.writeHead(404);
        res.end();
      });

      const liveUpdatePort = await new Promise<number>((resolve, reject) => {
        liveUpdateServer!.once('error', reject);
        liveUpdateServer!.listen(0, '127.0.0.1', () => {
          const addr = liveUpdateServer!.address() as net.AddressInfo | null;
          if (!addr || typeof addr.port !== 'number') {
            reject(new Error('Failed to bind live update loopback server'));
            return;
          }
          resolve(addr.port);
        });
      });

      class SmokeMockAutoUpdater extends EventEmitter implements AutoUpdaterLike {
        feedCalls: Array<{ url: string; serverType?: string }> = [];
        checkCalls = 0;
        quitCalls = 0;
        setFeedURL(opts: { url: string; serverType?: string }): void {
          this.feedCalls.push({ url: opts.url, serverType: opts.serverType });
        }
        checkForUpdates(): void {
          this.checkCalls += 1;
        }
        quitAndInstall(): void {
          this.quitCalls += 1;
        }
      }

      const mockAutoUpdater = new SmokeMockAutoUpdater();
      liveStreamUpdaterManager = createAppUpdaterManager({
        currentVersion: expectedVersion,
        isPackaged: true,
        platform: 'darwin',
        arch: process.arch,
        feedUrlOverride: `http://127.0.0.1:${liveUpdatePort}/releases-live.json`,
        autoCheckEnabled: false,
        autoUpdater: mockAutoUpdater,
        fetchImpl: globalThis.fetch.bind(globalThis) as unknown as UpdaterFetchLike,
        tempBaseDir: liveUpdateTempBaseDir,
        progressThrottleMs: 10,
        log,
      });
      activeUpdater = liveStreamUpdaterManager;
      unsubLiveStreamUpdater = liveStreamUpdaterManager.onChange((status) => {
        if (autoUpdateWindow && !autoUpdateWindow.isDestroyed()) {
          autoUpdateWindow.pushUpdateStatus(status);
        }
      });
      autoUpdateWindow.pushUpdateStatus(liveStreamUpdaterManager.getStatus());

      await evaluate<void>(autoUpdateChromeWc, "window.tilde.openSettings('about')");
      const liveSettingsWc = autoUpdateWindow.settingsOverlay.getWebContents();

      const clickSettingsButton = async (labelText: string): Promise<boolean> => {
        if (!liveSettingsWc || liveSettingsWc.isDestroyed()) return false;
        const rect = await evaluate<{ x: number; y: number } | null>(
          liveSettingsWc,
          `(() => {
            const btns = Array.from(document.querySelectorAll('.tilde-settings-dialog button'));
            const target = btns.find((b) => !b.disabled && (b.textContent || '').trim() === ${JSON.stringify(labelText)});
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return r.width > 0 && r.height > 0
              ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
              : null;
          })()`,
        );
        if (!rect) return false;
        liveSettingsWc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y });
        liveSettingsWc.sendInputEvent({
          type: 'mouseDown',
          x: rect.x,
          y: rect.y,
          button: 'left',
          clickCount: 1,
        });
        liveSettingsWc.sendInputEvent({
          type: 'mouseUp',
          x: rect.x,
          y: rect.y,
          button: 'left',
          clickCount: 1,
        });
        return true;
      };

      const readLiveAboutProgressUi = async () => {
        if (!liveSettingsWc || liveSettingsWc.isDestroyed()) {
          return {
            label: '',
            hasProgressbar: false,
            ariaValueNow: null as number | null,
            hasCancelBtn: false,
            hasCheckBtn: false,
            hasVerifyingBtn: false,
            hasSpinner: false,
            hasRestartBtn: false,
          };
        }
        return evaluate<{
          label: string;
          hasProgressbar: boolean;
          ariaValueNow: number | null;
          hasCancelBtn: boolean;
          hasCheckBtn: boolean;
          hasVerifyingBtn: boolean;
          hasSpinner: boolean;
          hasRestartBtn: boolean;
        }>(
          liveSettingsWc,
          `(() => {
            const dialog = document.querySelector('.tilde-settings-dialog');
            const labelEl = dialog?.querySelector('.tilde-settings-about-update-row .tilde-settings-row-label, .tilde-settings-about-status-row .tilde-settings-row-label');
            const pb = dialog?.querySelector('.tilde-settings-update-progress[role="progressbar"]');
            const rawNow = pb ? pb.getAttribute('aria-valuenow') : null;
            const btns = Array.from(dialog?.querySelectorAll('button') || []).map((b) => ({
              text: (b.textContent || '').trim(),
              disabled: b.disabled,
            }));
            return {
              label: labelEl ? (labelEl.textContent || '').trim() : '',
              hasProgressbar: Boolean(pb),
              ariaValueNow: rawNow !== null ? Number(rawNow) : null,
              hasCancelBtn: btns.some((b) => b.text === 'Cancel' && !b.disabled),
              hasCheckBtn: btns.some((b) => b.text === 'Check for Updates' && !b.disabled),
              hasVerifyingBtn: btns.some((b) => b.text === 'Verifying…' && b.disabled),
              hasSpinner: Boolean(dialog?.querySelector('.tilde-settings-update-spinner')),
              hasRestartBtn: btns.some((b) => b.text === 'Restart to Update' && !b.disabled),
            };
          })()`,
        );
      };

      // Phase A: Hold stream at 50% -> inspect live progress bar + Cancel button -> click Cancel
      //          -> verify clean idle return and temp dir deletion.
      await waitForAsync(async () => (await readLiveAboutProgressUi()).hasCheckBtn, 4000, 40);
      holdUpdateStream = true;
      const clickedCheckForCancel = await clickSettingsButton('Check for Updates');
      let streamingUiSnap = await readLiveAboutProgressUi();
      const streamingProgressRendered = await waitForAsync(async () => {
        streamingUiSnap = await readLiveAboutProgressUi();
        return (
          streamingUiSnap.label.includes(`v${targetVersion}`) &&
          streamingUiSnap.hasProgressbar &&
          streamingUiSnap.ariaValueNow !== null &&
          streamingUiSnap.ariaValueNow > 0 &&
          streamingUiSnap.ariaValueNow < 100 &&
          streamingUiSnap.hasCancelBtn
        );
      }, 5000, 40);
      const tempDirsDuringStream = readdirSync(liveUpdateTempBaseDir).filter((d) =>
        d.startsWith('tilde-update-'),
      );

      const clickedCancelBtn = await clickSettingsButton('Cancel');
      const cancelledBackToIdle = await waitForAsync(async () => {
        const st = liveStreamUpdaterManager!.getStatus();
        const ui = await readLiveAboutProgressUi();
        return (
          st.state === 'idle' &&
          st.errorMessage === null &&
          !st.downloadProgress &&
          ui.hasCheckBtn &&
          !ui.hasProgressbar
        );
      }, 4000, 40);
      const tempDirsAfterCancel = readdirSync(liveUpdateTempBaseDir).filter((d) =>
        d.startsWith('tilde-update-'),
      );
      autoUpdateStreamProgressAndCancelOk = Boolean(
        clickedCheckForCancel &&
          streamingProgressRendered &&
          tempDirsDuringStream.length > 0 &&
          clickedCancelBtn &&
          cancelledBackToIdle &&
          tempDirsAfterCancel.length === 0,
      );

      // Phase B: Complete download -> transitions cleanly to `verifying` (cancel rejected) ->
      //          Squirrel.Mac loopback handoff -> `downloaded` renders cleanly in #settings.
      holdUpdateStream = false;
      const clickedCheckForComplete = await clickSettingsButton('Check for Updates');
      let verifyingUiSnap = await readLiveAboutProgressUi();
      const enteredVerifyingOk = await waitForAsync(async () => {
        const st = liveStreamUpdaterManager!.getStatus();
        verifyingUiSnap = await readLiveAboutProgressUi();
        return (
          st.state === 'verifying' &&
          mockAutoUpdater.checkCalls >= 1 &&
          verifyingUiSnap.label.includes(`v${targetVersion}`) &&
          verifyingUiSnap.hasVerifyingBtn &&
          verifyingUiSnap.hasSpinner &&
          verifyingUiSnap.hasProgressbar
        );
      }, 6000, 40);
      const cancelDuringVerifyingRejected =
        (await evaluate<boolean>(autoUpdateChromeWc, 'window.tilde.cancelUpdateDownload()')) ===
        false;
      const loopbackFeedPassed = mockAutoUpdater.feedCalls.some((c) =>
        c.url.startsWith('http://127.0.0.1:'),
      );

      // Emit `update-downloaded` from mock Squirrel.Mac to prove `downloaded` UI transition.
      mockAutoUpdater.emit('update-downloaded', {}, 'Release notes', `Tilde ${targetVersion}`);
      let downloadedUiSnap = await readLiveAboutProgressUi();
      const enteredDownloadedOk = await waitForAsync(async () => {
        downloadedUiSnap = await readLiveAboutProgressUi();
        return (
          liveStreamUpdaterManager!.getStatus().state === 'downloaded' &&
          downloadedUiSnap.label.includes(`v${targetVersion}`) &&
          downloadedUiSnap.hasRestartBtn
        );
      }, 4000, 40);

      await evaluate<void>(autoUpdateChromeWc, 'window.tilde.closeSettings()');
      await delay(50);

      autoUpdateCompleteToVerifyingOk = Boolean(
        clickedCheckForComplete &&
          enteredVerifyingOk &&
          cancelDuringVerifyingRejected &&
          loopbackFeedPassed &&
          enteredDownloadedOk,
      );

      autoUpdateReport = {
        preloadIpcOk: autoUpdatePreloadIpcOk,
        expectedVersion,
        expectedGitHubFeedUrl,
        resolvedGitHubFeedUrl,
        ipcUpdateRes,
        aboutSettingsDarkAndLightOk: autoUpdateAboutSettingsDarkAndLightOk,
        aboutDarkReport,
        aboutLightReport,
        autoCheckTogglePersistsOk: autoUpdateAutoCheckTogglePersistsOk,
        initialAutoCheckOk,
        disabledPersistedOk,
        restoredPersistedOk,
        streamProgressAndCancelOk: autoUpdateStreamProgressAndCancelOk,
        streamingUiSnap,
        tempDirsDuringStream,
        tempDirsAfterCancel,
        updateZipRequests,
        updateZipAborts,
        completeToVerifyingOk: autoUpdateCompleteToVerifyingOk,
        verifyingUiSnap,
        cancelDuringVerifyingRejected,
        loopbackFeedPassed,
        downloadedUiSnap,
      };
    } catch (error) {
      notes.push(`auto-update E2E failed: ${String(error)}`);
    } finally {
      try {
        nativeTheme.themeSource = autoUpdateInitialThemeSource;
      } catch {
        // ignore
      }
      setUpdateIpcHandlers(null);
      try {
        unsubAutoUpdateSettings?.();
      } catch {
        // ignore
      }
      try {
        unsubLiveStreamUpdater?.();
      } catch {
        // ignore
      }
      try {
        liveStreamUpdaterManager?.dispose();
      } catch {
        // ignore
      }
      try {
        autoUpdaterManager?.dispose();
      } catch {
        // ignore
      }
      if (liveUpdateServer) {
        try {
          liveUpdateServer.closeAllConnections?.();
          liveUpdateServer.close();
        } catch {
          // ignore
        }
      }
      if (autoUpdateWindow) {
        autoUpdateE2eDiagnostics = {
          consoleErrors: [
            ...autoUpdateWindow.diagnostics.consoleErrors,
            ...autoUpdateWindow.settingsOverlay.diagnostics.consoleErrors,
          ],
          pageCrashes: [
            ...autoUpdateWindow.diagnostics.pageCrashes,
            ...autoUpdateWindow.settingsOverlay.diagnostics.pageCrashes,
          ],
          loadFailures: [
            ...autoUpdateWindow.diagnostics.loadFailures,
            ...autoUpdateWindow.settingsOverlay.diagnostics.loadFailures,
          ],
        };
        try {
          if (!autoUpdateWindow.window.isDestroyed()) {
            autoUpdateWindow.window.destroy();
          }
        } catch {
          // ignore
        }
      }
      try {
        autoUpdateReloadedStoreDisabled?.dispose();
      } catch {
        // ignore
      }
      try {
        autoUpdateReloadedStoreRestored?.dispose();
      } catch {
        // ignore
      }
      try {
        autoUpdateSettingsStore?.dispose();
      } catch {
        // ignore
      }
      try {
        rmSync(autoUpdateDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      try {
        rmSync(liveUpdateTempBaseDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
      endSuite('updater', updaterT0);
    }

    // -------------------------------------------------------------------------
    // Live Electron E2E: WebAuthn / Passkeys — Capability Status IPC,
    // Non-Hanging Unprovisioned Guard on Secure Localhost, and Top-Layer
    // Passkey Account Picker (#top-popover) Z-Order & Real Input Selection
    // -------------------------------------------------------------------------
    if (hasSuite('webauthn')) {
      const webAuthnT0 = beginSuite('webauthn');
      let webAuthnServer: http.Server | null = null;
      let mockPhoneServer: LoopbackCablePhoneServer | null = null;
      let webAuthnWindow: MainWindow | null = null;
      let webAuthnMgr: WebAuthnManager | null = null;
      let detachWebAuthnSession: (() => void) | null = null;
      let webAuthnSession: ElectronSession | null = null;
      try {
        log('e2e: Hybrid Passkey (QR / caBLEv2) + Touch ID E2E, IPC shell isolation, Google BotGuard coexistence, BLE self-test, and Account Picker');

        const webAuthnServerRequests: Array<{ path: string; ua: string; hasSecCh: boolean }> = [];
        const startedLocalhost = await new Promise<{ server: http.Server; port: number }>(
          (resolve, reject) => {
            const srv = http.createServer((req, res) => {
              const reqPath = (req.url ?? '/').split('?', 1)[0];
              const reqUa = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
              const hasSecCh = Object.keys(req.headers).some((k) =>
                k.toLowerCase().startsWith('sec-ch-ua'),
              );
              webAuthnServerRequests.push({ path: reqPath, ua: reqUa, hasSecCh });
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              if (reqPath === '/mock-google-auth/signin') {
                res.end(
                  '<!doctype html><html><head><meta charset="utf-8"><title>Mock Google Auth Sign-In</title></head><body><h1>Mock Google Auth</h1></body></html>',
                );
                return;
              }
              if (reqPath === '/webauthn-close-pane') {
                res.end(
                  '<!doctype html><html><head><meta charset="utf-8"><title>WebAuthn Close Pane</title></head><body><h1>Close Target</h1></body></html>',
                );
                return;
              }
              res.end(
                '<!doctype html><html><head><meta charset="utf-8"><title>WebAuthn Lab</title></head><body><h1>WebAuthn Lab</h1></body></html>',
              );
            });
            srv.once('error', reject);
            srv.listen(0, () => {
              const addr = srv.address() as net.AddressInfo | null;
              if (!addr || typeof addr.port !== 'number') {
                reject(new Error('Failed to bind localhost WebAuthn smoke HTTP server'));
                return;
              }
              resolve({ server: srv, port: addr.port });
            });
          },
        );
        webAuthnServer = startedLocalhost.server;
        const webAuthnLabUrl = `http://localhost:${startedLocalhost.port}/webauthn-lab`;
        const webAuthnGoogleAuthUrl = `http://localhost:${startedLocalhost.port}/mock-google-auth/signin`;
        const webAuthnClosePaneUrl = `http://localhost:${startedLocalhost.port}/webauthn-close-pane`;
        const isWebAuthnMockGoogleAuthUrl = (rawUrl: string | undefined | null): boolean => {
          if (isGoogleAuthHost(rawUrl)) return true;
          if (typeof rawUrl !== 'string') return false;
          try {
            return new URL(rawUrl).pathname.startsWith('/mock-google-auth/');
          } catch {
            return false;
          }
        };

        const capabilityStatus = configureMacTouchIdWebAuthn({
          app,
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          log,
        });
        webAuthnMgr = createWebAuthnManager({
          capabilityStatus,
          detectRoamingSecurityKey: () => false,
          shouldSkipGuardUrl: isWebAuthnMockGoogleAuthUrl,
          log,
        });

        const webAuthnPartition = `persist:smoke-webauthn-${process.pid}-${Date.now()}`;
        webAuthnSession = session.fromPartition(webAuthnPartition);
        const webAuthnIdentityProfile = buildBrowserIdentityProfile();
        configureBrowserIdentitySession(webAuthnSession, {
          profile: webAuthnIdentityProfile,
          log: () => {},
          isGoogleAuthUrl: isWebAuthnMockGoogleAuthUrl,
        });
        const shellPartitionSession = session.fromPartition(SHELL_SESSION_PARTITION);
        let shellAttachRejected = false;
        try {
          webAuthnMgr.attachToSession(shellPartitionSession, {
            partition: SHELL_SESSION_PARTITION,
            resolveTarget: () => null,
          });
        } catch {
          shellAttachRejected = true;
        }

        const webAuthnController = createTilingCoreWorkspaceController({
          initialUrl: webAuthnLabUrl,
        });
        webAuthnWindow = new MainWindow({
          controller: webAuthnController,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          browsingSession: webAuthnSession,
          webAuthnManager: webAuthnMgr,
          show: false,
          animateLayout: false,
          log,
        });
        setActiveMainWindow(webAuthnWindow);

        detachWebAuthnSession = webAuthnMgr.attachToSession(webAuthnSession, {
          partition: webAuthnPartition,
          resolveTarget: (frame) => {
            if (!webAuthnWindow || webAuthnWindow.isDestroyed()) {
              return { windowId: null, paneId: null, reject: true };
            }
            if (frame && webAuthnWindow.isShellFrame(frame)) {
              return { windowId: null, paneId: null, reject: true };
            }
            const paneId = webAuthnWindow.getPaneIdForFrame(frame);
            return {
              windowId: webAuthnWindow.windowId,
              paneId: paneId ?? webAuthnWindow.controller.getSnapshot().activePaneId ?? null,
            };
          },
        });

        await withTimeout(webAuthnWindow.chromeReady, 8000, undefined);
        const webAuthnChromeWc = webAuthnWindow.chromeView.webContents;
        await waitForAsync(
          async () =>
            (await evaluate<string>(webAuthnChromeWc, 'typeof window.tilde')) === 'object' &&
            (await evaluate<string>(webAuthnChromeWc, 'typeof window.tilde.getWebAuthnStatus')) ===
              'function' &&
            (await evaluate<string>(
              webAuthnChromeWc,
              'typeof window.tilde.respondWebAuthnAccount',
            )) === 'function',
          6000,
          40,
        );

        const initialSnap = await evaluate<WorkspaceSnapshot>(
          webAuthnChromeWc,
          'window.tilde.getState()',
        );
        const tiledPaneId = initialSnap.activePaneId;

        // 1. Preload bridge `window.tilde.getWebAuthnStatus()` matches main-process capability status.
        const bridgeStatus = await evaluate<WebAuthnCapabilityStatus>(
          webAuthnChromeWc,
          'window.tilde.getWebAuthnStatus()',
        );
        const expectedStatus = webAuthnMgr.getCapabilityStatus();
        webAuthnProvisionedTouchId = expectedStatus.touchIdConfigured === true;
        webAuthnStatusIpcOk = Boolean(
          shellAttachRejected &&
            bridgeStatus &&
            bridgeStatus.touchIdConfigured === expectedStatus.touchIdConfigured &&
            bridgeStatus.keychainAccessGroup === expectedStatus.keychainAccessGroup &&
            bridgeStatus.reason === expectedStatus.reason &&
            initialSnap.webAuthnStatus?.touchIdConfigured === expectedStatus.touchIdConfigured &&
            initialSnap.webAuthnStatus?.reason === expectedStatus.reason &&
            (webAuthnProvisionedTouchId
              ? bridgeStatus.reason === 'configured' && Boolean(bridgeStatus.keychainAccessGroup)
              : bridgeStatus.touchIdConfigured === false),
        );

        // 2. Real `http://localhost:<port>` pane readiness & Touch ID capability check.
        const tiledPaneWc = await waitForPaneWebContents(webAuthnWindow, tiledPaneId, 6000);
        await waitForAsync(
          async () =>
            Boolean(
              tiledPaneWc &&
                !tiledPaneWc.isDestroyed() &&
                tiledPaneWc.getURL().startsWith(webAuthnLabUrl) &&
                (await evaluate<boolean>(tiledPaneWc, "document.readyState === 'complete'")),
            ),
          8000,
          50,
        );

        // 2a. Verify ALL IPC_CHANNELS.webauthn.* handlers strictly reject SHELL_SESSION_PARTITION senders.
        const topPopoverWc = webAuthnWindow.topPopoverOverlay.getWebContents();
        const invokeHandlersMap = (
          ipcMain as unknown as {
            _invokeHandlers?: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
          }
        )._invokeHandlers;
        const waInvokeChannels = [
          IPC_CHANNELS.webauthn.getCapability,
          IPC_CHANNELS.webauthn.startHybridCeremony,
          IPC_CHANNELS.webauthn.cancelHybridCeremony,
        ];
        const waShellRejectedChannels: string[] = [];
        const waTopPopoverRejectedChannels: string[] = [];
        for (const channel of waInvokeChannels) {
          const handler = invokeHandlersMap?.get(channel);
          if (!handler) continue;
          try {
            await Promise.resolve(
              handler({ sender: webAuthnChromeWc, senderFrame: webAuthnChromeWc.mainFrame }, {}),
            );
          } catch (err) {
            if (/Rejected WebAuthn IPC/i.test(String(err))) {
              waShellRejectedChannels.push(channel);
            }
          }
          if (topPopoverWc && !topPopoverWc.isDestroyed()) {
            try {
              await Promise.resolve(
                handler({ sender: topPopoverWc, senderFrame: topPopoverWc.mainFrame }, {}),
              );
            } catch (err) {
              if (/Rejected WebAuthn IPC/i.test(String(err))) {
                waTopPopoverRejectedChannels.push(channel);
              }
            }
          }
        }
        webAuthnIpcShellRejectedOk = Boolean(
          shellAttachRejected &&
            invokeHandlersMap &&
            waShellRejectedChannels.length === waInvokeChannels.length &&
            (!topPopoverWc || waTopPopoverRejectedChannels.length === waInvokeChannels.length),
        );

        // 2b. Verify compiled Swift BLE scanner binary `--self-test` exits 0 with valid JSON.
        const bleScannerBinPath = path.resolve(__dirname, '../native/tilde-ble-scanner');
        const bleSelfTestResult = existsSync(bleScannerBinPath)
          ? await runBleScannerSelfTest(bleScannerBinPath)
          : { ok: false, exitCode: null, parsed: null, stdout: '', stderr: `missing: ${bleScannerBinPath}` };
        webAuthnBleScannerSelfTestOk = bleSelfTestResult.ok;

        // 2b-ii. Load the real compiled macOS Passkey native N-API addon
        //        (`dist/native/tilde-passkey-macos.node`) inside live castLabs Electron 45
        //        and verify unentitled capability reporting without crashing or throwing.
        let nativeAddonProbe: {
          resolvedPath: string | null;
          loadError: string | null;
          capability: Record<string, unknown> | null;
          managerStatus: WebAuthnCapabilityStatus | null;
        } = {
          resolvedPath: null,
          loadError: null,
          capability: null,
          managerStatus: null,
        };
        try {
          const realPasskeyAdapter = createMacOsPasskeyNativeAdapter();
          const realCap = realPasskeyAdapter.getCapability();
          const realLoadErr = realPasskeyAdapter.getLoadError();
          nativeAddonProbe = {
            resolvedPath: realPasskeyAdapter.resolvedAddonPath,
            loadError: realLoadErr ? String(realLoadErr) : null,
            capability: { ...realCap },
            managerStatus: expectedStatus,
          };
          macOsPasskeyAddonLoadOk = Boolean(
            realLoadErr === null &&
              typeof realPasskeyAdapter.resolvedAddonPath === 'string' &&
              realPasskeyAdapter.resolvedAddonPath.endsWith('tilde-passkey-macos.node') &&
              realCap.loaded === true &&
              realCap.macosSupported === true &&
              realCap.entitled === false &&
              realCap.authorizationState === 'unsupported' &&
              expectedStatus.nativeAddonLoaded === true &&
              expectedStatus.icloudKeychainEntitled === false &&
              expectedStatus.icloudKeychainAuthorizationState === 'unsupported',
          );
        } catch (err) {
          nativeAddonProbe.loadError = String(err);
          macOsPasskeyAddonLoadOk = false;
        }

        // 2c. Verify secure context + zero custom symbols on CredentialsContainer.prototype +
        //     conditional mediation / platform authenticator capability reporting.
        await delay(150);
        const capabilityProbe = await evaluate<{
          secureContext: boolean;
          hasPublicKeyCredential: boolean;
          protoSymbolCount: number;
          uvpaa: boolean;
          conditionalAvailable: boolean;
        }>(
          tiledPaneWc!,
          `(async () => {
            const secureContext = Boolean(window.isSecureContext);
            const hasPublicKeyCredential = typeof PublicKeyCredential === 'function';
            const protoSymbolCount =
              typeof CredentialsContainer === 'function'
                ? Object.getOwnPropertySymbols(CredentialsContainer.prototype).filter((s) => s !== Symbol.toStringTag).length
                : -1;
            const uvpaa =
              hasPublicKeyCredential &&
              typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
                ? await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
                : false;
            const conditionalAvailable =
              hasPublicKeyCredential &&
              typeof PublicKeyCredential.isConditionalMediationAvailable === 'function'
                ? await PublicKeyCredential.isConditionalMediationAvailable()
                : false;
            return {
              secureContext,
              hasPublicKeyCredential,
              protoSymbolCount,
              uvpaa,
              conditionalAvailable,
            };
          })()`,
        );
        if (webAuthnProvisionedTouchId) {
          webAuthnTouchIdAvailableOk = Boolean(
            capabilityProbe.secureContext === true &&
              capabilityProbe.hasPublicKeyCredential === true &&
              capabilityProbe.protoSymbolCount === 0 &&
              capabilityProbe.uvpaa === true,
          );
        }

        // 2d. Combined `browser-identity` + `webAuthnManager` live MainWindow/PaneViewManager
        // coexistence check: navigating the real pane to a Google Auth route must apply the
        // generic WebKit/Chromium Google Auth UA with zero Sec-CH-UA* headers AND zero
        // WebAuthn prototype tampering (`[native code]`), then cleanly restore Chrome UA +
        // WebAuthn fallback guard on return to a normal origin.
        await evaluate<void>(
          webAuthnChromeWc,
          `window.tilde.navigatePane(${JSON.stringify(tiledPaneId)}, ${JSON.stringify(webAuthnGoogleAuthUrl)})`,
        );
        const googleAuthPaneLoaded = await waitForAsync(
          async () =>
            Boolean(
              tiledPaneWc &&
                !tiledPaneWc.isDestroyed() &&
                !tiledPaneWc.isLoading() &&
                tiledPaneWc.getURL().startsWith(webAuthnGoogleAuthUrl) &&
                (await evaluate<boolean>(tiledPaneWc, "document.readyState === 'complete'")),
            ),
          6000,
          40,
        );
        await delay(150);
        const googleAuthEnv = googleAuthPaneLoaded
          ? await evaluate<{
              ua: string;
              windowChromeSyntheticClean: boolean;
              credOwnPropCount: number;
              uvpaaNative: boolean;
              protoSymbolCount: number;
              getNative: boolean;
              createNative: boolean;
              condNative: boolean;
            }>(
              tiledPaneWc!,
              `({
                ua: navigator.userAgent,
                windowChromeSyntheticClean:
                  typeof window.chrome === 'undefined' ||
                  (typeof window.chrome.webstorePrivate === 'undefined' &&
                    typeof window.chrome.management === 'undefined' &&
                    typeof window.chrome.tilde === 'undefined'),
                credOwnPropCount:
                  navigator.credentials ? Object.getOwnPropertyNames(navigator.credentials).length : -1,
                uvpaaNative:
                  typeof PublicKeyCredential === 'function' &&
                  typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function' &&
                  Function.prototype.toString.call(PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable).includes('[native code]'),
                protoSymbolCount:
                  typeof CredentialsContainer === 'function'
                    ? Object.getOwnPropertySymbols(CredentialsContainer.prototype).filter((s) => s !== Symbol.toStringTag).length
                    : -1,
                getNative:
                  typeof CredentialsContainer === 'function' &&
                  Function.prototype.toString.call(CredentialsContainer.prototype.get).includes('[native code]'),
                createNative:
                  typeof CredentialsContainer === 'function' &&
                  Function.prototype.toString.call(CredentialsContainer.prototype.create).includes('[native code]'),
                condNative:
                  typeof PublicKeyCredential === 'function' &&
                  typeof PublicKeyCredential.isConditionalMediationAvailable === 'function' &&
                  Function.prototype.toString.call(PublicKeyCredential.isConditionalMediationAvailable).includes('[native code]'),
              })`,
            )
          : null;

        await evaluate<void>(
          webAuthnChromeWc,
          `window.tilde.navigatePane(${JSON.stringify(tiledPaneId)}, ${JSON.stringify(webAuthnLabUrl)})`,
        );
        const returnedToLabLoaded = await waitForAsync(
          async () =>
            Boolean(
              tiledPaneWc &&
                !tiledPaneWc.isDestroyed() &&
                !tiledPaneWc.isLoading() &&
                tiledPaneWc.getURL().startsWith(webAuthnLabUrl) &&
                (await evaluate<boolean>(tiledPaneWc, "document.readyState === 'complete'")),
            ),
          6000,
          40,
        );
        await delay(150);
        const returnedLabEnv = returnedToLabLoaded
          ? await evaluate<{ ua: string; protoSymbolCount: number; hasTildeGlobal: boolean }>(
              tiledPaneWc!,
              `({
                ua: navigator.userAgent,
                protoSymbolCount:
                  typeof CredentialsContainer === 'function'
                    ? Object.getOwnPropertySymbols(CredentialsContainer.prototype).filter((s) => s !== Symbol.toStringTag).length
                    : -1,
                hasTildeGlobal: 'tilde' in window,
              })`,
            )
          : null;

        const lastGoogleAuthReq = [...webAuthnServerRequests]
          .reverse()
          .find((entry) => entry.path === '/mock-google-auth/signin');
        const lastReturnedLabReq = [...webAuthnServerRequests]
          .reverse()
          .find((entry) => entry.path === '/webauthn-lab');

        webAuthnGoogleAuthCoexistenceOk = Boolean(
          googleAuthPaneLoaded &&
            returnedToLabLoaded &&
            lastGoogleAuthReq?.ua === GOOGLE_AUTH_USER_AGENT &&
            lastGoogleAuthReq?.hasSecCh === false &&
            googleAuthEnv?.ua === GOOGLE_AUTH_USER_AGENT &&
            googleAuthEnv?.windowChromeSyntheticClean === true &&
            googleAuthEnv?.credOwnPropCount === 0 &&
            googleAuthEnv?.uvpaaNative === true &&
            googleAuthEnv?.protoSymbolCount === 0 &&
            googleAuthEnv?.getNative === true &&
            googleAuthEnv?.createNative === true &&
            googleAuthEnv?.condNative === true &&
            lastReturnedLabReq?.ua === webAuthnIdentityProfile.userAgent &&
            lastReturnedLabReq?.hasSecCh === true &&
            returnedLabEnv?.ua === webAuthnIdentityProfile.userAgent &&
            returnedLabEnv?.protoSymbolCount === 0 &&
            returnedLabEnv?.hasTildeGlobal === false,
        );

        // Create a floating pane + an extra tiled pane so we prove `#top-popover` mounts
        // strictly above BOTH tiled and floating panes, and also verify pane-close cancellation.
        const floatingCandidateId = webAuthnController.splitPane(
          tiledPaneId,
          'right',
          webAuthnLabUrl,
        );
        if (floatingCandidateId) {
          webAuthnController.floatPane(floatingCandidateId);
        }
        const closeTargetPaneId = webAuthnController.splitPane(
          tiledPaneId,
          'bottom',
          webAuthnClosePaneUrl,
        );
        const closeTargetWc = closeTargetPaneId
          ? await waitForPaneWebContents(webAuthnWindow, closeTargetPaneId, 6000)
          : null;
        await waitForAsync(
          async () => {
            const snap = await evaluate<WorkspaceSnapshot>(
              webAuthnChromeWc,
              'window.tilde.getState()',
            );
            return (
              snap.panes.length >= 2 &&
              (snap.floatingPanes ?? []).length >= 1 &&
              Boolean(
                closeTargetWc &&
                  !closeTargetWc.isDestroyed() &&
                  closeTargetWc.getURL().startsWith(webAuthnClosePaneUrl),
              )
            );
          },
          5000,
          40,
        );

        // Helper asserting `#top-popover` sits strictly above ALL tiled and floating pane views.
        const inspectTopPopoverZOrder = (): {
          mounted: boolean;
          popoverIdx: number;
          maxPaneIdx: number;
          strictlyAboveAllPanes: boolean;
        } => {
          const children = webAuthnWindow!.window.contentView.children;
          const popoverView = webAuthnWindow!.topPopoverOverlay.getView();
          const popoverIdx = popoverView ? children.indexOf(popoverView) : -1;
          const snap = webAuthnWindow!.controller.getSnapshot();
          const paneIndices: number[] = [];
          for (const p of snap.panes) {
            const v = webAuthnWindow!.paneViews.getHostView(p.id);
            if (v) paneIndices.push(children.indexOf(v));
          }
          for (const fp of snap.floatingPanes ?? []) {
            const chromeV = webAuthnWindow!.floatingChrome.getView(fp.id);
            if (chromeV) paneIndices.push(children.indexOf(chromeV));
            const webV = webAuthnWindow!.paneViews.getHostView(fp.id);
            if (webV) paneIndices.push(children.indexOf(webV));
          }
          const maxPaneIdx = paneIndices.length > 0 ? Math.max(...paneIndices) : -1;
          return {
            mounted: webAuthnWindow!.topPopoverOverlay.isMounted(),
            popoverIdx,
            maxPaneIdx,
            strictlyAboveAllPanes:
              popoverIdx >= 0 && maxPaneIdx >= 0 && popoverIdx > maxPaneIdx,
          };
        };

        const clickTopPopoverCenter = async (center: { x: number; y: number }): Promise<void> => {
          topPopoverWc!.focus();
          topPopoverWc!.sendInputEvent({ type: 'mouseMove', x: center.x, y: center.y });
          await delay(16);
          topPopoverWc!.sendInputEvent({
            type: 'mouseDown',
            x: center.x,
            y: center.y,
            button: 'left',
            clickCount: 1,
          });
          await delay(16);
          topPopoverWc!.sendInputEvent({
            type: 'mouseUp',
            x: center.x,
            y: center.y,
            button: 'left',
            clickCount: 1,
          });
        };

        // 2e. Start real loopback RFC 6455 WebSocket mock caBLEv2 phone server & wire factory.
        const seedCredential = createMockP256Credential(
          'localhost',
          'alice@tilde.dev',
          'Alice',
        );
        mockPhoneServer = await startLoopbackCablePhoneServer({
          credentials: [seedCredential],
          encodedDomain: 1, // Apple cable.auth.com
        });
        webAuthnMgr.setHybridSessionFactory(mockPhoneServer.sessionFactory);

        // 2f. E2E #1: Full Hybrid Passkey `navigator.credentials.get()` over real loopback
        //     WebSocket + Noise KNpsk0 + padded AES-GCM + CTAP2 0x02 GetAssertion.
        await evaluate<boolean>(
          tiledPaneWc!,
          `(() => {
            const challenge = new Uint8Array(32);
            for (let i = 0; i < challenge.length; i += 1) challenge[i] = (i * 7 + 13) & 0xff;
            window.__hybridGetState = { status: 'pending' };
            navigator.credentials
              .get({
                publicKey: {
                  challenge,
                  rpId: 'localhost',
                  userVerification: 'preferred',
                },
              })
              .then((cred) => {
                let toJsonOk = false;
                let toJsonId = null;
                let toJsonError = null;
                let toJsonWritableStrict = false;
                try {
                  const j = cred.toJSON();
                  toJsonOk = Boolean(j && typeof j === 'object');
                  toJsonId = j && j.id ? String(j.id) : null;
                } catch (e) {
                  toJsonError = String(e);
                }
                try {
                  toJsonWritableStrict = (function () {
                    'use strict';
                    const custom = () => ({ id: cred.id, overridden: true });
                    cred.toJSON = custom;
                    const overridden = cred.toJSON();
                    return Boolean(
                      cred.toJSON === custom && overridden && overridden.overridden === true,
                    );
                  })();
                } catch (e) {
                  toJsonError = toJsonError || String(e);
                }
                let clientDataParsed = null;
                try {
                  const text = new TextDecoder().decode(new Uint8Array(cred.response.clientDataJSON));
                  clientDataParsed = JSON.parse(text);
                } catch {}
                window.__hybridGetState = {
                  status: 'resolved',
                  isPublicKeyCredential: cred instanceof PublicKeyCredential,
                  isAssertionResponse: cred.response instanceof AuthenticatorAssertionResponse,
                  type: cred.type,
                  id: cred.id,
                  idIsBase64Url: typeof cred.id === 'string' && /^[A-Za-z0-9_-]+$/.test(cred.id) && cred.id.length > 0,
                  rawIdIsArrayBuffer: cred.rawId instanceof ArrayBuffer,
                  rawIdLen: cred.rawId instanceof ArrayBuffer ? cred.rawId.byteLength : -1,
                  clientDataIsArrayBuffer: cred.response.clientDataJSON instanceof ArrayBuffer,
                  clientDataType: clientDataParsed && clientDataParsed.type,
                  clientDataOrigin: clientDataParsed && clientDataParsed.origin,
                  authDataIsArrayBuffer: cred.response.authenticatorData instanceof ArrayBuffer,
                  authDataLen: cred.response.authenticatorData instanceof ArrayBuffer ? cred.response.authenticatorData.byteLength : -1,
                  sigIsArrayBuffer: cred.response.signature instanceof ArrayBuffer,
                  sigLen: cred.response.signature instanceof ArrayBuffer ? cred.response.signature.byteLength : -1,
                  toJsonIsFn: typeof cred.toJSON === 'function',
                  toJsonOk,
                  toJsonMatchesId: toJsonId === cred.id,
                  toJsonWritableStrict,
                  toJsonError,
                };
              })
              .catch((err) => {
                window.__hybridGetState = {
                  status: 'rejected',
                  name: err && err.name ? String(err.name) : String(err),
                  message: err && err.message ? String(err.message) : String(err),
                };
              });
            return true;
          })()`,
        );

        const hybridGetQrMounted = await waitForAsync(
          async () => {
            if (!webAuthnWindow?.topPopoverOverlay.isMounted() || !topPopoverWc) return false;
            const info = await evaluate<{ stage: string; hasSvg: boolean; pathLen: number }>(
              topPopoverWc,
              `(() => {
                const sheet = document.querySelector('.tilde-webauthn-hybrid-sheet');
                const svg = document.querySelector('.tilde-webauthn-qr-svg');
                const path = svg ? svg.querySelector('path') : null;
                const d = path ? path.getAttribute('d') || '' : '';
                return {
                  stage: sheet ? sheet.getAttribute('data-hybrid-stage') || '' : '',
                  hasSvg: Boolean(svg),
                  pathLen: d.length,
                };
              })()`,
            );
            return info.stage === 'qr-ready' && info.hasSvg && info.pathLen > 40;
          },
          6000,
          40,
        );
        const hybridGetZOrder = inspectTopPopoverZOrder();
        const hybridGetPromptSnap = (
          await evaluate<WorkspaceSnapshot>(webAuthnChromeWc, 'window.tilde.getState()')
        ).pendingWebAuthnHybridPrompt;
        const hybridGetSession = mockPhoneServer.getLatestSession();

        if (hybridGetQrMounted && hybridGetSession) {
          hybridGetSession.triggerBleAdvert();
        }

        const hybridGetSettled = await waitForAsync(
          async () => {
            const st = await evaluate<{ status: string }>(
              tiledPaneWc!,
              'window.__hybridGetState || { status: "missing" }',
            );
            return (
              st.status !== 'pending' &&
              !webAuthnWindow!.topPopoverOverlay.isMounted() &&
              (await evaluate<WorkspaceSnapshot>(webAuthnChromeWc, 'window.tilde.getState()'))
                .pendingWebAuthnHybridPrompt == null
            );
          },
          8000,
          40,
        );
        const hybridGetPageResult = await evaluate<Record<string, unknown>>(
          tiledPaneWc!,
          'window.__hybridGetState || null',
        );
        const expectedOrigin = `http://localhost:${startedLocalhost.port}`;
        webAuthnHybridGetE2eOk = Boolean(
          hybridGetQrMounted &&
            hybridGetZOrder.mounted &&
            hybridGetZOrder.strictlyAboveAllPanes &&
            hybridGetPromptSnap?.qrUri?.startsWith('FIDO:/') &&
            hybridGetSession &&
            hybridGetPromptSnap.qrUri === hybridGetSession.qrUri &&
            hybridGetSettled &&
            hybridGetSession.wsConnected &&
            hybridGetSession.receivedSubprotocol === 'fido.cable' &&
            hybridGetSession.noiseHandshakeCompleted &&
            hybridGetSession.receivedCtapCommands.includes(0x02) &&
            hybridGetSession.scanner.stopped &&
            hybridGetPageResult?.status === 'resolved' &&
            hybridGetPageResult?.isPublicKeyCredential === true &&
            hybridGetPageResult?.isAssertionResponse === true &&
            hybridGetPageResult?.type === 'public-key' &&
            hybridGetPageResult?.idIsBase64Url === true &&
            hybridGetPageResult?.rawIdIsArrayBuffer === true &&
            hybridGetPageResult?.rawIdLen === 32 &&
            hybridGetPageResult?.clientDataIsArrayBuffer === true &&
            hybridGetPageResult?.clientDataType === 'webauthn.get' &&
            hybridGetPageResult?.clientDataOrigin === expectedOrigin &&
            hybridGetPageResult?.authDataIsArrayBuffer === true &&
            Number(hybridGetPageResult?.authDataLen) >= 37 &&
            hybridGetPageResult?.sigIsArrayBuffer === true &&
            Number(hybridGetPageResult?.sigLen) > 0 &&
            hybridGetPageResult?.toJsonIsFn === true &&
            hybridGetPageResult?.toJsonOk === true &&
            hybridGetPageResult?.toJsonMatchesId === true &&
            hybridGetPageResult?.toJsonWritableStrict === true &&
            !hybridGetPageResult?.toJsonError &&
            !webAuthnWindow.topPopoverOverlay.isMounted(),
        );

        // 2g. E2E #2: Hybrid Passkey `navigator.credentials.create()` with `allowMethodChoice: true`
        //     method picker -> click `'hybrid-qr'` -> QR code -> real loopback WebSocket +
        //     Noise KNpsk0 + CTAP2 0x01 MakeCredential -> valid AuthenticatorAttestationResponse.
        webAuthnMgr.setCapabilityStatus({
          ...expectedStatus,
          touchIdConfigured: true,
          reason: 'configured',
          keychainAccessGroup: 'SMOKE.dev.tilde.browser.webauthn',
        });
        let hybridCreatePickerZOrder: ReturnType<typeof inspectTopPopoverZOrder> | null = null;
        let hybridCreateQrMounted = false;
        let hybridCreatePageResult: Record<string, unknown> | null = null;
        let hybridCreateSessionRef: ReturnType<LoopbackCablePhoneServer['getLatestSession']> = null;
        try {
          await evaluate<boolean>(
            tiledPaneWc!,
            `(() => {
              const challenge = new Uint8Array(32);
              for (let i = 0; i < challenge.length; i += 1) challenge[i] = (i * 11 + 5) & 0xff;
              const userId = new Uint8Array(16);
              for (let i = 0; i < userId.length; i += 1) userId[i] = i + 1;
              window.__hybridCreateState = { status: 'pending' };
              navigator.credentials
                .create({
                  publicKey: {
                    challenge,
                    rp: { name: 'Tilde Smoke', id: 'localhost' },
                    user: { id: userId, name: 'bob@tilde.dev', displayName: 'Bob' },
                    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                    authenticatorSelection: {
                      residentKey: 'preferred',
                      userVerification: 'preferred',
                    },
                  },
                })
                .then((cred) => {
                  let toJsonOk = false;
                  let toJsonId = null;
                  let toJsonError = null;
                  let toJsonWritableStrict = false;
                  try {
                    const j = cred.toJSON();
                    toJsonOk = Boolean(j && typeof j === 'object');
                    toJsonId = j && j.id ? String(j.id) : null;
                  } catch (e) {
                    toJsonError = String(e);
                  }
                  try {
                    toJsonWritableStrict = (function () {
                      'use strict';
                      const custom = () => ({ id: cred.id, overridden: true });
                      cred.toJSON = custom;
                      const overridden = cred.toJSON();
                      return Boolean(
                        cred.toJSON === custom && overridden && overridden.overridden === true,
                      );
                    })();
                  } catch (e) {
                    toJsonError = toJsonError || String(e);
                  }
                  const authData = cred.response.getAuthenticatorData();
                  const pubKey = cred.response.getPublicKey();
                  const pubKeyAlg = cred.response.getPublicKeyAlgorithm();
                  const transports = cred.response.getTransports();
                  let clientDataParsed = null;
                  try {
                    const text = new TextDecoder().decode(new Uint8Array(cred.response.clientDataJSON));
                    clientDataParsed = JSON.parse(text);
                  } catch {}
                  window.__hybridCreateState = {
                    status: 'resolved',
                    isPublicKeyCredential: cred instanceof PublicKeyCredential,
                    isAttestationResponse: cred.response instanceof AuthenticatorAttestationResponse,
                    type: cred.type,
                    id: cred.id,
                    idIsBase64Url: typeof cred.id === 'string' && /^[A-Za-z0-9_-]+$/.test(cred.id) && cred.id.length > 0,
                    rawIdIsArrayBuffer: cred.rawId instanceof ArrayBuffer,
                    clientDataIsArrayBuffer: cred.response.clientDataJSON instanceof ArrayBuffer,
                    clientDataType: clientDataParsed && clientDataParsed.type,
                    attestationIsArrayBuffer: cred.response.attestationObject instanceof ArrayBuffer,
                    attestationLen: cred.response.attestationObject instanceof ArrayBuffer ? cred.response.attestationObject.byteLength : -1,
                    authDataIsArrayBuffer: authData instanceof ArrayBuffer,
                    authDataLen: authData instanceof ArrayBuffer ? authData.byteLength : -1,
                    pubKeyIsArrayBuffer: pubKey instanceof ArrayBuffer,
                    pubKeyLen: pubKey instanceof ArrayBuffer ? pubKey.byteLength : -1,
                    pubKeyAlg,
                    transports,
                    hasHybridTransport: Array.isArray(transports) && transports.includes('hybrid'),
                    toJsonIsFn: typeof cred.toJSON === 'function',
                    toJsonOk,
                    toJsonMatchesId: toJsonId === cred.id,
                    toJsonWritableStrict,
                    toJsonError,
                  };
                })
                .catch((err) => {
                  window.__hybridCreateState = {
                    status: 'rejected',
                    name: err && err.name ? String(err.name) : String(err),
                    message: err && err.message ? String(err.message) : String(err),
                  };
                });
              return true;
            })()`,
          );

          const methodPickerReady = await waitForAsync(
            async () => {
              if (!webAuthnWindow?.topPopoverOverlay.isMounted() || !topPopoverWc) return false;
              const info = await evaluate<{ stage: string; methodCount: number }>(
                topPopoverWc,
                `(() => {
                  const sheet = document.querySelector('.tilde-webauthn-hybrid-sheet');
                  const methods = document.querySelectorAll('.tilde-webauthn-hybrid-sheet .tilde-webauthn-method');
                  return {
                    stage: sheet ? sheet.getAttribute('data-hybrid-stage') || '' : '',
                    methodCount: methods.length,
                  };
                })()`,
              );
              return info.stage === 'choose-method' && info.methodCount === 2;
            },
            6000,
            40,
          );
          hybridCreatePickerZOrder = inspectTopPopoverZOrder();

          if (methodPickerReady) {
            await delay(60);
            const phoneBtnCenter = await evaluate<{ x: number; y: number } | null>(
              topPopoverWc!,
              `(() => {
                const btns = Array.from(document.querySelectorAll('.tilde-webauthn-hybrid-sheet .tilde-webauthn-method'));
                const target = btns.find((b) => (b.textContent || '').includes('iPhone')) || btns[1];
                if (!target) return null;
                const r = target.getBoundingClientRect();
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              })()`,
            );
            if (phoneBtnCenter) {
              await clickTopPopoverCenter(phoneBtnCenter);
            }
          }

          hybridCreateQrMounted = await waitForAsync(
            async () => {
              if (!webAuthnWindow?.topPopoverOverlay.isMounted() || !topPopoverWc) return false;
              const info = await evaluate<{ stage: string; hasSvg: boolean; pathLen: number }>(
                topPopoverWc,
                `(() => {
                  const sheet = document.querySelector('.tilde-webauthn-hybrid-sheet');
                  const svg = document.querySelector('.tilde-webauthn-qr-svg');
                  const path = svg ? svg.querySelector('path') : null;
                  const d = path ? path.getAttribute('d') || '' : '';
                  return {
                    stage: sheet ? sheet.getAttribute('data-hybrid-stage') || '' : '',
                    hasSvg: Boolean(svg),
                    pathLen: d.length,
                  };
                })()`,
              );
              return info.stage === 'qr-ready' && info.hasSvg && info.pathLen > 40;
            },
            6000,
            40,
          );

          hybridCreateSessionRef = mockPhoneServer.getLatestSession();
          if (hybridCreateQrMounted && hybridCreateSessionRef) {
            hybridCreateSessionRef.triggerBleAdvert();
          }

          const hybridCreateSettled = await waitForAsync(
            async () => {
              const st = await evaluate<{ status: string }>(
                tiledPaneWc!,
                'window.__hybridCreateState || { status: "missing" }',
              );
              return st.status !== 'pending' && !webAuthnWindow!.topPopoverOverlay.isMounted();
            },
            8000,
            40,
          );
          hybridCreatePageResult = await evaluate<Record<string, unknown>>(
            tiledPaneWc!,
            'window.__hybridCreateState || null',
          );
          webAuthnHybridCreateChoiceE2eOk = Boolean(
            methodPickerReady &&
              hybridCreatePickerZOrder?.strictlyAboveAllPanes &&
              hybridCreateQrMounted &&
              hybridCreateSettled &&
              hybridCreateSessionRef &&
              hybridCreateSessionRef.wsConnected &&
              hybridCreateSessionRef.noiseHandshakeCompleted &&
              hybridCreateSessionRef.receivedCtapCommands.includes(0x01) &&
              hybridCreateSessionRef.scanner.stopped &&
              hybridCreatePageResult?.status === 'resolved' &&
              hybridCreatePageResult?.isPublicKeyCredential === true &&
              hybridCreatePageResult?.isAttestationResponse === true &&
              hybridCreatePageResult?.type === 'public-key' &&
              hybridCreatePageResult?.idIsBase64Url === true &&
              hybridCreatePageResult?.rawIdIsArrayBuffer === true &&
              hybridCreatePageResult?.clientDataIsArrayBuffer === true &&
              hybridCreatePageResult?.clientDataType === 'webauthn.create' &&
              hybridCreatePageResult?.attestationIsArrayBuffer === true &&
              Number(hybridCreatePageResult?.attestationLen) > 0 &&
              hybridCreatePageResult?.authDataIsArrayBuffer === true &&
              Number(hybridCreatePageResult?.authDataLen) > 37 &&
              hybridCreatePageResult?.pubKeyIsArrayBuffer === true &&
              Number(hybridCreatePageResult?.pubKeyLen) > 0 &&
              hybridCreatePageResult?.pubKeyAlg === -7 &&
              hybridCreatePageResult?.hasHybridTransport === true &&
              hybridCreatePageResult?.toJsonIsFn === true &&
              hybridCreatePageResult?.toJsonOk === true &&
              hybridCreatePageResult?.toJsonMatchesId === true &&
              hybridCreatePageResult?.toJsonWritableStrict === true &&
              !hybridCreatePageResult?.toJsonError &&
              !webAuthnWindow.topPopoverOverlay.isMounted(),
          );
        } finally {
          webAuthnMgr.setCapabilityStatus(expectedStatus);
        }

        // 2h. E2E #3: Cancel button click, Escape key, AbortController.abort(), and Pane Close
        //     must each tear down `#top-popover`, stop the active BLE scanner, and reject cleanly.
        const startPendingHybridGetOnPane = async (
          targetWc: WebContents,
          varName: string,
          withAbortController = false,
        ): Promise<boolean> => {
          await evaluate<boolean>(
            targetWc,
            `(() => {
              ${withAbortController ? `window.${varName}Abort = new AbortController();` : ''}
              window.${varName} = { status: 'pending' };
              navigator.credentials
                .get({
                  ${withAbortController ? `signal: window.${varName}Abort.signal,` : ''}
                  publicKey: { challenge: new Uint8Array(16), rpId: 'localhost' },
                })
                .then(() => {
                  window.${varName} = { status: 'resolved' };
                })
                .catch((err) => {
                  window.${varName} = {
                    status: 'rejected',
                    name: err && err.name ? String(err.name) : String(err),
                  };
                });
              return true;
            })()`,
          );
          return waitForAsync(
            async () => {
              if (!webAuthnWindow?.topPopoverOverlay.isMounted() || !topPopoverWc) return false;
              return evaluate<boolean>(
                topPopoverWc,
                "document.querySelector('.tilde-webauthn-hybrid-sheet')?.getAttribute('data-hybrid-stage') === 'qr-ready'",
              );
            },
            6000,
            40,
          );
        };

        // (a) Cancel button click
        const cancelBtnQrReady = await startPendingHybridGetOnPane(tiledPaneWc!, '__hybridCancelBtn');
        const cancelBtnSession = mockPhoneServer.getLatestSession();
        if (cancelBtnQrReady) {
          await delay(60);
          const hybridCancelCenter = await evaluate<{ x: number; y: number } | null>(
            topPopoverWc!,
            `(() => {
              const btns = Array.from(document.querySelectorAll('.tilde-webauthn-hybrid-sheet .tilde-webauthn-actions button'));
              const target = btns.find((b) => (b.textContent || '').trim() === 'Cancel') || btns[btns.length - 1];
              if (!target) return null;
              const r = target.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          if (hybridCancelCenter) {
            await clickTopPopoverCenter(hybridCancelCenter);
          }
        }
        const cancelBtnSettled = await waitForAsync(
          async () => {
            const st = await evaluate<{ status: string; name?: string }>(
              tiledPaneWc!,
              'window.__hybridCancelBtn || { status: "missing" }',
            );
            return st.status === 'rejected' && !webAuthnWindow!.topPopoverOverlay.isMounted();
          },
          5000,
          40,
        );
        const cancelBtnResult = await evaluate<{ status: string; name?: string }>(
          tiledPaneWc!,
          'window.__hybridCancelBtn || null',
        );

        // (b) Escape key
        const escapeQrReady = await startPendingHybridGetOnPane(tiledPaneWc!, '__hybridEsc');
        const escapeSession = mockPhoneServer.getLatestSession();
        if (escapeQrReady) {
          await delay(60);
          topPopoverWc!.focus();
          topPopoverWc!.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
          topPopoverWc!.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        }
        const escapeSettled = await waitForAsync(
          async () => {
            const st = await evaluate<{ status: string; name?: string }>(
              tiledPaneWc!,
              'window.__hybridEsc || { status: "missing" }',
            );
            return st.status === 'rejected' && !webAuthnWindow!.topPopoverOverlay.isMounted();
          },
          5000,
          40,
        );
        const escapeResult = await evaluate<{ status: string; name?: string }>(
          tiledPaneWc!,
          'window.__hybridEsc || null',
        );

        // (c) AbortController.abort()
        const abortQrReady = await startPendingHybridGetOnPane(tiledPaneWc!, '__hybridAbort', true);
        const abortSession = mockPhoneServer.getLatestSession();
        if (abortQrReady) {
          await delay(60);
          await evaluate<void>(tiledPaneWc!, 'window.__hybridAbortAbort.abort()');
        }
        const abortSettled = await waitForAsync(
          async () => {
            const st = await evaluate<{ status: string; name?: string }>(
              tiledPaneWc!,
              'window.__hybridAbort || { status: "missing" }',
            );
            return st.status === 'rejected' && !webAuthnWindow!.topPopoverOverlay.isMounted();
          },
          5000,
          40,
        );
        const abortResult = await evaluate<{ status: string; name?: string }>(
          tiledPaneWc!,
          'window.__hybridAbort || null',
        );

        // (d) Pane close cancels active hybrid ceremony and stops BLE scanner
        const hybridClosePaneId = webAuthnController.splitPane(
          tiledPaneId,
          'bottom',
          webAuthnClosePaneUrl,
        );
        const hybridCloseWc = hybridClosePaneId
          ? await waitForPaneWebContents(webAuthnWindow, hybridClosePaneId, 6000)
          : null;
        const hybridClosePaneLoaded = await waitForAsync(
          async () =>
            Boolean(
              hybridCloseWc &&
                !hybridCloseWc.isDestroyed() &&
                hybridCloseWc.getURL().startsWith(webAuthnClosePaneUrl) &&
                (await evaluate<boolean>(hybridCloseWc, "document.readyState === 'complete'")),
            ),
          6000,
          40,
        );
        await delay(100);
        const paneCloseQrReady = hybridClosePaneLoaded
          ? await startPendingHybridGetOnPane(hybridCloseWc!, '__hybridPaneClose')
          : false;
        const paneCloseSession = mockPhoneServer.getLatestSession();
        if (paneCloseQrReady && hybridClosePaneId) {
          webAuthnController.closePane(hybridClosePaneId);
        }
        const paneCloseSettled = await waitFor(
          () =>
            !webAuthnWindow!.topPopoverOverlay.isMounted() &&
            webAuthnMgr!.getPendingHybridPrompts().length === 0 &&
            Boolean(paneCloseSession?.scanner.stopped),
          5000,
          40,
        );

        webAuthnHybridCancelAbortCloseE2eOk = Boolean(
          cancelBtnQrReady &&
            cancelBtnSettled &&
            cancelBtnResult?.name === 'NotAllowedError' &&
            cancelBtnSession?.scanner.stopped === true &&
            escapeQrReady &&
            escapeSettled &&
            escapeResult?.name === 'NotAllowedError' &&
            escapeSession?.scanner.stopped === true &&
            abortQrReady &&
            abortSettled &&
            abortResult?.name === 'AbortError' &&
            abortSession?.scanner.stopped === true &&
            paneCloseQrReady &&
            paneCloseSettled &&
            paneCloseSession?.scanner.stopped === true &&
            webAuthnMgr.getPendingHybridPrompts().length === 0,
        );

        // Helper to emit Electron's `select-webauthn-account` session event.
        const emitSelectWebAuthnAccount = (
          frame: unknown,
          relyingPartyId: string,
          accounts: Array<{ credentialId: string; name: string; displayName?: string }>,
        ): { calls: Array<string | null | undefined> } => {
          const calls: Array<string | null | undefined> = [];
          (webAuthnSession as unknown as NodeJS.EventEmitter).emit(
            'select-webauthn-account',
            {},
            { relyingPartyId, frame, accounts },
            (credentialId?: string | null) => {
              calls.push(credentialId);
            },
          );
          return { calls };
        };

        const waitForPickerReady = async (): Promise<{
          mounted: boolean;
          strictlyAboveAllPanes: boolean;
          titleText: string;
          rpText: string;
          optionTexts: string[];
        }> => {
          await waitForAsync(
            async () => {
              if (!webAuthnWindow?.topPopoverOverlay.isMounted() || !topPopoverWc) return false;
              const count = await evaluate<number>(
                topPopoverWc,
                "document.querySelectorAll('.tilde-webauthn-option').length",
              );
              return count > 0;
            },
            6000,
            40,
          );
          const children = webAuthnWindow!.window.contentView.children;
          const popoverView = webAuthnWindow!.topPopoverOverlay.getView();
          const popoverIdx = popoverView ? children.indexOf(popoverView) : -1;
          const snap = webAuthnWindow!.controller.getSnapshot();
          const paneIndices: number[] = [];
          for (const p of snap.panes) {
            const v = webAuthnWindow!.paneViews.getHostView(p.id);
            if (v) paneIndices.push(children.indexOf(v));
          }
          for (const fp of snap.floatingPanes ?? []) {
            const chromeV = webAuthnWindow!.floatingChrome.getView(fp.id);
            if (chromeV) paneIndices.push(children.indexOf(chromeV));
            const webV = webAuthnWindow!.paneViews.getHostView(fp.id);
            if (webV) paneIndices.push(children.indexOf(webV));
          }
          const maxPaneIdx = paneIndices.length > 0 ? Math.max(...paneIndices) : -1;
          const domInfo = await evaluate<{
            titleText: string;
            rpText: string;
            optionTexts: string[];
          }>(
            topPopoverWc!,
            `({
              titleText: (document.querySelector('.tilde-webauthn-title')?.textContent || '').trim(),
              rpText: (document.querySelector('.tilde-webauthn-rp')?.textContent || '').trim(),
              optionTexts: Array.from(document.querySelectorAll('.tilde-webauthn-option')).map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim()),
            })`,
          );
          return {
            mounted: webAuthnWindow!.topPopoverOverlay.isMounted(),
            strictlyAboveAllPanes:
              popoverIdx >= 0 && maxPaneIdx >= 0 && popoverIdx > maxPaneIdx,
            ...domInfo,
          };
        };

        // 3. Prompt #1: Verify z-order above tiled & floating panes, DOM rendering,
        //    keyboard `ArrowDown` + `Enter` selection via real `sendInputEvent`, and clean detach.
        const prompt1 = emitSelectWebAuthnAccount(tiledPaneWc!.mainFrame, 'localhost', [
          { credentialId: 'cred-alice-1', name: 'alice@tilde.dev', displayName: 'Alice' },
          { credentialId: 'cred-bob-2', name: 'bob@tilde.dev', displayName: 'Bob' },
        ]);
        const picker1 = await waitForPickerReady();
        await delay(80);
        topPopoverWc!.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
        topPopoverWc!.sendInputEvent({ type: 'keyUp', keyCode: 'Down' });
        await delay(60);
        topPopoverWc!.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        topPopoverWc!.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });

        const prompt1Settled = await waitForAsync(
          async () =>
            prompt1.calls.length === 1 &&
            !webAuthnWindow!.topPopoverOverlay.isMounted() &&
            (await evaluate<WorkspaceSnapshot>(webAuthnChromeWc, 'window.tilde.getState()'))
              .pendingWebAuthnAccountPrompt == null,
          4000,
          30,
        );
        webAuthnPickerZOrderAndSelectOk = Boolean(
          picker1.mounted &&
            picker1.strictlyAboveAllPanes &&
            picker1.titleText === 'Choose a Passkey' &&
            picker1.rpText === 'localhost' &&
            picker1.optionTexts.length === 2 &&
            picker1.optionTexts.some((t) => t.includes('alice@tilde.dev')) &&
            picker1.optionTexts.some((t) => t.includes('bob@tilde.dev')) &&
            prompt1Settled &&
            prompt1.calls.length === 1 &&
            prompt1.calls[0] === 'cred-bob-2' &&
            !webAuthnWindow.topPopoverOverlay.isMounted(),
        );

        // 4a. Prompt #2: Cancel button real `sendInputEvent` click -> settles with `null` & detaches.
        const prompt2 = emitSelectWebAuthnAccount(tiledPaneWc!.mainFrame, 'localhost', [
          { credentialId: 'cred-alice-1', name: 'alice@tilde.dev', displayName: 'Alice' },
        ]);
        await waitForPickerReady();
        await delay(80);
        const cancelCenter = await evaluate<{ x: number; y: number } | null>(
          topPopoverWc!,
          `(() => {
            const btn = document.querySelector('.tilde-webauthn-actions [data-webauthn-cancel="true"]');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
        );
        if (cancelCenter) {
          topPopoverWc!.focus();
          topPopoverWc!.sendInputEvent({
            type: 'mouseMove',
            x: cancelCenter.x,
            y: cancelCenter.y,
          });
          await delay(16);
          topPopoverWc!.sendInputEvent({
            type: 'mouseDown',
            x: cancelCenter.x,
            y: cancelCenter.y,
            button: 'left',
            clickCount: 1,
          });
          await delay(16);
          topPopoverWc!.sendInputEvent({
            type: 'mouseUp',
            x: cancelCenter.x,
            y: cancelCenter.y,
            button: 'left',
            clickCount: 1,
          });
        }
        const prompt2Cancelled = await waitFor(
          () => prompt2.calls.length === 1 && !webAuthnWindow!.topPopoverOverlay.isMounted(),
          4000,
          30,
        );

        // 4b. Prompt #3: Real `Escape` key -> settles with `null` & detaches.
        const prompt3 = emitSelectWebAuthnAccount(tiledPaneWc!.mainFrame, 'localhost', [
          { credentialId: 'cred-alice-1', name: 'alice@tilde.dev', displayName: 'Alice' },
        ]);
        await waitForPickerReady();
        await delay(80);
        topPopoverWc!.focus();
        topPopoverWc!.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        topPopoverWc!.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        const prompt3Escaped = await waitFor(
          () => prompt3.calls.length === 1 && !webAuthnWindow!.topPopoverOverlay.isMounted(),
          4000,
          30,
        );

        // 4c. Prompt #4: Pane close cancels pending WebAuthn account prompt -> settles with `null` & detaches.
        const prompt4 = emitSelectWebAuthnAccount(closeTargetWc!.mainFrame, 'localhost', [
          { credentialId: 'cred-close-1', name: 'close@tilde.dev' },
        ]);
        await waitForPickerReady();
        await delay(50);
        webAuthnController.closePane(closeTargetPaneId!);
        const prompt4PaneClosed = await waitFor(
          () => prompt4.calls.length === 1 && !webAuthnWindow!.topPopoverOverlay.isMounted(),
          4000,
          30,
        );

        webAuthnPickerCancelAndCloseOk = Boolean(
          prompt2Cancelled &&
            prompt2.calls[0] === null &&
            prompt3Escaped &&
            prompt3.calls[0] === null &&
            prompt4PaneClosed &&
            prompt4.calls[0] === null &&
            !webAuthnWindow.topPopoverOverlay.isMounted(),
        );

        // 5. Mock Entitled Native macOS Passkey (`MacOsPasskeyNativeAdapter`) Live E2E:
        //    Injects an entitled mock adapter into a live hidden MainWindow (with tiled +
        //    floating panes) and verifies:
        //      (a) navigator.credentials.get() -> PublicKeyCredential instanceof & writable strict toJSON
        //      (b) navigator.credentials.create() -> PublicKeyCredential instanceof & writable strict toJSON
        //      (c) no-credentials -> clean fallback to Hybrid QR sheet above tiled+floating panes
        //      (d) explicit user cancel -> rejects with NotAllowedError WITHOUT opening a second sheet
        let entitledMockDetails: Record<string, unknown> = {};
        {
          let entitledWin: MainWindow | null = null;
          let entitledMgr: WebAuthnManager | null = null;
          let detachEntitledSession: (() => void) | null = null;
          let entitledSession: ElectronSession | null = null;
          const prevWinBeforeEntitled = webAuthnWindow;
          try {
            let mockAssertionMode: 'success' | 'no-credentials' | 'cancelled' = 'success';
            let mockAssertionCalls = 0;
            let mockRegistrationCalls = 0;
            let lastAssertionWindowHandleLen = 0;
            let lastAssertionRpId = '';
            let lastRegistrationWindowHandleLen = 0;

            const buildMockNativeAttestationObject = (
              rpId: string,
              credentialId: Buffer,
            ): Buffer => {
              const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
              const jwk = publicKey.export({ format: 'jwk' });
              const x = Buffer.from(jwk.x!, 'base64url');
              const y = Buffer.from(jwk.y!, 'base64url');
              const coseKey = cborEncode(
                new Map<number, CborValue>([
                  [1, 2],
                  [3, -7],
                  [-1, 1],
                  [-2, x],
                  [-3, y],
                ]) as unknown as CborValue,
              );
              const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
              const flags = 0x01 | 0x04 | 0x08 | 0x10 | 0x40; // UP|UV|BE|BS|AT
              const signCount = Buffer.alloc(4);
              signCount.writeUInt32BE(1, 0);
              const aaguid = Buffer.alloc(16, 0xcd);
              const credIdLen = Buffer.alloc(2);
              credIdLen.writeUInt16BE(credentialId.length, 0);
              const authData = Buffer.concat([
                rpIdHash,
                Buffer.from([flags]),
                signCount,
                aaguid,
                credIdLen,
                credentialId,
                coseKey,
              ]);
              return cborEncode(
                new Map<string, CborValue>([
                  ['fmt', 'none'],
                  ['authData', authData],
                  ['attStmt', new Map()],
                ]),
              );
            };

            const mockRawAddon: RawMacOsPasskeyAddon = {
              getCapability: () => ({
                loaded: true,
                macosSupported: true,
                entitled: true,
                authorizationState: 'authorized',
              }),
              requestAuthorization: async () => 'authorized',
              listPlatformCredentials: async () => [],
              performAssertion: async (opts) => {
                mockAssertionCalls += 1;
                lastAssertionWindowHandleLen = opts.nativeWindowHandle.length;
                lastAssertionRpId = opts.rpId;
                if (mockAssertionMode === 'no-credentials') {
                  throw new MacOsPasskeyNativeError('No matching passkeys in iCloud Keychain.', {
                    code: 'no-credentials',
                    domExceptionName: 'NotAllowedError',
                  });
                }
                if (mockAssertionMode === 'cancelled') {
                  throw new MacOsPasskeyNativeError('The user cancelled Touch ID.', {
                    code: 'cancelled',
                    domExceptionName: 'NotAllowedError',
                  });
                }
                const credId = Buffer.from('native-macos-passkey-cred-id-01');
                const clientDataJSON = Buffer.from(
                  JSON.stringify({
                    type: 'webauthn.get',
                    challenge: opts.challenge.toString('base64url'),
                    origin: opts.origin,
                    crossOrigin: Boolean(opts.crossOrigin),
                  }),
                  'utf8',
                );
                const rpIdHash = crypto.createHash('sha256').update(opts.rpId, 'utf8').digest();
                const authData = Buffer.concat([
                  rpIdHash,
                  Buffer.from([0x05]), // UP|UV
                  Buffer.from([0, 0, 0, 2]),
                ]);
                return {
                  credentialId: credId,
                  rawClientDataJSON: clientDataJSON,
                  rawAuthenticatorData: authData,
                  signature: Buffer.from('mock-native-der-signature-bytes'),
                  userID: Buffer.from('mac-user-handle-1'),
                  attachment: 'platform',
                };
              },
              performRegistration: async (opts) => {
                mockRegistrationCalls += 1;
                lastRegistrationWindowHandleLen = opts.nativeWindowHandle.length;
                const credId = Buffer.from('native-macos-created-cred-id-02');
                const clientDataJSON = Buffer.from(
                  JSON.stringify({
                    type: 'webauthn.create',
                    challenge: opts.challenge.toString('base64url'),
                    origin: opts.origin,
                    crossOrigin: Boolean(opts.crossOrigin),
                  }),
                  'utf8',
                );
                const rawAttestationObject = buildMockNativeAttestationObject(opts.rpId, credId);
                return {
                  credentialId: credId,
                  rawClientDataJSON: clientDataJSON,
                  rawAttestationObject,
                  attachment: 'platform',
                };
              },
              cancel: () => true,
            };

            const mockEntitledAdapter = createMacOsPasskeyNativeAdapter({
              platform: 'darwin',
              addonPath: '/mock/tilde-passkey-macos.node',
              fileExists: () => true,
              loadAddon: () => mockRawAddon,
            });

            entitledMgr = createWebAuthnManager({
              capabilityStatus,
              nativePasskeyAdapter: mockEntitledAdapter,
              detectRoamingSecurityKey: () => false,
              shouldSkipGuardUrl: isWebAuthnMockGoogleAuthUrl,
              log,
            });
            entitledMgr.setHybridSessionFactory(mockPhoneServer.sessionFactory);

            const entitledPartition = `persist:smoke-webauthn-entitled-${process.pid}-${Date.now()}`;
            entitledSession = session.fromPartition(entitledPartition);
            const entitledCtrl = createTilingCoreWorkspaceController({
              initialUrl: webAuthnLabUrl,
            });
            entitledWin = new MainWindow({
              controller: entitledCtrl,
              preloadPath: options.preloadPath,
              overlayPreloadPath: options.overlayPreloadPath,
              commandPreloadPath: options.commandPreloadPath,
              panePreloadPath: options.panePreloadPath,
              userAgent: drm.userAgent,
              browsingSession: entitledSession,
              webAuthnManager: entitledMgr,
              show: false,
              animateLayout: false,
              log,
            });
            setActiveMainWindow(entitledWin);
            detachEntitledSession = entitledMgr.attachToSession(entitledSession, {
              partition: entitledPartition,
              resolveTarget: (frame) => {
                if (!entitledWin || entitledWin.isDestroyed()) {
                  return { windowId: null, paneId: null, reject: true };
                }
                if (frame && entitledWin.isShellFrame(frame)) {
                  return { windowId: null, paneId: null, reject: true };
                }
                const paneId = entitledWin.getPaneIdForFrame(frame);
                return {
                  windowId: entitledWin.windowId,
                  paneId: paneId ?? entitledWin.controller.getSnapshot().activePaneId ?? null,
                };
              },
            });

            await withTimeout(entitledWin.chromeReady, 8000, undefined);
            const entitledChromeWc = entitledWin.chromeView.webContents;
            await waitForAsync(
              async () => (await evaluate<string>(entitledChromeWc, 'typeof window.tilde')) === 'object',
              6000,
              40,
            );
            const entitledInitSnap = await evaluate<WorkspaceSnapshot>(
              entitledChromeWc,
              'window.tilde.getState()',
            );
            const entitledTiledId = entitledInitSnap.activePaneId;
            // Also float a second pane so we prove no-credentials Hybrid QR mounts above tiled + floating panes
            const entitledFloatId = entitledCtrl.splitPane(entitledTiledId, 'right', webAuthnLabUrl);
            if (entitledFloatId) {
              entitledCtrl.floatPane(entitledFloatId);
            }
            const entitledPaneWc = await waitForPaneWebContents(entitledWin, entitledTiledId, 6000);
            await waitForAsync(
              async () =>
                Boolean(
                  entitledPaneWc &&
                    !entitledPaneWc.isDestroyed() &&
                    entitledPaneWc.getURL().startsWith(webAuthnLabUrl) &&
                    (await evaluate<boolean>(entitledPaneWc, "document.readyState === 'complete'")),
                ),
              6000,
              40,
            );
            await delay(120);

            const entitledBridgeStatus = await evaluate<WebAuthnCapabilityStatus>(
              entitledChromeWc,
              'window.tilde.getWebAuthnStatus()',
            );

            // (a) Native macOS credentials.get() success
            mockAssertionMode = 'success';
            const nativeGetRes = await evaluate<{
              ok: boolean;
              isPublicKeyCredential?: boolean;
              isAssertionResponse?: boolean;
              attachment?: string | null;
              toJsonOk?: boolean;
              toJsonMatchesId?: boolean;
              toJsonWritableStrict?: boolean;
              error?: string;
            }>(
              entitledPaneWc!,
              `(async () => {
                try {
                  const challenge = new Uint8Array(16);
                  for (let i = 0; i < challenge.length; i += 1) challenge[i] = i + 1;
                  const cred = await navigator.credentials.get({
                    publicKey: { challenge, rpId: 'localhost', userVerification: 'preferred' },
                  });
                  const json = cred.toJSON();
                  let toJsonWritableStrict = false;
                  (function () {
                    'use strict';
                    cred.toJSON = function () { return { strictPatched: true }; };
                    toJsonWritableStrict = Boolean(cred.toJSON().strictPatched === true);
                  })();
                  return {
                    ok: true,
                    isPublicKeyCredential: cred instanceof PublicKeyCredential,
                    isAssertionResponse: cred.response instanceof AuthenticatorAssertionResponse,
                    attachment: cred.authenticatorAttachment ?? null,
                    toJsonOk: Boolean(json && typeof json === 'object'),
                    toJsonMatchesId: Boolean(json && json.id === cred.id),
                    toJsonWritableStrict,
                  };
                } catch (e) {
                  return { ok: false, error: String(e && e.name ? e.name + ': ' + e.message : e) };
                }
              })()`,
            );
            const nativeGetNoPopover = !entitledWin.topPopoverOverlay.isMounted();

            // (b) Native macOS credentials.create() success
            const nativeCreateRes = await evaluate<{
              ok: boolean;
              isPublicKeyCredential?: boolean;
              isAttestationResponse?: boolean;
              attachment?: string | null;
              authDataLen?: number;
              pubKeyLen?: number;
              pubKeyAlg?: number;
              hasInternalTransport?: boolean;
              toJsonOk?: boolean;
              toJsonMatchesId?: boolean;
              toJsonWritableStrict?: boolean;
              error?: string;
            }>(
              entitledPaneWc!,
              `(async () => {
                try {
                  const challenge = new Uint8Array(16);
                  for (let i = 0; i < challenge.length; i += 1) challenge[i] = (i + 9) & 0xff;
                  const cred = await navigator.credentials.create({
                    publicKey: {
                      challenge,
                      rp: { name: 'Tilde Native Smoke', id: 'localhost' },
                      user: { id: new Uint8Array([1, 2, 3, 4]), name: 'mac@tilde.dev', displayName: 'Mac User' },
                      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                    },
                  });
                  const json = cred.toJSON();
                  let toJsonWritableStrict = false;
                  (function () {
                    'use strict';
                    cred.toJSON = function () { return { strictPatched: true }; };
                    toJsonWritableStrict = Boolean(cred.toJSON().strictPatched === true);
                  })();
                  const authData = cred.response.getAuthenticatorData();
                  const pubKey = cred.response.getPublicKey();
                  const transports = cred.response.getTransports();
                  return {
                    ok: true,
                    isPublicKeyCredential: cred instanceof PublicKeyCredential,
                    isAttestationResponse: cred.response instanceof AuthenticatorAttestationResponse,
                    attachment: cred.authenticatorAttachment ?? null,
                    authDataLen: authData instanceof ArrayBuffer ? authData.byteLength : 0,
                    pubKeyLen: pubKey instanceof ArrayBuffer ? pubKey.byteLength : 0,
                    pubKeyAlg: cred.response.getPublicKeyAlgorithm(),
                    hasInternalTransport: Array.isArray(transports) && transports.includes('internal'),
                    toJsonOk: Boolean(json && typeof json === 'object'),
                    toJsonMatchesId: Boolean(json && json.id === cred.id),
                    toJsonWritableStrict,
                  };
                } catch (e) {
                  return { ok: false, error: String(e && e.name ? e.name + ': ' + e.message : e) };
                }
              })()`,
            );

            // (c) `no-credentials` falls back cleanly to Hybrid QR sheet strictly above tiled + floating panes
            mockAssertionMode = 'no-credentials';
            const entitledTopPopoverWc = entitledWin.topPopoverOverlay.getWebContents();
            await evaluate<boolean>(
              entitledPaneWc!,
              `(() => {
                const challenge = new Uint8Array(16);
                window.__nativeNoCredsState = { status: 'pending' };
                navigator.credentials
                  .get({ publicKey: { challenge, rpId: 'localhost' } })
                  .then((cred) => {
                    window.__nativeNoCredsState = {
                      status: 'resolved',
                      isPublicKeyCredential: cred instanceof PublicKeyCredential,
                    };
                  })
                  .catch((err) => {
                    window.__nativeNoCredsState = {
                      status: 'rejected',
                      name: err && err.name ? String(err.name) : String(err),
                    };
                  });
                return true;
              })()`,
            );
            const noCredsFallbackQrMounted = await waitForAsync(async () => {
              if (!entitledWin?.topPopoverOverlay.isMounted() || !entitledTopPopoverWc) return false;
              return evaluate<boolean>(
                entitledTopPopoverWc,
                "document.querySelector('.tilde-webauthn-hybrid-sheet')?.getAttribute('data-hybrid-stage') === 'qr-ready'",
              );
            }, 6000, 40);

            // Check z-order of Hybrid QR sheet above BOTH tiled and floating panes
            const entitledChildren = entitledWin.window.contentView.children;
            const entitledPopoverView = entitledWin.topPopoverOverlay.getView();
            const entitledPopoverIdx = entitledPopoverView
              ? entitledChildren.indexOf(entitledPopoverView)
              : -1;
            const entitledSnapNow = entitledWin.controller.getSnapshot();
            const entitledPaneIndices: number[] = [];
            for (const p of entitledSnapNow.panes) {
              const v = entitledWin.paneViews.getHostView(p.id);
              if (v) entitledPaneIndices.push(entitledChildren.indexOf(v));
            }
            for (const fp of entitledSnapNow.floatingPanes ?? []) {
              const cv = entitledWin.floatingChrome.getView(fp.id);
              if (cv) entitledPaneIndices.push(entitledChildren.indexOf(cv));
              const wv = entitledWin.paneViews.getHostView(fp.id);
              if (wv) entitledPaneIndices.push(entitledChildren.indexOf(wv));
            }
            const entitledMaxPaneIdx =
              entitledPaneIndices.length > 0 ? Math.max(...entitledPaneIndices) : -1;
            const noCredsQrAboveAllPanes =
              (entitledSnapNow.floatingPanes ?? []).length >= 1 &&
              entitledPopoverIdx >= 0 &&
              entitledMaxPaneIdx >= 0 &&
              entitledPopoverIdx > entitledMaxPaneIdx;

            // Complete the fallback Hybrid QR ceremony via mock loopback phone so it settles cleanly
            const noCredsHybridSession = mockPhoneServer.getLatestSession();
            if (noCredsFallbackQrMounted && noCredsHybridSession) {
              noCredsHybridSession.triggerBleAdvert();
            }
            const noCredsSettled = await waitForAsync(async () => {
              const st = await evaluate<{ status: string }>(
                entitledPaneWc!,
                'window.__nativeNoCredsState || { status: "missing" }',
              );
              return st.status === 'resolved' && !entitledWin!.topPopoverOverlay.isMounted();
            }, 8000, 50);

            // (d) Explicit user cancel (`cancelled`) rejects with NotAllowedError WITHOUT opening a second sheet
            mockAssertionMode = 'cancelled';
            const sessionBeforeCancel = mockPhoneServer.getLatestSession();
            let sheetMountedDuringCancel = false;
            const cancelCheckRes = await evaluate<{
              status: string;
              name?: string;
              message?: string;
            }>(
              entitledPaneWc!,
              `(async () => {
                try {
                  await navigator.credentials.get({
                    publicKey: { challenge: new Uint8Array(16), rpId: 'localhost' },
                  });
                  return { status: 'resolved' };
                } catch (err) {
                  return {
                    status: 'rejected',
                    name: err && err.name ? String(err.name) : String(err),
                    message: err && err.message ? String(err.message) : '',
                  };
                }
              })()`,
            );
            await delay(100);
            sheetMountedDuringCancel = entitledWin.topPopoverOverlay.isMounted();
            const noNewHybridSessionOnCancel =
              mockPhoneServer.getLatestSession() === sessionBeforeCancel &&
              entitledMgr.getPendingHybridPrompts().length === 0;

            macOsPasskeyEntitledMockE2eOk = Boolean(
              entitledBridgeStatus?.icloudKeychainEntitled === true &&
                entitledBridgeStatus?.icloudKeychainAuthorizationState === 'authorized' &&
                mockAssertionCalls >= 3 &&
                mockRegistrationCalls === 1 &&
                lastAssertionWindowHandleLen > 0 &&
                lastAssertionRpId === 'localhost' &&
                lastRegistrationWindowHandleLen > 0 &&
                nativeGetRes.ok === true &&
                nativeGetRes.isPublicKeyCredential === true &&
                nativeGetRes.isAssertionResponse === true &&
                nativeGetRes.attachment === 'platform' &&
                nativeGetRes.toJsonOk === true &&
                nativeGetRes.toJsonMatchesId === true &&
                nativeGetRes.toJsonWritableStrict === true &&
                nativeGetNoPopover &&
                nativeCreateRes.ok === true &&
                nativeCreateRes.isPublicKeyCredential === true &&
                nativeCreateRes.isAttestationResponse === true &&
                nativeCreateRes.attachment === 'platform' &&
                Number(nativeCreateRes.authDataLen) > 37 &&
                Number(nativeCreateRes.pubKeyLen) > 0 &&
                nativeCreateRes.pubKeyAlg === -7 &&
                nativeCreateRes.hasInternalTransport === true &&
                nativeCreateRes.toJsonOk === true &&
                nativeCreateRes.toJsonMatchesId === true &&
                nativeCreateRes.toJsonWritableStrict === true &&
                noCredsFallbackQrMounted &&
                noCredsQrAboveAllPanes &&
                noCredsSettled &&
                cancelCheckRes.status === 'rejected' &&
                cancelCheckRes.name === 'NotAllowedError' &&
                !sheetMountedDuringCancel &&
                noNewHybridSessionOnCancel,
            );
            entitledMockDetails = {
              entitledBridgeStatus,
              mockAssertionCalls,
              mockRegistrationCalls,
              lastAssertionWindowHandleLen,
              lastRegistrationWindowHandleLen,
              nativeGetRes,
              nativeGetNoPopover,
              nativeCreateRes,
              noCredsFallbackQrMounted,
              noCredsQrAboveAllPanes,
              entitledPopoverIdx,
              entitledMaxPaneIdx,
              noCredsSettled,
              cancelCheckRes,
              sheetMountedDuringCancel,
              noNewHybridSessionOnCancel,
            };
          } catch (err) {
            notes.push(`macOS entitled passkey mock E2E failed: ${String(err)}`);
            entitledMockDetails.error = String(err);
          } finally {
            if (entitledWin) {
              webAuthnE2eDiagnostics.consoleErrors.push(
                ...entitledWin.diagnostics.consoleErrors,
                ...entitledWin.topPopoverOverlay.diagnostics.consoleErrors,
              );
              webAuthnE2eDiagnostics.pageCrashes.push(
                ...entitledWin.diagnostics.pageCrashes,
                ...entitledWin.topPopoverOverlay.diagnostics.pageCrashes,
              );
              webAuthnE2eDiagnostics.loadFailures.push(
                ...entitledWin.diagnostics.loadFailures,
                ...entitledWin.topPopoverOverlay.diagnostics.loadFailures,
              );
            }
            try {
              detachEntitledSession?.();
            } catch {
              // ignore
            }
            try {
              if (entitledWin && !entitledWin.window.isDestroyed()) {
                entitledWin.window.destroy();
              }
            } catch {
              // ignore
            }
            setActiveMainWindow(prevWinBeforeEntitled);
            try {
              entitledMgr?.dispose();
            } catch {
              // ignore
            }
            try {
              await entitledSession?.clearStorageData();
            } catch {
              // ignore
            }
          }
        }

        webAuthnReport = {
          bridgeStatus,
          shellAttachRejected,
          waShellRejectedChannels,
          waTopPopoverRejectedChannels,
          bleSelfTestResult,
          nativeAddonProbe,
          entitledMock: {
            ok: macOsPasskeyEntitledMockE2eOk,
            ...entitledMockDetails,
          },
          capabilityProbe,
          googleAuthCoexistence: {
            ok: webAuthnGoogleAuthCoexistenceOk,
            googleAuthEnv,
            returnedLabEnv,
            lastGoogleAuthReq,
            lastReturnedLabReq,
          },
          hybridGet: {
            ok: webAuthnHybridGetE2eOk,
            qrMounted: hybridGetQrMounted,
            zOrder: hybridGetZOrder,
            promptQrUriPrefix: hybridGetPromptSnap?.qrUri?.slice(0, 16) ?? null,
            wsConnected: hybridGetSession?.wsConnected ?? false,
            subprotocol: hybridGetSession?.receivedSubprotocol ?? null,
            noiseHandshakeCompleted: hybridGetSession?.noiseHandshakeCompleted ?? false,
            ctapCommands: hybridGetSession?.receivedCtapCommands ?? [],
            scannerStopped: hybridGetSession?.scanner.stopped ?? false,
            pageResult: hybridGetPageResult,
          },
          hybridCreateChoice: {
            ok: webAuthnHybridCreateChoiceE2eOk,
            pickerZOrder: hybridCreatePickerZOrder,
            qrMounted: hybridCreateQrMounted,
            wsConnected: hybridCreateSessionRef?.wsConnected ?? false,
            noiseHandshakeCompleted: hybridCreateSessionRef?.noiseHandshakeCompleted ?? false,
            ctapCommands: hybridCreateSessionRef?.receivedCtapCommands ?? [],
            scannerStopped: hybridCreateSessionRef?.scanner.stopped ?? false,
            pageResult: hybridCreatePageResult,
          },
          hybridCancelAbortClose: {
            ok: webAuthnHybridCancelAbortCloseE2eOk,
            cancelBtn: {
              qrReady: cancelBtnQrReady,
              settled: cancelBtnSettled,
              result: cancelBtnResult,
              scannerStopped: cancelBtnSession?.scanner.stopped ?? false,
            },
            escape: {
              qrReady: escapeQrReady,
              settled: escapeSettled,
              result: escapeResult,
              scannerStopped: escapeSession?.scanner.stopped ?? false,
            },
            abort: {
              qrReady: abortQrReady,
              settled: abortSettled,
              result: abortResult,
              scannerStopped: abortSession?.scanner.stopped ?? false,
            },
            paneClose: {
              qrReady: paneCloseQrReady,
              settled: paneCloseSettled,
              scannerStopped: paneCloseSession?.scanner.stopped ?? false,
            },
          },
          picker1,
          prompt1Calls: prompt1.calls,
          cancelCenter,
          prompt2Cancelled,
          prompt2Calls: prompt2.calls,
          prompt3Escaped,
          prompt3Calls: prompt3.calls,
          prompt4PaneClosed,
          prompt4Calls: prompt4.calls,
        };
      } catch (error) {
        notes.push(`webauthn E2E failed: ${String(error)}`);
      } finally {
        if (webAuthnWindow) {
          webAuthnE2eDiagnostics.consoleErrors.push(
            ...webAuthnWindow.diagnostics.consoleErrors,
            ...webAuthnWindow.topPopoverOverlay.diagnostics.consoleErrors,
          );
          webAuthnE2eDiagnostics.pageCrashes.push(
            ...webAuthnWindow.diagnostics.pageCrashes,
            ...webAuthnWindow.topPopoverOverlay.diagnostics.pageCrashes,
          );
          webAuthnE2eDiagnostics.loadFailures.push(
            ...webAuthnWindow.diagnostics.loadFailures,
            ...webAuthnWindow.topPopoverOverlay.diagnostics.loadFailures,
          );
        }
        try {
          detachWebAuthnSession?.();
        } catch {
          // ignore
        }
        try {
          detachBrowserIdentitySession(webAuthnSession);
        } catch {
          // ignore
        }
        try {
          if (webAuthnWindow && !webAuthnWindow.window.isDestroyed()) {
            webAuthnWindow.window.destroy();
          }
        } catch {
          // ignore
        }
        try {
          webAuthnMgr?.dispose();
        } catch {
          // ignore
        }
        try {
          await mockPhoneServer?.close();
        } catch {
          // ignore
        }
        try {
          webAuthnServer?.close();
        } catch {
          // ignore
        }
        try {
          await webAuthnSession?.clearStorageData();
        } catch {
          // ignore
        }
      }
      endSuite('webauthn', webAuthnT0);
    }

    // -------------------------------------------------------------------------
    // Live Silent Electron E2E: Built-in Per-Profile Password Manager
    // (Save prompt + AES-256-GCM disk encryption, Autofill dropdown + DOM events,
    //  Strong password generation, Settings Passwords + Opt-Out toggle,
    //  and strict Profile A / Profile B isolation)
    // -------------------------------------------------------------------------
    if (hasSuite('passwords')) {
      const pwT0 = beginSuite('passwords');
      const pwDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-passwords-'));
      let pwSettingsStore: SettingsStore | null = null;
      let pwProfileStore: ProfileStore | null = null;
      let pwRuntimeManager: ProfileRuntimeManager | null = null;
      let pwWinA: MainWindow | null = null;
      let pwWinB: MainWindow | null = null;
      const pwFocusEmulationWcs: WebContents[] = [];
      const previousMainWinForPw = mainWindow;

      try {
        log('e2e: Built-in Password Manager (save prompt, encryption, autofill, generation, Settings opt-out, multi-profile isolation)');
        const localhostOrigin = baseUrl.replace('http://127.0.0.1:', 'http://localhost:');
        const loginUrl = `${localhostOrigin}/login`;
        const signupUrl = `${localhostOrigin}/signup`;

        // Deterministic in-memory AES-256-GCM key protector (mirrors macOS Keychain /
        // Electron safeStorage without risking interactive Keychain dialogs in headless runs)
        // + silent Touch ID prompter recording invocations.
        const smokeWrappingKey = crypto.randomBytes(32);
        const smokeKeyProtector: VaultKeyProtector = {
          isAvailable: () => true,
          encryptString: (plaintext: string): Buffer => {
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv('aes-256-gcm', smokeWrappingKey, iv);
            const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
            const tag = cipher.getAuthTag();
            return Buffer.concat([iv, tag, enc]);
          },
          decryptString: (encrypted: Buffer): string => {
            const iv = encrypted.subarray(0, 12);
            const tag = encrypted.subarray(12, 28);
            const enc = encrypted.subarray(28);
            const decipher = crypto.createDecipheriv('aes-256-gcm', smokeWrappingKey, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
          },
        };
        const touchIdPromptReasons: string[] = [];
        const smokeTouchIdPrompter: TouchIdPrompter = {
          canPrompt: () => true,
          prompt: async (reason: string) => {
            touchIdPromptReasons.push(reason);
          },
        };

        pwSettingsStore = createSettingsStore({ dataDir: pwDataDir, log });
        pwProfileStore = createProfileStore({ dataDir: pwDataDir, log });
        const profileA = pwProfileStore.get(DEFAULT_PROFILE_ID)!;
        const profileB = pwProfileStore.create({ name: 'Work Vault Isolation', icon: 'briefcase' });

        pwRuntimeManager = createProfileRuntimeManager({
          dataDir: pwDataDir,
          settingsStore: pwSettingsStore,
          shellSession: session.fromPartition(SHELL_SESSION_PARTITION),
          passwordKeyProtector: smokeKeyProtector,
          passwordTouchIdPrompter: smokeTouchIdPrompter,
          resolvePaneId: (webContents, profileId) => {
            if (!webContents) return null;
            const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
            if (!match || match.window.profileId !== profileId) return null;
            return match.paneId;
          },
          log,
        });

        const rtA = await pwRuntimeManager.ensureProfileInitialized(profileA.id);
        const rtB = await pwRuntimeManager.ensureProfileInitialized(profileB.id);

        const ctrlA = createTilingCoreWorkspaceController({ initialUrl: loginUrl });
        const ctrlB = createTilingCoreWorkspaceController({ initialUrl: loginUrl });

        pwWinA = new MainWindow({
          controller: ctrlA,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          profileId: profileA.id,
          browsingSession: rtA.session as ElectronSession,
          browsingStore: rtA.browsingStore,
          passwordManager: rtA.passwordManager,
          settingsStore: pwSettingsStore,
          show: false,
          animateLayout: false,
          log,
        });
        pwWinB = new MainWindow({
          controller: ctrlB,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          profileId: profileB.id,
          browsingSession: rtB.session as ElectronSession,
          browsingStore: rtB.browsingStore,
          passwordManager: rtB.passwordManager,
          settingsStore: pwSettingsStore,
          show: false,
          animateLayout: false,
          log,
        });

        await Promise.all([
          withTimeout(pwWinA.chromeReady, 8000, undefined),
          withTimeout(pwWinB.chromeReady, 8000, undefined),
        ]);
        const chromeWcA = pwWinA.chromeView.webContents;
        const chromeWcB = pwWinB.chromeView.webContents;
        await Promise.all([
          waitForAsync(
            async () => (await evaluate<string>(chromeWcA, 'typeof window.tilde')) === 'object',
            6000,
            50,
          ),
          waitForAsync(
            async () => (await evaluate<string>(chromeWcB, 'typeof window.tilde')) === 'object',
            6000,
            50,
          ),
        ]);
        setActiveMainWindow(pwWinA);

        const getStateA = (): Promise<WorkspaceSnapshot> =>
          evaluate<WorkspaceSnapshot>(chromeWcA, 'window.tilde.getState()');
        const getStateB = (): Promise<WorkspaceSnapshot> =>
          evaluate<WorkspaceSnapshot>(chromeWcB, 'window.tilde.getState()');

        // Create BOTH tiled and floating panes in pwWinA to verify strict z-order above all panes.
        const initSnapA = await getStateA();
        const loginPaneId = initSnapA.activePaneId;
        await evaluate<void>(
          chromeWcA,
          `window.tilde.splitPane(${JSON.stringify(loginPaneId)}, 'right', ${JSON.stringify(`${localhostOrigin}/alpha`)})`,
        );
        const afterSplitSnap = await getStateA();
        const secondPane = afterSplitSnap.panes.find((p) => p.id !== loginPaneId);
        if (secondPane) {
          await evaluate<void>(
            chromeWcA,
            `window.tilde.floatPane(${JSON.stringify(secondPane.id)}, ${JSON.stringify({ x: 860, y: 120, width: 420, height: 300 })})`,
          );
        }
        await evaluate<void>(chromeWcA, `window.tilde.focusPane(${JSON.stringify(loginPaneId)})`);
        pwWinA.paneViews.focusPaneView(loginPaneId, { allowUnfocusedWindow: true });
        await delay(80);

        const loginPaneWc = await waitForPaneWebContents(pwWinA, loginPaneId, 6000);
        const ensureHiddenFocusEmulation = async (wc: WebContents): Promise<void> => {
          if (wc.isDestroyed()) return;
          try {
            if (!wc.debugger.isAttached()) {
              wc.debugger.attach('1.3');
              pwFocusEmulationWcs.push(wc);
            }
            await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
            await delay(40);
          } catch {
            // ignore if debugger unavailable
          }
        };
        if (loginPaneWc) {
          await ensureHiddenFocusEmulation(loginPaneWc);
        }

        const waitForPageReady = async (wc: WebContents, urlPrefix: string, selector: string): Promise<boolean> => {
          const ready = await waitForAsync(async () => {
            if (wc.isDestroyed()) return false;
            try {
              return (
                wc.getURL().startsWith(urlPrefix) &&
                (await evaluate<boolean>(
                  wc,
                  `document.readyState === 'complete' && Boolean(document.querySelector(${JSON.stringify(selector)}))`,
                ))
              );
            } catch {
              return false;
            }
          }, 8000, 60);
          if (ready && !wc.isDestroyed()) {
            // Force a compositor frame in hidden BaseWindow so sendInputEvent hit-testing is live.
            try {
              await withTimeout(wc.capturePage(), 1500, null);
            } catch {
              // ignore
            }
            await delay(40);
          }
          return ready;
        };

        const clickSelector = async (wc: WebContents, selector: string): Promise<boolean> => {
          const rect = await evaluate<{ x: number; y: number } | null>(
            wc,
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          if (!rect) return false;
          wc.focus();
          await delay(20);
          wc.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
          await delay(50);
          return true;
        };

        const typeIntoFocused = async (wc: WebContents, text: string): Promise<void> => {
          wc.focus();
          for (const ch of text) {
            wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
            wc.sendInputEvent({ type: 'char', keyCode: ch });
            wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
            await delay(12);
          }
          await delay(30);
        };

        const checkOverlayStrictlyAboveAllPanes = async (
          win: MainWindow,
          overlayView: WebContentsView | null,
        ): Promise<{ ok: boolean; overlayIdx: number; maxPaneIdx: number; tiledCount: number; floatingCount: number }> => {
          const snap = await evaluate<WorkspaceSnapshot>(
            win.chromeView.webContents,
            'window.tilde.getState()',
          );
          const children = win.window.contentView.children;
          const overlayIdx = overlayView ? children.indexOf(overlayView) : -1;
          let maxPaneIdx = -1;
          for (const pane of snap.panes) {
            const hostView = win.paneViews.getHostView(pane.id);
            if (hostView) {
              const idx = children.indexOf(hostView);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
          }
          for (const pane of snap.floatingPanes) {
            const hostView = win.paneViews.getHostView(pane.id);
            if (hostView) {
              const idx = children.indexOf(hostView);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
            const fc = win.floatingChrome.getView(pane.id);
            if (fc) {
              const idx = children.indexOf(fc);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
          }
          return {
            ok: overlayIdx > maxPaneIdx && maxPaneIdx > 0 && snap.panes.length >= 1 && snap.floatingPanes.length >= 1,
            overlayIdx,
            maxPaneIdx,
            tiledCount: snap.panes.length,
            floatingCount: snap.floatingPanes.length,
          };
        };

        const savedUsername = 'alice@tilde.dev';
        const savedPassword = 'TildeVault!Secret#987';
        let saveDetails: Record<string, unknown> = {};
        let autofillDetails: Record<string, unknown> = {};
        let generateDetails: Record<string, unknown> = {};
        let settingsOptOutDetails: Record<string, unknown> = {};
        let isolationDetails: Record<string, unknown> = {};

        if (loginPaneWc && (await waitForPageReady(loginPaneWc, loginUrl, '#login-email'))) {
          // -------------------------------------------------------------------
          // 1. Encrypted Save Prompt Flow
          // -------------------------------------------------------------------
          await clickSelector(loginPaneWc, '#login-email');
          await typeIntoFocused(loginPaneWc, savedUsername);
          await clickSelector(loginPaneWc, '#login-password');
          await typeIntoFocused(loginPaneWc, savedPassword);
          await clickSelector(loginPaneWc, '#login-submit');

          const savePromptAppeared = await waitForAsync(async () => {
            const s = await getStateA();
            return Boolean(
              s.pendingPasswordSavePrompt &&
                s.pendingPasswordSavePrompt.username === savedUsername &&
                s.pendingPasswordSavePrompt.mode === 'save' &&
                pwWinA!.topPopoverOverlay.isMounted(),
            );
          }, 6000, 50);

          const snapWithSavePrompt = await getStateA();
          const savePromptMeta = snapWithSavePrompt.pendingPasswordSavePrompt ?? null;
          const savePromptHasNoPlaintext =
            savePromptMeta !== null && !JSON.stringify(savePromptMeta).includes(savedPassword);
          const savePopoverZ = await checkOverlayStrictlyAboveAllPanes(
            pwWinA,
            pwWinA.topPopoverOverlay.getView(),
          );
          const topPopoverWcA = pwWinA.topPopoverOverlay.getWebContents();
          const saveButtonReady = topPopoverWcA
            ? await waitForAsync(async () => {
                try {
                  return await evaluate<boolean>(
                    topPopoverWcA,
                    "Boolean(document.querySelector('.tilde-pw-save-prompt button[type=\"submit\"]'))",
                  );
                } catch {
                  return false;
                }
              }, 6000, 50)
            : false;

          let clickedSave = false;
          if (topPopoverWcA && saveButtonReady) {
            clickedSave = await clickSelector(
              topPopoverWcA,
              '.tilde-pw-save-prompt button[type="submit"]',
            );
          }
          const savePromptClosed = await waitForAsync(async () => {
            const s = await getStateA();
            return !s.pendingPasswordSavePrompt && !pwWinA!.topPopoverOverlay.isMounted();
          }, 6000, 50);

          const diskPathA = rtA.passwordStore.filePath;
          const diskExists = existsSync(diskPathA);
          const rawDiskText = diskExists ? readFileSync(diskPathA, 'utf8') : '';
          const plaintextAbsentFromDisk = diskExists && !rawDiskText.includes(savedPassword);
          let parsedDiskEntries = 0;
          let diskEncryptedCiphertextOk = false;
          if (diskExists) {
            try {
              const parsed = JSON.parse(rawDiskText) as {
                vaultKey?: { algorithm?: string; wrappedKey?: string };
                entries?: Array<{ username?: string; secret?: { ciphertext?: string; iv?: string; authTag?: string } }>;
              };
              parsedDiskEntries = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
              diskEncryptedCiphertextOk = Boolean(
                parsed.vaultKey?.algorithm === 'aes-256-gcm' &&
                  typeof parsed.vaultKey?.wrappedKey === 'string' &&
                  parsed.vaultKey.wrappedKey.length > 16 &&
                  parsed.entries?.[0]?.username === savedUsername &&
                  typeof parsed.entries?.[0]?.secret?.ciphertext === 'string' &&
                  parsed.entries[0].secret.ciphertext.length > 0,
              );
            } catch {
              diskEncryptedCiphertextOk = false;
            }
          }

          pwSavePromptAndEncryptionOk = Boolean(
            savePromptAppeared &&
              savePromptHasNoPlaintext &&
              savePopoverZ.ok &&
              saveButtonReady &&
              clickedSave &&
              savePromptClosed &&
              diskExists &&
              plaintextAbsentFromDisk &&
              parsedDiskEntries === 1 &&
              diskEncryptedCiphertextOk,
          );
          saveDetails = {
            savePromptAppeared,
            savePromptHasNoPlaintext,
            savePopoverZ,
            saveButtonReady,
            clickedSave,
            savePromptClosed,
            diskPathA,
            diskExists,
            plaintextAbsentFromDisk,
            parsedDiskEntries,
            diskEncryptedCiphertextOk,
          };

          // -------------------------------------------------------------------
          // 2. Autofill Dropdown & Real Fill + input/change Events
          // -------------------------------------------------------------------
          await evaluate<void>(
            chromeWcA,
            `window.tilde.navigatePane(${JSON.stringify(loginPaneId)}, ${JSON.stringify(`${loginUrl}?autofill=1`)})`,
          );
          const loginReloaded = await waitForPageReady(loginPaneWc, `${loginUrl}?autofill=1`, '#login-email');
          await clickSelector(loginPaneWc, '#login-email');
          const autofillOpened = await waitForAsync(async () => {
            const s = await getStateA();
            return Boolean(
              s.topPopover?.kind === 'password-autofill' &&
                (s.topPopover.passwordAutofill?.options.length ?? 0) >= 1 &&
                pwWinA!.topPopoverOverlay.isMounted(),
            );
          }, 6000, 50);
          const autofillZ = await checkOverlayStrictlyAboveAllPanes(
            pwWinA,
            pwWinA.topPopoverOverlay.getView(),
          );
          const autofillPopoverWc = pwWinA.topPopoverOverlay.getWebContents();
          const autofillOptionReady = autofillPopoverWc
            ? await waitForAsync(async () => {
                try {
                  return await evaluate<boolean>(
                    autofillPopoverWc,
                    `(() => {
                      const btn = document.querySelector('.tilde-top-popover-pw-autofill .tilde-pw-autofill__item');
                      return Boolean(btn && (btn.textContent || '').includes(${JSON.stringify(savedUsername)}));
                    })()`,
                  );
                } catch {
                  return false;
                }
              }, 6000, 50)
            : false;

          const touchIdBeforeAutofill = touchIdPromptReasons.length;
          let clickedAutofillOption = false;
          if (autofillPopoverWc && autofillOptionReady) {
            clickedAutofillOption = await clickSelector(
              autofillPopoverWc,
              '.tilde-top-popover-pw-autofill .tilde-pw-autofill__item',
            );
          }
          const domFilled = await waitForAsync(async () => {
            try {
              return await evaluate<boolean>(
                loginPaneWc,
                `(() => {
                  const email = document.getElementById('login-email');
                  const pw = document.getElementById('login-password');
                  return Boolean(
                    email && pw &&
                    email.value === ${JSON.stringify(savedUsername)} &&
                    pw.value === ${JSON.stringify(savedPassword)}
                  );
                })()`,
              );
            } catch {
              return false;
            }
          }, 6000, 50);
          const domStateAfterFill = await evaluate<{
            email: string;
            password: string;
            events: { emailInput: number; emailChange: number; passwordInput: number; passwordChange: number };
          }>(
            loginPaneWc,
            `({
              email: document.getElementById('login-email')?.value || '',
              password: document.getElementById('login-password')?.value || '',
              events: window.__pwEvents || { emailInput: 0, emailChange: 0, passwordInput: 0, passwordChange: 0 },
            })`,
          );
          const autofillClosed = await waitFor(() => !pwWinA!.topPopoverOverlay.isMounted(), 4000, 50);
          const touchIdInvoked = touchIdPromptReasons.length > touchIdBeforeAutofill;

          pwAutofillAndEventsOk = Boolean(
            loginReloaded &&
              autofillOpened &&
              autofillZ.ok &&
              autofillOptionReady &&
              clickedAutofillOption &&
              domFilled &&
              domStateAfterFill.email === savedUsername &&
              domStateAfterFill.password === savedPassword &&
              domStateAfterFill.events.emailInput >= 1 &&
              domStateAfterFill.events.emailChange >= 1 &&
              domStateAfterFill.events.passwordInput >= 1 &&
              domStateAfterFill.events.passwordChange >= 1 &&
              autofillClosed &&
              touchIdInvoked,
          );
          autofillDetails = {
            loginReloaded,
            autofillOpened,
            autofillZ,
            autofillOptionReady,
            clickedAutofillOption,
            domFilled,
            domEvents: domStateAfterFill.events,
            emailMatched: domStateAfterFill.email === savedUsername,
            passwordMatched: domStateAfterFill.password === savedPassword,
            autofillClosed,
            touchIdInvoked,
          };

          // -------------------------------------------------------------------
          // 3. Strong Password Generation on /signup
          // -------------------------------------------------------------------
          await evaluate<void>(
            chromeWcA,
            `window.tilde.navigatePane(${JSON.stringify(loginPaneId)}, ${JSON.stringify(signupUrl)})`,
          );
          const signupLoaded = await waitForPageReady(loginPaneWc, signupUrl, '#signup-password');
          await clickSelector(loginPaneWc, '#signup-password');
          const genPopoverOpened = await waitForAsync(async () => {
            const s = await getStateA();
            return Boolean(
              s.topPopover?.kind === 'password-autofill' &&
                s.topPopover.passwordAutofill?.canGeneratePassword === true &&
                pwWinA!.topPopoverOverlay.isMounted(),
            );
          }, 6000, 50);
          const genPopoverZ = await checkOverlayStrictlyAboveAllPanes(
            pwWinA,
            pwWinA.topPopoverOverlay.getView(),
          );
          const genPopoverWc = pwWinA.topPopoverOverlay.getWebContents();
          const genRowReady = genPopoverWc
            ? await waitForAsync(async () => {
                try {
                  return await evaluate<boolean>(
                    genPopoverWc,
                    "Boolean(document.querySelector('.tilde-top-popover-pw-autofill .tilde-pw-autofill__item--generate'))",
                  );
                } catch {
                  return false;
                }
              }, 6000, 50)
            : false;
          let clickedGenerate = false;
          if (genPopoverWc && genRowReady) {
            clickedGenerate = await clickSelector(
              genPopoverWc,
              '.tilde-top-popover-pw-autofill .tilde-pw-autofill__item--generate',
            );
          }
          const generatedPopulated = await waitForAsync(async () => {
            try {
              return await evaluate<boolean>(
                loginPaneWc,
                `Boolean((document.getElementById('signup-password')?.value || '').length >= 16)`,
              );
            } catch {
              return false;
            }
          }, 6000, 50);
          const signupState = await evaluate<{
            pwLen: number;
            confirmMatches: boolean;
            hasUpper: boolean;
            hasLower: boolean;
            hasDigit: boolean;
            hasSymbol: boolean;
            events: { passwordInput: number; passwordChange: number };
          }>(
            loginPaneWc,
            `(() => {
              const v = document.getElementById('signup-password')?.value || '';
              const c = document.getElementById('signup-confirm')?.value || '';
              return {
                pwLen: v.length,
                confirmMatches: v.length > 0 && c === v,
                hasUpper: /[A-Z]/.test(v),
                hasLower: /[a-z]/.test(v),
                hasDigit: /[0-9]/.test(v),
                hasSymbol: /[^A-Za-z0-9]/.test(v),
                events: window.__signupEvents || { passwordInput: 0, passwordChange: 0 },
              };
            })()`,
          );
          pwGenerateStrongPasswordOk = Boolean(
            signupLoaded &&
              genPopoverOpened &&
              genPopoverZ.ok &&
              genRowReady &&
              clickedGenerate &&
              generatedPopulated &&
              signupState.pwLen >= 16 &&
              signupState.confirmMatches &&
              signupState.hasUpper &&
              signupState.hasLower &&
              signupState.hasDigit &&
              signupState.hasSymbol &&
              signupState.events.passwordInput >= 1 &&
              signupState.events.passwordChange >= 1,
          );
          generateDetails = {
            signupLoaded,
            genPopoverOpened,
            genPopoverZ,
            genRowReady,
            clickedGenerate,
            generatedPopulated,
            signupState,
          };

          // -------------------------------------------------------------------
          // 4. Settings Passwords & Opt-Out Toggle
          // -------------------------------------------------------------------
          await evaluate<void>(chromeWcA, "window.tilde.openSettings('passwords')");
          const settingsMounted = await waitFor(
            () => pwWinA!.settingsOverlay.isMounted() === true,
            5000,
            50,
          );
          const settingsZ = await checkOverlayStrictlyAboveAllPanes(
            pwWinA,
            pwWinA.settingsOverlay.getView(),
          );
          const settingsWcA = pwWinA.settingsOverlay.getWebContents();
          const settingsPasswordsRendered = settingsWcA
            ? await waitForAsync(async () => {
                try {
                  return await evaluate<boolean>(
                    settingsWcA,
                    `(() => {
                      const sw = document.querySelector('[aria-label="Enable Tilde Password Manager"]');
                      const bodyText = document.body.textContent || '';
                      return Boolean(sw && sw.getAttribute('aria-checked') === 'true' && bodyText.includes(${JSON.stringify(savedUsername)}));
                    })()`,
                  );
                } catch {
                  return false;
                }
              }, 6000, 60)
            : false;

          let toggledOptOut = false;
          if (settingsWcA && settingsPasswordsRendered) {
            toggledOptOut = await clickSelector(
              settingsWcA,
              '[aria-label="Enable Tilde Password Manager"]',
            );
          }
          const optOutSynced = await waitForAsync(async () => {
            const s = await getStateA();
            const checked = settingsWcA
              ? await evaluate<string | null>(
                  settingsWcA,
                  `document.querySelector('[aria-label="Enable Tilde Password Manager"]')?.getAttribute('aria-checked') ?? null`,
                )
              : null;
            return (
              s.settings?.passwordManagerEnabled === false &&
              rtA.passwordManager.isEnabled() === false &&
              checked === 'false'
            );
          }, 5000, 50);

          await evaluate<void>(chromeWcA, 'window.tilde.closeSettings()');
          const settingsDetached = await waitFor(
            () => !pwWinA!.settingsOverlay.isMounted(),
            4000,
            50,
          );

          // Navigate to /login while disabled -> focus must NOT open #top-popover
          // and submitting must NOT trigger pendingPasswordSavePrompt.
          await evaluate<void>(
            chromeWcA,
            `window.tilde.navigatePane(${JSON.stringify(loginPaneId)}, ${JSON.stringify(`${loginUrl}?optout=1`)})`,
          );
          const optOutLoginReady = await waitForPageReady(loginPaneWc, `${loginUrl}?optout=1`, '#login-email');
          await clickSelector(loginPaneWc, '#login-email');
          await delay(300);
          const snapAfterOptOutFocus = await getStateA();
          const noAutofillWhileDisabled =
            !pwWinA.topPopoverOverlay.isMounted() && snapAfterOptOutFocus.topPopover?.kind !== 'password-autofill';

          await typeIntoFocused(loginPaneWc, 'optout@tilde.dev');
          await clickSelector(loginPaneWc, '#login-password');
          await typeIntoFocused(loginPaneWc, 'OptOutSecret!456');
          await clickSelector(loginPaneWc, '#login-submit');
          await delay(350);
          const snapAfterOptOutSubmit = await getStateA();
          const noSavePromptWhileDisabled =
            !snapAfterOptOutSubmit.pendingPasswordSavePrompt && !pwWinA.topPopoverOverlay.isMounted();

          // Re-enable password manager before checking Profile B isolation.
          await evaluate<void>(
            chromeWcA,
            'window.tilde.updateSettings({ passwordManagerEnabled: true })',
          );
          const reEnabled = await waitFor(
            () => rtA.passwordManager.isEnabled() === true && rtB.passwordManager.isEnabled() === true,
            4000,
            50,
          );

          pwSettingsAndOptOutOk = Boolean(
            settingsMounted &&
              settingsZ.ok &&
              settingsPasswordsRendered &&
              toggledOptOut &&
              optOutSynced &&
              settingsDetached &&
              optOutLoginReady &&
              noAutofillWhileDisabled &&
              noSavePromptWhileDisabled &&
              reEnabled,
          );
          settingsOptOutDetails = {
            settingsMounted,
            settingsZ,
            settingsPasswordsRendered,
            toggledOptOut,
            optOutSynced,
            settingsDetached,
            optOutLoginReady,
            noAutofillWhileDisabled,
            noSavePromptWhileDisabled,
            reEnabled,
          };

          // -------------------------------------------------------------------
          // 5. Multi-Profile Isolation (Profile A vs Profile B)
          // -------------------------------------------------------------------
          setActiveMainWindow(pwWinB);
          const initSnapB = await getStateB();
          const paneBId = initSnapB.activePaneId;
          const paneBWc = await waitForPaneWebContents(pwWinB, paneBId, 6000);
          if (paneBWc) {
            await ensureHiddenFocusEmulation(paneBWc);
          }
          const profileBLoginReady = paneBWc
            ? await waitForPageReady(paneBWc, loginUrl, '#login-email')
            : false;
          const listA = await evaluate<Array<{ username: string }>>(
            chromeWcA,
            'window.tilde.listPasswords()',
          );
          const listB = await evaluate<Array<{ username: string }>>(
            chromeWcB,
            'window.tilde.listPasswords()',
          );
          if (paneBWc && profileBLoginReady) {
            await clickSelector(paneBWc, '#login-email');
            await delay(300);
          }
          const snapBFocus = await getStateB();
          const profileBNoAutofillLeak =
            !pwWinB.topPopoverOverlay.isMounted() && snapBFocus.topPopover?.kind !== 'password-autofill';
          const diskPathB = rtB.passwordStore.filePath;
          const profileBDiskIsolated =
            diskPathA !== diskPathB &&
            (!existsSync(diskPathB) || !readFileSync(diskPathB, 'utf8').includes(savedUsername));

          pwMultiProfileIsolationOk = Boolean(
            profileBLoginReady &&
              Array.isArray(listA) &&
              listA.length === 1 &&
              listA[0]?.username === savedUsername &&
              Array.isArray(listB) &&
              listB.length === 0 &&
              rtA.passwordManager.listPasswords().length === 1 &&
              rtB.passwordManager.listPasswords().length === 0 &&
              profileBNoAutofillLeak &&
              profileBDiskIsolated,
          );
          isolationDetails = {
            profileBLoginReady,
            listACount: Array.isArray(listA) ? listA.length : -1,
            listBCount: Array.isArray(listB) ? listB.length : -1,
            profileBNoAutofillLeak,
            diskPathA,
            diskPathB,
            profileBDiskIsolated,
          };
        }

        passwordsReport = {
          savePromptAndEncryption: { ok: pwSavePromptAndEncryptionOk, ...saveDetails },
          autofillAndEvents: { ok: pwAutofillAndEventsOk, ...autofillDetails },
          generateStrongPassword: { ok: pwGenerateStrongPasswordOk, ...generateDetails },
          settingsAndOptOut: { ok: pwSettingsAndOptOutOk, ...settingsOptOutDetails },
          multiProfileIsolation: { ok: pwMultiProfileIsolationOk, ...isolationDetails },
        };
      } catch (error) {
        notes.push(`Passwords E2E suite failed: ${String(error)}`);
      } finally {
        for (const wc of pwFocusEmulationWcs) {
          try {
            if (!wc.isDestroyed() && wc.debugger.isAttached()) {
              await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
              wc.debugger.detach();
            }
          } catch {
            // ignore
          }
        }
        for (const w of [pwWinA, pwWinB]) {
          if (!w) continue;
          passwordsE2eDiagnostics.consoleErrors.push(
            ...w.diagnostics.consoleErrors,
            ...w.topPopoverOverlay.diagnostics.consoleErrors,
            ...w.settingsOverlay.diagnostics.consoleErrors,
          );
          passwordsE2eDiagnostics.pageCrashes.push(
            ...w.diagnostics.pageCrashes,
            ...w.topPopoverOverlay.diagnostics.pageCrashes,
            ...w.settingsOverlay.diagnostics.pageCrashes,
          );
          passwordsE2eDiagnostics.loadFailures.push(
            ...w.diagnostics.loadFailures,
            ...w.topPopoverOverlay.diagnostics.loadFailures,
            ...w.settingsOverlay.diagnostics.loadFailures,
          );
          try {
            if (!w.window.isDestroyed()) {
              w.window.destroy();
            }
          } catch {
            // ignore
          }
        }
        setActiveMainWindow(previousMainWinForPw);
        try {
          pwRuntimeManager?.dispose();
        } catch {
          // ignore
        }
        try {
          pwProfileStore?.dispose();
        } catch {
          // ignore
        }
        try {
          pwSettingsStore?.dispose();
        } catch {
          // ignore
        }
        try {
          rmSync(pwDataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      endSuite('passwords', pwT0);
    }

    // -------------------------------------------------------------------------
    // Live Silent Electron E2E: Native On-Device Page Translation
    // (tilde-translate-helper --self-test, language detection + header trigger,
    //  #top-popover z-order above tiled+floating panes + clean detach,
    //  Replace mode + code/pre/translate="no" exclusions, SPA MutationObserver,
    //  Alt-hover closed Shadow DOM peek tooltip, Bilingual + Show Original
    //  lossless restore, Never translate site persistence across reload,
    //  and zero main-world prototype tampering / BotGuard safety invariant)
    // -------------------------------------------------------------------------
    if (hasSuite('translation')) {
      const trT0 = beginSuite('translation');
      const trDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-translation-'));
      let trSettingsStore: SettingsStore | null = null;
      let trSettingsUnsub: (() => void) | null = null;
      let trNativeHelper: TranslationHelperClient | null = null;
      let trService: TranslationService | null = null;
      let trWin: MainWindow | null = null;
      const trFocusEmulationWcs: WebContents[] = [];
      const previousMainWinForTr = mainWindow;

      try {
        log('e2e: Native Page Translation (helper self-test, detection, #top-popover z-order, Replace/Bilingual/Original, SPA MutationObserver, Alt peek, Never-site persistence, BotGuard safety)');
        const translateUrl = `${baseUrl}/translate-ja`;
        const floatUrl = `${baseUrl}/alpha`;
        const siteHost = new URL(translateUrl).hostname.toLowerCase();

        // 1. Native `tilde-translate-helper --self-test` + live availability/detect probe.
        const selfTest = await runTranslationHelperSelfTest({ timeoutMs: 8_000 });
        trNativeHelper = createTranslationHelperClient({
          idleTimeoutMs: 5_000,
        });
        let nativeDetectLang: string | null = null;
        let nativeAvailabilityStatus: string = 'unknown';
        let nativeLiveTranslateChecked = false;
        let nativeLiveTranslateOk = true;
        let nativeLiveTranslateOutput: string | null = null;
        try {
          const probeDetect = await trNativeHelper.detect({
            text: 'これは日本語で書かれた最初のテスト段落です。翻訳エンジンはこの文章を英語へ翻訳します。',
          });
          nativeDetectLang = probeDetect.language;
          const avail = await trNativeHelper.checkAvailability({ source: 'ja', target: 'en' });
          nativeAvailabilityStatus = avail.status;
          if (avail.status === 'installed') {
            nativeLiveTranslateChecked = true;
            const liveRes = await trNativeHelper.translate({
              source: 'ja',
              target: 'en',
              items: [{ id: 'live-1', text: 'こんにちは、世界。' }],
              allowDownloadUI: false,
            });
            nativeLiveTranslateOutput = liveRes.translations[0]?.text ?? null;
            nativeLiveTranslateOk = Boolean(
              nativeLiveTranslateOutput &&
                nativeLiveTranslateOutput.trim().length > 0 &&
                nativeLiveTranslateOutput !== 'こんにちは、世界。',
            );
          }
        } catch (err) {
          notes.push(`Native translation helper live probe error: ${String(err)}`);
          nativeLiveTranslateOk = false;
        }

        trHelperSelfTestOk = Boolean(
          selfTest.ok &&
            typeof selfTest.binaryPath === 'string' &&
            selfTest.binaryPath.length > 0 &&
            selfTest.capabilities?.naturalLanguage === true &&
            (nativeDetectLang === 'ja' || nativeDetectLang?.startsWith('ja-')) &&
            nativeLiveTranslateOk,
        );

        // Deterministic translation backend for silent CI/headless DOM E2E:
        // delegates real language detection to `tilde-translate-helper` (with
        // deterministic fallback) and translates batches deterministically without
        // ever popping macOS pack-download UI on machines lacking the `ja->en` pack.
        const deterministicDict: Record<string, string> = {
          'ティルドのネイティブページ翻訳テスト': 'Tilde Native Page Translation Test',
          'これは日本語で書かれた最初のテスト段落です。翻訳エンジンはこの文章を英語へ翻訳します。':
            'This is the first test paragraph written in Japanese. The translation engine translates this sentence into English.',
          '二番目の段落にはインラインの': 'The second paragraph contains an inline ',
          'と': ' and ',
          'が含まれています。': ' tokens inside.',
          '動的段落を追加': 'Append Dynamic Paragraph',
          'これはボタン操作後に動的に追加された日本語の段落です。ミューテーション監視で自動翻訳されます。':
            'This Japanese paragraph was dynamically appended after the button click and translated automatically via MutationObserver.',
        };
        const deterministicBackend: TranslationBackend = {
          detect: async (opts, control) => {
            if (trNativeHelper) {
              try {
                return await trNativeHelper.detect(opts, control);
              } catch {
                // Fall through to deterministic detection if helper fails.
              }
            }
            const hasJapanese = /[\u3040-\u30ff\u4e00-\u9faf]/.test(opts.text);
            return {
              language: hasJapanese ? 'ja' : 'en',
              confidence: 0.99,
              hypotheses: [{ language: hasJapanese ? 'ja' : 'en', confidence: 0.99 }],
            };
          },
          listLanguages: async () => ({
            languages: [
              {
                identifier: 'en',
                languageCode: 'en',
                script: null,
                region: null,
                displayName: 'English',
                nativeName: 'English',
                statusToTarget: 'installed',
              },
              {
                identifier: 'ja',
                languageCode: 'ja',
                script: null,
                region: null,
                displayName: 'Japanese',
                nativeName: '日本語',
                statusToTarget: 'installed',
              },
            ],
          }),
          checkAvailability: async (opts) => ({
            source: opts.source ?? 'ja',
            target: opts.target,
            status: 'installed',
          }),
          prepare: async (opts) => ({
            source: opts.source,
            target: opts.target,
            status: 'installed',
            prepared: true,
          }),
          translate: async (opts) => ({
            source: opts.source ?? 'ja',
            target: opts.target,
            usedHeadless: true,
            translations: opts.items.map((item, idx) => ({
              id: item.id ?? String(idx),
              text: deterministicDict[item.text] ?? `[EN] ${item.text}`,
            })),
          }),
          cancelScope: () => 0,
          cancelAll: () => 0,
          dispose: () => undefined,
        };

        trSettingsStore = createSettingsStore({ dataDir: trDataDir, log });
        trSettingsStore.update({
          appearance: { paneHeaderAutoHide: false },
          translation: {
            preferredLanguage: 'en',
            defaultMode: 'replace',
            neverTranslateSites: [],
            neverTranslateLanguages: [],
          },
        });

        trService = createTranslationService({
          backend: deterministicBackend,
          disposeBackend: false,
          settingsStore: trSettingsStore,
          paneMessenger: {
            sendExtractSample: (paneId, payload) => {
              trWin?.paneViews.sendTranslationExtractSample(paneId, payload);
            },
            sendStart: (paneId, payload) => {
              trWin?.paneViews.sendTranslationStart(paneId, payload);
            },
            sendApplyBatch: (paneId, payload) => {
              trWin?.paneViews.sendTranslationApplyBatch(paneId, payload);
            },
            sendSetMode: (paneId, payload) => {
              trWin?.paneViews.sendTranslationSetMode(paneId, payload);
            },
            sendRevert: (paneId, payload) => {
              trWin?.paneViews.sendTranslationRevert(paneId, payload);
            },
          },
          log,
        });
        trSettingsUnsub = trSettingsStore.onChange((next) => {
          trService?.updateConfig(next.translation);
        });

        const trCtrl = createTilingCoreWorkspaceController({ initialUrl: translateUrl });
        trWin = new MainWindow({
          controller: trCtrl,
          preloadPath: options.preloadPath,
          overlayPreloadPath: options.overlayPreloadPath,
          commandPreloadPath: options.commandPreloadPath,
          panePreloadPath: options.panePreloadPath,
          userAgent: drm.userAgent,
          settingsStore: trSettingsStore,
          translationService: trService,
          show: false,
          animateLayout: false,
          log,
        });
        setActiveMainWindow(trWin);

        await withTimeout(trWin.chromeReady, 8_000, undefined);
        const trChromeWc = trWin.chromeView.webContents;
        await waitForAsync(
          async () => (await evaluate<string>(trChromeWc, 'typeof window.tilde')) === 'object',
          6_000,
          50,
        );

        const getTrState = (): Promise<WorkspaceSnapshot> =>
          evaluate<WorkspaceSnapshot>(trChromeWc, 'window.tilde.getState()');

        // Ensure pinned pane headers so `.pane-translate-btn` renders directly in chromeView.
        let initTrSnap = await getTrState();
        if (initTrSnap.paneHeaderAutoHide) {
          await evaluate<void>(trChromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
          await delay(60);
          initTrSnap = await getTrState();
        }
        const trPaneId = initTrSnap.activePaneId;

        // Mount a second pane and float it so BOTH tiled and floating panes are mounted
        // simultaneously while testing `#top-popover` z-order!
        await evaluate<void>(
          trChromeWc,
          `window.tilde.splitPane(${JSON.stringify(trPaneId)}, 'right', ${JSON.stringify(floatUrl)})`,
        );
        await delay(80);
        const afterSplitSnap = await getTrState();
        const floatPaneId = afterSplitSnap.panes.find((p) => p.id !== trPaneId)?.id ?? null;
        if (floatPaneId) {
          await evaluate<void>(
            trChromeWc,
            `window.tilde.floatPane(${JSON.stringify(floatPaneId)})`,
          );
          await delay(80);
          await evaluate<void>(
            trChromeWc,
            `window.tilde.focusPane(${JSON.stringify(trPaneId)})`,
          );
          await delay(80);
        }

        const ensureTrFocusEmulation = async (wc: WebContents): Promise<void> => {
          try {
            if (!wc.debugger.isAttached()) {
              wc.debugger.attach('1.3');
              trFocusEmulationWcs.push(wc);
            }
            await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
          } catch {
            // ignore
          }
        };

        const clickBySelector = async (wc: WebContents, selector: string): Promise<boolean> => {
          const pt = await evaluate<{ x: number; y: number } | null>(
            wc,
            `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          if (!pt) return false;
          wc.focus();
          await delay(20);
          wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          await delay(60);
          return true;
        };

        const clickByTextInSelector = async (
          wc: WebContents,
          selector: string,
          textSubstring: string,
        ): Promise<boolean> => {
          const pt = await evaluate<{ x: number; y: number } | null>(
            wc,
            `(() => {
              const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
              const el = els.find((node) => (node.textContent || '').includes(${JSON.stringify(textSubstring)}));
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          if (!pt) return false;
          wc.focus();
          await delay(20);
          wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          await delay(16);
          wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          await delay(60);
          return true;
        };

        const checkTrPopoverAboveAllPanes = async (): Promise<{
          ok: boolean;
          popoverIdx: number;
          maxPaneIdx: number;
          tiledCount: number;
          floatingCount: number;
        }> => {
          const snap = await getTrState();
          const children = trWin!.window.contentView.children;
          const popoverView = trWin!.topPopoverOverlay.getView();
          const popoverIdx = popoverView ? children.indexOf(popoverView) : -1;
          let maxPaneIdx = -1;
          for (const pane of snap.panes) {
            const hostView = trWin!.paneViews.getHostView(pane.id);
            if (hostView) {
              const idx = children.indexOf(hostView);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
          }
          for (const pane of snap.floatingPanes) {
            const hostView = trWin!.paneViews.getHostView(pane.id);
            if (hostView) {
              const idx = children.indexOf(hostView);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
            const fc = trWin!.floatingChrome.getView(pane.id);
            if (fc) {
              const idx = children.indexOf(fc);
              if (idx > maxPaneIdx) maxPaneIdx = idx;
            }
          }
          return {
            ok:
              popoverIdx > maxPaneIdx &&
              maxPaneIdx > 0 &&
              snap.panes.length >= 1 &&
              snap.floatingPanes.length >= 1,
            popoverIdx,
            maxPaneIdx,
            tiledCount: snap.panes.length,
            floatingCount: snap.floatingPanes.length,
          };
        };

        type CdpDomNode = {
          nodeType?: number;
          nodeName?: string;
          nodeValue?: string;
          attributes?: string[];
          children?: CdpDomNode[];
          shadowRoots?: CdpDomNode[];
        };
        const readCdpAttr = (node: CdpDomNode, name: string): string | null => {
          const attrs = node.attributes;
          if (!Array.isArray(attrs)) return null;
          for (let i = 0; i + 1 < attrs.length; i += 2) {
            if (attrs[i] === name) return attrs[i + 1] ?? '';
          }
          return null;
        };
        const collectCdpText = (node: CdpDomNode): string => {
          if (node.nodeType === 3) return node.nodeValue ?? '';
          let out = '';
          for (const child of node.children ?? []) out += collectCdpText(child);
          return out;
        };
        const inspectClosedPeekTooltipViaCdp = async (
          wc: WebContents,
        ): Promise<{
          hostPresent: boolean;
          closedShadowPresent: boolean;
          cardDisplay: string;
          badgeText: string;
          bodyText: string;
        }> => {
          const docRes = (await wc.debugger.sendCommand('DOM.getDocument', {
            depth: -1,
            pierce: true,
          })) as { root?: CdpDomNode };
          let hostNode: CdpDomNode | null = null;
          const findHost = (node: CdpDomNode | undefined): void => {
            if (!node || hostNode) return;
            if (readCdpAttr(node, 'data-tilde-translation-peek-host') === '1') {
              hostNode = node;
              return;
            }
            for (const child of node.children ?? []) findHost(child);
          };
          findHost(docRes.root);
          if (!hostNode) {
            return {
              hostPresent: false,
              closedShadowPresent: false,
              cardDisplay: '',
              badgeText: '',
              bodyText: '',
            };
          }
          const shadowRoot = (hostNode as CdpDomNode).shadowRoots?.[0];
          let cardDisplay = '';
          let badgeText = '';
          let bodyText = '';
          const walkShadow = (node: CdpDomNode | undefined): void => {
            if (!node) return;
            const cls = readCdpAttr(node, 'class') ?? '';
            if (cls.includes('peek-card')) {
              const styleStr = readCdpAttr(node, 'style') ?? '';
              const m = styleStr.match(/display\s*:\s*([^;]+)/i);
              cardDisplay = m ? m[1]!.trim().toLowerCase() : '';
            }
            if (cls.includes('peek-badge')) {
              badgeText = collectCdpText(node).trim();
            }
            if (cls.includes('peek-body')) {
              bodyText = collectCdpText(node).trim();
            }
            for (const child of node.children ?? []) walkShadow(child);
          };
          walkShadow(shadowRoot);
          return {
            hostPresent: true,
            closedShadowPresent: Boolean(shadowRoot),
            cardDisplay,
            badgeText,
            bodyText,
          };
        };

        const readFixtureDom = (wc: WebContents) =>
          evaluate<{
            heading: string;
            p1: string;
            p2: string;
            inlineCode: string;
            noTranslate: string;
            preBlock: string;
            dynamicP1: string | null;
            bilingualCount: number;
            p1NextBilingual: string | null;
            dynamicNextBilingual: string | null;
            peekHostCount: number;
            peekHostShadowNull: boolean;
          }>(
            wc,
            `(() => {
              const p1 = document.getElementById('tr-p1');
              const dyn1 = document.getElementById('tr-dynamic-p-1');
              const p1Next = p1 && p1.nextElementSibling && p1.nextElementSibling.hasAttribute('data-tilde-translation-bilingual')
                ? (p1.nextElementSibling.textContent || '') : null;
              const dynNext = dyn1 && dyn1.nextElementSibling && dyn1.nextElementSibling.hasAttribute('data-tilde-translation-bilingual')
                ? (dyn1.nextElementSibling.textContent || '') : null;
              const peekHost = document.querySelector('[data-tilde-translation-peek-host="1"]');
              return {
                heading: document.getElementById('tr-heading')?.textContent ?? '',
                p1: p1?.textContent ?? '',
                p2: document.getElementById('tr-p2')?.textContent ?? '',
                inlineCode: document.getElementById('tr-inline-code')?.textContent ?? '',
                noTranslate: document.getElementById('tr-no-translate')?.textContent ?? '',
                preBlock: document.getElementById('tr-pre-block')?.textContent ?? '',
                dynamicP1: dyn1 ? (dyn1.textContent ?? '') : null,
                bilingualCount: document.querySelectorAll('[data-tilde-translation-bilingual]').length,
                p1NextBilingual: p1Next,
                dynamicNextBilingual: dynNext,
                peekHostCount: document.querySelectorAll('[data-tilde-translation-peek-host]').length,
                peekHostShadowNull: peekHost ? peekHost.shadowRoot === null : true,
              };
            })()`,
          );

        await ensureTrFocusEmulation(trChromeWc);
        const trPaneWc = await waitForPaneWebContents(trWin, trPaneId, 6_000);
        if (trPaneWc) {
          await ensureTrFocusEmulation(trPaneWc);
        }

        const fixtureLoaded = Boolean(
          trPaneWc &&
            (await waitForAsync(
              async () =>
                !trPaneWc.isDestroyed() &&
                !trPaneWc.isLoading() &&
                trPaneWc.getURL().startsWith(translateUrl) &&
                (await evaluate<boolean>(
                  trPaneWc,
                  "document.readyState === 'complete' && Boolean(document.getElementById('tr-p1'))",
                )),
              8_000,
              40,
            )),
        );

        const originalDom = fixtureLoaded && trPaneWc ? await readFixtureDom(trPaneWc) : null;

        // 2. Language detection populates `pane.translation.detectedLanguage` and renders header translate button.
        const detectedAndBtnVisible = await waitForAsync(async () => {
          const snap = await getTrState();
          const pane = snap.panes.find((p) => p.id === trPaneId);
          const detected = pane?.translation?.detectedLanguage ?? null;
          if (!detected || !detected.toLowerCase().startsWith('ja')) return false;
          return await evaluate<boolean>(
            trChromeWc,
            "Boolean(document.querySelector('.pane-island.is-active .pane-translate-btn'))",
          );
        }, 8_000, 60);

        const snapAfterDetect = await getTrState();
        const paneAfterDetect = snapAfterDetect.panes.find((p) => p.id === trPaneId);
        trLanguageDetectAndHeaderBtnOk = Boolean(
          fixtureLoaded &&
            detectedAndBtnVisible &&
            paneAfterDetect?.translation?.detectedLanguage?.toLowerCase().startsWith('ja') &&
            snapAfterDetect.panes.length >= 1 &&
            snapAfterDetect.floatingPanes.length >= 1,
        );

        // 3. Trigger translate button via real input (`sendInputEvent`) -> assert `#top-popover`
        //    mounts strictly above ALL tiled and floating pane views and detaches cleanly on close.
        let popoverZDetails: Record<string, unknown> = {};
        let replaceDetails: Record<string, unknown> = {};
        let spaDetails: Record<string, unknown> = {};
        let peekDetails: Record<string, unknown> = {};
        let bilingualOriginalDetails: Record<string, unknown> = {};
        let neverSiteDetails: Record<string, unknown> = {};
        let botGuardDetails: Record<string, unknown> = {};

        if (trLanguageDetectAndHeaderBtnOk && trPaneWc && originalDom) {
          const clickedTrigger1 = await clickBySelector(
            trChromeWc,
            '.pane-island.is-active .pane-translate-btn',
          );
          const popoverMounted1 = await waitForAsync(async () => {
            const snap = await getTrState();
            return Boolean(
              snap.topPopover?.kind === 'translation' && trWin!.topPopoverOverlay.isMounted(),
            );
          }, 6_000, 50);
          const topPopoverWc = trWin.topPopoverOverlay.getWebContents();
          if (topPopoverWc) {
            await ensureTrFocusEmulation(topPopoverWc);
          }
          const popoverDialogRendered = Boolean(
            topPopoverWc &&
              (await waitForAsync(
                async () =>
                  evaluate<boolean>(
                    topPopoverWc,
                    "Boolean(document.querySelector('.tilde-top-popover-translation .tilde-tr-primary-btn'))",
                  ),
                6_000,
                50,
              )),
          );
          const zOrderCheck = await checkTrPopoverAboveAllPanes();

          const clickedClose =
            topPopoverWc && popoverDialogRendered
              ? await clickBySelector(
                  topPopoverWc,
                  '.tilde-top-popover-translation button[aria-label="Close Translation"]',
                )
              : false;
          const detachedOnClose = await waitForAsync(async () => {
            const snap = await getTrState();
            return (
              !trWin!.topPopoverOverlay.isMounted() &&
              (snap.topPopover?.kind === 'none' || !snap.topPopover)
            );
          }, 6_000, 50);

          trPopoverZOrderAndCloseOk = Boolean(
            clickedTrigger1 &&
              popoverMounted1 &&
              popoverDialogRendered &&
              zOrderCheck.ok &&
              clickedClose &&
              detachedOnClose,
          );
          popoverZDetails = {
            clickedTrigger1,
            popoverMounted1,
            popoverDialogRendered,
            zOrderCheck,
            clickedClose,
            detachedOnClose,
          };

          // 4a. Re-open `#top-popover`, click Translate, and verify Replace mode + byte-for-byte
          //     preservation of `<code>`, `<pre>`, and `translate="no"`.
          const clickedTrigger2 = await clickBySelector(
            trChromeWc,
            '.pane-island.is-active .pane-translate-btn',
          );
          const popoverMounted2 = await waitForAsync(async () => {
            const snap = await getTrState();
            return Boolean(
              snap.topPopover?.kind === 'translation' && trWin!.topPopoverOverlay.isMounted(),
            );
          }, 6_000, 50);
          const popWc = trWin.topPopoverOverlay.getWebContents();
          if (popWc) {
            await ensureTrFocusEmulation(popWc);
          }
          const clickedTranslate =
            popWc && popoverMounted2
              ? await clickBySelector(
                  popWc,
                  '.tilde-top-popover-translation .tilde-tr-primary-btn',
                )
              : false;

          const translatedReplaceReady = await waitForAsync(async () => {
            const snap = await getTrState();
            const p = snap.panes.find((candidate) => candidate.id === trPaneId);
            if (p?.translation?.status !== 'translated') return false;
            const dom = await readFixtureDom(trPaneWc);
            return (
              dom.p1 ===
                'This is the first test paragraph written in Japanese. The translation engine translates this sentence into English.' &&
              dom.heading === 'Tilde Native Page Translation Test'
            );
          }, 8_000, 60);

          const replaceDom = await readFixtureDom(trPaneWc);
          trReplaceModeAndExclusionsOk = Boolean(
            clickedTrigger2 &&
              popoverMounted2 &&
              clickedTranslate &&
              translatedReplaceReady &&
              replaceDom.heading === 'Tilde Native Page Translation Test' &&
              replaceDom.p1 !== originalDom.p1 &&
              replaceDom.p2 !== originalDom.p2 &&
              replaceDom.inlineCode === originalDom.inlineCode &&
              replaceDom.preBlock === originalDom.preBlock &&
              replaceDom.noTranslate === originalDom.noTranslate &&
              replaceDom.bilingualCount === 0,
          );
          replaceDetails = {
            clickedTrigger2,
            clickedTranslate,
            translatedReplaceReady,
            replaceDom,
          };

          // Close popover before interacting with live pane DOM.
          if (popWc && trWin.topPopoverOverlay.isMounted()) {
            await clickBySelector(
              popWc,
              '.tilde-top-popover-translation button[aria-label="Close Translation"]',
            );
            await waitForAsync(async () => !trWin!.topPopoverOverlay.isMounted(), 4_000, 40);
          }

          // 4b. Dynamic SPA paragraph appended after translation is auto-translated via MutationObserver.
          const expectedDynamicOriginal =
            'これはボタン操作後に動的に追加された日本語の段落です。ミューテーション監視で自動翻訳されます。';
          const expectedDynamicTranslated =
            'This Japanese paragraph was dynamically appended after the button click and translated automatically via MutationObserver.';
          const clickedAppendSpa = await clickBySelector(trPaneWc, '#tr-append-spa');
          const dynamicTranslatedReady = await waitForAsync(async () => {
            const dom = await readFixtureDom(trPaneWc);
            return dom.dynamicP1 === expectedDynamicTranslated;
          }, 8_000, 60);
          const domAfterSpa = await readFixtureDom(trPaneWc);
          trDynamicSpaMutationOk = Boolean(
            clickedAppendSpa &&
              dynamicTranslatedReady &&
              domAfterSpa.dynamicP1 === expectedDynamicTranslated &&
              domAfterSpa.inlineCode === originalDom.inlineCode &&
              domAfterSpa.preBlock === originalDom.preBlock &&
              domAfterSpa.noTranslate === originalDom.noTranslate,
          );
          spaDetails = {
            clickedAppendSpa,
            dynamicTranslatedReady,
            dynamicP1: domAfterSpa.dynamicP1,
          };

          // 4c. Holding Alt/⌥ over a translated paragraph renders original-text peek tooltip
          //     inside closed Shadow DOM without reverting the page.
          const p1Rect = await evaluate<{ x: number; y: number } | null>(
            trPaneWc,
            `(() => {
              const el = document.getElementById('tr-p1');
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + Math.min(80, r.width / 2)), y: Math.round(r.top + r.height / 2) };
            })()`,
          );
          let peekWhileAlt: Awaited<ReturnType<typeof inspectClosedPeekTooltipViaCdp>> | null =
            null;
          let peekAfterRelease: Awaited<ReturnType<typeof inspectClosedPeekTooltipViaCdp>> | null =
            null;
          let p1TextDuringPeek = '';
          let peekMainWorldShadowNull = false;
          if (p1Rect) {
            trPaneWc.focus();
            await delay(20);
            trPaneWc.sendInputEvent({ type: 'mouseMove', x: p1Rect.x, y: p1Rect.y });
            await delay(20);
            trPaneWc.sendInputEvent({ type: 'keyDown', keyCode: 'Alt', modifiers: ['alt'] });
            await delay(20);
            trPaneWc.sendInputEvent({
              type: 'mouseMove',
              x: p1Rect.x,
              y: p1Rect.y,
              modifiers: ['alt'],
            });
            await waitForAsync(async () => {
              const dom = await readFixtureDom(trPaneWc);
              return dom.peekHostCount === 1;
            }, 3_000, 40);
            peekWhileAlt = await inspectClosedPeekTooltipViaCdp(trPaneWc);
            const duringPeekDom = await readFixtureDom(trPaneWc);
            p1TextDuringPeek = duringPeekDom.p1;
            peekMainWorldShadowNull = duringPeekDom.peekHostShadowNull;

            trPaneWc.sendInputEvent({ type: 'keyUp', keyCode: 'Alt' });
            await delay(20);
            trPaneWc.sendInputEvent({ type: 'mouseMove', x: p1Rect.x, y: p1Rect.y });
            await delay(60);
            peekAfterRelease = await inspectClosedPeekTooltipViaCdp(trPaneWc);
          }
          trAltHoverPeekTooltipOk = Boolean(
            peekWhileAlt &&
              peekWhileAlt.hostPresent &&
              peekWhileAlt.closedShadowPresent &&
              peekWhileAlt.cardDisplay === 'block' &&
              peekWhileAlt.badgeText === 'JA' &&
              peekWhileAlt.bodyText === originalDom.p1 &&
              peekMainWorldShadowNull &&
              p1TextDuringPeek ===
                'This is the first test paragraph written in Japanese. The translation engine translates this sentence into English.' &&
              peekAfterRelease &&
              peekAfterRelease.cardDisplay === 'none',
          );
          peekDetails = {
            peekWhileAlt,
            peekAfterRelease,
            p1TextDuringPeek,
            peekMainWorldShadowNull,
          };

          // 4d. Switch to Bilingual (renders original + translated simultaneously),
          //     then click Show Original (restores exact original DOM cleanly).
          const reopenedForBilingual = await clickBySelector(
            trChromeWc,
            '.pane-island.is-active .pane-translate-btn',
          );
          await waitForAsync(
            async () =>
              Boolean(
                trWin!.topPopoverOverlay.isMounted() &&
                  (await getTrState()).topPopover?.kind === 'translation',
              ),
            6_000,
            40,
          );
          const popWc2 = trWin.topPopoverOverlay.getWebContents();
          if (popWc2) {
            await ensureTrFocusEmulation(popWc2);
          }
          const clickedBilingual = popWc2
            ? await clickByTextInSelector(
                popWc2,
                '.tilde-top-popover-translation .tilde-tr-segmented button',
                'Bilingual',
              )
            : false;
          const bilingualApplied = await waitForAsync(async () => {
            const dom = await readFixtureDom(trPaneWc);
            return (
              dom.p1 === originalDom.p1 &&
              dom.p1NextBilingual ===
                'This is the first test paragraph written in Japanese. The translation engine translates this sentence into English.' &&
              dom.dynamicP1 === expectedDynamicOriginal &&
              dom.dynamicNextBilingual === expectedDynamicTranslated
            );
          }, 6_000, 50);
          const bilingualDom = await readFixtureDom(trPaneWc);

          const clickedShowOriginal = popWc2
            ? await clickByTextInSelector(
                popWc2,
                '.tilde-top-popover-translation .tilde-tr-primary-btn',
                'Show Original',
              )
            : false;
          const revertedToOriginal = await waitForAsync(async () => {
            const snap = await getTrState();
            const p = snap.panes.find((candidate) => candidate.id === trPaneId);
            if (p?.translation?.status !== 'idle') return false;
            const dom = await readFixtureDom(trPaneWc);
            return dom.bilingualCount === 0 && dom.peekHostCount === 0 && dom.p1 === originalDom.p1;
          }, 6_000, 50);
          const restoredDom = await readFixtureDom(trPaneWc);

          trBilingualAndShowOriginalOk = Boolean(
            reopenedForBilingual &&
              clickedBilingual &&
              bilingualApplied &&
              bilingualDom.bilingualCount >= 3 &&
              bilingualDom.inlineCode === originalDom.inlineCode &&
              bilingualDom.preBlock === originalDom.preBlock &&
              bilingualDom.noTranslate === originalDom.noTranslate &&
              clickedShowOriginal &&
              revertedToOriginal &&
              restoredDom.heading === originalDom.heading &&
              restoredDom.p1 === originalDom.p1 &&
              restoredDom.p2 === originalDom.p2 &&
              restoredDom.inlineCode === originalDom.inlineCode &&
              restoredDom.preBlock === originalDom.preBlock &&
              restoredDom.noTranslate === originalDom.noTranslate &&
              restoredDom.dynamicP1 === expectedDynamicOriginal &&
              restoredDom.bilingualCount === 0 &&
              restoredDom.peekHostCount === 0,
          );
          bilingualOriginalDetails = {
            reopenedForBilingual,
            clickedBilingual,
            bilingualApplied,
            bilingualDom,
            clickedShowOriginal,
            revertedToOriginal,
            restoredDom,
          };

          // 4f. Zero main-world prototype tampering (BotGuard safety invariant) right after full
          //     translation + MutationObserver + Alt peek + Bilingual + Show Original cycle.
          const protoProbe = await evaluate<{
            appendChildNative: boolean;
            insertAdjacentNative: boolean;
            attachShadowNative: boolean;
            mutationObserverNative: boolean;
            intersectionObserverNative: boolean;
            nodeProtoExtraSymbols: number;
            elementProtoExtraSymbols: number;
            htmlElementProtoExtraSymbols: number;
            hasTildeGlobal: boolean;
            hasTranslationGlobal: boolean;
            leakedTranslationAttrs: number;
          }>(
            trPaneWc,
            `(() => ({
              appendChildNative: Function.prototype.toString.call(Node.prototype.appendChild).includes('[native code]'),
              insertAdjacentNative: Function.prototype.toString.call(Element.prototype.insertAdjacentElement).includes('[native code]'),
              attachShadowNative: Function.prototype.toString.call(Element.prototype.attachShadow).includes('[native code]'),
              mutationObserverNative: Function.prototype.toString.call(window.MutationObserver).includes('[native code]'),
              intersectionObserverNative: Function.prototype.toString.call(window.IntersectionObserver).includes('[native code]'),
              nodeProtoExtraSymbols: Object.getOwnPropertySymbols(Node.prototype).filter((s) => s !== Symbol.toStringTag).length,
              elementProtoExtraSymbols: Object.getOwnPropertySymbols(Element.prototype).filter((s) => s !== Symbol.toStringTag && s !== Symbol.unscopables).length,
              htmlElementProtoExtraSymbols: Object.getOwnPropertySymbols(HTMLElement.prototype).filter((s) => s !== Symbol.toStringTag).length,
              hasTildeGlobal: 'tilde' in window,
              hasTranslationGlobal: '__tildeTranslation' in window,
              leakedTranslationAttrs: document.querySelectorAll('[data-tilde-translation-bilingual], [data-tilde-translation-peek-host]').length,
            }))()`,
          );
          trBotGuardPrototypeCleanOk = Boolean(
            protoProbe.appendChildNative &&
              protoProbe.insertAdjacentNative &&
              protoProbe.attachShadowNative &&
              protoProbe.mutationObserverNative &&
              protoProbe.intersectionObserverNative &&
              protoProbe.nodeProtoExtraSymbols === 0 &&
              protoProbe.elementProtoExtraSymbols === 0 &&
              protoProbe.htmlElementProtoExtraSymbols === 0 &&
              protoProbe.hasTildeGlobal === false &&
              protoProbe.hasTranslationGlobal === false &&
              protoProbe.leakedTranslationAttrs === 0,
          );
          botGuardDetails = protoProbe;

          // 4e. Never translate this site persists to settings and hides the prompt on reload.
          if (!trWin.topPopoverOverlay.isMounted()) {
            await clickBySelector(trChromeWc, '.pane-island.is-active .pane-translate-btn');
            await waitForAsync(async () => trWin!.topPopoverOverlay.isMounted(), 4_000, 40);
          }
          const popWc3 = trWin.topPopoverOverlay.getWebContents();
          if (popWc3) {
            await ensureTrFocusEmulation(popWc3);
          }
          const clickedNeverSite = popWc3
            ? await clickByTextInSelector(
                popWc3,
                '.tilde-top-popover-translation .tilde-tr-footer-btn',
                'Never translate this site',
              )
            : false;
          const closedAfterNever = await waitForAsync(
            async () => !trWin!.topPopoverOverlay.isMounted(),
            6_000,
            40,
          );
          const persistedInStore = trSettingsStore
            .get()
            .translation.neverTranslateSites.includes(siteHost);
          const settingsDiskRaw = existsSync(trSettingsStore.filePath)
            ? readFileSync(trSettingsStore.filePath, 'utf8')
            : '';
          const persistedOnDisk = settingsDiskRaw.includes(siteHost);
          const headerBtnHiddenNow = await waitForAsync(
            async () =>
              await evaluate<boolean>(
                trChromeWc,
                "!document.querySelector('.pane-island.is-active .pane-translate-btn')",
              ),
            4_000,
            40,
          );

          // Reload the pane and confirm detection finishes while the translate prompt stays hidden.
          const reloadDonePromise = new Promise<void>((resolve) => {
            const timer = setTimeout(() => resolve(), 6_000);
            trPaneWc.once('did-finish-load', () => {
              clearTimeout(timer);
              resolve();
            });
          });
          await evaluate<void>(
            trChromeWc,
            `window.tilde.reloadPane(${JSON.stringify(trPaneId)})`,
          );
          await reloadDonePromise;
          await trWin.detectPaneLanguage(trPaneId);
          await delay(350);

          const snapAfterReload = await getTrState();
          const paneAfterReload = snapAfterReload.panes.find((p) => p.id === trPaneId);
          const headerBtnHiddenAfterReload = await evaluate<boolean>(
            trChromeWc,
            "!document.querySelector('.pane-island.is-active .pane-translate-btn')",
          );

          trNeverTranslateSitePersistsOk = Boolean(
            clickedNeverSite &&
              closedAfterNever &&
              persistedInStore &&
              persistedOnDisk &&
              headerBtnHiddenNow &&
              paneAfterReload?.translation?.siteNeverTranslate === true &&
              headerBtnHiddenAfterReload,
          );
          neverSiteDetails = {
            siteHost,
            clickedNeverSite,
            closedAfterNever,
            persistedInStore,
            persistedOnDisk,
            headerBtnHiddenNow,
            siteNeverTranslateAfterReload: paneAfterReload?.translation?.siteNeverTranslate ?? null,
            detectedAfterReload: paneAfterReload?.translation?.detectedLanguage ?? null,
            headerBtnHiddenAfterReload,
          };
        }

        translationReport = {
          helperSelfTest: {
            ok: trHelperSelfTestOk,
            selfTest,
            nativeDetectLang,
            nativeAvailabilityStatus,
            nativeLiveTranslateChecked,
            nativeLiveTranslateOk,
            nativeLiveTranslateOutput,
          },
          languageDetectAndHeaderBtn: {
            ok: trLanguageDetectAndHeaderBtnOk,
            detectedLanguage: paneAfterDetect?.translation?.detectedLanguage ?? null,
          },
          popoverZOrderAndClose: { ok: trPopoverZOrderAndCloseOk, ...popoverZDetails },
          replaceModeAndExclusions: { ok: trReplaceModeAndExclusionsOk, ...replaceDetails },
          dynamicSpaMutation: { ok: trDynamicSpaMutationOk, ...spaDetails },
          altHoverPeekTooltip: { ok: trAltHoverPeekTooltipOk, ...peekDetails },
          bilingualAndShowOriginal: {
            ok: trBilingualAndShowOriginalOk,
            ...bilingualOriginalDetails,
          },
          neverTranslateSitePersists: {
            ok: trNeverTranslateSitePersistsOk,
            ...neverSiteDetails,
          },
          botGuardPrototypeClean: { ok: trBotGuardPrototypeCleanOk, ...botGuardDetails },
        };
      } catch (error) {
        notes.push(`Translation E2E suite failed: ${String(error)}`);
      } finally {
        for (const wc of trFocusEmulationWcs) {
          try {
            if (!wc.isDestroyed() && wc.debugger.isAttached()) {
              await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
                enabled: false,
              });
              wc.debugger.detach();
            }
          } catch {
            // ignore
          }
        }
        if (trWin) {
          translationE2eDiagnostics.consoleErrors.push(
            ...trWin.diagnostics.consoleErrors,
            ...trWin.topPopoverOverlay.diagnostics.consoleErrors,
          );
          translationE2eDiagnostics.pageCrashes.push(
            ...trWin.diagnostics.pageCrashes,
            ...trWin.topPopoverOverlay.diagnostics.pageCrashes,
          );
          translationE2eDiagnostics.loadFailures.push(
            ...trWin.diagnostics.loadFailures,
            ...trWin.topPopoverOverlay.diagnostics.loadFailures,
          );
          try {
            if (!trWin.window.isDestroyed()) {
              trWin.window.destroy();
            }
          } catch {
            // ignore
          }
        }
        setActiveMainWindow(previousMainWinForTr);
        try {
          trSettingsUnsub?.();
        } catch {
          // ignore
        }
        try {
          trService?.dispose();
        } catch {
          // ignore
        }
        try {
          trNativeHelper?.dispose();
        } catch {
          // ignore
        }
        try {
          trSettingsStore?.dispose();
        } catch {
          // ignore
        }
        try {
          rmSync(trDataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      endSuite('translation', trT0);
    }

    // -------------------------------------------------------------------------
    // Live Electron E2E: Settings -> Appearance -> Tab bar (`Top` | `Side` | `Hidden`)
    // Immediate Effect, Traffic-Light Sync, Multi-Window Sync, Divergence Edge Case,
    // and Sibling Appearance Settings (Auto-hide pane titlebars, Default zoom, Reduced motion)
    // -------------------------------------------------------------------------
    if (hasSuite('settings')) {
    const appearanceT0 = beginSuite('settings');
    const appearanceDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-appearance-'));
    let appearanceSettingsStore: SettingsStore | null = null;
    let appearanceWindow1: MainWindow | null = null;
    let appearanceWindow2: MainWindow | null = null;
    try {
      log('e2e: Settings -> Appearance -> Tab bar live clicks, divergence edge case, and sibling settings');
      appearanceSettingsStore = createSettingsStore({ dataDir: appearanceDataDir, log });

      const appearanceController1 = createTilingCoreWorkspaceController({
        initialUrl: 'about:blank',
      });
      for (const pane of appearanceController1.getSnapshot().panes) {
        appearanceController1.navigatePane(pane.id, 'about:blank');
      }
      const appearanceController2 = createTilingCoreWorkspaceController({
        initialUrl: 'about:blank',
      });
      for (const pane of appearanceController2.getSnapshot().panes) {
        appearanceController2.navigatePane(pane.id, 'about:blank');
      }

      appearanceWindow1 = new MainWindow({
        controller: appearanceController1,
        preloadPath: options.preloadPath,
        overlayPreloadPath: options.overlayPreloadPath,
        commandPreloadPath: options.commandPreloadPath,
        panePreloadPath: options.panePreloadPath,
        userAgent: drm.userAgent,
        settingsStore: appearanceSettingsStore,
        show: false,
        animateLayout: false,
        log,
      });
      appearanceWindow2 = new MainWindow({
        controller: appearanceController2,
        preloadPath: options.preloadPath,
        overlayPreloadPath: options.overlayPreloadPath,
        commandPreloadPath: options.commandPreloadPath,
        panePreloadPath: options.panePreloadPath,
        userAgent: drm.userAgent,
        settingsStore: appearanceSettingsStore,
        show: false,
        animateLayout: false,
        log,
      });
      setActiveMainWindow(appearanceWindow1);
      await withTimeout(appearanceWindow1.chromeReady, 8000, undefined);
      await withTimeout(appearanceWindow2.chromeReady, 8000, undefined);

      const appChromeWc1 = appearanceWindow1.chromeView.webContents;
      const appChromeWc2 = appearanceWindow2.chromeView.webContents;
      await waitForAsync(
        async () =>
          (await evaluate<string>(appChromeWc1, 'typeof window.tilde')) === 'object' &&
          (await evaluate<number>(appChromeWc1, "document.querySelectorAll('.pane-island').length")) > 0 &&
          (await evaluate<string>(appChromeWc2, 'typeof window.tilde')) === 'object',
        6000,
        50,
      );

      const getAppState1 = async (): Promise<WorkspaceSnapshot> =>
        evaluate<WorkspaceSnapshot>(appChromeWc1, 'window.tilde.getState()');
      const getAppState2 = async (): Promise<WorkspaceSnapshot> =>
        evaluate<WorkspaceSnapshot>(appChromeWc2, 'window.tilde.getState()');
      const readPersistedAppearance = (): Record<string, unknown> | null => {
        if (!existsSync(appearanceSettingsStore!.filePath)) return null;
        try {
          const parsed = JSON.parse(readFileSync(appearanceSettingsStore!.filePath, 'utf8'));
          return parsed && typeof parsed.appearance === 'object'
            ? (parsed.appearance as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      };

      // Open Settings -> Appearance and verify #settings mounts strictly above live panes.
      await evaluate<void>(appChromeWc1, "window.tilde.openSettings('appearance')");
      const appSettingsView = appearanceWindow1.settingsOverlay.getView();
      const appSettingsWc = appearanceWindow1.settingsOverlay.getWebContents();
      const appSettingsReady = Boolean(
        appSettingsView &&
          appSettingsWc &&
          !appSettingsWc.isDestroyed() &&
          (await waitForAsync(
            async () =>
              evaluate<boolean>(
                appSettingsWc,
                `Boolean(document.querySelector('[aria-label="Default tab bar mode"] [data-segment-value="side"]'))`,
              ),
            5000,
            50,
          )),
      );
      const appSettingsChildren = appearanceWindow1.window.contentView.children;
      const appSettingsAbovePanes = Boolean(
        appSettingsView &&
          appSettingsChildren[appSettingsChildren.length - 1] === appSettingsView,
      );

      const clickSettingsControlReal = async (selector: string): Promise<boolean> => {
        if (!appSettingsWc || appSettingsWc.isDestroyed()) return false;
        const point = await evaluate<{ x: number; y: number } | null>(
          appSettingsWc,
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
        );
        if (!point) return false;
        appSettingsWc.focus();
        appSettingsWc.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
        await delay(16);
        appSettingsWc.sendInputEvent({
          type: 'mouseDown',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
        await delay(16);
        appSettingsWc.sendInputEvent({
          type: 'mouseUp',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
        return true;
      };

      // 1. Click Side -> Hidden -> Top via real sendInputEvent mouse clicks in #settings.
      const clickedSide = await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="side"]',
      );
      const sideApplied =
        clickedSide &&
        (await waitForAsync(
          async () =>
            (await getAppState1()).tabBarMode === 'side' &&
            (await getAppState2()).tabBarMode === 'side',
          4000,
          30,
        ));
      const sideSnap1 = await getAppState1();
      const sideSnap2 = await getAppState2();
      const sideDisk = readPersistedAppearance();
      const sideTrafficOk =
        !windowButtonVisibilityAvailable || appearanceWindow1.trafficLightVisible === true;
      const sideGeometryOk =
        sideSnap1.sidebarRect.width > 0 && sideSnap1.workspaceRect.x >= sideSnap1.sidebarRect.width;

      const clickedHidden = await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="hidden"]',
      );
      const hiddenApplied =
        clickedHidden &&
        (await waitForAsync(
          async () =>
            (await getAppState1()).tabBarMode === 'hidden' &&
            (await getAppState2()).tabBarMode === 'hidden',
          4000,
          30,
        ));
      const hiddenSnap1 = await getAppState1();
      const hiddenSnap2 = await getAppState2();
      const hiddenDisk = readPersistedAppearance();
      const hiddenTrafficOk =
        !windowButtonVisibilityAvailable || appearanceWindow1.trafficLightVisible === false;
      const hiddenGeometryOk =
        hiddenSnap1.topBarRect.height === 0 && hiddenSnap1.sidebarRect.width === 0;

      const clickedTop = await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="top"]',
      );
      const topApplied =
        clickedTop &&
        (await waitForAsync(
          async () =>
            (await getAppState1()).tabBarMode === 'top' &&
            (await getAppState2()).tabBarMode === 'top',
          4000,
          30,
        ));
      const topSnap1 = await getAppState1();
      const topSnap2 = await getAppState2();
      const topDisk = readPersistedAppearance();
      const topTrafficOk =
        !windowButtonVisibilityAvailable || appearanceWindow1.trafficLightVisible === true;
      const topGeometryOk =
        topSnap1.topBarRect.height > 0 && topSnap1.sidebarRect.width === 0;

      appearanceSettingsTabBarLiveOk = Boolean(
        appSettingsReady &&
          appSettingsAbovePanes &&
          sideApplied &&
          sideSnap1.tabBarMode === 'side' &&
          sideSnap2.tabBarMode === 'side' &&
          sideTrafficOk &&
          sideGeometryOk &&
          sideDisk?.defaultTabBarMode === 'side' &&
          hiddenApplied &&
          hiddenSnap1.tabBarMode === 'hidden' &&
          hiddenSnap2.tabBarMode === 'hidden' &&
          hiddenTrafficOk &&
          hiddenGeometryOk &&
          hiddenDisk?.defaultTabBarMode === 'hidden' &&
          topApplied &&
          topSnap1.tabBarMode === 'top' &&
          topSnap2.tabBarMode === 'top' &&
          topTrafficOk &&
          topGeometryOk &&
          topDisk?.defaultTabBarMode === 'top',
      );

      // 2. Divergence edge case: settings.json already stores 'top', while live window
      //    diverged via setTabBarMode('side') and via toggleTabBar() ('hidden').
      //    Clicking 'Top' in Settings must still immediately apply 'top' to the live window.
      await evaluate<void>(appChromeWc1, "window.tilde.setTabBarMode('side')");
      const divergedToSide = await waitForAsync(
        async () => (await getAppState1()).tabBarMode === 'side',
        2000,
        30,
      );
      const storedStillTopBeforeSideClick = readPersistedAppearance()?.defaultTabBarMode === 'top';
      const clickedTopFromDivergedSide = await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="top"]',
      );
      const recoveredFromDivergedSide =
        clickedTopFromDivergedSide &&
        (await waitForAsync(async () => (await getAppState1()).tabBarMode === 'top', 4000, 30));

      await evaluate<void>(appChromeWc1, 'window.tilde.toggleTabBar()');
      const divergedToHidden = await waitForAsync(
        async () => (await getAppState1()).tabBarMode === 'hidden',
        2000,
        30,
      );
      const hiddenTrafficDuringDiverge =
        !windowButtonVisibilityAvailable || appearanceWindow1.trafficLightVisible === false;
      const clickedTopFromDivergedHidden = await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="top"]',
      );
      const recoveredFromDivergedHidden =
        clickedTopFromDivergedHidden &&
        (await waitForAsync(async () => (await getAppState1()).tabBarMode === 'top', 4000, 30));
      const topTrafficAfterDivergeRecover =
        !windowButtonVisibilityAvailable || appearanceWindow1.trafficLightVisible === true;

      appearanceSettingsTabBarDivergenceOk = Boolean(
        divergedToSide &&
          storedStillTopBeforeSideClick &&
          recoveredFromDivergedSide &&
          divergedToHidden &&
          hiddenTrafficDuringDiverge &&
          recoveredFromDivergedHidden &&
          topTrafficAfterDivergeRecover,
      );

      // 3. Sibling Appearance settings: Auto-hide pane titlebars (live + divergence),
      //    Default page zoom (live pane zoom + reset), Reduced motion (live dataset),
      //    and resetSettings() restoring every Appearance setting immediately.
      const clickedAutoHideOff = await clickSettingsControlReal(
        '[aria-label="Auto-hide pane titlebars"]',
      );
      const autoHideOffOk =
        clickedAutoHideOff &&
        (await waitForAsync(
          async () =>
            (await getAppState1()).paneHeaderAutoHide === false &&
            (await getAppState2()).paneHeaderAutoHide === false,
          4000,
          30,
        ));
      // Diverge win1 via shortcut toggle back to true while settings.json stores false,
      // then click the switch in Settings and confirm it immediately pins again.
      await evaluate<void>(appChromeWc1, 'window.tilde.togglePaneHeaderAutoHide()');
      const autoHideDivergedOk = await waitForAsync(
        async () => (await getAppState1()).paneHeaderAutoHide === true,
        2000,
        30,
      );
      const clickedAutoHideDiverged = await clickSettingsControlReal(
        '[aria-label="Auto-hide pane titlebars"]',
      );
      const autoHideDivergedRecoveredOk =
        clickedAutoHideDiverged &&
        (await waitForAsync(
          async () => (await getAppState1()).paneHeaderAutoHide === false,
          4000,
          30,
        ));

      // Default page zoom: update to 1.25 and verify live pane zoom updates immediately.
      const zoomPaneId = (await getAppState1()).activePaneId;
      await evaluate<TildeSettings>(
        appChromeWc1,
        'window.tilde.updateSettings({ defaultZoomLevel: 1.25 })',
      );
      const zoomAppliedOk = await waitForAsync(async () => {
        const snap = await getAppState1();
        const pane = snap.panes.find((p) => p.id === zoomPaneId);
        const wc = appearanceWindow1!.paneViews.getWebContents(zoomPaneId);
        return Boolean(
          pane &&
            Math.abs((pane.zoomLevel ?? 1) - 1.25) < 0.02 &&
            wc &&
            Math.abs(wc.getZoomFactor() - 1.25) < 0.05,
        );
      }, 4000, 40);

      // Reduced motion: click switch via sendInputEvent and verify both chromeView & #settings.
      const clickedReducedMotion = await clickSettingsControlReal('[aria-label="Reduced motion"]');
      const reducedMotionAppliedOk =
        clickedReducedMotion &&
        (await waitForAsync(
          async () =>
            (await evaluate<string>(
              appChromeWc1,
              "document.documentElement.dataset.reducedMotion || ''",
            )) === 'true' &&
            Boolean(
              appSettingsWc &&
                (await evaluate<string>(
                  appSettingsWc,
                  "document.documentElement.dataset.reducedMotion || ''",
                )) === 'true',
            ),
          4000,
          40,
        ));

      // Also switch tab bar to 'side' before resetSettings() so reset verifies all 4 at once.
      await clickSettingsControlReal(
        '[aria-label="Default tab bar mode"] [data-segment-value="side"]',
      );
      await waitForAsync(async () => (await getAppState1()).tabBarMode === 'side', 3000, 30);
      await evaluate<TildeSettings>(appChromeWc1, 'window.tilde.resetSettings()');
      const resetAllAppearanceOk = await waitForAsync(async () => {
        const s1 = await getAppState1();
        const s2 = await getAppState2();
        const pane = s1.panes.find((p) => p.id === zoomPaneId);
        const wc = appearanceWindow1!.paneViews.getWebContents(zoomPaneId);
        const rmChrome = await evaluate<string>(
          appChromeWc1,
          "document.documentElement.dataset.reducedMotion || ''",
        );
        return Boolean(
          s1.tabBarMode === 'top' &&
            s2.tabBarMode === 'top' &&
            s1.paneHeaderAutoHide === true &&
            s2.paneHeaderAutoHide === true &&
            pane &&
            Math.abs((pane.zoomLevel ?? 1) - 1.0) < 0.02 &&
            wc &&
            Math.abs(wc.getZoomFactor() - 1.0) < 0.05 &&
            rmChrome === '',
        );
      }, 4000, 40);

      await evaluate<void>(appChromeWc1, 'window.tilde.closeSettings()');
      await delay(50);

      appearanceSettingsSiblingsLiveOk = Boolean(
        autoHideOffOk &&
          autoHideDivergedOk &&
          autoHideDivergedRecoveredOk &&
          zoomAppliedOk &&
          reducedMotionAppliedOk &&
          resetAllAppearanceOk,
      );

      appearanceSettingsReport = {
        tabBarLiveOk: appearanceSettingsTabBarLiveOk,
        tabBarDivergenceOk: appearanceSettingsTabBarDivergenceOk,
        siblingsLiveOk: appearanceSettingsSiblingsLiveOk,
        appSettingsReady,
        appSettingsAbovePanes,
        sideApplied,
        sideTrafficOk,
        sideGeometryOk,
        hiddenApplied,
        hiddenTrafficOk,
        hiddenGeometryOk,
        topApplied,
        topTrafficOk,
        topGeometryOk,
        divergedToSide,
        storedStillTopBeforeSideClick,
        recoveredFromDivergedSide,
        divergedToHidden,
        hiddenTrafficDuringDiverge,
        recoveredFromDivergedHidden,
        topTrafficAfterDivergeRecover,
        autoHideOffOk,
        autoHideDivergedOk,
        autoHideDivergedRecoveredOk,
        zoomAppliedOk,
        reducedMotionAppliedOk,
        resetAllAppearanceOk,
      };
    } catch (error) {
      notes.push(`appearance settings E2E failed: ${String(error)}`);
    } finally {
      const collectAppearanceDiag = (target: MainWindow | null): void => {
        if (!target) return;
        appearanceE2eDiagnostics.consoleErrors.push(
          ...target.diagnostics.consoleErrors,
          ...target.settingsOverlay.diagnostics.consoleErrors,
        );
        appearanceE2eDiagnostics.pageCrashes.push(
          ...target.diagnostics.pageCrashes,
          ...target.settingsOverlay.diagnostics.pageCrashes,
        );
        appearanceE2eDiagnostics.loadFailures.push(
          ...target.diagnostics.loadFailures,
          ...target.settingsOverlay.diagnostics.loadFailures,
        );
      };
      collectAppearanceDiag(appearanceWindow1);
      collectAppearanceDiag(appearanceWindow2);
      try {
        if (appearanceWindow2 && !appearanceWindow2.window.isDestroyed()) {
          appearanceWindow2.window.destroy();
        }
      } catch {
        // ignore
      }
      try {
        if (appearanceWindow1 && !appearanceWindow1.window.isDestroyed()) {
          appearanceWindow1.window.destroy();
        }
      } catch {
        // ignore
      }
      try {
        appearanceSettingsStore?.dispose();
      } catch {
        // ignore
      }
      try {
        rmSync(appearanceDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
      endSuite('settings', appearanceT0);
    }

    try {
      gpuFeatureStatus = app.getGPUFeatureStatus() as unknown as Record<string, unknown>;
    } catch {
      gpuFeatureStatus = null;
    }

    await delay(200);
    if (!overlayCreated && mainWindow) {
      const overlayWinNow = mainWindow.overlay.getWindow();
      overlayCreated = overlayWinNow !== null && !overlayWinNow.isDestroyed();
      if (overlayWinNow && overlayCreated) {
        overlayIgnoreMouseEventsAvailable =
          typeof (overlayWinNow as unknown as { setIgnoreMouseEvents?: unknown })
            .setIgnoreMouseEvents === 'function';
        const overlayBounds = overlayWinNow.getBounds();
        overlayWidth = overlayBounds.width;
        overlayHeight = overlayBounds.height;
        notes.push(
          `Overlay child BrowserWindow created (transparent, hasShadow=false, focusable=false, resizable=false, movable=false, skipTaskbar=true, click-through at rest and input shield while dragging); bounds ${overlayWidth}x${overlayHeight} vs main content ${mainContentWidth}x${mainContentHeight}.`,
        );
      }
    }
  } finally {
    if (!primaryDiagnosticsCaptured && mainWindow) {
      shellDiagnostics = {
        consoleErrors: [...mainWindow.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.diagnostics.loadFailures],
      };
      overlayDiagnostics = {
        consoleErrors: [...mainWindow.overlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.overlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.overlay.diagnostics.loadFailures],
      };
      commandDiagnostics = {
        consoleErrors: [...mainWindow.commandBar.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.commandBar.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.commandBar.diagnostics.loadFailures],
      };
      findBarDiagnostics = {
        consoleErrors: [...findBarDiag.consoleErrors],
        pageCrashes: [...findBarDiag.pageCrashes],
        loadFailures: [...findBarDiag.loadFailures],
      };
      extensionPopupDiagnostics = {
        consoleErrors: [...mainWindow.extensionPopup.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.extensionPopup.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.extensionPopup.diagnostics.loadFailures],
      };
      settingsDiagnostics = {
        consoleErrors: [...mainWindow.settingsOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.settingsOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.settingsOverlay.diagnostics.loadFailures],
      };
      topPopoverDiagnostics = {
        consoleErrors: [...mainWindow.topPopoverOverlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.topPopoverOverlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.topPopoverOverlay.diagnostics.loadFailures],
      };
    }
    if (!reloadedDiagnosticsCaptured && reloadedWindow) {
      reloadedShellDiagnostics = {
        consoleErrors: [...reloadedWindow.diagnostics.consoleErrors],
        pageCrashes: [...reloadedWindow.diagnostics.pageCrashes],
        loadFailures: [...reloadedWindow.diagnostics.loadFailures],
      };
    }
    app.off('window-all-closed', preventAutoQuit);
    setActiveMainWindow(null);
    try {
      if (reloadedWindow) {
        const windowToDestroy = reloadedWindow.window;
        if (!windowToDestroy.isDestroyed()) windowToDestroy.destroy();
      }
    } catch {
      // ignore
    }
    try {
      if (mainWindow) {
        const windowToDestroy = mainWindow.window;
        if (!windowToDestroy.isDestroyed()) windowToDestroy.destroy();
      }
    } catch {
      // ignore
    }
    try {
      detachPermissionSession?.();
      permissionManager?.dispose();
      permissionsStore?.dispose();
      settingsStore?.dispose();
      siteDataManager = null;
      workspaceStore?.dispose();
      browsingStore?.dispose();
      extensionManager?.dispose();
      reloadedWorkspaceStore?.dispose();
      reloadedBrowsingStore?.dispose();
      reloadedSettingsStore?.dispose();
    } catch {
      // ignore
    }
    try {
      localServer?.close();
    } catch {
      // ignore
    }
    if (previousTildeDataDir === undefined) {
      delete process.env.TILDE_DATA_DIR;
    } else {
      process.env.TILDE_DATA_DIR = previousTildeDataDir;
    }
    try {
      rmSync(tempDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      unlinkSync(tempHtml);
    } catch {
      // ignore
    }
  }

  // Build suite-scoped checks & concise report (never dump skipped suite flags).
  const checks: Record<string, boolean> = {};
  const details: Record<string, unknown> = {};
  const activeDiagEntries: Array<[string, RendererDiagnosticsSnapshot]> = [];

  if (needsMainWindow) {
    activeDiagEntries.push(
      ['shell', shellDiagnostics],
      ['overlay', overlayDiagnostics],
      ['command', commandDiagnostics],
      ['findBar', findBarDiagnostics],
      ['extensionPopup', extensionPopupDiagnostics],
      ['settings', settingsDiagnostics],
      ['topPopover', topPopoverDiagnostics],
    );
    checks.chromeConsoleClean = shellDiagnostics.consoleErrors.length === 0;
    checks.chromeNoPageCrash = shellDiagnostics.pageCrashes.length === 0;
    if (hasSuite('core') || hasSuite('drag-drop')) {
      checks.overlayConsoleClean = overlayDiagnostics.consoleErrors.length === 0;
      checks.overlayNoPageCrash = overlayDiagnostics.pageCrashes.length === 0;
    }
    if (hasSuite('command-bar') || hasSuite('browsing') || hasSuite('autocomplete')) {
      checks.commandConsoleClean = commandDiagnostics.consoleErrors.length === 0;
      checks.commandNoPageCrash = commandDiagnostics.pageCrashes.length === 0;
    }
    if (hasSuite('browsing')) {
      checks.findBarConsoleClean = findBarDiagnostics.consoleErrors.length === 0;
      checks.findBarNoPageCrash = findBarDiagnostics.pageCrashes.length === 0;
      checks.reloadedShellConsoleClean = reloadedShellDiagnostics.consoleErrors.length === 0;
      checks.reloadedShellNoPageCrash = reloadedShellDiagnostics.pageCrashes.length === 0;
      activeDiagEntries.push(['reloadedShell', reloadedShellDiagnostics]);
    }
    if (hasSuite('extensions')) {
      checks.extensionPopupConsoleClean = extensionPopupDiagnostics.consoleErrors.length === 0;
      checks.extensionPopupNoPageCrash = extensionPopupDiagnostics.pageCrashes.length === 0;
    }
    if (hasSuite('overlays') || hasSuite('settings')) {
      checks.settingsConsoleClean = settingsDiagnostics.consoleErrors.length === 0;
      checks.settingsNoPageCrash = settingsDiagnostics.pageCrashes.length === 0;
    }
    if (hasSuite('overlays') || hasSuite('autocomplete') || hasSuite('settings')) {
      checks.topPopoverConsoleClean = topPopoverDiagnostics.consoleErrors.length === 0;
      checks.topPopoverNoPageCrash = topPopoverDiagnostics.pageCrashes.length === 0;
    }
  }

  if (hasSuite('core')) {
    Object.assign(checks, {
      controllerKindTilingCore,
      builtShellUiLoaded,
      builtOverlayUiLoaded,
      chromeBridgeExposed,
      overlayBridgeExposed,
      shellReactRendered,
      overlayReactRendered,
      ipcGetState,
      ipcToggleTabBar,
      ipcToggleTabBarOrientation,
      ipcSplitPane,
      ipcResizeGutter,
      ipcDragOverlaySnapshot,
      ipcDragCancelPreserves,
      ipcDragCommitMutates,
      paneViewsMountedDuringDrag,
      overlayInputShieldToggles,
      dailyDriverTilingErgonomics,
      dockIconResolves: dockIconLoaded,
      baseWindowCreated,
      webContentsViewCreated,
      windowButtonPositionAvailable,
      trafficLightPositionApplied: trafficLightPositions.some((entry) => entry.position !== null),
      borderRadiusSupported: paneCapabilities.borderRadiusSupported,
      borderRadiusApplied: paneCapabilities.borderRadiusApplied,
      borderRadiusRadius11: paneCapabilities.borderRadiusRadius === 11,
      paneViewInsetApplied,
      paneHeaderAutoHideDefault,
      paneHeaderPinnedGeometry,
      paneHeaderToggleRestores,
      overlayCreated,
      overlayIgnoreMouseEventsAvailable,
    });
    details.core = {
      controllerKind,
      glassBackend,
      shellTitle,
      overlayTitle,
      dockIconSize,
      trafficLightPositions,
      shellIpc,
      gpuFeatureStatus,
    };
  }

  if (hasSuite('drm')) {
    Object.assign(checks, {
      componentsReady: drm.componentsReady && drm.widevine.ready,
      widevineEmeSupported: emeResult.supported === true,
    });
    details.drm = {
      ecsAvailable: drm.ecsAvailable,
      componentsReady: drm.componentsReady,
      componentsReadyMs: drm.componentsReadyMs,
      componentsError: drm.componentsError,
      liveComponentsStatus,
      widevine: drm.widevine,
      userAgentApplied: appliedUserAgent,
      widevineEme: emeResult,
    };
  }

  if (hasSuite('floating')) {
    Object.assign(checks, {
      ipcFloatPaneUpdatesAndCollapses,
      floatingPaneZOrderAboveTiled,
      ipcMoveFloatingPane,
      ipcResizeFloatingPane,
      ipcFocusFloatingPanePromotesZOrder,
      ipcDockFloatingPaneSettles,
      floatingPaneBorderRadiusZero,
      tiledRoundedWhileFloating,
      floatingChromeBackdropDark,
      dockedPaneBorderRadiusRestored,
      bottomCornerClipAndInputVerified,
    });
    details.floating = {
      ...(slice2Report ?? {}),
      bottomCornerClipReport,
    };
  }

  if (hasSuite('command-bar')) {
    Object.assign(checks, {
      builtCommandUiLoaded,
      commandBridgeExposed,
      commandReactRendered,
      commandBarOpensAboveAllViews,
      commandBarQueryAndExecuteAction,
      commandBarPaneJump,
      commandBarCloseLeavesZeroStrayOverlays,
    });
    details.commandBar = {
      commandTitle,
      commandActualUrl,
      ...(slice2Report.commandBar ? { result: slice2Report.commandBar } : {}),
    };
  }

  if (hasSuite('drag-drop')) {
    Object.assign(checks, {
      linkDragProgressiveActivation,
      linkDragOverlayPillAndCancel,
      linkDragSplitCreatesTargetUrl,
      linkDragCenterNavigatesPane,
      linkDragAltFloatCreatesFloatingPane,
      linkDragAltDomDropAndRace,
      linkDragTabBarOpensNewTab,
      linkDragUnsafeUrlsRejected,
      linkOptionClickSplitsAndFloats,
      linkPanePreloadIsolated,
    });
    details.dragDrop = linkDragReport;
  }

  if (hasSuite('browsing')) {
    Object.assign(checks, {
      track2IsolatedDataDir,
      track2HistoryRecorded,
      track2BookmarkToggle,
      track2PageZoom,
      track2PinchToZoom,
      track2AudioMuteToggle,
      track2FindInPageLifecycle,
      track2PopupRouting,
      track2ReopenLastClosed,
      multiHopRedirectNoLoop,
      realClickE2eNavigationStable,
      dailyDriverTabNamingAndRename,
      track2WorkspaceSaveAndReload,
      reloadedPinnedAndFloatingRadiusZero,
    });
    details.browsing = {
      track2: track2Report,
      multiHopRedirect: multiHopRedirectReport,
      realClickE2eNavigation: realClickE2eNavigationReport,
    };
  }

  if (hasSuite('identity')) {
    Object.assign(checks, {
      browserIdentityHttpHeaders,
      browserIdentityJsConsistent,
      browserIdentityPopupConsistent,
      googleAuthCrossBoundaryRedirectNoLoop,
      googleAuthCrossBoundaryPostPreserved,
    });
    details.identity = {
      browserIdentity: browserIdentityReport,
      googleAuthCrossBoundaryRedirect: googleAuthCrossBoundaryRedirectReport,
      googleAuthCrossBoundaryPost: googleAuthCrossBoundaryPostReport,
    };
  }

  if (hasSuite('extensions')) {
    activeDiagEntries.push(['cwsE2e', cwsE2eDiagnostics]);
    activeDiagEntries.push(['extRuntimeE2e', extRuntimeE2eDiagnostics]);
    Object.assign(checks, {
      track3ExtensionLoadAndMetadata,
      track3ContentScriptAndIsolation,
      track3ExtensionPopupLifecycle,
      track3ExtensionRuntimeBridge,
      track3ExtensionsManagerAbovePanes,
      track3ExtensionUnload,
      track3CompanionDevToolsToggle,
      track3CompanionDevToolsCleanup,
      track3DetachedDevToolsToggle,
      cwsOriginLockOk,
      cwsInstallTopLayerAndProfileIsolationOk,
      cwsCancelCleansStagedTempOk,
      cwsE2eConsoleClean: cwsE2eDiagnostics.consoleErrors.length === 0,
      cwsE2eNoPageCrash: cwsE2eDiagnostics.pageCrashes.length === 0,
      extRuntimeDynamicActionAndOnClickedOk,
      extRuntimeContextMenusOk,
      extRuntimeCookiesIsolationOk,
      extRuntimeWebNavigationOk,
      extRuntimeNotificationsOk,
      extRuntimeTabsExpandedOk,
      extRuntimeCommandsAndOptionsPageOk,
      extRuntimeNativeMessagingSendOk,
      extRuntimeNativeMessagingConnectAndCleanupOk,
      extRuntimeNativeMessagingUnauthorizedRejectedOk,
      extRuntimeE2eConsoleClean: extRuntimeE2eDiagnostics.consoleErrors.length === 0,
      extRuntimeE2eNoPageCrash: extRuntimeE2eDiagnostics.pageCrashes.length === 0,
    });
    details.extensions = track3Report;
  }

  if (hasSuite('fullscreen')) {
    Object.assign(checks, {
      htmlFullScreenTakeoverAndRestore,
      postFullscreenFloatingRadiusZero,
    });
    details.fullscreen = htmlFullScreenReport;
  }

  if (hasSuite('settings')) {
    activeDiagEntries.push(['appearanceE2e', appearanceE2eDiagnostics]);
    Object.assign(checks, {
      dailyDriverSettingsAndSearch,
      dailyDriverClearSiteData,
      dailyDriverClearBrowsingData,
      dailyDriverPermissions,
      dailyDriverResilienceAndHover,
      dailyDriverMemorySaver,
      postWakeAutoHideRadius11,
      postWakePinnedRadiusZero,
      postWakeFloatingRadiusZero,
      appearanceSettingsTabBarLiveOk,
      appearanceSettingsTabBarDivergenceOk,
      appearanceSettingsSiblingsLiveOk,
      appearanceE2eConsoleClean: appearanceE2eDiagnostics.consoleErrors.length === 0,
      appearanceE2eNoPageCrash: appearanceE2eDiagnostics.pageCrashes.length === 0,
    });
    details.settings = {
      dailyDriver: dailyDriverReport,
      appearanceSettings: appearanceSettingsReport,
    };
  }

  if (hasSuite('autocomplete')) {
    Object.assign(checks, {
      track2AutocompleteRanking,
      topUrlAutocompleteOk,
      omniboxRecommendationFirstE2eOk,
      newPaneTabAddressBarFocusE2eOk,
      autocompletePaneAnchoredPositioningE2eOk,
    });
    details.autocomplete = {
      omniboxRecommendationFirst: omniboxRecommendationFirstReport,
      newPaneTabAddressBarFocus: newPaneTabAddressBarFocusReport,
      autocompletePaneAnchoredPositioning: autocompletePaneAnchoredPositioningReport,
    };
  }

  if (hasSuite('overlays')) {
    Object.assign(checks, {
      pointerFocusAndHoverZeroOcclusion,
      dailyDriverTopLayerOverlays,
    });
    details.overlays = {
      pointerFocusAndHoverReport,
      topLayerOverlays: (dailyDriverReport as Record<string, unknown>).topLayerOverlays,
    };
  }

  if (hasSuite('navigation')) {
    Object.assign(checks, {
      keyboardNavigationE2e,
      topTabBarHorizontalScrollE2e,
      hardReloadCacheBypassE2e,
    });
    details.navigation = {
      ...keyboardNavigationE2eReport,
      topTabBarHorizontalScroll: topTabBarHorizontalScrollE2eReport,
      hardReloadCacheBypass: hardReloadCacheBypassE2eReport,
    };
  }

  if (hasSuite('profiles')) {
    activeDiagEntries.push(['multiProfile', multiProfileDiagnostics]);
    Object.assign(checks, {
      flatSidebarZeroGroupsOk,
      legacyWorkspaceMigrationOk,
      flatTabKeyboardNavTopAndSideOk,
      multiProfileDefaultPersonalOk,
      multiProfileSwitcherPopoverZOrderOk,
      multiProfileCreateWorkAndIsolationOk,
      multiProfileCrossWindowDragRejectedOk,
      multiProfileReloadAndDeleteOk,
      multiProfileConsoleClean: multiProfileDiagnostics.consoleErrors.length === 0,
      multiProfileNoPageCrash: multiProfileDiagnostics.pageCrashes.length === 0,
    });
    details.profiles = {
      flatSidebar: flatSidebarReport,
      multiProfile: multiProfileReport,
    };
  }

  if (hasSuite('theme')) {
    activeDiagEntries.push(['themeE2e', themeE2eDiagnostics]);
    Object.assign(checks, {
      unthemedWebCanvasWhiteOk,
      darkColorSchemeCanvasDarkOk,
      aboutBlankThemeAwareOk,
      liveThemeSwitchAllSurfacesOk,
      themeE2eConsoleClean: themeE2eDiagnostics.consoleErrors.length === 0,
      themeE2eNoPageCrash: themeE2eDiagnostics.pageCrashes.length === 0,
    });
    details.theme = webCanvasAndThemeReport;
  }

  if (hasSuite('updater')) {
    activeDiagEntries.push(['autoUpdateE2e', autoUpdateE2eDiagnostics]);
    Object.assign(checks, {
      autoUpdatePreloadIpcOk,
      autoUpdateAboutSettingsDarkAndLightOk,
      autoUpdateAutoCheckTogglePersistsOk,
      autoUpdateStreamProgressAndCancelOk,
      autoUpdateCompleteToVerifyingOk,
      autoUpdateE2eConsoleClean: autoUpdateE2eDiagnostics.consoleErrors.length === 0,
      autoUpdateE2eNoPageCrash: autoUpdateE2eDiagnostics.pageCrashes.length === 0,
    });
    details.updater = autoUpdateReport;
  }

  if (hasSuite('webauthn')) {
    activeDiagEntries.push(['webAuthnE2e', webAuthnE2eDiagnostics]);
    Object.assign(checks, {
      webAuthnStatusIpcOk,
      ...(webAuthnProvisionedTouchId
        ? { webAuthnTouchIdAvailableOk }
        : {}),
      webAuthnIpcShellRejectedOk,
      webAuthnBleScannerSelfTestOk,
      webAuthnGoogleAuthCoexistenceOk,
      macOsPasskeyAddonLoadOk,
      macOsPasskeyEntitledMockE2eOk,
      webAuthnHybridGetE2eOk,
      webAuthnHybridCreateChoiceE2eOk,
      webAuthnHybridCancelAbortCloseE2eOk,
      webAuthnPickerZOrderAndSelectOk,
      webAuthnPickerCancelAndCloseOk,
      webAuthnE2eConsoleClean: webAuthnE2eDiagnostics.consoleErrors.length === 0,
      webAuthnE2eNoPageCrash: webAuthnE2eDiagnostics.pageCrashes.length === 0,
    });
    details.webauthn = webAuthnReport;
  }

  if (hasSuite('passwords')) {
    activeDiagEntries.push(['passwordsE2e', passwordsE2eDiagnostics]);
    Object.assign(checks, {
      pwSavePromptAndEncryptionOk,
      pwAutofillAndEventsOk,
      pwGenerateStrongPasswordOk,
      pwSettingsAndOptOutOk,
      pwMultiProfileIsolationOk,
      passwordsE2eConsoleClean: passwordsE2eDiagnostics.consoleErrors.length === 0,
      passwordsE2eNoPageCrash: passwordsE2eDiagnostics.pageCrashes.length === 0,
    });
    details.passwords = passwordsReport;
  }

  if (hasSuite('translation')) {
    activeDiagEntries.push(['translationE2e', translationE2eDiagnostics]);
    Object.assign(checks, {
      trHelperSelfTestOk,
      trLanguageDetectAndHeaderBtnOk,
      trPopoverZOrderAndCloseOk,
      trReplaceModeAndExclusionsOk,
      trDynamicSpaMutationOk,
      trAltHoverPeekTooltipOk,
      trBilingualAndShowOriginalOk,
      trNeverTranslateSitePersistsOk,
      trBotGuardPrototypeCleanOk,
      translationE2eConsoleClean: translationE2eDiagnostics.consoleErrors.length === 0,
      translationE2eNoPageCrash: translationE2eDiagnostics.pageCrashes.length === 0,
    });
    details.translation = translationReport;
  }

  if (hasSuite('window-focus-os') && allowVisibleWindows) {
    Object.assign(checks, {
      unfocusedHoverNoFocusSteal,
    });
    details.windowFocusOs = unfocusedHoverNoFocusStealReport;
  }

  if (
    hasSuite('core') &&
    hasSuite('floating') &&
    hasSuite('fullscreen') &&
    hasSuite('settings') &&
    hasSuite('browsing')
  ) {
    paneCornerRadiusPolicyVerified =
      paneHeaderAutoHideDefault &&
      paneHeaderPinnedGeometry &&
      paneHeaderToggleRestores &&
      floatingPaneBorderRadiusZero &&
      tiledRoundedWhileFloating &&
      floatingChromeBackdropDark &&
      dockedPaneBorderRadiusRestored &&
      bottomCornerClipAndInputVerified &&
      postFullscreenFloatingRadiusZero &&
      postWakeAutoHideRadius11 &&
      postWakePinnedRadiusZero &&
      postWakeFloatingRadiusZero &&
      reloadedPinnedAndFloatingRadiusZero;
    checks.paneCornerRadiusPolicyVerified = paneCornerRadiusPolicyVerified;
    paneCornerRadiusReport = {
      ok: paneCornerRadiusPolicyVerified,
      paneHeaderAutoHideDefault,
      paneHeaderPinnedGeometry,
      paneHeaderToggleRestores,
      floatingPaneBorderRadiusZero,
      tiledRoundedWhileFloating,
      floatingChromeBackdropDark,
      dockedPaneBorderRadiusRestored,
      bottomCornerClipAndInputVerified,
      postFullscreenFloatingRadiusZero,
      postWakeAutoHideRadius11,
      postWakePinnedRadiusZero,
      postWakeFloatingRadiusZero,
      reloadedPinnedAndFloatingRadiusZero,
    };
    details.paneCornerRadius = paneCornerRadiusReport;
  }

  checks.rendererLoadFailuresClean = activeDiagEntries.every(
    ([, diag]) => diag.loadFailures.length === 0,
  );

  const failedChecks = Object.entries(checks)
    .filter(([, passed]) => !passed)
    .map(([key]) => key);
  const ok = selectedSuites.length > 0 && failedChecks.length === 0;
  const durationMs = Date.now() - runStartedAt;

  const failingDiagnostics: Record<string, RendererDiagnosticsSnapshot> = {};
  for (const [name, diag] of activeDiagEntries) {
    if (
      diag.consoleErrors.length > 0 ||
      diag.pageCrashes.length > 0 ||
      diag.loadFailures.length > 0
    ) {
      failingDiagnostics[name] = diag;
    }
  }

  const report = {
    ok,
    suitesRun: [...selectedSuites],
    durationMs,
    suiteDurationsMs,
    failedChecks,
    checks,
    ...(Object.keys(failingDiagnostics).length > 0
      ? { rendererDiagnostics: failingDiagnostics }
      : {}),
    ...(failedChecks.length > 0 ? { details } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };

  const text = `TILDE_SMOKE_CHECK_RESULT_BEGIN\n${JSON.stringify(report, null, 2)}\nTILDE_SMOKE_CHECK_RESULT_END\n`;
  await new Promise<void>((resolve) => {
    process.stdout.write(text, () => resolve());
  });

  return ok;
}
