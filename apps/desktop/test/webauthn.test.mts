import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import * as crypto from 'node:crypto';
import type * as WebAuthnModule from '../src/main/webauthn';
import type * as ExtensionManagerModule from '../src/main/extensions/extension-manager';
import type * as WebAuthnMacOsNativeModule from '../src/main/webauthn-macos-native';
import type * as WebAuthnCborModule from '../src/main/webauthn-cbor';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const hasBuiltDist =
  fs.existsSync(path.resolve(testDir, '../dist/main/webauthn.js')) &&
  fs.existsSync(path.resolve(testDir, '../dist/main/extensions/extension-manager.js'));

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

function loadDesktopModule<T>(distRel: string, srcRel: string): T {
  return require(path.resolve(testDir, hasBuiltDist ? distRel : srcRel)) as T;
}

const webauthn = loadDesktopModule<typeof WebAuthnModule>(
  '../dist/main/webauthn.js',
  '../src/main/webauthn.ts',
);
const { SHELL_SESSION_PARTITION } = loadDesktopModule<typeof ExtensionManagerModule>(
  '../dist/main/extensions/extension-manager.js',
  '../src/main/extensions/extension-manager.ts',
);
const macosNative = loadDesktopModule<typeof WebAuthnMacOsNativeModule>(
  '../dist/main/webauthn-macos-native.js',
  '../src/main/webauthn-macos-native.ts',
);
const webauthnCbor = loadDesktopModule<typeof WebAuthnCborModule>(
  '../dist/main/webauthn-cbor.js',
  '../src/main/webauthn-cbor.ts',
);

const SAMPLE_PROFILE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>TeamIdentifier</key>
  <array><string>ABCDE12345</string></array>
  <key>Entitlements</key>
  <dict>
    <key>com.apple.application-identifier</key>
    <string>ABCDE12345.com.tilde.browser</string>
    <key>keychain-access-groups</key>
    <array>
      <string>ABCDE12345.*</string>
    </array>
  </dict>
</dict>
</plist>`;

const SAMPLE_SIGNED_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.application-identifier</key>
  <string>ABCDE12345.com.tilde.browser</string>
  <key>keychain-access-groups</key>
  <array>
    <string>ABCDE12345.com.tilde.browser.webauthn</string>
  </array>
</dict>
</plist>`;

const SAMPLE_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.tilde.browser</string>
</dict>
</plist>`;

function makeFakeProfileBlob(plistXml: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x30, 0x82, 0x01, 0x02, 0x00, 0xff]),
    Buffer.from(plistXml, 'utf8'),
    Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef]),
  ]);
}

class FakeSession extends EventEmitter {
  readonly partition?: string;
  private readonly storagePath: string | null;

  constructor(options: { partition?: string; storagePath?: string | null } = {}) {
    super();
    this.partition = options.partition;
    this.storagePath = options.storagePath ?? null;
  }

  getStoragePath(): string | null {
    return this.storagePath;
  }
}

class FakeWebContents extends EventEmitter {
  readonly id: number;
  url: string;
  destroyed = false;
  readonly executedScripts: string[] = [];

  constructor(id: number, url = 'https://github.com/login') {
    super();
    this.id = id;
    this.url = url;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getURL(): string {
    return this.url;
  }

  async executeJavaScript(code: string): Promise<unknown> {
    this.executedScripts.push(code);
    return undefined;
  }
}

test('deriveWebAuthnKeychainAccessGroup formats and validates team/bundle identifiers', () => {
  assert.equal(
    webauthn.deriveWebAuthnKeychainAccessGroup('ABCDE12345', 'com.tilde.browser'),
    'ABCDE12345.com.tilde.browser.webauthn',
  );
  assert.equal(
    webauthn.deriveWebAuthnKeychainAccessGroup('  TEAM999999  ', ' com.example.app '),
    'TEAM999999.com.example.app.webauthn',
  );
  assert.throws(() => webauthn.deriveWebAuthnKeychainAccessGroup('', 'com.tilde.browser'));
  assert.throws(() => webauthn.deriveWebAuthnKeychainAccessGroup('TEAM 123', 'com.tilde.browser'));
  assert.throws(() => webauthn.deriveWebAuthnKeychainAccessGroup('ABCDE12345', ''));
});

test('resolveMacAppBundlePath and plist helpers parse CMS blobs and prioritize .webauthn group', () => {
  assert.equal(
    webauthn.resolveMacAppBundlePath('/Applications/Tilde.app/Contents/MacOS/Tilde'),
    '/Applications/Tilde.app',
  );
  assert.equal(
    webauthn.resolveMacAppBundlePath('/usr/local/bin/node'),
    null,
  );

  const extracted = webauthn.extractXmlPlistFromBytes(makeFakeProfileBlob(SAMPLE_PROFILE_PLIST));
  assert.ok(extracted && extracted.includes('ABCDE12345.com.tilde.browser'));
  assert.equal(
    webauthn.extractApplicationIdentifierFromPlist(extracted),
    'ABCDE12345.com.tilde.browser',
  );
  assert.deepEqual(webauthn.extractKeychainAccessGroupsFromPlist(extracted), ['ABCDE12345.*']);
  assert.equal(
    webauthn.isKeychainGroupAuthorizedByProfile('ABCDE12345.com.tilde.browser.webauthn', ['ABCDE12345.*']),
    true,
  );
  assert.equal(
    webauthn.isKeychainGroupAuthorizedByProfile('OTHER99999.com.tilde.browser.webauthn', ['ABCDE12345.*']),
    false,
  );
  assert.equal(
    webauthn.isKeychainGroupAuthorizedByProfile('ABCDE12345.*', ['ABCDE12345.*']),
    false,
  );

  assert.equal(
    webauthn.selectPreferredKeychainAccessGroup(
      [
        'ABCDE12345.com.tilde.browser',
        'ABCDE12345.other.webauthn',
        'ABCDE12345.com.tilde.browser.webauthn',
      ],
      'com.tilde.browser',
    ),
    'ABCDE12345.com.tilde.browser.webauthn',
  );
  assert.equal(
    webauthn.selectPreferredKeychainAccessGroup(
      ['ABCDE12345.other', 'ABCDE12345.com.tilde.browser'],
      'com.tilde.browser',
    ),
    'ABCDE12345.com.tilde.browser',
  );
});

test('inspectMacWebAuthnCapability and configureMacTouchIdWebAuthn cover all capability branches', () => {
  const configuredCalls: WebAuthnModule.WebAuthnConfigureOptionsLike[] = [];
  const fakeApp: WebAuthnModule.WebAuthnAppLike = {
    isPackaged: true,
    configureWebAuthn(opts) {
      configuredCalls.push(opts);
    },
  };

  // 1. Unsupported platform (Linux/Windows)
  const linuxStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'linux',
    isPackaged: true,
    env: {},
    log: () => {},
  });
  assert.deepEqual(linuxStatus, {
    touchIdConfigured: false,
    keychainAccessGroup: null,
    reason: 'unsupported-platform',
  });
  assert.equal(configuredCalls.length, 0);

  // 2. Unpackaged dev build on macOS
  const devStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'darwin',
    isPackaged: false,
    env: {},
    log: () => {},
  });
  assert.deepEqual(devStatus, {
    touchIdConfigured: false,
    keychainAccessGroup: null,
    reason: 'not-packaged',
  });
  assert.equal(configuredCalls.length, 0);

  // 3. Packaged macOS build missing embedded.provisionprofile
  const missingProfileStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/Tilde.app/Contents/MacOS/Tilde',
    env: {},
    fileExists: () => false,
    log: () => {},
  });
  assert.deepEqual(missingProfileStatus, {
    touchIdConfigured: false,
    keychainAccessGroup: null,
    reason: 'missing-provisioning-profile',
  });
  assert.equal(configuredCalls.length, 0);

  // 4. Packaged macOS build with profile but missing signed keychain-access-groups entitlement
  const missingEntStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/Tilde.app/Contents/MacOS/Tilde',
    env: {},
    fileExists: (p) =>
      p.endsWith('embedded.provisionprofile') || p.endsWith('Info.plist'),
    readFile: (p) =>
      p.endsWith('Info.plist')
        ? Buffer.from(SAMPLE_INFO_PLIST, 'utf8')
        : makeFakeProfileBlob(SAMPLE_PROFILE_PLIST),
    readSignedEntitlements: () => '<plist><dict></dict></plist>',
    log: () => {},
  });
  assert.deepEqual(missingEntStatus, {
    touchIdConfigured: false,
    keychainAccessGroup: null,
    reason: 'missing-entitlement',
  });
  assert.equal(configuredCalls.length, 0);

  // 5. Packaged macOS build with profile + matching signed entitlement -> configures touchID ONLY (never platformPasskeys)
  const okStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'darwin',
    isPackaged: true,
    execPath: '/Applications/Tilde.app/Contents/MacOS/Tilde',
    env: {},
    fileExists: (p) =>
      p.endsWith('embedded.provisionprofile') || p.endsWith('Info.plist'),
    readFile: (p) =>
      p.endsWith('Info.plist')
        ? Buffer.from(SAMPLE_INFO_PLIST, 'utf8')
        : makeFakeProfileBlob(SAMPLE_PROFILE_PLIST),
    readSignedEntitlements: () => SAMPLE_SIGNED_ENTITLEMENTS_PLIST,
    log: () => {},
  });
  assert.deepEqual(okStatus, {
    touchIdConfigured: true,
    keychainAccessGroup: 'ABCDE12345.com.tilde.browser.webauthn',
    reason: 'configured',
  });
  assert.equal(configuredCalls.length, 1);
  assert.deepEqual(configuredCalls[0], {
    touchID: {
      keychainAccessGroup: 'ABCDE12345.com.tilde.browser.webauthn',
      promptReason: webauthn.DEFAULT_WEBAUTHN_PROMPT_REASON,
    },
  });
  assert.equal(configuredCalls[0].platformPasskeys, undefined);

  // 6. Explicit env override TILDE_WEBAUTHN_KEYCHAIN_GROUP works even when unpackaged
  const overrideStatus = webauthn.configureMacTouchIdWebAuthn({
    app: fakeApp,
    platform: 'darwin',
    isPackaged: false,
    env: {
      [webauthn.WEBAUTHN_KEYCHAIN_OVERRIDE_ENV]: 'TESTTEAM01.com.tilde.browser.webauthn',
    },
    promptReason: 'sign in on $1',
    log: () => {},
  });
  assert.deepEqual(overrideStatus, {
    touchIdConfigured: true,
    keychainAccessGroup: 'TESTTEAM01.com.tilde.browser.webauthn',
    reason: 'configured',
  });
  assert.deepEqual(configuredCalls[1], {
    touchID: {
      keychainAccessGroup: 'TESTTEAM01.com.tilde.browser.webauthn',
      promptReason: 'sign in on $1',
    },
  });
});

test('WebAuthnManager rejects SHELL_SESSION_PARTITION by partition name and storage path', () => {
  const manager = webauthn.createWebAuthnManager({ log: () => {} });

  const shellByPartition = new FakeSession({ partition: SHELL_SESSION_PARTITION });
  assert.throws(
    () =>
      manager.attachToSession(shellByPartition, {
        resolveTarget: () => ({ windowId: 1, paneId: 'pane-1' }),
      }),
    /tilde-shell/,
  );

  const shellByOption = new FakeSession();
  assert.throws(
    () =>
      manager.attachToSession(shellByOption, {
        partition: SHELL_SESSION_PARTITION,
        resolveTarget: () => ({ windowId: 1, paneId: 'pane-1' }),
      }),
    /tilde-shell/,
  );

  const shellByStorage = new FakeSession({
    storagePath: `/Users/dev/Library/Application Support/Tilde/Partitions/${SHELL_SESSION_PARTITION}`,
  });
  assert.throws(
    () =>
      manager.attachToSession(shellByStorage, {
        resolveTarget: () => ({ windowId: 1, paneId: 'pane-1' }),
      }),
    /tilde-shell/,
  );

  manager.dispose();
});

test('WebAuthnManager handles single/multi-account selection, byte credentialId normalization, and exactly-once settling', () => {
  const manager = webauthn.createWebAuthnManager({
    capabilityStatus: {
      touchIdConfigured: true,
      keychainAccessGroup: 'ABCDE12345.com.tilde.browser.webauthn',
      reason: 'configured',
    },
    accountSelectionTimeoutMs: 0,
    log: () => {},
  });

  const ses = new FakeSession({ partition: 'persist:profile-default' });
  const changeEvents: number[] = [];
  manager.onPromptsChange((prompts) => changeEvents.push(prompts.length));

  manager.attachToSession(ses, {
    partition: 'persist:profile-default',
    resolveTarget: (frame) =>
      frame?.routingId === 42
        ? { windowId: 7, paneId: 'pane-login' }
        : { windowId: 7, paneId: 'pane-other' },
  });

  const rawCredBytes = Uint8Array.from([1, 2, 3, 4, 5, 6]);
  const expectedBase64Url = Buffer.from(rawCredBytes).toString('base64url');
  const callbackCalls: Array<string | null | undefined> = [];

  ses.emit(
    'select-webauthn-account',
    {},
    {
      relyingPartyId: 'github.com',
      frame: { routingId: 42, url: 'https://github.com/session' },
      accounts: [
        {
          credentialId: 'cred-alice-url-safe',
          name: 'alice@example.com',
          displayName: 'Alice',
          userHandle: 'dXNlci0x',
        },
        {
          credentialId: rawCredBytes,
          displayName: 'Bob Binary',
          userHandle: Uint8Array.from([9, 8, 7]),
        },
        // Duplicate should be deduplicated
        {
          credentialId: 'cred-alice-url-safe',
          name: 'alice-dup@example.com',
        },
      ],
    },
    (credId?: string | null) => {
      callbackCalls.push(credId);
    },
  );

  const prompt = manager.getPendingPrompt({ windowId: 7, paneId: 'pane-login' });
  assert.ok(prompt, 'pending prompt must be tracked for windowId 7 / pane-login');
  assert.equal(prompt.relyingPartyId, 'github.com');
  assert.equal(prompt.paneId, 'pane-login');
  assert.equal(prompt.accounts.length, 2);
  assert.equal(prompt.accounts[0].credentialId, 'cred-alice-url-safe');
  assert.equal(prompt.accounts[0].name, 'alice@example.com');
  assert.equal(prompt.accounts[1].credentialId, expectedBase64Url);
  assert.equal(prompt.accounts[1].name, 'Bob Binary');
  assert.equal(prompt.accounts[1].userHandle, Buffer.from([9, 8, 7]).toString('base64url'));

  // Select second account
  assert.equal(manager.respondAccountSelection(prompt.requestId, expectedBase64Url), true);
  assert.deepEqual(callbackCalls, [expectedBase64Url]);

  // Second settle attempt is strictly ignored (exactly-once invariant)
  assert.equal(manager.respondAccountSelection(prompt.requestId, 'cred-alice-url-safe'), false);
  assert.equal(manager.cancelRequest(prompt.requestId), false);
  assert.deepEqual(callbackCalls, [expectedBase64Url]);
  assert.equal(manager.getPendingPrompts().length, 0);
  assert.deepEqual(changeEvents, [1, 0]);

  // Unknown credentialId cancels safely with null
  const invalidCalls: Array<string | null | undefined> = [];
  ses.emit(
    'select-webauthn-account',
    {},
    {
      relyingPartyId: 'accounts.google.com',
      frame: { routingId: 42 },
      accounts: [{ credentialId: 'real-cred-1', name: 'user@gmail.com' }],
    },
    (credId?: string | null) => invalidCalls.push(credId),
  );
  const p2 = manager.getPendingPrompt({ paneId: 'pane-login' });
  assert.ok(p2);
  assert.equal(manager.respondAccountSelection(p2.requestId, 'forged-cred'), false);
  assert.deepEqual(invalidCalls, [null]);
  assert.equal(manager.getPendingPrompts().length, 0);

  // Empty accounts immediately settles with null without creating pending prompt
  const emptyCalls: Array<string | null | undefined> = [];
  ses.emit(
    'select-webauthn-account',
    {},
    { relyingPartyId: 'example.com', accounts: [] },
    (credId?: string | null) => emptyCalls.push(credId),
  );
  assert.deepEqual(emptyCalls, [null]);
  assert.equal(manager.getPendingPrompts().length, 0);

  // Explicitly rejected target (e.g. shell chrome frame) settles immediately with null
  const rejectedMgr = webauthn.createWebAuthnManager({ log: () => {} });
  const rejectedSes = new FakeSession({ partition: 'persist:profile-work' });
  rejectedMgr.attachToSession(rejectedSes, {
    resolveTarget: () => ({ windowId: null, paneId: null, reject: true }),
  });
  const rejectedCalls: Array<string | null | undefined> = [];
  rejectedSes.emit(
    'select-webauthn-account',
    {},
    { relyingPartyId: 'example.com', accounts: [{ credentialId: 'c1', name: 'a@b.com' }] },
    (credId?: string | null) => rejectedCalls.push(credId),
  );
  assert.deepEqual(rejectedCalls, [null]);
  assert.equal(rejectedMgr.getPendingPrompts().length, 0);
  rejectedMgr.dispose();

  manager.dispose();
});

test('WebAuthnManager cancels pending prompts on pane close, window close, timeout, and dispose', async () => {
  const manager = webauthn.createWebAuthnManager({
    accountSelectionTimeoutMs: 40,
    log: () => {},
  });
  const ses = new FakeSession({ partition: 'persist:profile-work' });
  manager.attachToSession(ses, {
    resolveTarget: (frame) => {
      if (frame?.routingId === 1) return { windowId: 10, paneId: 'pane-a' };
      if (frame?.routingId === 2) return { windowId: 10, paneId: 'pane-b' };
      return { windowId: 20, paneId: 'pane-c' };
    },
  });

  const results: Record<string, Array<string | null | undefined>> = { a: [], b: [], c: [], t: [] };
  const fire = (key: string, routingId: number) => {
    ses.emit(
      'select-webauthn-account',
      {},
      {
        relyingPartyId: `${key}.example.com`,
        frame: { routingId },
        accounts: [{ credentialId: `cred-${key}`, name: `${key}@example.com` }],
      },
      (credId?: string | null) => results[key].push(credId),
    );
  };

  fire('a', 1);
  fire('b', 2);
  fire('c', 3);
  assert.equal(manager.getPendingPrompts().length, 3);

  // Cancel pane-a only
  assert.equal(manager.cancelForPane('pane-a'), 1);
  assert.deepEqual(results.a, [null]);
  assert.deepEqual(results.b, []);
  assert.deepEqual(results.c, []);

  // Cancel window 10 (cancels pane-b, leaves window 20's pane-c)
  assert.equal(manager.cancelForWindow(10), 1);
  assert.deepEqual(results.b, [null]);
  assert.deepEqual(results.c, []);

  // Wait for safety timeout on pane-c
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.deepEqual(results.c, [null]);
  assert.equal(manager.getPendingPrompts().length, 0);

  // Dispose cancels any remaining prompt and detaches session listener
  fire('t', 1);
  assert.equal(manager.getPendingPrompts().length, 1);
  manager.dispose();
  assert.deepEqual(results.t, [null]);
  assert.equal(ses.listenerCount('select-webauthn-account'), 0);
});

test('detectRoamingFido2SecurityKey identifies HID Usage Page 0xF1D0 (61904)', () => {
  const yubikeyOutput = `
    +-o YubiKey FIDO+CCID  <class IOHIDDevice>
        "PrimaryUsagePage" = 61904
        "PrimaryUsage" = 1
  `;
  const keyboardOutput = `
    +-o Apple Internal Keyboard  <class IOHIDDevice>
        "PrimaryUsagePage" = 1
  `;

  assert.equal(
    webauthn.detectRoamingFido2SecurityKey({
      platform: 'darwin',
      execCommand: () => yubikeyOutput,
    }),
    true,
  );
  assert.equal(
    webauthn.detectRoamingFido2SecurityKey({
      platform: 'darwin',
      execCommand: () => keyboardOutput,
    }),
    false,
  );
  assert.equal(
    webauthn.detectRoamingFido2SecurityKey({
      platform: 'linux',
      execCommand: () => yubikeyOutput,
    }),
    false,
  );
});

test('unprovisioned WebAuthn guard prevents hangs, preserves extensions, and is completely inactive when Touch ID is configured', async () => {
  // 1. When Touch ID IS configured -> zero script injection!
  const configuredManager = webauthn.createWebAuthnManager({
    capabilityStatus: {
      touchIdConfigured: true,
      keychainAccessGroup: 'ABCDE12345.com.tilde.browser.webauthn',
      reason: 'configured',
    },
    log: () => {},
  });
  assert.equal(configuredManager.getUnprovisionedGuardScript(), null);
  const configuredWc = new FakeWebContents(1, 'https://accounts.google.com');
  configuredManager.attachToWebContents(configuredWc);
  configuredWc.emit('dom-ready');
  assert.equal(configuredWc.executedScripts.length, 0);
  configuredManager.dispose();

  // 2. When Touch ID is NOT configured -> attachToWebContents injects guard on HTTP(S) pages only
  const unprovisionedManager = webauthn.createWebAuthnManager({
    capabilityStatus: {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-provisioning-profile',
    },
    detectRoamingSecurityKey: () => false,
    log: () => {},
  });
  const unprovisionedWc = new FakeWebContents(2, 'https://github.com/login');
  const detachWc = unprovisionedManager.attachToWebContents(unprovisionedWc);
  assert.equal(unprovisionedWc.executedScripts.length, 1);
  unprovisionedWc.url = 'devtools://devtools/bundled/inspector.html';
  unprovisionedWc.emit('dom-ready');
  assert.equal(unprovisionedWc.executedScripts.length, 1, 'must skip non-http(s) URLs');

  // Must NEVER inject main-world prototype guard on Google Auth hosts (prevents BotGuard rrk=46)
  for (const googleAuthUrl of [
    'https://accounts.google.com/v3/signin/identifier',
    'https://accounts.google.co.jp/ServiceLogin',
    'https://accounts.youtube.com/accounts/SetSID',
    'https://myaccount.google.com/security',
  ]) {
    unprovisionedWc.url = googleAuthUrl;
    unprovisionedWc.emit('did-commit-navigation', {}, googleAuthUrl);
    unprovisionedWc.emit('dom-ready');
    assert.equal(
      unprovisionedWc.executedScripts.length,
      1,
      `must skip unprovisioned WebAuthn prototype guard on ${googleAuthUrl}`,
    );
  }
  const freshGoogleAuthWc = new FakeWebContents(
    3,
    'https://accounts.google.com/v3/signin/identifier',
  );
  const detachGoogleWc = unprovisionedManager.attachToWebContents(freshGoogleAuthWc);
  assert.equal(freshGoogleAuthWc.executedScripts.length, 0);
  freshGoogleAuthWc.url = 'https://github.com/login';
  freshGoogleAuthWc.emit('dom-ready');
  assert.equal(
    freshGoogleAuthWc.executedScripts.length,
    1,
    'must re-engage guard after navigating off Google Auth to a normal site',
  );
  detachGoogleWc();

  detachWc();
  unprovisionedManager.dispose();

  // 3. Execute generated guard script inside an isolated VM simulating Chromium 156 WebAuthn
  function createMockBrowserEnv() {
    let nativeGetCalls = 0;
    let nativeCreateCalls = 0;
    let nativeAbortedCount = 0;

    class MockCredentialsContainer {
      get(options: { publicKey?: unknown; password?: boolean; signal?: AbortSignal }) {
        nativeGetCalls += 1;
        if (options?.password) {
          return Promise.resolve({ id: 'pw-cred', type: 'password' });
        }
        return new Promise((_resolve, reject) => {
          if (options?.signal) {
            options.signal.addEventListener('abort', () => {
              nativeAbortedCount += 1;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }
        });
      }

      create(options: { publicKey?: unknown; signal?: AbortSignal }) {
        nativeCreateCalls += 1;
        return new Promise((_resolve, reject) => {
          if (options?.signal) {
            options.signal.addEventListener('abort', () => {
              nativeAbortedCount += 1;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }
        });
      }
    }

    function MockPublicKeyCredential() {}
    MockPublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () =>
      Promise.resolve(false);
    MockPublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(true);
    MockPublicKeyCredential.getClientCapabilities = () =>
      Promise.resolve({
        conditionalCreate: true,
        conditionalGet: true,
        passkeyPlatformAuthenticator: true,
        userVerifyingPlatformAuthenticator: false,
        hybridTransport: true,
      });

    const credentials = new MockCredentialsContainer();
    const sandbox = {
      CredentialsContainer: MockCredentialsContainer,
      PublicKeyCredential: MockPublicKeyCredential,
      navigator: { credentials },
      DOMException,
      AbortController,
      AbortSignal,
      Promise,
      Symbol,
      Object,
      Array,
      setTimeout,
      clearTimeout,
    };

    return {
      sandbox,
      getStats: () => ({ nativeGetCalls, nativeCreateCalls, nativeAbortedCount }),
    };
  }

  // Case A: No roaming security key -> immediate NotAllowedError, zero hang, password manager override preserved
  const envA = createMockBrowserEnv();
  const scriptNoKey = webauthn.buildUnprovisionedWebAuthnGuardScript({
    roamingSecurityKeyPresent: false,
    roamingTimeoutMs: 0,
  });
  vm.runInNewContext(scriptNoKey, envA.sandbox);
  // Idempotent re-run must not double-wrap
  vm.runInNewContext(scriptNoKey, envA.sandbox);

  assert.equal(
    Object.getOwnPropertySymbols(envA.sandbox.CredentialsContainer.prototype).length,
    0,
    'must NEVER stamp custom symbols onto CredentialsContainer.prototype',
  );
  assert.equal(
    Object.getOwnPropertySymbols(envA.sandbox.PublicKeyCredential).length,
    0,
    'must NEVER stamp custom symbols onto PublicKeyCredential',
  );
  assert.equal(typeof envA.sandbox.PublicKeyCredential, 'function');
  assert.equal(
    await envA.sandbox.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
    false,
  );
  assert.equal(
    await envA.sandbox.PublicKeyCredential.isConditionalMediationAvailable(),
    false,
  );
  const caps = await envA.sandbox.PublicKeyCredential.getClientCapabilities();
  assert.equal(caps.conditionalGet, false);
  assert.equal(caps.passkeyPlatformAuthenticator, false);
  assert.equal(caps.hybridTransport, true);

  // Non-WebAuthn PasswordCredential still passes straight through
  const pwCred = await envA.sandbox.navigator.credentials.get({ password: true });
  assert.deepEqual(pwCred, { id: 'pw-cred', type: 'password' });

  // General passkey get rejects cleanly with NotAllowedError without calling native hanging path
  await assert.rejects(
    () =>
      envA.sandbox.navigator.credentials.get({
        publicKey: { challenge: new Uint8Array(16), rpId: 'accounts.google.com', allowCredentials: [] },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  await assert.rejects(
    () =>
      envA.sandbox.navigator.credentials.create({
        publicKey: {
          challenge: new Uint8Array(16),
          authenticatorSelection: { authenticatorAttachment: 'platform' },
        },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  assert.equal(envA.getStats().nativeGetCalls, 1, 'only password credential should reach native get');
  assert.equal(envA.getStats().nativeCreateCalls, 0);

  // Simulate 1Password / Bitwarden own-property override on navigator.credentials.get
  const origBound = envA.sandbox.navigator.credentials.get.bind(
    envA.sandbox.navigator.credentials,
  );
  (envA.sandbox.navigator.credentials as unknown as Record<string, unknown>).get = async (
    opts: { publicKey?: { rpId?: string } },
  ) => {
    if (opts?.publicKey?.rpId === '1password.example') {
      return { id: 'ext-passkey', type: 'public-key' };
    }
    return origBound(opts as never);
  };
  const extRes = await envA.sandbox.navigator.credentials.get({
    publicKey: { rpId: '1password.example' },
  });
  assert.deepEqual(extRes, { id: 'ext-passkey', type: 'public-key' });

  // Case B: Roaming USB FIDO2 key present -> bounds discovery with AbortController and converts timeout to NotAllowedError
  const envB = createMockBrowserEnv();
  const scriptWithKey = webauthn.buildUnprovisionedWebAuthnGuardScript({
    roamingSecurityKeyPresent: true,
    roamingTimeoutMs: 35,
  });
  vm.runInNewContext(scriptWithKey, envB.sandbox);

  await assert.rejects(
    () =>
      envB.sandbox.navigator.credentials.get({
        publicKey: { challenge: new Uint8Array(16), rpId: 'github.com', allowCredentials: [] },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  assert.equal(envB.getStats().nativeGetCalls, 1, 'roaming key path should reach native FIDO discovery');
  assert.equal(
    envB.getStats().nativeAbortedCount,
    1,
    'AbortController must cancel underlying Chromium FidoRequestHandlerBase on timeout',
  );
});

test('WebAuthnManager orchestrates hybrid method choice, retry, cancel, lifecycle cleanup, and origin/RP validation', async () => {
  assert.equal(
    webauthn.isGooglePasskeyChallengeUrl('https://accounts.google.com/v3/signin/identifier'),
    false,
  );
  assert.equal(
    webauthn.isGooglePasskeyChallengeUrl('https://accounts.google.com/v3/signin/challenge/pwd'),
    false,
  );
  assert.equal(
    webauthn.isGooglePasskeyChallengeUrl('https://accounts.google.com/v3/signin/challenge/pk'),
    true,
  );
  assert.equal(
    webauthn.isGooglePasskeyChallengeUrl('https://accounts.google.co.jp/signin/v2/challenge/sk'),
    true,
  );

  assert.equal(
    webauthn.validateHybridOriginAndRpId('https://github.com', 'github.com', 'https://github.com/login').ok,
    true,
  );
  assert.equal(
    webauthn.validateHybridOriginAndRpId('http://localhost:3000', 'localhost', 'http://localhost:3000/auth').ok,
    true,
  );
  assert.equal(
    webauthn.validateHybridOriginAndRpId('http://example.com', 'example.com', 'http://example.com').ok,
    false,
  );
  assert.equal(
    webauthn.validateHybridOriginAndRpId('https://github.com', 'evil.com', 'https://github.com/login').ok,
    false,
  );
  assert.equal(
    webauthn.validateHybridOriginAndRpId('https://github.com', 'github.com', 'https://evil.example/login').ok,
    false,
  );

  let sessionCount = 0;
  let cancelledSessions = 0;
  const manager = webauthn.createWebAuthnManager({
    capabilityStatus: {
      touchIdConfigured: true,
      keychainAccessGroup: 'TEAM123456.com.tilde.browser.webauthn',
      reason: 'configured',
    },
    log: () => {},
  });

  // 1. choose-method -> touch-id returns delegateToNativeTouchId: true
  const observedStages: string[] = [];
  const unsub = manager.onHybridPromptsChange((prompts) => {
    observedStages.push(prompts[0]?.stage ?? 'none');
  });

  const touchIdChoicePromise = manager.startHybridCeremony({
    clientRequestId: 'req-touch-1',
    windowId: 1,
    paneId: 'pane-1',
    operation: 'create',
    allowMethodChoice: true,
    touchIdAllowed: true,
    origin: 'https://github.com',
    request: {
      rp: { id: 'github.com', name: 'GitHub' },
      user: { id: 'dXNlcg', name: 'alice', displayName: 'Alice' },
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://github.com',
    },
  });

  const pendingChoice = manager.getPendingHybridPrompt({ windowId: 1 });
  assert.ok(pendingChoice);
  assert.equal(pendingChoice.stage, 'choose-method');
  assert.equal(pendingChoice.touchIdAvailable, true);
  assert.equal(pendingChoice.userDisplayName, 'Alice');
  assert.equal(manager.chooseMethod(pendingChoice.requestId, 'touch-id'), true);

  const touchIdOutcome = await touchIdChoicePromise;
  assert.deepEqual(touchIdOutcome, { ok: true, delegateToNativeTouchId: true });
  assert.equal(manager.getPendingHybridPrompt({ windowId: 1 }), null);

  // 2. choose-method -> hybrid-qr -> failure -> retryHybrid -> success
  manager.setHybridSessionFactory((opts) => {
    sessionCount += 1;
    const idx = sessionCount;
    return {
      qrUri: `FIDO:/00000000000000000${idx}`,
      async run() {
        opts.onStateChange?.({ stage: 'qr-ready', qrUri: `FIDO:/00000000000000000${idx}` });
        if (idx === 1) {
          throw new Error('Transient tunnel timeout');
        }
        opts.onStateChange?.({ stage: 'waiting-device', qrUri: `FIDO:/00000000000000000${idx}` });
        return {
          id: 'cred-hybrid-ok',
          rawId: 'cred-hybrid-ok',
          type: 'public-key',
          authenticatorAttachment: 'cross-platform',
          response: {
            clientDataJSON: 'e30',
            authenticatorData: 'AAAA',
            signature: 'BBBB',
            userHandle: null,
          },
          clientExtensionResults: {},
        };
      },
      cancel() {
        cancelledSessions += 1;
      },
    };
  });

  const retryFlowPromise = manager.startHybridCeremony({
    clientRequestId: 'req-retry-1',
    windowId: 1,
    paneId: 'pane-1',
    operation: 'get',
    allowMethodChoice: false,
    touchIdAllowed: true,
    origin: 'https://github.com',
    request: {
      rpId: 'github.com',
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://github.com',
    },
  });

  await new Promise((r) => setTimeout(r, 15));
  const erroredPrompt = manager.getPendingHybridPrompt({ windowId: 1 });
  assert.ok(erroredPrompt);
  assert.equal(erroredPrompt.stage, 'error');
  assert.equal(erroredPrompt.canRetry, true);
  assert.equal(erroredPrompt.qrUri, 'FIDO:/000000000000000001');

  assert.equal(manager.retryHybrid(erroredPrompt.requestId), true);
  const retryOutcome = await retryFlowPromise;
  assert.equal(retryOutcome.ok, true);
  assert.equal(retryOutcome.delegateToNativeTouchId, undefined);
  if (retryOutcome.ok && !retryOutcome.delegateToNativeTouchId) {
    assert.equal(retryOutcome.credential.id, 'cred-hybrid-ok');
  }
  assert.equal(manager.getPendingHybridPrompt({ windowId: 1 }), null);

  // 3. Abort via clientRequestId and pane/window cleanup tear down active sessions cleanly
  manager.setHybridSessionFactory(() => ({
    qrUri: 'FIDO:/999999999999999999',
    run() {
      return new Promise(() => {});
    },
    cancel() {
      cancelledSessions += 1;
    },
  }));

  const abortPromise = manager.startHybridCeremony({
    clientRequestId: 'req-abort-1',
    windowId: 2,
    paneId: 'pane-2',
    operation: 'get',
    origin: 'https://github.com',
    request: {
      rpId: 'github.com',
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://github.com',
    },
  });
  assert.equal(
    manager.cancelHybridByClientRequestId('req-abort-1', { windowId: 2, paneId: 'pane-2' }),
    true,
  );
  const abortOutcome = await abortPromise;
  assert.equal(abortOutcome.ok, false);
  if (!abortOutcome.ok) {
    assert.equal(abortOutcome.errorName, 'AbortError');
  }
  assert.ok(cancelledSessions >= 1);

  const paneClosePromise = manager.startHybridCeremony({
    clientRequestId: 'req-pane-close',
    windowId: 3,
    paneId: 'pane-3',
    operation: 'get',
    origin: 'https://github.com',
    request: {
      rpId: 'github.com',
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://github.com',
    },
  });
  assert.equal(manager.cancelForPane('pane-3'), 1);
  const paneCloseOutcome = await paneClosePromise;
  assert.equal(paneCloseOutcome.ok, false);

  // 3b. get() fallback after local Touch ID miss suppresses "Use Touch ID Instead"
  const fallbackGetPromise = manager.startHybridCeremony({
    clientRequestId: 'req-get-no-local-touchid',
    windowId: 4,
    paneId: 'pane-4',
    operation: 'get',
    allowMethodChoice: false,
    touchIdAllowed: false,
    origin: 'https://github.com',
    request: {
      rpId: 'github.com',
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://github.com',
    },
  });
  const fallbackPrompt = manager.getPendingHybridPrompt({ windowId: 4 });
  assert.ok(fallbackPrompt);
  assert.equal(fallbackPrompt.stage, 'qr-ready');
  assert.equal(fallbackPrompt.touchIdAvailable, false);
  assert.equal(manager.chooseMethod(fallbackPrompt.requestId, 'touch-id'), false);
  assert.equal(manager.cancelHybrid(fallbackPrompt.requestId), true);
  const fallbackOutcome = await fallbackGetPromise;
  assert.equal(fallbackOutcome.ok, false);

  // 4. Explicit select-webauthn-account cancel increments pane sequence
  const ses = new FakeSession({ partition: 'persist:profile-default' });
  manager.attachToSession(ses, {
    resolveTarget: () => ({ windowId: 1, paneId: 'pane-1' }),
  });
  const seqBefore = manager.getAccountPromptCancelledSeq('pane-1');
  ses.emit(
    'select-webauthn-account',
    {},
    { relyingPartyId: 'github.com', accounts: [{ credentialId: 'c1', name: 'a' }] },
    () => {},
  );
  const acctPrompt = manager.getPendingPrompt({ paneId: 'pane-1' });
  assert.ok(acctPrompt);
  assert.equal(manager.respondAccountSelection(acctPrompt.requestId, null), true);
  assert.ok(manager.getAccountPromptCancelledSeq('pane-1') > seqBefore);

  unsub();
  assert.ok(observedStages.includes('choose-method'));
  manager.dispose();
});

function buildSampleMacOsAttestationObject(rpId: string, credentialId: Buffer): Buffer {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  // UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) | AT (0x40) = 0x5d
  const flags = Buffer.from([0x5d]);
  const signCount = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16, 0xaa);
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(credentialId.length, 0);

  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const coseKey = new Map<number, unknown>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]);
  const coseBytes = webauthnCbor.cborEncode(coseKey as never);
  const authData = Buffer.concat([rpIdHash, flags, signCount, aaguid, credIdLen, credentialId, coseBytes]);
  return webauthnCbor.cborEncode(
    new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]) as never,
  );
}

function createFakeNativeAdapter(
  rawAddon: WebAuthnMacOsNativeModule.RawMacOsPasskeyAddon,
): WebAuthnMacOsNativeModule.MacOsPasskeyNativeAdapter {
  return macosNative.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/virtual/tilde-passkey-macos.node',
    fileExists: () => true,
    loadAddon: () => rawAddon,
  });
}

function loadPanePreloadMainWorldScript(handshakeNonce: string): string {
  const preloadSource = fs.readFileSync(
    path.resolve(testDir, '../src/preload/pane-preload.ts'),
    'utf8',
  );
  const startMarker = 'function buildWebAuthnHybridMainWorldScript(handshakeNonce: string): string {';
  const endMarker = '\nlet webAuthnHybridInstalled = false;';
  const startIdx = preloadSource.indexOf(startMarker);
  const endIdx = preloadSource.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'buildWebAuthnHybridMainWorldScript should exist');
  const fnSource = preloadSource
    .slice(startIdx, endIdx)
    .replace(startMarker, 'function buildWebAuthnHybridMainWorldScript(handshakeNonce) {');
  const builder = vm.runInNewContext(`(${fnSource})`) as (nonce: string) => string;
  return builder(handshakeNonce);
}

function createPreloadMainWorldHarness(options: {
  readonly origin?: string;
  readonly pathname?: string;
  readonly rpcHandler: (method: string, args: unknown[]) => Promise<unknown>;
  readonly nativeGetImpl?: (opts: unknown) => Promise<unknown>;
  readonly nativeCreateImpl?: (opts: unknown) => Promise<unknown>;
  readonly uvpaaNative?: boolean;
}) {
  const origin = options.origin ?? 'https://github.com';
  const parsed = new URL(origin);
  const listeners = new Set<(event: unknown) => void>();
  let nativeGetCalls = 0;
  let nativeCreateCalls = 0;

  class CredentialsContainer {
    get(opts: unknown) {
      nativeGetCalls += 1;
      if (options.nativeGetImpl) return options.nativeGetImpl(opts);
      return Promise.reject(new DOMException('native get rejected', 'NotAllowedError'));
    }
    create(opts: unknown) {
      nativeCreateCalls += 1;
      if (options.nativeCreateImpl) return options.nativeCreateImpl(opts);
      return Promise.reject(new DOMException('native create rejected', 'NotAllowedError'));
    }
  }

  class PublicKeyCredential {
    static async isUserVerifyingPlatformAuthenticatorAvailable() {
      return Boolean(options.uvpaaNative);
    }
    static async isConditionalMediationAvailable() {
      return true;
    }
    static async getClientCapabilities() {
      return {
        conditionalCreate: true,
        conditionalGet: true,
        passkeyPlatformAuthenticator: false,
        userVerifyingPlatformAuthenticator: Boolean(options.uvpaaNative),
      };
    }
  }

  class AuthenticatorAssertionResponse {}
  class AuthenticatorAttestationResponse {}

  const win: Record<string, unknown> = {
    location: {
      origin: parsed.origin,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
      pathname: options.pathname ?? '/login',
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      if (type === 'message') listeners.delete(fn);
    },
    postMessage() {},
  };
  win.top = win;
  win.window = win;

  const credentials = Object.create(CredentialsContainer.prototype);
  const sandbox: Record<string, unknown> = {
    window: win,
    navigator: { credentials },
    CredentialsContainer,
    PublicKeyCredential,
    AuthenticatorAssertionResponse,
    AuthenticatorAttestationResponse,
    DOMException,
    AbortController,
    btoa: (str: string) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    Uint8Array,
    ArrayBuffer,
    Map,
    Promise,
    Error,
    TypeError,
    Object,
    Array,
    JSON,
    Date,
  };

  const nonce = 'test-nonce-native-passkeys';
  const script = loadPanePreloadMainWorldScript(nonce);
  vm.runInNewContext(script, sandbox);

  // Wire in-memory MessageChannel pair to the injected main-world script.
  let mainPortOnMessage: ((ev: { data: unknown }) => void) | null = null;
  const mainPort = {
    set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
      mainPortOnMessage = fn;
    },
    start() {},
    postMessage(msg: { type?: string; id?: number; method?: string; args?: unknown[] }) {
      if (!msg || msg.type !== 'request' || typeof msg.id !== 'number' || typeof msg.method !== 'string') {
        return;
      }
      const id = msg.id;
      const method = msg.method;
      const args = Array.isArray(msg.args) ? msg.args : [];
      void options.rpcHandler(method, args).then(
        (result) => {
          mainPortOnMessage?.({ data: { type: 'response', id, ok: true, result } });
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          mainPortOnMessage?.({ data: { type: 'response', id, ok: false, error: message } });
        },
      );
    },
  };

  for (const listener of [...listeners]) {
    listener({
      source: win,
      data: { __tildeWaInit: nonce },
      ports: [mainPort],
      stopImmediatePropagation() {},
    });
  }

  return {
    win,
    sandbox,
    credentials: credentials as {
      get(opts: unknown): Promise<unknown>;
      create(opts: unknown): Promise<unknown>;
    },
    PublicKeyCredential,
    CredentialsContainer,
    AuthenticatorAssertionResponse,
    AuthenticatorAttestationResponse,
    getNativeCounts: () => ({ nativeGetCalls, nativeCreateCalls }),
  };
}

test('WebAuthnManager orchestrates entitled macOS iCloud Keychain get/create, authorization, validation, and cancellation', async () => {
  let authState: WebAuthnMacOsNativeModule.MacOsPasskeyAuthorizationState = 'notDetermined';
  let authRequestCalls = 0;
  let assertionCalls = 0;
  let registrationCalls = 0;
  const cancelledNativeIds: string[] = [];
  let lastAssertionHandle: Buffer | null = null;
  let lastRegistrationHandle: Buffer | null = null;

  const sampleCredId = Buffer.from('icloud-passkey-cred-id-01');
  const sampleAttestation = buildSampleMacOsAttestationObject('github.com', sampleCredId);
  const expectedWindowHandle = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

  const fakeAddon: WebAuthnMacOsNativeModule.RawMacOsPasskeyAddon = {
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: true,
      authorizationState: authState,
    }),
    requestAuthorization: async () => {
      authRequestCalls += 1;
      authState = 'authorized';
      return 'authorized';
    },
    listPlatformCredentials: async () => [],
    performAssertion: async (opts) => {
      assertionCalls += 1;
      lastAssertionHandle = opts.nativeWindowHandle;
      return {
        credentialId: sampleCredId,
        rawClientDataJSON: Buffer.from('{"type":"webauthn.get"}'),
        rawAuthenticatorData: Buffer.alloc(37, 0x05),
        signature: Buffer.from('sig-bytes-01'),
        userID: Buffer.from('user-handle-01'),
        attachment: 'platform',
      };
    },
    performRegistration: async (opts) => {
      registrationCalls += 1;
      lastRegistrationHandle = opts.nativeWindowHandle;
      return {
        credentialId: sampleCredId,
        rawClientDataJSON: Buffer.from('{"type":"webauthn.create"}'),
        rawAttestationObject: sampleAttestation,
        attachment: 'platform',
      };
    },
    cancel: (requestId) => {
      cancelledNativeIds.push(requestId);
      return true;
    },
  };

  const manager = webauthn.createWebAuthnManager({
    nativePasskeyAdapter: createFakeNativeAdapter(fakeAddon),
    resolveNativeWindowHandle: (windowId) => (windowId === 7 ? expectedWindowHandle : null),
    log: () => {},
  });

  // 1. Capability status reflects native addon loaded + entitled + notDetermined
  const initStatus = manager.getCapabilityStatus();
  assert.equal(initStatus.nativeAddonLoaded, true);
  assert.equal(initStatus.icloudKeychainEntitled, true);
  assert.equal(initStatus.icloudKeychainAuthorizationState, 'notDetermined');
  assert.equal(manager.getRendererCapability('pane-1').icloudKeychainEntitled, true);
  assert.equal(manager.getUnprovisionedGuardScript(), null);

  // 2. Origin / RP ID validation rejects spoofed origins BEFORE requesting authorization
  const badOrigin = await manager.performNativePlatformGet(
    { windowId: 7, paneId: 'pane-1', senderUrl: 'https://github.com/login' },
    {
      origin: 'http://example.com',
      publicKey: { rpId: 'example.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  assert.equal(badOrigin.ok, false);
  if (!badOrigin.ok) {
    assert.equal(badOrigin.errorName, 'SecurityError');
  }
  const badRpId = await manager.performNativePlatformGet(
    { windowId: 7, paneId: 'pane-1', senderUrl: 'https://github.com/login' },
    {
      origin: 'https://github.com',
      publicKey: { rpId: 'evil.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  assert.equal(badRpId.ok, false);
  assert.equal(authRequestCalls, 0);
  assert.equal(assertionCalls, 0);

  // 3. First entitled get(): automatically calls requestAuthorization() (notDetermined -> authorized)
  const getOutcome = await manager.performNativePlatformGet(
    { windowId: 7, paneId: 'pane-1', senderUrl: 'https://github.com/login' },
    {
      clientRequestId: 'client-get-1',
      origin: 'https://github.com',
      publicKey: {
        rpId: 'github.com',
        challenge: Buffer.from('challenge-1').toString('base64url'),
      },
    },
  );
  assert.equal(authRequestCalls, 1);
  assert.equal(assertionCalls, 1);
  assert.deepEqual(lastAssertionHandle, expectedWindowHandle);
  assert.equal(manager.getCapabilityStatus().icloudKeychainAuthorizationState, 'authorized');
  assert.equal(getOutcome.ok, true);
  if (getOutcome.ok) {
    assert.equal(getOutcome.rawId, sampleCredId.toString('base64url'));
    assert.equal(getOutcome.attachment, 'platform');
    assert.equal(getOutcome.userHandle, Buffer.from('user-handle-01').toString('base64url'));
    assert.equal(getOutcome.credential.response.signature, getOutcome.signature);
  }

  // 4. Entitled create(): skips requestAuthorization() since already authorized and parses attestationObject
  const createOutcome = await manager.performNativePlatformCreate(
    { windowId: 7, paneId: 'pane-1', senderUrl: 'https://github.com/settings/security' },
    {
      clientRequestId: 'client-create-1',
      origin: 'https://github.com',
      publicKey: {
        rp: { id: 'github.com', name: 'GitHub' },
        user: { id: Buffer.from('u-1').toString('base64url'), name: 'alice', displayName: 'Alice' },
        challenge: Buffer.from('challenge-2').toString('base64url'),
        extensions: { credProps: true },
      },
    },
  );
  assert.equal(authRequestCalls, 1, 'should not re-prompt authorization once authorized');
  assert.equal(registrationCalls, 1);
  assert.deepEqual(lastRegistrationHandle, expectedWindowHandle);
  assert.equal(createOutcome.ok, true);
  if (createOutcome.ok) {
    assert.equal(createOutcome.rawId, sampleCredId.toString('base64url'));
    assert.equal(createOutcome.publicKeyAlgorithm, -7);
    assert.ok(createOutcome.publicKeyDer && createOutcome.publicKeyDer.length > 20);
    assert.deepEqual(createOutcome.transports, ['internal', 'hybrid']);
    assert.equal(createOutcome.attachment, 'platform');
    assert.deepEqual(createOutcome.credential.clientExtensionResults, { credProps: { rk: true } });
  }

  // 5. Denied authorization returns { ok: false, code: 'denied', fallbackToHybrid: true }
  const deniedManager = webauthn.createWebAuthnManager({
    nativePasskeyAdapter: createFakeNativeAdapter({
      ...fakeAddon,
      getCapability: () => ({
        loaded: true,
        macosSupported: true,
        entitled: true,
        authorizationState: 'notDetermined',
      }),
      requestAuthorization: async () => 'denied',
      performAssertion: async () => {
        throw new Error('should not be called when denied');
      },
    }),
    resolveNativeWindowHandle: () => expectedWindowHandle,
    log: () => {},
  });
  const deniedRes = await deniedManager.performNativePlatformGet(
    { windowId: 7, paneId: 'pane-2', senderUrl: 'https://github.com/login' },
    { origin: 'https://github.com', publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' } },
  );
  assert.equal(deniedRes.ok, false);
  if (!deniedRes.ok) {
    assert.equal(deniedRes.code, 'denied');
    assert.equal(deniedRes.fallbackToHybrid, true);
  }
  deniedManager.dispose();

  // 6. Cancellation by clientRequestId, pane close, and window close cleanly cancel ASAuthorizationController
  const pendingRejects = new Map<string, (err: unknown) => void>();
  const waitForAssertionStart = (): Promise<void> =>
    new Promise((resolve) => {
      onAssertionStarted = resolve;
    });
  let onAssertionStarted: (() => void) | null = null;

  const cancelManager = webauthn.createWebAuthnManager({
    nativePasskeyAdapter: createFakeNativeAdapter({
      ...fakeAddon,
      getCapability: () => ({
        loaded: true,
        macosSupported: true,
        entitled: true,
        authorizationState: 'authorized',
      }),
      performAssertion: (opts) =>
        new Promise((_resolve, reject) => {
          pendingRejects.set(opts.requestId, reject);
          const cb = onAssertionStarted;
          onAssertionStarted = null;
          cb?.();
        }),
      cancel: (requestId) => {
        cancelledNativeIds.push(requestId);
        const rej = pendingRejects.get(requestId);
        pendingRejects.delete(requestId);
        rej?.(new macosNative.MacOsPasskeyNativeError('Cancelled', { code: 'cancelled' }));
        return true;
      },
    }),
    resolveNativeWindowHandle: () => expectedWindowHandle,
    log: () => {},
  });

  const started1 = waitForAssertionStart();
  const p1 = cancelManager.performNativePlatformGet(
    { windowId: 7, paneId: 'pane-c1', senderUrl: 'https://github.com/login' },
    {
      clientRequestId: 'req-cancel-1',
      origin: 'https://github.com',
      publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  await started1;
  assert.equal(
    cancelManager.cancelNativePlatformCeremony('req-cancel-1', { windowId: 7, paneId: 'pane-c1' }),
    true,
  );
  const r1 = await p1;
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.code, 'cancelled');
    assert.equal(r1.errorName, 'AbortError');
  }

  const started2 = waitForAssertionStart();
  const p2 = cancelManager.performNativePlatformGet(
    { windowId: 9, paneId: 'pane-c2', senderUrl: 'https://github.com/login' },
    {
      clientRequestId: 'req-cancel-pane',
      origin: 'https://github.com',
      publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  await started2;
  assert.equal(cancelManager.cancelForPane('pane-c2'), 1);
  const r2 = await p2;
  assert.equal(r2.ok, false);

  const started3 = waitForAssertionStart();
  const p3 = cancelManager.performNativePlatformGet(
    { windowId: 11, paneId: 'pane-c3', senderUrl: 'https://github.com/login' },
    {
      clientRequestId: 'req-cancel-win',
      origin: 'https://github.com',
      publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  await started3;
  assert.equal(cancelManager.cancelForWindow(11), 1);
  const r3 = await p3;
  assert.equal(r3.ok, false);
  assert.equal(cancelledNativeIds.length, 3);

  // 6b. Cancelling synchronously before performAssertion even starts aborts cleanly without invoking addon
  const pImmediateCancel = cancelManager.performNativePlatformGet(
    { windowId: 12, paneId: 'pane-c4', senderUrl: 'https://github.com/login' },
    {
      clientRequestId: 'req-cancel-immediate',
      origin: 'https://github.com',
      publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' },
    },
  );
  assert.equal(cancelManager.cancelNativePlatformCeremony('req-cancel-immediate'), true);
  const rImmediate = await pImmediateCancel;
  assert.equal(rImmediate.ok, false);
  if (!rImmediate.ok) {
    assert.equal(rImmediate.code, 'cancelled');
    assert.equal(rImmediate.errorName, 'AbortError');
  }

  cancelManager.dispose();
  manager.dispose();
});

test('WebAuthnManager unentitled builds immediately return unsupported with zero impact on hybrid flow', async () => {
  let authCalled = false;
  let assertionCalled = false;
  let registrationCalled = false;

  const unentitledAdapter = createFakeNativeAdapter({
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: false,
      authorizationState: 'unsupported',
    }),
    requestAuthorization: async () => {
      authCalled = true;
      return 'denied';
    },
    listPlatformCredentials: async () => [],
    performAssertion: async () => {
      assertionCalled = true;
      throw new Error('must not be called');
    },
    performRegistration: async () => {
      registrationCalled = true;
      throw new Error('must not be called');
    },
    cancel: () => false,
  });

  const manager = webauthn.createWebAuthnManager({
    nativePasskeyAdapter: unentitledAdapter,
    log: () => {},
  });

  const status = manager.getCapabilityStatus();
  assert.equal(status.nativeAddonLoaded, true);
  assert.equal(status.icloudKeychainEntitled, false);
  assert.equal(status.icloudKeychainAuthorizationState, 'unsupported');

  const getRes = await manager.performNativePlatformGet(
    { windowId: 1, paneId: 'pane-1', senderUrl: 'https://github.com/login' },
    { origin: 'https://github.com', publicKey: { rpId: 'github.com', challenge: 'Y2hhbGxlbmdl' } },
  );
  const createRes = await manager.performNativePlatformCreate(
    { windowId: 1, paneId: 'pane-1', senderUrl: 'https://github.com/login' },
    {
      origin: 'https://github.com',
      publicKey: {
        rp: { id: 'github.com' },
        user: { id: 'dXNlcg', name: 'alice' },
        challenge: 'Y2hhbGxlbmdl',
      },
    },
  );

  assert.equal(getRes.ok, false);
  assert.equal(createRes.ok, false);
  if (!getRes.ok) assert.equal(getRes.code, 'unsupported');
  if (!createRes.ok) assert.equal(createRes.code, 'unsupported');
  assert.equal(authCalled, false);
  assert.equal(assertionCalled, false);
  assert.equal(registrationCalled, false);
  manager.dispose();
});

test('pane-preload main-world bridge routes entitled iCloud Keychain get/create, fallback on no-credentials, no re-prompt on cancel, and preserves BotGuard + unentitled behavior', async () => {
  const sampleCredId = Buffer.from('preload-icloud-cred');
  const sampleAttestation = buildSampleMacOsAttestationObject('github.com', sampleCredId);
  const expectedWindowHandle = Buffer.from([9, 8, 7, 6, 5, 4, 3, 2]);

  let assertionMode: 'success' | 'no-credentials' | 'cancelled' | 'hang' = 'success';
  let hybridStartedCount = 0;
  const cancelledNativeClientIds: string[] = [];

  const manager = webauthn.createWebAuthnManager({
    nativePasskeyAdapter: createFakeNativeAdapter({
      getCapability: () => ({
        loaded: true,
        macosSupported: true,
        entitled: true,
        authorizationState: 'authorized',
      }),
      requestAuthorization: async () => 'authorized',
      listPlatformCredentials: async () => [],
      performAssertion: async () => {
        if (assertionMode === 'no-credentials') {
          throw new macosNative.MacOsPasskeyNativeError('No matching passkeys', {
            code: 'no-credentials',
          });
        }
        if (assertionMode === 'cancelled') {
          throw new macosNative.MacOsPasskeyNativeError('User cancelled Touch ID', {
            code: 'cancelled',
          });
        }
        if (assertionMode === 'hang') {
          return new Promise(() => {});
        }
        return {
          credentialId: sampleCredId,
          rawClientDataJSON: Buffer.from('{"type":"webauthn.get"}'),
          rawAuthenticatorData: Buffer.alloc(37, 0x05),
          signature: Buffer.from('sig-preload-01'),
          userID: Buffer.from('user-preload-01'),
          attachment: 'platform',
        };
      },
      performRegistration: async () => ({
        credentialId: sampleCredId,
        rawClientDataJSON: Buffer.from('{"type":"webauthn.create"}'),
        rawAttestationObject: sampleAttestation,
        attachment: 'platform',
      }),
      cancel: () => true,
    }),
    resolveNativeWindowHandle: () => expectedWindowHandle,
    hybridSessionFactory: () => {
      hybridStartedCount += 1;
      return {
        qrUri: 'FIDO:/000000000000000001',
        async run() {
          return {
            id: 'hybrid-fallback-cred',
            rawId: 'hybrid-fallback-cred',
            type: 'public-key',
            authenticatorAttachment: 'cross-platform',
            response: {
              clientDataJSON: Buffer.from('{"type":"webauthn.get"}').toString('base64url'),
              authenticatorData: Buffer.alloc(37, 0x01).toString('base64url'),
              signature: Buffer.from('hybrid-sig').toString('base64url'),
              userHandle: null,
            },
            clientExtensionResults: {},
          };
        },
        cancel() {},
      };
    },
    log: () => {},
  });

  const harness = createPreloadMainWorldHarness({
    origin: 'https://github.com',
    rpcHandler: async (method, args) => {
      switch (method) {
        case 'getCapability':
          return manager.getRendererCapability('pane-preload-1');
        case 'performNativePlatformGet':
          return manager.performNativePlatformGet(
            { windowId: 1, paneId: 'pane-preload-1', senderUrl: 'https://github.com/login' },
            args[0],
          );
        case 'performNativePlatformCreate':
          return manager.performNativePlatformCreate(
            { windowId: 1, paneId: 'pane-preload-1', senderUrl: 'https://github.com/login' },
            args[0],
          );
        case 'cancelNativePlatformCeremony':
          cancelledNativeClientIds.push(String(args[0]));
          return manager.cancelNativePlatformCeremony(String(args[0]), {
            windowId: 1,
            paneId: 'pane-preload-1',
          });
        case 'startHybridCeremony': {
          const payload = args[0] as {
            clientRequestId?: string;
            operation: 'get' | 'create';
            allowMethodChoice?: boolean;
            touchIdAllowed?: boolean;
            origin: string;
            publicKey: Record<string, unknown>;
          };
          return manager.startHybridCeremony({
            clientRequestId: payload.clientRequestId,
            windowId: 1,
            paneId: 'pane-preload-1',
            operation: payload.operation,
            allowMethodChoice: payload.allowMethodChoice,
            touchIdAllowed: payload.touchIdAllowed,
            origin: payload.origin,
            request: {
              ...(payload.publicKey as never),
              origin: payload.origin,
            },
          });
        }
        case 'cancelHybridCeremony':
          return manager.cancelHybridByClientRequestId(String(args[0]), {
            windowId: 1,
            paneId: 'pane-preload-1',
          });
        default:
          throw new Error(`Unexpected RPC method: ${method}`);
      }
    },
  });

  // BotGuard invariants: zero custom globals on window and zero custom symbols on prototypes
  assert.deepEqual(
    Object.getOwnPropertySymbols(harness.CredentialsContainer.prototype).filter(
      (s) => s !== Symbol.toStringTag,
    ),
    [],
  );
  assert.deepEqual(
    Object.getOwnPropertySymbols(harness.PublicKeyCredential).filter(
      (s) => s !== Symbol.toStringTag,
    ),
    [],
  );
  assert.equal('__tildeWebAuthn' in harness.win, false);

  // Entitled build resolves UVPAA = true and conditional mediation = true
  assert.equal(await harness.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true);
  assert.equal(await harness.PublicKeyCredential.isConditionalMediationAvailable(), true);

  // 1. Entitled get() returns spec-compliant PublicKeyCredential with writable toJSON()
  assertionMode = 'success';
  const getCred = (await harness.credentials.get({
    publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3, 4]) },
  })) as Record<string, unknown>;
  assert.ok(getCred instanceof harness.PublicKeyCredential);
  assert.ok(getCred.response instanceof harness.AuthenticatorAssertionResponse);
  assert.equal(getCred.authenticatorAttachment, 'platform');
  assert.equal(Object.getOwnPropertyDescriptor(getCred, 'toJSON')?.writable, true);
  assert.equal(
    Object.getOwnPropertyDescriptor(getCred, 'getClientExtensionResults')?.writable,
    true,
  );
  assert.equal((getCred.toJSON as () => { id: string })().id, sampleCredId.toString('base64url'));

  // 2. Entitled create() invokes native directly and constructs spec-compliant AttestationResponse
  const createCred = (await harness.credentials.create({
    publicKey: {
      rp: { id: 'github.com', name: 'GitHub' },
      user: { id: new Uint8Array([7, 8, 9]), name: 'alice', displayName: 'Alice' },
      challenge: new Uint8Array([4, 5, 6]),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    },
  })) as Record<string, unknown>;
  assert.ok(createCred instanceof harness.PublicKeyCredential);
  assert.ok(createCred.response instanceof harness.AuthenticatorAttestationResponse);
  const attResp = createCred.response as Record<string, unknown>;
  assert.equal(Object.getOwnPropertyDescriptor(attResp, 'getTransports')?.writable, true);
  assert.equal(Object.getOwnPropertyDescriptor(attResp, 'getAuthenticatorData')?.writable, true);
  assert.equal(Object.getOwnPropertyDescriptor(attResp, 'getPublicKey')?.writable, true);
  assert.equal(Object.getOwnPropertyDescriptor(attResp, 'getPublicKeyAlgorithm')?.writable, true);
  assert.deepEqual(Array.from((attResp.getTransports as () => string[])()), ['internal', 'hybrid']);
  assert.equal((attResp.getPublicKeyAlgorithm as () => number)(), -7);
  assert.ok((attResp.getPublicKey as () => ArrayBuffer | null)() instanceof ArrayBuffer);

  // 3. no-credentials on non-conditional get() falls back to Hybrid QR seamlessly
  assertionMode = 'no-credentials';
  const fallbackCred = (await harness.credentials.get({
    publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3, 4]) },
  })) as Record<string, unknown>;
  assert.equal(hybridStartedCount, 1);
  assert.equal(fallbackCred.id, 'hybrid-fallback-cred');

  // 4. no-credentials on conditional get() does NOT open Hybrid QR sheet
  await assert.rejects(
    () =>
      harness.credentials.get({
        mediation: 'conditional',
        publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3, 4]) },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  assert.equal(hybridStartedCount, 1, 'conditional get must not open hybrid QR sheet');

  // 5. Explicit user cancel rejects with NotAllowedError WITHOUT falling back to Hybrid QR
  assertionMode = 'cancelled';
  await assert.rejects(
    () =>
      harness.credentials.get({
        publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3, 4]) },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  );
  assert.equal(hybridStartedCount, 1, 'explicit cancel must not reopen a second hybrid sheet');

  // 6. AbortSignal cancellation routes through cancelNativePlatformCeremony
  assertionMode = 'hang';
  const ac = new AbortController();
  const abortPromise = harness.credentials.get({
    signal: ac.signal,
    publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3, 4]) },
  });
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await assert.rejects(
    () => abortPromise,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );
  assert.equal(cancelledNativeClientIds.length, 1);

  // 6b. Own-property password manager override (1Password / Bitwarden) runs untouched
  (harness.credentials as Record<string, unknown>).get = async () => ({
    id: 'password-manager-passkey',
    type: 'public-key',
  });
  const pmCred = (await harness.credentials.get({
    publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3]) },
  })) as Record<string, unknown>;
  assert.equal(pmCred.id, 'password-manager-passkey');

  // 7. Unentitled regression safety: preload never invokes performNativePlatformGet/Create
  const unentitledMethods: string[] = [];
  const unentitledHarness = createPreloadMainWorldHarness({
    origin: 'https://github.com',
    uvpaaNative: false,
    rpcHandler: async (method) => {
      unentitledMethods.push(method);
      if (method === 'getCapability') {
        return {
          touchIdConfigured: false,
          hybridSupported: true,
          reason: 'not-packaged',
          accountPromptCancelledSeq: 0,
          nativeAddonLoaded: true,
          icloudKeychainEntitled: false,
          icloudKeychainAuthorizationState: 'unsupported',
        };
      }
      if (method === 'startHybridCeremony') {
        return {
          ok: true,
          operation: 'get',
          credential: {
            id: 'unentitled-hybrid-cred',
            rawId: 'unentitled-hybrid-cred',
            type: 'public-key',
            authenticatorAttachment: 'cross-platform',
            response: {
              clientDataJSON: Buffer.from('{}').toString('base64url'),
              authenticatorData: Buffer.alloc(37, 0x01).toString('base64url'),
              signature: Buffer.from('sig').toString('base64url'),
              userHandle: null,
            },
            clientExtensionResults: {},
          },
        };
      }
      throw new Error(`Unexpected unentitled RPC: ${method}`);
    },
  });
  assert.equal(
    await unentitledHarness.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
    false,
  );
  const unentitledCred = (await unentitledHarness.credentials.get({
    publicKey: { rpId: 'github.com', challenge: new Uint8Array([1, 2, 3]) },
  })) as Record<string, unknown>;
  assert.equal(unentitledCred.id, 'unentitled-hybrid-cred');
  assert.equal(unentitledMethods.includes('performNativePlatformGet'), false);
  assert.equal(unentitledMethods.includes('performNativePlatformCreate'), false);

  manager.dispose();
});
