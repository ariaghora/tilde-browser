import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as BrowserIdentityModule from '../src/main/browser-identity';
import type * as ExtensionsModule from '../src/main/extensions';
import type * as ProfileRuntimeModule from '../src/main/profile-runtime';
import type * as StorageModule from '../src/main/storage';
import type * as WebAuthnModule from '../src/main/webauthn';
import type { DownloadItemLike } from '../src/main/download-manager';
import type {
  PermissionCheckHandlerFn,
  PermissionRequestHandlerFn,
} from '../src/main/permission-manager';
import type {
  SiteDataClearStorageOptions,
  SiteDataCookieLike,
  SiteDataCookiesGetFilter,
} from '../src/main/site-data-manager';
import type { ElectronExtensionLike } from '../src/main/extensions';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const distRuntimePath = path.resolve(testDir, '../dist/main/profile-runtime.js');

let runtimeMod: typeof ProfileRuntimeModule;
let storageMod: typeof StorageModule;
let extensionsMod: typeof ExtensionsModule;
let identityMod: typeof BrowserIdentityModule;
let webAuthnMod: typeof WebAuthnModule;

if (fs.existsSync(distRuntimePath)) {
  runtimeMod = require('../dist/main/profile-runtime.js') as typeof ProfileRuntimeModule;
  storageMod = require('../dist/main/storage/index.js') as typeof StorageModule;
  extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;
  identityMod = require('../dist/main/browser-identity.js') as typeof BrowserIdentityModule;
  webAuthnMod = require('../dist/main/webauthn.js') as typeof WebAuthnModule;
} else {
  // Allow running `node --test apps/desktop/test/profile-runtime.test.mts` before `tsc`.
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith('file:')
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (fs.existsSync(tsCandidate)) {
            return { url: pathToFileURL(tsCandidate).href, shortCircuit: true };
          }
          const indexCandidate = path.resolve(parentDir, specifier, 'index.ts');
          if (fs.existsSync(indexCandidate)) {
            return { url: pathToFileURL(indexCandidate).href, shortCircuit: true };
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  runtimeMod = (await import('../src/main/profile-runtime.ts')) as typeof ProfileRuntimeModule;
  storageMod = (await import('../src/main/storage/index.ts')) as typeof StorageModule;
  extensionsMod = (await import('../src/main/extensions/index.ts')) as typeof ExtensionsModule;
  identityMod = (await import('../src/main/browser-identity.ts')) as typeof BrowserIdentityModule;
  webAuthnMod = (await import('../src/main/webauthn.ts')) as typeof WebAuthnModule;
}

const { ProfileRuntimeManager, createProfileRuntimeManager } = runtimeMod;
const { createSettingsStore, DEFAULT_PROFILE_ID } = storageMod;
const { SHELL_SESSION_PARTITION } = extensionsMod;
const { GOOGLE_AUTH_SAFARI_USER_AGENT } = identityMod;

type BeforeSendListener = (
  details: {
    url: string;
    method?: string;
    referrer?: string;
    resourceType?: string;
    webContentsId?: number;
    requestHeaders: Record<string, string>;
  },
  callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
) => void;

type HeadersReceivedListener = (
  details: { url: string; responseHeaders?: Record<string, string[]> },
  callback: (response: { cancel?: boolean; responseHeaders?: Record<string, string[]> }) => void,
) => void;

type WillDownloadListener = (event: unknown, item: DownloadItemLike, webContents: unknown) => void;

interface MockProfileSession extends ProfileRuntimeModule.ProfileSessionLike {
  readonly label: string;
  readonly storagePath: string | null;
  readonly userAgentCalls: Array<{ userAgent: string; acceptLanguages?: string }>;
  beforeSendListener: BeforeSendListener | null;
  headersReceivedListener: HeadersReceivedListener | null;
  beforeSendRegistrations: number;
  headersReceivedRegistrations: number;
  permissionRequestHandler: PermissionRequestHandlerFn | null;
  permissionCheckHandler: PermissionCheckHandlerFn | null;
  permissionRequestRegistrations: number;
  permissionCheckRegistrations: number;
  readonly willDownloadListeners: Set<WillDownloadListener>;
  readonly webAuthnListeners: Set<(...args: unknown[]) => void>;
  readonly extensionEventListeners: Map<string, Set<(...args: unknown[]) => void>>;
  readonly loadedExtensions: Map<string, ElectronExtensionLike>;
  readonly cookieJar: SiteDataCookieLike[];
  readonly clearStorageCalls: Array<SiteDataClearStorageOptions | undefined>;
  clearCacheCalls: number;
  readonly cookieChangedListeners: Set<(...args: unknown[]) => void>;
  readonly mutationLog: string[];
  emitWillDownload(item: DownloadItemLike, webContents?: unknown): void;
}

function createMockSession(options: {
  label: string;
  partition?: string;
  storagePath?: string | null;
  initialCookies?: SiteDataCookieLike[];
}): MockProfileSession {
  const userAgentCalls: Array<{ userAgent: string; acceptLanguages?: string }> = [];
  const willDownloadListeners = new Set<WillDownloadListener>();
  const webAuthnListeners = new Set<(...args: unknown[]) => void>();
  const extensionEventListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const loadedExtensions = new Map<string, ElectronExtensionLike>();
  const cookieJar: SiteDataCookieLike[] = [...(options.initialCookies ?? [])];
  const clearStorageCalls: Array<SiteDataClearStorageOptions | undefined> = [];
  const cookieChangedListeners = new Set<(...args: unknown[]) => void>();
  const mutationLog: string[] = [];
  let extSeq = 0;

  const session: MockProfileSession = {
    label: options.label,
    partition: options.partition,
    storagePath: options.storagePath ?? null,
    userAgentCalls,
    beforeSendListener: null,
    headersReceivedListener: null,
    beforeSendRegistrations: 0,
    headersReceivedRegistrations: 0,
    permissionRequestHandler: null,
    permissionCheckHandler: null,
    permissionRequestRegistrations: 0,
    permissionCheckRegistrations: 0,
    willDownloadListeners,
    webAuthnListeners,
    extensionEventListeners,
    loadedExtensions,
    cookieJar,
    clearStorageCalls,
    clearCacheCalls: 0,
    cookieChangedListeners,
    mutationLog,

    getStoragePath() {
      return session.storagePath;
    },

    setUserAgent(userAgent: string, acceptLanguages?: string) {
      mutationLog.push(`setUserAgent:${userAgent}`);
      userAgentCalls.push({ userAgent, acceptLanguages });
    },

    webRequest: {
      onBeforeSendHeaders(listener) {
        mutationLog.push(listener ? 'webRequest.onBeforeSendHeaders:set' : 'webRequest.onBeforeSendHeaders:clear');
        session.beforeSendListener = listener;
        if (listener) session.beforeSendRegistrations += 1;
      },
      onHeadersReceived(listener) {
        mutationLog.push(listener ? 'webRequest.onHeadersReceived:set' : 'webRequest.onHeadersReceived:clear');
        session.headersReceivedListener = listener;
        if (listener) session.headersReceivedRegistrations += 1;
      },
    },

    setPermissionRequestHandler(handler) {
      mutationLog.push(handler ? 'setPermissionRequestHandler:set' : 'setPermissionRequestHandler:clear');
      session.permissionRequestHandler = handler;
      if (handler) session.permissionRequestRegistrations += 1;
    },

    setPermissionCheckHandler(handler) {
      mutationLog.push(handler ? 'setPermissionCheckHandler:set' : 'setPermissionCheckHandler:clear');
      session.permissionCheckHandler = handler;
      if (handler) session.permissionCheckRegistrations += 1;
    },

    async clearStorageData(clearOpts?: SiteDataClearStorageOptions) {
      mutationLog.push('clearStorageData');
      clearStorageCalls.push(clearOpts);
      if (!clearOpts || !clearOpts.storages || clearOpts.storages.includes('cookies')) {
        if (!clearOpts?.origin) {
          cookieJar.length = 0;
        }
      }
    },

    async clearCache() {
      mutationLog.push('clearCache');
      session.clearCacheCalls += 1;
    },

    cookies: {
      async get(filter: SiteDataCookiesGetFilter) {
        if (!filter || (!filter.url && !filter.domain && !filter.name)) {
          return [...cookieJar];
        }
        return cookieJar.filter((c) => {
          if (filter.name && c.name !== filter.name) return false;
          if (filter.domain && c.domain && !c.domain.includes(filter.domain)) return false;
          if (filter.url && c.domain) {
            const host = new URL(filter.url).hostname;
            const norm = c.domain.replace(/^\.+/, '');
            if (host !== norm && !host.endsWith(`.${norm}`)) return false;
          }
          return true;
        });
      },
      async set(details: {
        url: string;
        name?: string;
        value?: string;
        domain?: string;
        path?: string;
        secure?: boolean;
        httpOnly?: boolean;
      }) {
        mutationLog.push(`cookies.set:${details.url}:${details.name ?? ''}`);
        const parsed = new URL(details.url);
        const domain = details.domain ?? parsed.hostname;
        const entry: SiteDataCookieLike = {
          name: details.name ?? '',
          value: details.value ?? '',
          domain,
          path: details.path ?? '/',
          secure: details.secure ?? parsed.protocol === 'https:',
          httpOnly: details.httpOnly ?? false,
        };
        cookieJar.push(entry);
      },
      async remove(url: string, name: string) {
        mutationLog.push(`cookies.remove:${url}:${name}`);
        const host = new URL(url).hostname;
        for (let i = cookieJar.length - 1; i >= 0; i -= 1) {
          const c = cookieJar[i];
          const norm = (c.domain ?? host).replace(/^\.+/, '');
          if (c.name === name && (host === norm || host.endsWith(`.${norm}`))) {
            cookieJar.splice(i, 1);
          }
        }
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        mutationLog.push(`cookies.on:${event}`);
        if (event === 'changed') cookieChangedListeners.add(listener);
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        mutationLog.push(`cookies.off:${event}`);
        if (event === 'changed') cookieChangedListeners.delete(listener);
      },
      removeListener(event: string, listener: (...args: unknown[]) => void) {
        mutationLog.push(`cookies.removeListener:${event}`);
        if (event === 'changed') cookieChangedListeners.delete(listener);
      },
    } as MockProfileSession['cookies'],

    on(event: 'will-download' | 'select-webauthn-account', listener: unknown) {
      mutationLog.push(`on:${event}`);
      if (event === 'will-download') {
        willDownloadListeners.add(listener as WillDownloadListener);
      } else if (event === 'select-webauthn-account') {
        webAuthnListeners.add(listener as (...args: unknown[]) => void);
      }
    },

    removeListener(event: 'will-download' | 'select-webauthn-account', listener: unknown) {
      mutationLog.push(`removeListener:${event}`);
      if (event === 'will-download') {
        willDownloadListeners.delete(listener as WillDownloadListener);
      } else if (event === 'select-webauthn-account') {
        webAuthnListeners.delete(listener as (...args: unknown[]) => void);
      }
    },

    off(event: 'will-download' | 'select-webauthn-account', listener: unknown) {
      mutationLog.push(`off:${event}`);
      if (event === 'will-download') {
        willDownloadListeners.delete(listener as WillDownloadListener);
      } else if (event === 'select-webauthn-account') {
        webAuthnListeners.delete(listener as (...args: unknown[]) => void);
      }
    },

    extensions: {
      async loadExtension(extensionPath: string) {
        mutationLog.push(`extensions.loadExtension:${extensionPath}`);
        extSeq += 1;
        const manifestPath = path.join(extensionPath, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
          name?: string;
          version?: string;
        };
        const id = `${options.label}-ext-${extSeq}`;
        const ext: ElectronExtensionLike = {
          id,
          name: manifest.name ?? 'Test Extension',
          version: manifest.version ?? '1.0.0',
          path: extensionPath,
          url: `chrome-extension://${id}/`,
        };
        loadedExtensions.set(id, ext);
        return ext;
      },
      removeExtension(extensionId: string) {
        mutationLog.push(`extensions.removeExtension:${extensionId}`);
        loadedExtensions.delete(extensionId);
      },
      getAllExtensions() {
        return Array.from(loadedExtensions.values());
      },
      getExtension(extensionId: string) {
        return loadedExtensions.get(extensionId) ?? null;
      },
      on(event, listener) {
        mutationLog.push(`extensions.on:${event}`);
        let set = extensionEventListeners.get(event);
        if (!set) {
          set = new Set();
          extensionEventListeners.set(event, set);
        }
        set.add(listener);
      },
      off(event, listener) {
        mutationLog.push(`extensions.off:${event}`);
        extensionEventListeners.get(event)?.delete(listener);
      },
      removeListener(event, listener) {
        mutationLog.push(`extensions.removeListener:${event}`);
        extensionEventListeners.get(event)?.delete(listener);
      },
    },

    emitWillDownload(item: DownloadItemLike, webContents: unknown = {}) {
      for (const listener of [...willDownloadListeners]) {
        listener({}, item, webContents);
      }
    },
  };

  return session;
}

function createMockSessionProvider(rootDir: string) {
  const defaultSession = createMockSession({
    label: 'default',
    storagePath: path.join(rootDir, 'Default'),
  });
  const shellSession = createMockSession({
    label: 'shell',
    partition: SHELL_SESSION_PARTITION,
    storagePath: path.join(rootDir, 'Partitions', SHELL_SESSION_PARTITION),
  });
  const partitions = new Map<string, MockProfileSession>();
  partitions.set(SHELL_SESSION_PARTITION, shellSession);
  const fromPartitionCalls: string[] = [];

  const provider: ProfileRuntimeModule.ProfileSessionProvider = {
    defaultSession,
    fromPartition(partition: string) {
      fromPartitionCalls.push(partition);
      const existing = partitions.get(partition);
      if (existing) return existing;
      const created = createMockSession({
        label: partition,
        partition,
        storagePath: path.join(rootDir, 'Partitions', partition.replace(/^persist:/, '')),
      });
      partitions.set(partition, created);
      return created;
    },
  };

  return { provider, defaultSession, shellSession, partitions, fromPartitionCalls };
}

function createMockDownloadItem(filename: string, url: string): DownloadItemLike {
  let savePath = '';
  return {
    getFilename: () => filename,
    getURL: () => url,
    getSavePath: () => savePath,
    setSavePath: (p: string) => {
      savePath = p;
    },
    getReceivedBytes: () => 512,
    getTotalBytes: () => 1024,
    isPaused: () => false,
    canResume: () => false,
    pause: () => undefined,
    resume: () => undefined,
    cancel: () => undefined,
    on: () => undefined,
    once: (_event, listener) => {
      listener({}, 'completed');
    },
  };
}

function createUnpackedExtensionFixture(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name,
      version: '1.2.3',
      description: `Fixture for ${name}`,
    }),
    'utf8',
  );
  return dir;
}

function makeTempDir(prefix = 'tilde-profile-runtime-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runBeforeSend(
  session: MockProfileSession,
  details: {
    url: string;
    method?: string;
    referrer?: string;
    resourceType?: string;
    webContentsId?: number;
    requestHeaders: Record<string, string>;
  },
): { cancel?: boolean; requestHeaders?: Record<string, string> } {
  assert.ok(session.beforeSendListener, `expected onBeforeSendHeaders listener on ${session.label}`);
  let response: { cancel?: boolean; requestHeaders?: Record<string, string> } = {};
  session.beforeSendListener(details, (res) => {
    response = res;
  });
  return response;
}

test('lazy instantiation, memoization, default vs custom partitions and paths', () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, fromPartitionCalls } =
      createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    assert.ok(manager instanceof ProfileRuntimeManager);
    assert.equal(manager.rootDataDir, path.resolve(rootDir));
    assert.deepEqual(manager.listLoadedProfileIds(), []);
    assert.equal(manager.hasRuntime(DEFAULT_PROFILE_ID), false);
    assert.equal(manager.getRuntime(DEFAULT_PROFILE_ID), null);
    assert.deepEqual(fromPartitionCalls, []);

    // Lazily create default profile -> uses defaultSession and <rootDataDir> verbatim.
    const personal = manager.getOrCreateRuntime(DEFAULT_PROFILE_ID);
    assert.equal(personal.profileId, 'default');
    assert.equal(personal.isDefault, true);
    assert.equal(personal.partition, null);
    assert.equal(personal.dataDir, path.resolve(rootDir));
    assert.equal(personal.session, defaultSession);
    assert.equal(personal.workspaceStore.dataDir, path.resolve(rootDir));
    assert.equal(personal.browsingStore.dataDir, path.resolve(rootDir));
    assert.equal(personal.permissionsStore.dataDir, path.resolve(rootDir));
    assert.equal(personal.extensionManager.getDataDir(), path.resolve(rootDir));
    assert.equal(
      personal.extensionManager.getExtractedRootDir(),
      path.join(path.resolve(rootDir), 'extensions'),
    );
    assert.deepEqual(fromPartitionCalls, []);
    assert.equal(defaultSession.beforeSendRegistrations, 1);

    // Memoized: second call returns exact same instance without re-registering hooks.
    const personalAgain = manager.getOrCreateRuntime(DEFAULT_PROFILE_ID);
    assert.equal(personalAgain, personal);
    assert.equal(defaultSession.beforeSendRegistrations, 1);
    assert.equal(defaultSession.permissionRequestRegistrations, 1);

    // Lazily create Work profile -> uses persist:profile-work and <rootDataDir>/profiles/work.
    const work = manager.getOrCreateRuntime('work');
    assert.equal(work.profileId, 'work');
    assert.equal(work.isDefault, false);
    assert.equal(work.partition, 'persist:profile-work');
    const expectedWorkDir = path.join(path.resolve(rootDir), 'profiles', 'work');
    assert.equal(work.dataDir, expectedWorkDir);
    assert.notEqual(work.session, defaultSession);
    assert.notEqual(work.session, shellSession);
    assert.deepEqual(fromPartitionCalls, ['persist:profile-work']);
    assert.equal(work.workspaceStore.dataDir, expectedWorkDir);
    assert.equal(work.browsingStore.dataDir, expectedWorkDir);
    assert.equal(work.permissionsStore.dataDir, expectedWorkDir);
    assert.equal(work.extensionManager.getDataDir(), expectedWorkDir);
    assert.equal(
      work.extensionManager.getExtractedRootDir(),
      path.join(expectedWorkDir, 'extensions'),
    );
    assert.deepEqual(manager.listLoadedProfileIds(), ['default', 'work']);
    assert.equal(manager.getLoadedRuntimes().length, 2);

    // Shell session was never mutated or touched.
    assert.deepEqual(shellSession.mutationLog, []);

    manager.dispose();
    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('configureBrowserIdentitySession is wired identically to default and custom profile sessions', () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    const personal = manager.getOrCreateRuntime('default');
    const work = manager.getOrCreateRuntime('work');
    const workSession = partitions.get('persist:profile-work')!;

    for (const [runtime, sess] of [
      [personal, defaultSession],
      [work, workSession],
    ] as const) {
      assert.equal(sess.userAgentCalls.length, 1);
      assert.equal(sess.userAgentCalls[0].userAgent, runtime.browserIdentity.userAgent);
      assert.doesNotMatch(sess.userAgentCalls[0].userAgent, /Electron|Tilde/i);
      assert.ok(sess.beforeSendListener);
      assert.ok(sess.headersReceivedListener);

      // Standard HTTPS request gets desktop Chrome UA + Sec-CH-UA client hints.
      const normalRes = runBeforeSend(sess, {
        url: 'https://docs.google.com/document/u/0/',
        method: 'GET',
        resourceType: 'mainFrame',
        webContentsId: 101,
        requestHeaders: { 'User-Agent': 'Electron/45.0 Tilde/0.1' },
      });
      assert.equal(normalRes.requestHeaders?.['User-Agent'], runtime.browserIdentity.userAgent);
      assert.equal(normalRes.requestHeaders?.['Sec-CH-UA'], runtime.browserIdentity.secChUa);

      // Google Auth host gets scoped Safari UA + stripped Sec-CH-UA* headers.
      const authRes = runBeforeSend(sess, {
        url: 'https://accounts.google.com/v3/signin/identifier',
        method: 'GET',
        resourceType: 'mainFrame',
        webContentsId: 102,
        requestHeaders: {
          'User-Agent': runtime.browserIdentity.userAgent,
          'Sec-CH-UA': runtime.browserIdentity.secChUa,
          'Sec-CH-UA-Platform': '"macOS"',
        },
      });
      assert.equal(authRes.requestHeaders?.['User-Agent'], GOOGLE_AUTH_SAFARI_USER_AGENT);
      assert.equal(authRes.requestHeaders?.['Sec-CH-UA'], undefined);
      assert.equal(authRes.requestHeaders?.['Sec-CH-UA-Platform'], undefined);
    }

    assert.deepEqual(shellSession.mutationLog, []);

    manager.dispose();
    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('strict per-profile isolation across stores, permissions, downloads, site data, and extensions', async () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const resolvedPaneCalls: Array<{ wcId: number | undefined; profileId: string }> = [];

    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      resolvePaneId: (wc, profileId) => {
        resolvedPaneCalls.push({ wcId: wc?.id, profileId });
        return `${profileId}-pane-${wc?.id ?? 'none'}`;
      },
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    const personal = manager.getOrCreateRuntime('default');
    const work = manager.getOrCreateRuntime('work');
    const workSession = partitions.get('persist:profile-work')!;

    // 0. WorkspaceStore path isolation
    assert.equal(personal.workspaceStore.filePath, path.join(path.resolve(rootDir), 'workspace.json'));
    assert.equal(
      work.workspaceStore.filePath,
      path.join(path.resolve(rootDir), 'profiles', 'work', 'workspace.json'),
    );
    assert.notEqual(personal.workspaceStore, work.workspaceStore);
    assert.equal(personal.workspaceStore.loadWindows().length, 0);
    assert.equal(work.workspaceStore.loadWindows().length, 0);

    // 1. BrowsingStore (bookmarks & history) isolation
    personal.browsingStore.addBookmark({ url: 'https://netflix.com', title: 'Netflix' });
    personal.browsingStore.recordVisit({ url: 'https://netflix.com/browse', title: 'Netflix' });
    personal.browsingStore.flush();

    work.browsingStore.addBookmark({ url: 'https://linear.app', title: 'Linear' });
    work.browsingStore.recordVisit({ url: 'https://linear.app/issues', title: 'Linear Issues' });
    work.browsingStore.flush();

    assert.equal(personal.browsingStore.listBookmarks().length, 1);
    assert.equal(personal.browsingStore.listBookmarks()[0].url, 'https://netflix.com');
    assert.equal(work.browsingStore.listBookmarks().length, 1);
    assert.equal(work.browsingStore.listBookmarks()[0].url, 'https://linear.app');
    assert.ok(fs.existsSync(path.join(rootDir, 'bookmarks.json')));
    assert.ok(fs.existsSync(path.join(rootDir, 'profiles', 'work', 'bookmarks.json')));

    // 2. PermissionsStore & PermissionManager isolation + Widevine DRM auto-allow
    work.permissionsStore.setDecision('https://meet.example.com', 'notifications', 'allow');
    assert.equal(
      workSession.permissionCheckHandler?.(null, 'notifications', 'https://meet.example.com', {}),
      true,
    );
    assert.equal(
      defaultSession.permissionCheckHandler?.(
        null,
        'notifications',
        'https://meet.example.com',
        {},
      ),
      false,
    );
    // Widevine EME (`mediaKeySystem`) must remain auto-allowed in every profile.
    assert.equal(
      defaultSession.permissionCheckHandler?.(null, 'mediaKeySystem', 'https://netflix.com', {}),
      true,
    );
    assert.equal(
      workSession.permissionCheckHandler?.(null, 'mediaKeySystem', 'https://netflix.com', {}),
      true,
    );
    // Permission request routes resolvePaneId with the correct profileId.
    let promptGranted: boolean | null = null;
    workSession.permissionRequestHandler?.(
      { id: 42, getURL: () => 'https://calendar.example.com' },
      'geolocation',
      (granted) => {
        promptGranted = granted;
      },
      { requestingUrl: 'https://calendar.example.com' },
    );
    assert.equal(work.permissionManager.getPendingPrompts().length, 1);
    assert.equal(personal.permissionManager.getPendingPrompts().length, 0);
    assert.deepEqual(resolvedPaneCalls, [{ wcId: 42, profileId: 'work' }]);
    assert.equal(work.permissionManager.getPendingPrompts()[0].paneId, 'work-pane-42');
    work.permissionManager.respond(work.permissionManager.getPendingPrompts()[0].requestId, 'deny');
    assert.equal(promptGranted, false);

    // 3. DownloadManager isolation + shared global SettingsStore updates
    settingsStore.update({
      general: {
        downloadDirectory: path.join(rootDir, 'shared-downloads'),
        askWhereToSave: true,
      },
    });
    assert.equal(
      personal.downloadManager.getSettings().downloadDir,
      path.join(rootDir, 'shared-downloads'),
    );
    assert.equal(
      work.downloadManager.getSettings().downloadDir,
      path.join(rootDir, 'shared-downloads'),
    );
    assert.equal(personal.downloadManager.getSettings().askWhereToSave, true);
    assert.equal(work.downloadManager.getSettings().askWhereToSave, true);

    workSession.emitWillDownload(
      createMockDownloadItem('quarterly-report.pdf', 'https://work.example.com/q4.pdf'),
    );
    assert.equal(work.downloadManager.getSnapshots().length, 1);
    assert.equal(personal.downloadManager.getSnapshots().length, 0);

    // 4. SiteDataManager isolation (clearing work data leaves personal untouched)
    defaultSession.cookieJar.push({ name: 'netflix_sid', domain: 'netflix.com', path: '/' });
    workSession.cookieJar.push({ name: 'work_sid', domain: 'linear.app', path: '/' });

    const clearResult = await work.siteDataManager.clearBrowsingData({
      range: 'all',
      categories: { cookies: true, cache: true, storage: true, history: true, downloads: true },
    });
    assert.equal(clearResult.cleared.cookies, true);
    assert.equal(clearResult.cleared.cache, true);
    assert.equal(clearResult.cleared.history, true);
    assert.equal(clearResult.cleared.downloads, true);
    assert.equal(workSession.cookieJar.length, 0);
    assert.equal(workSession.clearCacheCalls, 1);
    assert.equal(work.browsingStore.getHistory().length, 0);
    assert.equal(work.downloadManager.getSnapshots().length, 0);
    // Bookmarks in work remain untouched by clearBrowsingData.
    assert.equal(work.browsingStore.listBookmarks().length, 1);
    // Personal profile session, cookies, history, and bookmarks are completely untouched!
    assert.equal(defaultSession.cookieJar.length, 1);
    assert.equal(defaultSession.clearCacheCalls, 0);
    assert.equal(defaultSession.clearStorageCalls.length, 0);
    assert.equal(personal.browsingStore.getHistory().length, 1);
    assert.equal(personal.browsingStore.listBookmarks().length, 1);

    // 5. ExtensionManager isolation
    await manager.ensureProfileInitialized('work');
    const workExtFixture = createUnpackedExtensionFixture(
      path.join(rootDir, 'ext-fixtures', 'work-ext'),
      'Work Helper',
    );
    const loadedExt = await work.extensionManager.loadExtension(workExtFixture);
    assert.equal(loadedExt.loaded, true);
    assert.equal(loadedExt.name, 'Work Helper');
    assert.equal(workSession.loadedExtensions.size, 1);
    assert.equal(defaultSession.loadedExtensions.size, 0);
    assert.equal(work.extensionManager.listExtensions().length, 1);
    assert.equal(personal.extensionManager.listExtensions().length, 0);
    assert.ok(fs.existsSync(path.join(rootDir, 'profiles', 'work', 'extensions.json')));
    assert.equal(fs.existsSync(path.join(rootDir, 'extensions.json')), false);

    // Shell session never mutated across any operation.
    assert.deepEqual(shellSession.mutationLog, []);

    manager.dispose();
    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('SHELL_SESSION_PARTITION protection rejects misrouted sessions and keeps shell untouched', () => {
  const rootDir = makeTempDir();
  try {
    const settingsStore = createSettingsStore({ dataDir: rootDir });

    // Case 1: Provider returns shellSession reference for a profile -> strictly refused.
    {
      const { defaultSession, shellSession } = createMockSessionProvider(rootDir);
      const badProvider: ProfileRuntimeModule.ProfileSessionProvider = {
        defaultSession,
        fromPartition: () => shellSession,
      };
      const manager = createProfileRuntimeManager({
        dataDir: rootDir,
        settingsStore,
        sessionProvider: badProvider,
        shellSession,
        beforeQuitHost: null,
        log: () => undefined,
      });

      assert.throws(
        () => manager.getOrCreateRuntime('work'),
        /isolated shell/i,
      );
      assert.equal(manager.hasRuntime('work'), false);
      assert.deepEqual(shellSession.mutationLog, []);
      manager.dispose();
    }

    // Case 2: Provider returns a session with shell storagePath -> strictly refused.
    {
      const { defaultSession } = createMockSessionProvider(rootDir);
      const disguisedShell = createMockSession({
        label: 'disguised',
        storagePath: path.join(rootDir, 'Partitions', SHELL_SESSION_PARTITION),
      });
      const badProvider: ProfileRuntimeModule.ProfileSessionProvider = {
        defaultSession,
        fromPartition: () => disguisedShell,
      };
      const manager = createProfileRuntimeManager({
        dataDir: rootDir,
        settingsStore,
        sessionProvider: badProvider,
        shellSession: null,
        beforeQuitHost: null,
        log: () => undefined,
      });

      assert.throws(
        () => manager.getOrCreateRuntime('work'),
        /isolated shell storage path/i,
      );
      assert.deepEqual(disguisedShell.mutationLog, []);
      manager.dispose();
    }

    // Case 3: Provider mistakenly returns defaultSession for a non-default profile -> strictly refused.
    {
      const { defaultSession, shellSession } = createMockSessionProvider(rootDir);
      const badProvider: ProfileRuntimeModule.ProfileSessionProvider = {
        defaultSession,
        fromPartition: (partition) =>
          partition === SHELL_SESSION_PARTITION ? shellSession : defaultSession,
      };
      const manager = createProfileRuntimeManager({
        dataDir: rootDir,
        settingsStore,
        sessionProvider: badProvider,
        beforeQuitHost: null,
        log: () => undefined,
      });

      assert.throws(
        () => manager.getOrCreateRuntime('work'),
        /defaultSession/i,
      );
      assert.equal(defaultSession.mutationLog.length, 0);
      assert.deepEqual(shellSession.mutationLog, []);
      manager.dispose();
    }

    // Case 4: Auto-resolved shellSession (via fromPartition(SHELL_SESSION_PARTITION)) is never mutated.
    {
      const { provider, shellSession, fromPartitionCalls } = createMockSessionProvider(rootDir);
      const manager = createProfileRuntimeManager({
        dataDir: rootDir,
        settingsStore,
        sessionProvider: provider,
        beforeQuitHost: null,
        downloadShell: null,
        extensionDialog: null,
        log: () => undefined,
      });

      manager.getOrCreateRuntime('default');
      manager.getOrCreateRuntime('work');
      assert.ok(fromPartitionCalls.includes(SHELL_SESSION_PARTITION));
      assert.deepEqual(shellSession.mutationLog, []);
      manager.dispose();
    }

    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('deleteProfileRuntime refuses default/unsafe IDs, detaches hooks, clears storage/cache, removes profile dir, and allows clean re-creation', async () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    const personal = manager.getOrCreateRuntime('default');
    const work = manager.getOrCreateRuntime('work');
    const sideProject = manager.getOrCreateRuntime('side-project');
    const workSession = partitions.get('persist:profile-work')!;

    // Seed data across all three profiles.
    personal.browsingStore.addBookmark({ url: 'https://personal.example', title: 'Personal' });
    work.browsingStore.addBookmark({ url: 'https://work.example', title: 'Work' });
    work.browsingStore.recordVisit({ url: 'https://work.example/pending', title: 'Pending' });
    work.permissionsStore.setDecision('https://work.example', 'camera', 'allow');
    sideProject.browsingStore.addBookmark({ url: 'https://side.example', title: 'Side' });
    await work.initializeExtensions();
    workSession.cookieJar.push({ name: 'session', domain: 'work.example', path: '/' });

    const workDir = path.join(path.resolve(rootDir), 'profiles', 'work');
    const sideDir = path.join(path.resolve(rootDir), 'profiles', 'side-project');
    assert.ok(fs.existsSync(workDir));
    assert.ok(fs.existsSync(sideDir));

    // Strictly refuses deleting 'default' and unsafe traversal IDs.
    await assert.rejects(
      () => manager.deleteProfileRuntime('default'),
      /Cannot delete the default profile runtime/,
    );
    for (const unsafe of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'bad\0id']) {
      await assert.rejects(() => manager.deleteProfileRuntime(unsafe), /Invalid profile id/);
    }
    assert.equal(manager.hasRuntime('default'), true);
    assert.equal(defaultSession.clearStorageCalls.length, 0);
    assert.equal(defaultSession.clearCacheCalls, 0);
    assert.ok(fs.existsSync(path.join(rootDir, 'bookmarks.json')));

    // Delete loaded 'work' profile.
    const deleteResult = await manager.deleteProfileRuntime('work');
    assert.deepEqual(deleteResult, {
      profileId: 'work',
      partition: 'persist:profile-work',
      dataDir: workDir,
      wasLoaded: true,
      storageCleared: true,
      cacheCleared: true,
      dataDirRemoved: true,
    });

    // Runtime evicted, all session hooks detached, storage & cache cleared, directory removed.
    assert.equal(manager.hasRuntime('work'), false);
    assert.equal(manager.getRuntime('work'), null);
    assert.equal(workSession.permissionRequestHandler, null);
    assert.equal(workSession.permissionCheckHandler, null);
    assert.equal(workSession.willDownloadListeners.size, 0);
    assert.equal(workSession.beforeSendListener, null);
    assert.equal(workSession.headersReceivedListener, null);
    assert.equal(workSession.extensionEventListeners.get('extension-loaded')?.size ?? 0, 0);
    assert.equal(workSession.extensionEventListeners.get('extension-unloaded')?.size ?? 0, 0);
    assert.equal(workSession.clearStorageCalls.length, 1);
    assert.equal(workSession.clearCacheCalls, 1);
    assert.equal(workSession.cookieJar.length, 0);
    assert.equal(fs.existsSync(workDir), false);

    // Other profiles and shell session remain completely intact.
    assert.equal(manager.hasRuntime('default'), true);
    assert.equal(manager.hasRuntime('side-project'), true);
    assert.ok(fs.existsSync(path.join(rootDir, 'bookmarks.json')));
    assert.ok(fs.existsSync(path.join(sideDir, 'bookmarks.json')));
    assert.equal(defaultSession.clearStorageCalls.length, 0);
    assert.equal(defaultSession.clearCacheCalls, 0);
    assert.deepEqual(shellSession.mutationLog, []);

    // Wait past debounce interval to verify disposed stores cannot resurrect the deleted directory.
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(fs.existsSync(workDir), false);

    // Deleting an UNLOADED profile still clears its partition storage/cache and removes its dir.
    const dormantDir = path.join(path.resolve(rootDir), 'profiles', 'dormant');
    fs.mkdirSync(dormantDir, { recursive: true });
    fs.writeFileSync(path.join(dormantDir, 'history.json'), '{"version":1,"entries":[]}', 'utf8');
    assert.equal(manager.hasRuntime('dormant'), false);

    const dormantDelete = await manager.deleteProfileRuntime('dormant');
    assert.deepEqual(dormantDelete, {
      profileId: 'dormant',
      partition: 'persist:profile-dormant',
      dataDir: dormantDir,
      wasLoaded: false,
      storageCleared: true,
      cacheCleared: true,
      dataDirRemoved: true,
    });
    const dormantSession = partitions.get('persist:profile-dormant')!;
    assert.equal(dormantSession.clearStorageCalls.length, 1);
    assert.equal(dormantSession.clearCacheCalls, 1);
    assert.equal(fs.existsSync(dormantDir), false);

    // Re-creating 'work' reuses Electron's partition Session object and MUST re-attach all hooks cleanly.
    const recreatedWork = manager.getOrCreateRuntime('work');
    assert.equal(recreatedWork.session, workSession);
    assert.equal(workSession.beforeSendRegistrations, 2);
    assert.equal(workSession.headersReceivedRegistrations, 2);
    assert.ok(workSession.beforeSendListener);
    assert.ok(workSession.headersReceivedListener);
    assert.ok(workSession.permissionRequestHandler);
    assert.ok(workSession.permissionCheckHandler);
    assert.equal(workSession.willDownloadListeners.size, 1);
    assert.equal(recreatedWork.browsingStore.listBookmarks().length, 0);

    manager.dispose();
    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('disposeProfileRuntime and manager.dispose flush stores and detach hooks while preserving on-disk data', () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    const personal = manager.getOrCreateRuntime('default');
    const work = manager.getOrCreateRuntime('work');
    const workSession = partitions.get('persist:profile-work')!;

    // Queue debounced history writes without manual flush.
    personal.browsingStore.recordVisit({ url: 'https://personal.example/page', title: 'P' });
    work.browsingStore.recordVisit({ url: 'https://work.example/page', title: 'W' });

    // disposeProfileRuntime flushes and detaches hooks, but preserves files and session storage.
    assert.equal(manager.disposeProfileRuntime('work'), true);
    assert.equal(manager.disposeProfileRuntime('work'), false);
    assert.equal(manager.hasRuntime('work'), false);
    assert.equal(workSession.permissionRequestHandler, null);
    assert.equal(workSession.willDownloadListeners.size, 0);
    assert.equal(workSession.beforeSendListener, null);
    assert.equal(workSession.clearStorageCalls.length, 0);
    assert.equal(workSession.clearCacheCalls, 0);
    assert.ok(fs.existsSync(path.join(rootDir, 'profiles', 'work', 'history.json')));

    // manager.dispose() flushes remaining runtimes, is idempotent, and rejects new creations.
    manager.dispose();
    manager.dispose();
    assert.equal(manager.listLoadedProfileIds().length, 0);
    assert.equal(defaultSession.permissionRequestHandler, null);
    assert.equal(defaultSession.willDownloadListeners.size, 0);
    assert.equal(defaultSession.clearStorageCalls.length, 0);
    assert.ok(fs.existsSync(path.join(rootDir, 'history.json')));
    assert.throws(() => manager.getOrCreateRuntime('default'), /disposed/i);
    assert.deepEqual(shellSession.mutationLog, []);

    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ProfileRuntimeManager attaches WebAuthnManager to default and custom profile sessions, never shell, and detaches on teardown', () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const webAuthnManager = webAuthnMod.createWebAuthnManager({ log: () => undefined });
    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      webAuthnManager,
      resolveWebAuthnTarget: (_frame, profileId) => ({
        windowId: profileId === 'default' ? 1 : 2,
        paneId: `pane-${profileId}`,
      }),
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    manager.getOrCreateRuntime('default');
    manager.getOrCreateRuntime('work');
    const workSession = partitions.get('persist:profile-work')!;

    assert.equal(defaultSession.webAuthnListeners.size, 1);
    assert.equal(workSession.webAuthnListeners.size, 1);
    assert.equal(shellSession.webAuthnListeners.size, 0);
    assert.deepEqual(shellSession.mutationLog, []);

    assert.equal(manager.disposeProfileRuntime('work'), true);
    assert.equal(workSession.webAuthnListeners.size, 0);
    assert.equal(defaultSession.webAuthnListeners.size, 1);

    manager.dispose();
    assert.equal(defaultSession.webAuthnListeners.size, 0);
    webAuthnManager.dispose();
    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ProfileRuntimeManager attaches isolated per-profile Chrome extension runtime bridges and tears them down cleanly on disposal & quit', async () => {
  const rootDir = makeTempDir();
  try {
    const { provider, defaultSession, shellSession, partitions } = createMockSessionProvider(rootDir);
    const settingsStore = createSettingsStore({ dataDir: rootDir });
    const bridgeRegistry = extensionsMod.chromeExtensionBridgeRegistry;

    const createdNotifications: Array<{ title: string; body: string }> = [];
    class MockNotification {
      private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      constructor(opts: { title?: string; body?: string }) {
        createdNotifications.push({ title: opts.title ?? '', body: opts.body ?? '' });
      }
      static isSupported(): boolean {
        return true;
      }
      show(): void {}
      close(): void {
        for (const fn of this.listeners.get('close') ?? []) fn();
      }
      on(event: string, fn: (...args: unknown[]) => void): void {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(fn);
      }
      off(event: string, fn: (...args: unknown[]) => void): void {
        this.listeners.get(event)?.delete(fn);
      }
    }

    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      extensionBridgeRegistry: bridgeRegistry,
      extensionNotificationCtor: MockNotification as unknown as ExtensionsModule.ElectronNotificationConstructor,
      resolveProfileTabIds: (profileId) => (profileId === 'default' ? [101] : [201, 202]),
      beforeQuitHost: null,
      downloadShell: null,
      extensionDialog: null,
      log: () => undefined,
    });

    const personal = manager.getOrCreateRuntime('default');
    const work = manager.getOrCreateRuntime('work');
    const workSession = partitions.get('persist:profile-work')!;

    // Every per-profile bridge service is created, distinct across profiles, and registered on the bridge.
    assert.notEqual(personal.extensionActionStore, work.extensionActionStore);
    assert.notEqual(personal.extensionContextMenus, work.extensionContextMenus);
    assert.notEqual(personal.extensionCookiesBridge, work.extensionCookiesBridge);
    assert.notEqual(personal.extensionWebNavigation, work.extensionWebNavigation);
    assert.notEqual(personal.extensionNotifications, work.extensionNotifications);
    assert.equal(personal.extensionManager.getActionStore(), personal.extensionActionStore);
    assert.equal(work.extensionManager.getActionStore(), work.extensionActionStore);

    assert.equal(bridgeRegistry.getActionStore(defaultSession), personal.extensionActionStore);
    assert.equal(bridgeRegistry.getContextMenusRegistry(defaultSession), personal.extensionContextMenus);
    assert.equal(bridgeRegistry.getCookiesBridge(defaultSession), personal.extensionCookiesBridge);
    assert.equal(bridgeRegistry.getWebNavigationTracker(defaultSession), personal.extensionWebNavigation);
    assert.equal(bridgeRegistry.getNotificationsBridge(defaultSession), personal.extensionNotifications);

    assert.equal(bridgeRegistry.getActionStore(workSession), work.extensionActionStore);
    assert.equal(bridgeRegistry.getContextMenusRegistry(workSession), work.extensionContextMenus);
    assert.equal(bridgeRegistry.getCookiesBridge(workSession), work.extensionCookiesBridge);
    assert.equal(bridgeRegistry.getWebNavigationTracker(workSession), work.extensionWebNavigation);
    assert.equal(bridgeRegistry.getNotificationsBridge(workSession), work.extensionNotifications);

    // Shell session MUST NEVER be registered or mutated.
    assert.equal(bridgeRegistry.getActionStore(shellSession), null);
    assert.equal(bridgeRegistry.getContextMenusRegistry(shellSession), null);
    assert.equal(bridgeRegistry.getCookiesBridge(shellSession), null);
    assert.equal(bridgeRegistry.getWebNavigationTracker(shellSession), null);
    assert.equal(bridgeRegistry.getNotificationsBridge(shellSession), null);
    assert.deepEqual(shellSession.mutationLog, []);

    // Load isolated extensions into Personal and Work profiles.
    const personalExtDir = createUnpackedExtensionFixture(path.join(rootDir, 'ext-p'), 'Personal Ext');
    const workExtDir = createUnpackedExtensionFixture(path.join(rootDir, 'ext-w'), 'Work Ext');
    const personalLoaded = await personal.extensionManager.loadExtension(personalExtDir);
    const workLoaded = await work.extensionManager.loadExtension(workExtDir);
    assert.ok(personalLoaded.id);
    assert.ok(workLoaded.id);
    const personalExtId = personalLoaded.id;
    const workExtId = workLoaded.id;

    // 1. Dynamic chrome.action badge mutation updates Work's ExtensionManager immediately without crossing into Personal.
    const workChanges: string[] = [];
    const personalChanges: string[] = [];
    const unsubWork = work.extensionManager.subscribe((_exts, change) => {
      if (change?.reason) workChanges.push(change.reason);
    });
    const unsubPersonal = personal.extensionManager.subscribe((_exts, change) => {
      if (change?.reason) personalChanges.push(change.reason);
    });

    await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'action.setBadgeText',
      [{ text: '7' }],
    );
    assert.deepEqual(workChanges, ['action-state']);
    assert.deepEqual(personalChanges, []);
    assert.equal(work.extensionManager.getExtension(workExtId)?.badge?.text, '7');
    assert.equal(personal.extensionManager.getExtension(personalExtId)?.badge?.text, undefined);
    unsubWork();
    unsubPersonal();

    // 2. Context menus stay strictly isolated per profile.
    await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'contextMenus.create',
      [{ id: 'work-item', title: 'Send to Work', contexts: ['page'] }],
    );
    assert.equal(
      work.extensionContextMenus.getMenuItemsForContext({ pageUrl: 'https://example.com' }).length,
      1,
    );
    assert.equal(
      personal.extensionContextMenus.getMenuItemsForContext({ pageUrl: 'https://example.com' }).length,
      0,
    );

    // 3. Cookies bridge stays strictly isolated per profile & reports profile-scoped tab IDs.
    await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'cookies.set',
      [{ url: 'https://work.example/', name: 'sid', value: 'work-token' }],
    );
    const workCookies = (await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'cookies.getAll',
      [{ url: 'https://work.example/' }],
    )) as Array<{ name: string; value: string }>;
    const personalCookies = (await bridgeRegistry.dispatchRpc(
      defaultSession,
      { extensionId: personalExtId, currentWindowId: null },
      'cookies.getAll',
      [{ url: 'https://work.example/' }],
    )) as Array<{ name: string; value: string }>;
    assert.equal(workCookies.length, 1);
    assert.equal(workCookies[0]!.value, 'work-token');
    assert.equal(personalCookies.length, 0);

    const workStores = (await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'cookies.getAllCookieStores',
      [],
    )) as Array<{ id: string; tabIds: number[] }>;
    assert.deepEqual(workStores[0]?.tabIds, [201, 202]);

    // 4. WebNavigation tracker stays strictly isolated per profile.
    bridgeRegistry.handleWebNavigationEvent(workSession, {
      kind: 'did-navigate',
      tabId: 201,
      url: 'https://work.example/dashboard',
      isMainFrame: true,
      frameProcessId: 10,
      frameRoutingId: 1,
    });
    assert.equal(work.extensionWebNavigation.getAllFrames({ tabId: 201 })?.length, 1);
    assert.equal(personal.extensionWebNavigation.getAllFrames({ tabId: 201 }), null);

    // 5. Notifications bridge stays strictly isolated per profile.
    await bridgeRegistry.dispatchRpc(
      workSession,
      { extensionId: workExtId, currentWindowId: null },
      'notifications.create',
      ['work-notif-1', { type: 'basic', title: 'Work Alert', message: 'Build green' }],
    );
    assert.deepEqual(work.extensionNotifications.getAll(workExtId), { 'work-notif-1': true });
    assert.deepEqual(personal.extensionNotifications.getAll(workExtId), {});
    assert.equal(createdNotifications.length, 1);

    // 6. Disposing Work profile tears down ONLY Work's bridge services & detaches Work's cookie listener.
    assert.equal(manager.disposeProfileRuntime('work'), true);
    assert.equal(bridgeRegistry.getActionStore(workSession), null);
    assert.equal(bridgeRegistry.getContextMenusRegistry(workSession), null);
    assert.equal(bridgeRegistry.getCookiesBridge(workSession), null);
    assert.equal(bridgeRegistry.getWebNavigationTracker(workSession), null);
    assert.equal(bridgeRegistry.getNotificationsBridge(workSession), null);
    assert.equal(workSession.cookieChangedListeners.size, 0);

    // Personal remains intact.
    assert.equal(bridgeRegistry.getActionStore(defaultSession), personal.extensionActionStore);
    assert.equal(defaultSession.cookieChangedListeners.size, 1);

    // 7. Disposing manager (quit) tears down Personal's bridge services cleanly without touching shell.
    manager.dispose();
    assert.equal(bridgeRegistry.getActionStore(defaultSession), null);
    assert.equal(bridgeRegistry.getContextMenusRegistry(defaultSession), null);
    assert.equal(bridgeRegistry.getCookiesBridge(defaultSession), null);
    assert.equal(bridgeRegistry.getWebNavigationTracker(defaultSession), null);
    assert.equal(bridgeRegistry.getNotificationsBridge(defaultSession), null);
    assert.equal(defaultSession.cookieChangedListeners.size, 0);
    assert.deepEqual(shellSession.mutationLog, []);

    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('per-profile password vault and Chrome native messaging are strictly isolated and torn down cleanly', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-profile-pw-nm-'));
  try {
    const settingsStore = createSettingsStore({ dataDir: rootDir, log: () => {} });
    const { provider, defaultSession, shellSession, getPartitionSession } = createMockProvider(rootDir);
    const bridgeRegistry = new extensionsMod.ChromeExtensionBridgeRegistry();

    // Deterministic in-memory VaultKeyProtector for pure-Node testing.
    const keyProtector: StorageModule.VaultKeyProtector = {
      isAvailable: () => true,
      encryptString: (plaintext: string) => Buffer.from(`wrapped:${plaintext}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        const raw = encrypted.toString('utf8');
        if (!raw.startsWith('wrapped:')) throw new Error('Invalid mock wrapped key');
        return raw.slice('wrapped:'.length);
      },
    };
    const touchIdPrompter = {
      canPrompt: () => true,
      prompt: async () => {},
    };
    const clipboardLog: string[] = [];
    const clipboardWriter = {
      writeText: (text: string) => {
        clipboardLog.push(text);
      },
      readText: () => clipboardLog[clipboardLog.length - 1] ?? '',
      clear: () => {
        clipboardLog.push('');
      },
    };

    // Create a minimal executable native messaging host script & manifest for testing child termination.
    const nmDir = path.join(rootDir, 'native-hosts');
    fs.mkdirSync(nmDir, { recursive: true });
    const hostScriptPath = path.join(nmDir, 'mock-host.sh');
    fs.writeFileSync(
      hostScriptPath,
      '#!/bin/sh\nwhile IFS= read -r _; do :; done\n',
      { mode: 0o755 },
    );
    const hostName = 'com.tilde.test_host';
    const extId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    fs.writeFileSync(
      path.join(nmDir, `${hostName}.json`),
      JSON.stringify({
        name: hostName,
        description: 'Tilde test native host',
        path: hostScriptPath,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${extId}/`],
      }),
    );

    const manager = createProfileRuntimeManager({
      dataDir: rootDir,
      settingsStore,
      sessionProvider: provider,
      shellSession,
      extensionBridgeRegistry: bridgeRegistry,
      passwordKeyProtector: keyProtector,
      passwordTouchIdPrompter: touchIdPrompter,
      passwordClipboard: clipboardWriter,
      nativeMessagingOptions: {
        searchDirs: [nmDir],
        gracefulShutdownMs: 50,
        forceKillMs: 100,
      },
      log: () => {},
    });

    const personal = manager.getOrCreateRuntime(DEFAULT_PROFILE_ID);
    const work = manager.getOrCreateRuntime('work');
    const workSession = getPartitionSession('persist:profile-work');
    assert.ok(workSession);

    // Distinct instances per profile, attached to each browsing session, never to shellSession.
    assert.notEqual(personal.passwordStore, work.passwordStore);
    assert.notEqual(personal.passwordManager, work.passwordManager);
    assert.notEqual(personal.nativeMessagingManager, work.nativeMessagingManager);
    assert.equal(bridgeRegistry.getNativeMessagingManager(defaultSession), personal.nativeMessagingManager);
    assert.equal(bridgeRegistry.getNativeMessagingManager(workSession), work.nativeMessagingManager);
    assert.equal(bridgeRegistry.getNativeMessagingManager(shellSession), null);
    assert.deepEqual(shellSession.mutationLog, []);

    // Passwords saved in Personal and Work remain completely isolated on disk and in memory.
    const personalSaved = personal.passwordManager.savePassword({
      origin: 'https://personal.example.com',
      username: 'alice@personal.example',
      password: 'PersonalSecret!123',
    });
    const workSaved = work.passwordManager.savePassword({
      origin: 'https://work.example.com',
      username: 'alice@work.example',
      password: 'WorkSecret!456',
    });
    assert.equal(personal.passwordManager.listPasswords().length, 1);
    assert.equal(work.passwordManager.listPasswords().length, 1);
    assert.equal(personal.passwordManager.listPasswords()[0]!.id, personalSaved.id);
    assert.equal(work.passwordManager.listPasswords()[0]!.id, workSaved.id);
    assert.equal(
      fs.existsSync(path.join(rootDir, storageMod.PASSWORDS_FILE_NAME)),
      true,
      'default profile vault should persist at <rootDir>/passwords.json',
    );
    assert.equal(
      fs.existsSync(path.join(work.dataDir, storageMod.PASSWORDS_FILE_NAME)),
      true,
      'work profile vault should persist at <workDataDir>/passwords.json',
    );

    // Spawn an active native messaging host child process in Work & Personal.
    const workPort = work.nativeMessagingManager.connectNative({
      hostName,
      extensionId: extId,
      ownerKey: 'work-owner',
    });
    const personalPort = personal.nativeMessagingManager.connectNative({
      hostName,
      extensionId: extId,
      ownerKey: 'personal-owner',
    });
    assert.equal(work.nativeMessagingManager.getActivePortCount(), 1);
    assert.equal(personal.nativeMessagingManager.getActivePortCount(), 1);
    assert.ok(workPort.portId);
    assert.ok(personalPort.portId);

    // Disposing Work runtime terminates Work's native messaging host and disposes Work's PasswordManager,
    // while leaving Personal's active host and password vault untouched.
    assert.equal(manager.disposeProfileRuntime('work'), true);
    await work.nativeMessagingManager.waitForPendingExits();
    assert.equal(work.nativeMessagingManager.getActivePortCount(), 0);
    assert.equal(bridgeRegistry.getNativeMessagingManager(workSession), null);
    const disposedReveal = await work.passwordManager.revealPassword(workSaved.id);
    assert.equal(disposedReveal.ok, false);
    assert.equal(personal.nativeMessagingManager.getActivePortCount(), 1);
    const personalReveal = await personal.passwordManager.revealPassword(personalSaved.id);
    assert.equal(personalReveal.ok, true);
    assert.equal(personalReveal.password, 'PersonalSecret!123');

    // Recreate Work, spawn another native host, and delete the Work profile:
    // verifies child termination + wiping <workDataDir>/passwords.json while keeping Personal intact.
    const work2 = manager.getOrCreateRuntime('work');
    assert.equal(work2.passwordManager.listPasswords().length, 1);
    work2.nativeMessagingManager.connectNative({
      hostName,
      extensionId: extId,
      ownerKey: 'work-owner-2',
    });
    assert.equal(work2.nativeMessagingManager.getActivePortCount(), 1);
    const deleteResult = await manager.deleteProfileRuntime('work');
    assert.equal(deleteResult.dataDirRemoved, true);
    assert.equal(work2.nativeMessagingManager.getActivePortCount(), 0);
    assert.equal(
      fs.existsSync(path.join(work2.dataDir, storageMod.PASSWORDS_FILE_NAME)),
      false,
      'deleteProfileRuntime must wipe <profileDataDir>/passwords.json',
    );
    assert.equal(
      fs.existsSync(path.join(rootDir, storageMod.PASSWORDS_FILE_NAME)),
      true,
      'deleting work profile must never affect default profile passwords.json',
    );

    // Manager dispose() on quit tears down Personal's remaining native host & password manager cleanly.
    manager.dispose();
    await personal.nativeMessagingManager.waitForPendingExits();
    assert.equal(personal.nativeMessagingManager.getActivePortCount(), 0);
    assert.equal(bridgeRegistry.getNativeMessagingManager(defaultSession), null);
    const afterQuitReveal = await personal.passwordManager.revealPassword(personalSaved.id);
    assert.equal(afterQuitReveal.ok, false);
    assert.deepEqual(shellSession.mutationLog, []);

    settingsStore.dispose();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
