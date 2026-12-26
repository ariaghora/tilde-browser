import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as PermissionsStoreModule from '../src/main/storage/permissions-store';
import type * as PermissionManagerModule from '../src/main/permission-manager';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const hasBuiltDist =
  fs.existsSync(path.resolve(testDir, '../dist/main/storage/permissions-store.js')) &&
  fs.existsSync(path.resolve(testDir, '../dist/main/permission-manager.js'));

if (!hasBuiltDist && typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith('file:')
      ) {
        const candidate = path.resolve(
          path.dirname(fileURLToPath(context.parentURL)),
          `${specifier}.ts`,
        );
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function loadDesktopModule<T>(distRelPath: string, srcRelPath: string): T {
  return (hasBuiltDist ? require(distRelPath) : require(srcRelPath)) as T;
}

const atomicFs = loadDesktopModule<typeof AtomicFsModule>(
  '../dist/main/storage/atomic-fs.js',
  '../src/main/storage/atomic-fs.ts',
);
const permissionsStoreMod = loadDesktopModule<typeof PermissionsStoreModule>(
  '../dist/main/storage/permissions-store.js',
  '../src/main/storage/permissions-store.ts',
);
const permissionManagerMod = loadDesktopModule<typeof PermissionManagerModule>(
  '../dist/main/permission-manager.js',
  '../src/main/permission-manager.ts',
);
const storageBarrel = loadDesktopModule<Record<string, unknown>>(
  '../dist/main/storage/index.js',
  '../src/main/storage/index.ts',
);

const { TILDE_DATA_DIR_ENV } = atomicFs;
const {
  PERMISSIONS_FILE_NAME,
  PERMISSIONS_SCHEMA_VERSION,
  SITE_PERMISSION_TYPES,
  PermissionsStore,
  createPermissionsStore,
  normalizeOrigin,
} = permissionsStoreMod;
const {
  AUTO_ALLOW_ELECTRON_PERMISSIONS,
  ELECTRON_PERMISSION_MAP,
  PermissionManager,
  createPermissionManager,
  isAutoAllowedElectronPermission,
  mapElectronPermission,
  resolveElectronPermission,
} = permissionManagerMod;

function makeTempDir(prefix = 'tilde-permissions-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface FakeSession extends PermissionManagerModule.PermissionSessionLike {
  requestHandler: PermissionManagerModule.PermissionRequestHandlerFn | null;
  checkHandler: PermissionManagerModule.PermissionCheckHandlerFn | null;
  requestHandlerHistory: Array<PermissionManagerModule.PermissionRequestHandlerFn | null>;
  checkHandlerHistory: Array<PermissionManagerModule.PermissionCheckHandlerFn | null>;
}

function createFakeSession(): FakeSession {
  const session: FakeSession = {
    requestHandler: null,
    checkHandler: null,
    requestHandlerHistory: [],
    checkHandlerHistory: [],
    setPermissionRequestHandler(handler) {
      session.requestHandler = handler;
      session.requestHandlerHistory.push(handler);
    },
    setPermissionCheckHandler(handler) {
      session.checkHandler = handler;
      session.checkHandlerHistory.push(handler);
    },
  };
  return session;
}

class FakeWebContents extends EventEmitter implements PermissionManagerModule.PermissionWebContentsLike {
  readonly id: number;
  private url: string;
  private destroyed = false;

  constructor(id: number, url: string) {
    super();
    this.id = id;
    this.url = url;
  }

  getURL(): string {
    return this.url;
  }

  setURL(nextUrl: string): void {
    this.url = nextUrl;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  simulateNavigate(nextUrl: string): void {
    this.url = nextUrl;
    this.emit('did-navigate', {}, nextUrl);
  }

  simulateDestroy(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

test('normalizeOrigin normalizes valid origins and rejects opaque/invalid inputs', () => {
  assert.equal(normalizeOrigin('https://Example.COM:443/some/path?q=1#hash'), 'https://example.com');
  assert.equal(normalizeOrigin('http://LOCALHOST:80/index.html'), 'http://localhost');
  assert.equal(normalizeOrigin('http://LOCALHOST:3000/app'), 'http://localhost:3000');
  assert.equal(
    normalizeOrigin('https://user:secret@Sub.Example.com:8443/path'),
    'https://sub.example.com:8443',
  );
  assert.equal(normalizeOrigin('http://[::1]:8080/test'), 'http://[::1]:8080');
  assert.equal(normalizeOrigin('http://[::1]:80/test'), 'http://[::1]');
  assert.equal(
    normalizeOrigin('blob:https://Meet.Example.com:443/550e8400-e29b-41d4-a716-446655440000'),
    'https://meet.example.com',
  );
  assert.equal(normalizeOrigin('file:///Users/demo/page.html'), 'file://');
  assert.equal(
    normalizeOrigin('chrome-extension://abcdefghijklmnop/popup.html'),
    'chrome-extension://abcdefghijklmnop',
  );

  for (const invalid of [
    '',
    '   ',
    'null',
    'about:blank',
    'data:text/html,<h1>hi</h1>',
    'javascript:alert(1)',
    'mailto:user@example.com',
    'not-a-valid-url',
    'http://',
  ]) {
    assert.equal(normalizeOrigin(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
});

test('PermissionsStore persists atomically at <userData>/permissions.json, honors TILDE_DATA_DIR, and notifies listeners', () => {
  const dir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const store = createPermissionsStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      now: () => now,
      log: () => undefined,
    });

    assert.equal(storageBarrel.createPermissionsStore, createPermissionsStore);
    assert.equal(storageBarrel.PermissionsStore, PermissionsStore);
    assert.equal(store.filePath, path.join(dir, PERMISSIONS_FILE_NAME));
    assert.equal(store.getDecision('https://example.com', 'camera'), 'ask');
    assert.deepEqual(store.listRules(), []);
    assert.ok(SITE_PERMISSION_TYPES.includes('camera'));
    assert.ok(SITE_PERMISSION_TYPES.includes('fullscreen'));

    const changeSnapshots: PermissionsStoreModule.SitePermissionRule[][] = [];
    const unsubscribe = store.onChange((rules) => {
      changeSnapshots.push(rules);
    });

    const rule1 = store.setDecision('https://Example.COM:443/meeting/123', 'camera', 'allow');
    assert.deepEqual(rule1, {
      origin: 'https://example.com',
      permission: 'camera',
      decision: 'allow',
      updatedAt: 1_700_000_000_000,
    });
    assert.equal(store.getDecision('https://example.com/other', 'camera'), 'allow');

    // No-op duplicate write should not emit another change event.
    store.setDecision('https://example.com', 'camera', 'allow');
    assert.equal(changeSnapshots.length, 1);

    now += 1000;
    store.setDecision('https://example.com', 'microphone', 'deny');
    now += 1000;
    store.setDecision('http://localhost:5173/foo', 'notifications', 'allow');
    assert.equal(changeSnapshots.length, 3);

    // Verify atomic JSON persistence with no leftover temp files.
    assert.equal(fs.existsSync(store.filePath), true);
    assert.equal(
      fs.readdirSync(dir).some((name) => name.endsWith('.tmp')),
      false,
    );
    const persisted = JSON.parse(fs.readFileSync(store.filePath, 'utf8')) as {
      version: number;
      rules: PermissionsStoreModule.SitePermissionRule[];
    };
    assert.equal(persisted.version, PERMISSIONS_SCHEMA_VERSION);
    assert.equal(persisted.rules.length, 3);

    // Reload from disk into a fresh store instance.
    const reloaded = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.equal(reloaded.getDecision('https://example.com', 'camera'), 'allow');
    assert.equal(reloaded.getDecision('https://example.com', 'microphone'), 'deny');
    assert.equal(reloaded.getDecision('http://localhost:5173', 'notifications'), 'allow');
    assert.equal(reloaded.getDecision('https://example.com', 'geolocation'), 'ask');
    assert.equal(reloaded.listRules().length, 3);
    assert.deepEqual(
      reloaded.listForOrigin('https://EXAMPLE.COM:443/test').map((r) => [r.permission, r.decision]),
      [
        ['camera', 'allow'],
        ['microphone', 'deny'],
      ],
    );

    // Setting back to 'ask' removes the override and persists.
    assert.equal(reloaded.setDecision('https://example.com', 'camera', 'ask'), null);
    assert.equal(reloaded.getDecision('https://example.com', 'camera'), 'ask');
    assert.equal(reloaded.listForOrigin('https://example.com').length, 1);

    // clearOrigin removes only that origin's rules.
    assert.equal(reloaded.clearOrigin('https://example.com'), 1);
    assert.equal(reloaded.listForOrigin('https://example.com').length, 0);
    assert.equal(reloaded.listRules().length, 1);

    const afterClearOrigin = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.deepEqual(
      afterClearOrigin.listRules().map((r) => r.origin),
      ['http://localhost:5173'],
    );

    // clearAll removes remaining rules and persists.
    assert.equal(afterClearOrigin.clearAll(), 1);
    assert.equal(afterClearOrigin.clearAll(), 0);
    const afterClearAll = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.deepEqual(afterClearAll.listRules(), []);

    // Unsubscribe prevents future notifications.
    unsubscribe();
    store.setDecision('https://another.example', 'geolocation', 'deny');
    assert.equal(changeSnapshots.length, 3);

    store.dispose();
    reloaded.dispose();
    afterClearOrigin.dispose();
    afterClearAll.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PermissionsStore quarantines corrupt and schema-invalid JSON files and recovers cleanly', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, PERMISSIONS_FILE_NAME);

    // 1. Corrupt truncated JSON.
    fs.writeFileSync(filePath, '{"version": 1, "rules": [broken', 'utf8');
    const store1 = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.deepEqual(store1.listRules(), []);
    const backupsAfterTruncated = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${PERMISSIONS_FILE_NAME}.corrupt.`));
    assert.equal(backupsAfterTruncated.length, 1);

    // Saving after recovery writes a clean valid file.
    store1.setDecision('https://recovery.example', 'midi', 'allow');
    const verified1 = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.equal(verified1.getDecision('https://recovery.example', 'midi'), 'allow');

    // 2. Valid JSON with invalid schema version.
    fs.writeFileSync(filePath, JSON.stringify({ version: 99, rules: 'invalid' }), 'utf8');
    const store2 = createPermissionsStore({ dataDir: dir, log: () => undefined });
    assert.deepEqual(store2.listRules(), []);
    const backupsAfterBadSchema = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${PERMISSIONS_FILE_NAME}.corrupt.`));
    assert.equal(backupsAfterBadSchema.length, 2);

    store1.dispose();
    verified1.dispose();
    store2.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Electron permission string mapping covers media, clipboard, standard web APIs, and auto-allow invariants', () => {
  assert.equal(ELECTRON_PERMISSION_MAP['clipboard-read'], 'clipboard');
  assert.equal(ELECTRON_PERMISSION_MAP['clipboard-sanitized-write'], 'clipboard');
  assert.equal(ELECTRON_PERMISSION_MAP.mediaKeySystem, 'mediaKeySystem');
  assert.equal(AUTO_ALLOW_ELECTRON_PERMISSIONS.has('mediaKeySystem'), true);
  assert.equal(AUTO_ALLOW_ELECTRON_PERMISSIONS.has('fullscreen'), true);
  assert.equal(isAutoAllowedElectronPermission('mediaKeySystem'), true);
  assert.equal(isAutoAllowedElectronPermission('fullscreen'), true);
  assert.equal(isAutoAllowedElectronPermission('camera'), false);

  assert.deepEqual(mapElectronPermission('media', { mediaTypes: ['video'] }), ['camera']);
  assert.deepEqual(mapElectronPermission('media', { mediaTypes: ['audio'] }), ['microphone']);
  assert.deepEqual(mapElectronPermission('media', { mediaTypes: ['video', 'audio'] }), [
    'camera',
    'microphone',
  ]);
  assert.deepEqual(mapElectronPermission('media', { mediaType: 'video' }), ['camera']);
  assert.deepEqual(mapElectronPermission('media', { mediaType: 'audio' }), ['microphone']);
  assert.deepEqual(mapElectronPermission('media', {}), ['media']);

  assert.deepEqual(mapElectronPermission('notifications'), ['notifications']);
  assert.deepEqual(mapElectronPermission('geolocation'), ['geolocation']);
  assert.deepEqual(mapElectronPermission('clipboard-read'), ['clipboard']);
  assert.deepEqual(mapElectronPermission('clipboard-sanitized-write'), ['clipboard']);
  assert.deepEqual(mapElectronPermission('midi'), ['midi']);
  assert.deepEqual(mapElectronPermission('pointerLock'), ['pointerLock']);
  assert.deepEqual(mapElectronPermission('fullscreen'), ['fullscreen']);
  assert.deepEqual(mapElectronPermission('mediaKeySystem'), []);
  assert.deepEqual(mapElectronPermission('unknown'), []);

  assert.deepEqual(resolveElectronPermission('mediaKeySystem'), {
    electronPermission: 'mediaKeySystem',
    autoAllow: true,
    permissions: [],
  });
  assert.deepEqual(resolveElectronPermission('fullscreen'), {
    electronPermission: 'fullscreen',
    autoAllow: true,
    permissions: ['fullscreen'],
  });
});

test('PermissionManager ALWAYS auto-allows Widevine mediaKeySystem and HTML5 fullscreen', () => {
  const dir = makeTempDir();
  try {
    const store = createPermissionsStore({ dataDir: dir, log: () => undefined });
    // Even if a stored deny rule somehow exists for fullscreen, auto-allow invariant wins.
    store.setDecision('https://www.netflix.com', 'fullscreen', 'deny');

    const promptUpdates: PermissionManagerModule.PermissionPromptSnapshot[][] = [];
    const manager = createPermissionManager({
      store,
      onPromptsChange: (prompts) => promptUpdates.push(prompts),
      log: () => undefined,
    });
    assert.ok(manager instanceof PermissionManager);

    const session = createFakeSession();
    const wc = new FakeWebContents(10, 'https://www.netflix.com/watch/12345');
    manager.attachToSession(session, () => 'pane-netflix');

    assert.ok(session.checkHandler);
    assert.ok(session.requestHandler);

    // Widevine DRM check & request always allowed, no prompt queued.
    assert.equal(
      session.checkHandler(wc, 'mediaKeySystem', 'https://www.netflix.com', { isMainFrame: true }),
      true,
    );
    let drmGranted: boolean | null = null;
    session.requestHandler(
      wc,
      'mediaKeySystem',
      (granted) => {
        drmGranted = granted;
      },
      { requestingUrl: 'https://www.netflix.com/watch/12345', isMainFrame: true },
    );
    assert.equal(drmGranted, true);

    // HTML5 fullscreen check & request always allowed, no prompt queued.
    assert.equal(
      session.checkHandler(wc, 'fullscreen', 'https://www.netflix.com', { isMainFrame: true }),
      true,
    );
    let fullscreenGranted: boolean | null = null;
    session.requestHandler(
      wc,
      'fullscreen',
      (granted) => {
        fullscreenGranted = granted;
      },
      { requestingUrl: 'https://www.netflix.com/watch/12345', isMainFrame: true },
    );
    assert.equal(fullscreenGranted, true);

    // Standard web-platform storage, sync, and playback permissions required by streaming
    // sites (e.g. Netflix persistent-storage, reCAPTCHA storage-access, background-sync,
    // screen-wake-lock, automatic-fullscreen) are also auto-allowed without prompting.
    for (const streamingPerm of [
      'automatic-fullscreen',
      'persistent-storage',
      'storage-access',
      'top-level-storage-access',
      'background-sync',
      'screen-wake-lock',
    ]) {
      assert.equal(
        isAutoAllowedElectronPermission(streamingPerm),
        true,
        `expected ${streamingPerm} to be auto-allowed`,
      );
      assert.equal(
        session.checkHandler(wc, streamingPerm, 'https://www.netflix.com', { isMainFrame: true }),
        true,
        `expected checkHandler to allow ${streamingPerm}`,
      );
      let grantedResult: boolean | null = null;
      session.requestHandler(
        wc,
        streamingPerm,
        (granted) => {
          grantedResult = granted;
        },
        { requestingUrl: 'https://www.netflix.com/watch/12345', isMainFrame: false },
      );
      assert.equal(grantedResult, true, `expected requestHandler to grant ${streamingPerm}`);
    }

    assert.deepEqual(manager.getPendingPrompts(), []);
    assert.equal(promptUpdates.length, 0);

    manager.dispose();
    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PermissionManager applies stored allow/deny fast paths immediately and denies unknown permissions', () => {
  const dir = makeTempDir();
  try {
    const store = createPermissionsStore({ dataDir: dir, log: () => undefined });
    store.setDecision('https://meet.example.com', 'camera', 'allow');
    store.setDecision('https://meet.example.com', 'microphone', 'deny');
    store.setDecision('https://docs.example.com', 'clipboard', 'allow');

    const manager = createPermissionManager({ store, log: () => undefined });
    const session = createFakeSession();
    const meetWc = new FakeWebContents(1, 'https://meet.example.com/room');
    const docsWc = new FakeWebContents(2, 'https://docs.example.com/doc/1');
    manager.attachToSession(session, (wc) => (wc === meetWc ? 'pane-1' : 'pane-2'));

    // Stored allow fast path: camera check & request immediately allowed.
    assert.equal(
      session.checkHandler!(meetWc, 'media', 'https://meet.example.com', { mediaType: 'video' }),
      true,
    );
    let cameraResult: boolean | null = null;
    session.requestHandler!(
      meetWc,
      'media',
      (granted) => {
        cameraResult = granted;
      },
      { securityOrigin: 'https://meet.example.com', mediaTypes: ['video'] },
    );
    assert.equal(cameraResult, true);

    // Stored allow fast path: clipboard-read & clipboard-sanitized-write share 'clipboard'.
    assert.equal(
      session.checkHandler!(docsWc, 'clipboard-read', 'https://docs.example.com', {}),
      true,
    );
    let clipWriteResult: boolean | null = null;
    session.requestHandler!(
      docsWc,
      'clipboard-sanitized-write',
      (granted) => {
        clipWriteResult = granted;
      },
      { requestingUrl: 'https://docs.example.com/doc/1' },
    );
    assert.equal(clipWriteResult, true);

    // Stored deny fast path: microphone immediately denied; combined video+audio also immediately denied.
    assert.equal(
      session.checkHandler!(meetWc, 'media', 'https://meet.example.com', { mediaType: 'audio' }),
      false,
    );
    let combinedResult: boolean | null = null;
    session.requestHandler!(
      meetWc,
      'media',
      (granted) => {
        combinedResult = granted;
      },
      { securityOrigin: 'https://meet.example.com', mediaTypes: ['video', 'audio'] },
    );
    assert.equal(combinedResult, false);

    // Unknown/unmanaged permission is denied without prompting.
    assert.equal(session.checkHandler!(docsWc, 'usb', 'https://docs.example.com', {}), false);
    let usbResult: boolean | null = null;
    session.requestHandler!(
      docsWc,
      'usb',
      (granted) => {
        usbResult = granted;
      },
      { requestingUrl: 'https://docs.example.com/doc/1' },
    );
    assert.equal(usbResult, false);
    assert.deepEqual(manager.getPendingPrompts(), []);

    manager.dispose();
    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PermissionManager interactive prompt queue handles allow, deny, allow-once, and combined media', () => {
  const dir = makeTempDir();
  try {
    let now = 1_700_000_010_000;
    const store = createPermissionsStore({ dataDir: dir, now: () => now, log: () => undefined });
    const promptEvents: PermissionManagerModule.PermissionPromptSnapshot[][] = [];
    const manager = createPermissionManager({
      store,
      now: () => now,
      onPromptsChange: (prompts) => promptEvents.push(prompts),
      log: () => undefined,
    });

    const session = createFakeSession();
    const wc = new FakeWebContents(7, 'https://app.example.com/dashboard');
    manager.attachToSession(session, () => 'pane-7');

    // 1. 'ask' check returns false so Chromium proceeds to permission request.
    assert.equal(
      session.checkHandler!(wc, 'notifications', 'https://app.example.com', {}),
      false,
    );

    // Enqueue notifications prompt -> respond('allow') persists decision.
    let notifGranted: boolean | null = null;
    session.requestHandler!(
      wc,
      'notifications',
      (granted) => {
        notifGranted = granted;
      },
      { requestingUrl: 'https://APP.EXAMPLE.COM:443/dashboard' },
    );
    assert.equal(notifGranted, null);
    assert.equal(manager.getPendingPrompts().length, 1);
    const notifPrompt = manager.getPendingPrompts()[0]!;
    assert.equal(notifPrompt.paneId, 'pane-7');
    assert.equal(notifPrompt.origin, 'https://app.example.com');
    assert.equal(notifPrompt.permission, 'notifications');
    assert.equal(notifPrompt.requestedAt, 1_700_000_010_000);

    assert.equal(manager.respond(notifPrompt.requestId, 'allow'), true);
    assert.equal(notifGranted, true);
    assert.equal(manager.getPendingPrompts().length, 0);
    assert.equal(store.getDecision('https://app.example.com', 'notifications'), 'allow');
    // Double respond is a safe no-op.
    assert.equal(manager.respond(notifPrompt.requestId, 'deny'), false);
    assert.equal(
      session.checkHandler!(wc, 'notifications', 'https://app.example.com', {}),
      true,
    );

    // 2. Geolocation prompt -> respond('deny') persists denial.
    now += 1000;
    let geoGranted: boolean | null = null;
    session.requestHandler!(
      wc,
      'geolocation',
      (granted) => {
        geoGranted = granted;
      },
      { requestingUrl: 'https://app.example.com/map' },
    );
    const geoPrompt = manager.getPendingPrompts()[0]!;
    assert.equal(geoPrompt.permission, 'geolocation');
    assert.equal(manager.respond(geoPrompt.requestId, 'deny'), true);
    assert.equal(geoGranted, false);
    assert.equal(store.getDecision('https://app.example.com', 'geolocation'), 'deny');

    // Next geolocation request immediately denied without queueing.
    let secondGeoGranted: boolean | null = null;
    session.requestHandler!(
      wc,
      'geolocation',
      (granted) => {
        secondGeoGranted = granted;
      },
      { requestingUrl: 'https://app.example.com/map' },
    );
    assert.equal(secondGeoGranted, false);
    assert.equal(manager.getPendingPrompts().length, 0);

    // 3. PointerLock prompt -> respond('allow-once') grants without persisting.
    now += 1000;
    let lockGranted1: boolean | null = null;
    session.requestHandler!(
      wc,
      'pointerLock',
      (granted) => {
        lockGranted1 = granted;
      },
      { requestingUrl: 'https://app.example.com/game' },
    );
    const lockPrompt = manager.getPendingPrompts()[0]!;
    assert.equal(lockPrompt.permission, 'pointerLock');
    assert.equal(manager.respond(lockPrompt.requestId, 'allow-once'), true);
    assert.equal(lockGranted1, true);
    assert.equal(store.getDecision('https://app.example.com', 'pointerLock'), 'ask');

    // Subsequent pointerLock request prompts again because allow-once was not persisted.
    let lockGranted2: boolean | null = null;
    session.requestHandler!(
      wc,
      'pointerLock',
      (granted) => {
        lockGranted2 = granted;
      },
      { requestingUrl: 'https://app.example.com/game' },
    );
    assert.equal(lockGranted2, null);
    assert.equal(manager.getPendingPrompts().length, 1);
    assert.equal(manager.cancelRequest(manager.getPendingPrompts()[0]!.requestId), true);
    assert.equal(lockGranted2, false);

    // 4. Combined media request (video + audio) persists both camera and microphone on allow.
    now += 1000;
    let avGranted: boolean | null = null;
    session.requestHandler!(
      wc,
      'media',
      (granted) => {
        avGranted = granted;
      },
      { securityOrigin: 'https://call.example.com', mediaTypes: ['video', 'audio'] },
    );
    const avPrompt = manager.getPendingPrompts()[0]!;
    assert.equal(avPrompt.permission, 'media');
    assert.deepEqual(avPrompt.permissions, ['camera', 'microphone']);
    assert.equal(manager.respond(avPrompt.requestId, 'allow'), true);
    assert.equal(avGranted, true);
    assert.equal(store.getDecision('https://call.example.com', 'camera'), 'allow');
    assert.equal(store.getDecision('https://call.example.com', 'microphone'), 'allow');

    // Verify change callbacks fired for enqueue & resolve transitions.
    assert.ok(promptEvents.length >= 8);

    manager.dispose();
    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PermissionManager auto-cancels pending prompts on cancelForPane, cross-origin navigation, pane destroy, and dispose', () => {
  const dir = makeTempDir();
  try {
    const store = createPermissionsStore({ dataDir: dir, log: () => undefined });
    const manager = createPermissionManager({ store, log: () => undefined });
    const session = createFakeSession();

    const wcPaneA = new FakeWebContents(101, 'https://alpha.example.com/page1');
    const wcPaneB = new FakeWebContents(102, 'https://beta.example.com/page1');
    manager.attachToSession(session, (wc) => {
      if (wc === wcPaneA) return 'pane-A';
      if (wc === wcPaneB) return 'pane-B';
      return null;
    });

    // Enqueue prompts on both panes.
    let paneAGranted: boolean | null = null;
    session.requestHandler!(
      wcPaneA,
      'notifications',
      (granted) => {
        paneAGranted = granted;
      },
      { requestingUrl: 'https://alpha.example.com/page1' },
    );
    let paneBGranted: boolean | null = null;
    session.requestHandler!(
      wcPaneB,
      'geolocation',
      (granted) => {
        paneBGranted = granted;
      },
      { requestingUrl: 'https://beta.example.com/page1' },
    );
    assert.equal(manager.getPendingPrompts().length, 2);

    // Same-origin navigation on pane A does NOT cancel its prompt.
    wcPaneA.simulateNavigate('https://alpha.example.com/page2');
    assert.equal(paneAGranted, null);
    assert.equal(manager.getPendingPrompts('pane-A').length, 1);

    // Cross-origin navigation on pane A auto-denies without persisting deny.
    wcPaneA.simulateNavigate('https://other.example.com/home');
    assert.equal(paneAGranted, false);
    assert.equal(manager.getPendingPrompts('pane-A').length, 0);
    assert.equal(store.getDecision('https://alpha.example.com', 'notifications'), 'ask');

    // Pane B prompt is still alive; cancelForPane with same keepOrigin preserves it.
    assert.equal(
      manager.cancelForPane('pane-B', { keepOrigin: 'https://beta.example.com/subpath' }),
      0,
    );
    assert.equal(paneBGranted, null);

    // cancelForPane on pane-B (e.g. pane closed) auto-denies it without persisting.
    assert.equal(manager.cancelForPane('pane-B'), 1);
    assert.equal(paneBGranted, false);
    assert.equal(store.getDecision('https://beta.example.com', 'geolocation'), 'ask');
    assert.equal(manager.getPendingPrompts().length, 0);

    // WebContents destroyed event auto-denies pending prompt.
    let destroyGranted: boolean | null = null;
    session.requestHandler!(
      wcPaneB,
      'midi',
      (granted) => {
        destroyGranted = granted;
      },
      { requestingUrl: 'https://beta.example.com/synth' },
    );
    assert.equal(manager.getPendingPrompts().length, 1);
    wcPaneB.simulateDestroy();
    assert.equal(destroyGranted, false);
    assert.equal(manager.getPendingPrompts().length, 0);

    // Dispose auto-denies remaining prompts and detaches session handlers.
    let disposeGranted: boolean | null = null;
    session.requestHandler!(
      wcPaneA,
      'camera' as unknown as string,
      () => undefined,
      { requestingUrl: 'https://other.example.com/home' },
    );
    session.requestHandler!(
      wcPaneA,
      'notifications',
      (granted) => {
        disposeGranted = granted;
      },
      { requestingUrl: 'https://other.example.com/home' },
    );
    assert.equal(manager.getPendingPrompts().length, 1);

    manager.dispose();
    assert.equal(disposeGranted, false);
    assert.equal(manager.getPendingPrompts().length, 0);
    assert.equal(session.requestHandler, null);
    assert.equal(session.checkHandler, null);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
