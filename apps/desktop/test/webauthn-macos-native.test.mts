import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import type * as CborModule from '../src/main/webauthn-cbor';
import type * as NativeModule from '../src/main/webauthn-macos-native';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(testDir, '..');
const hasBuiltDist =
  fs.existsSync(path.resolve(testDir, '../dist/main/webauthn-cbor.js')) &&
  fs.existsSync(path.resolve(testDir, '../dist/main/webauthn-macos-native.js'));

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

const cbor = loadDesktopModule<typeof CborModule>(
  '../dist/main/webauthn-cbor.js',
  '../src/main/webauthn-cbor.ts',
);
const nativePasskey = loadDesktopModule<typeof NativeModule>(
  '../dist/main/webauthn-macos-native.js',
  '../src/main/webauthn-macos-native.ts',
);

const compiledAddonPath = path.resolve(
  desktopDir,
  'dist/native/tilde-passkey-macos.node',
);
const buildScriptPath = path.resolve(desktopDir, 'scripts/build-passkey-addon.sh');

function ensureCompiledNativeAddon(): void {
  if (process.platform !== 'darwin' || fs.existsSync(compiledAddonPath)) {
    return;
  }
  const nodeBinDir = path.dirname(process.execPath);
  const augmentedPath = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '']
    .filter(Boolean)
    .join(':');
  execFileSync('/bin/bash', [buildScriptPath], {
    env: { ...process.env, PATH: augmentedPath },
    stdio: 'pipe',
  });
}

function buildSampleAttestationObject(options: {
  readonly rpId: string;
  readonly credentialId: Buffer;
  readonly backupEligible?: boolean;
  readonly backupState?: boolean;
}): { readonly rawAttestationObject: Buffer; readonly expectedSpkiDer: Buffer } {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const expectedSpkiDer = Buffer.from(publicKey.export({ type: 'spki', format: 'der' }));

  const coseKeyMap = new Map<number, unknown>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);
  const coseBytes = cbor.cborEncode(coseKeyMap as unknown as CborModule.CborValue);

  const rpIdHash = crypto.createHash('sha256').update(options.rpId, 'utf8').digest();
  let flags = 0x01 | 0x04 | 0x40; // UP | UV | AT
  if (options.backupEligible !== false) flags |= 0x08; // BE
  if (options.backupState !== false) flags |= 0x10; // BS
  const signCount = Buffer.alloc(4);
  signCount.writeUInt32BE(7, 0);
  const aaguid = Buffer.alloc(16, 0xab);
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(options.credentialId.length, 0);

  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    signCount,
    aaguid,
    credIdLen,
    options.credentialId,
    coseBytes,
  ]);

  const rawAttestationObject = cbor.cborEncode(
    new Map<string, CborModule.CborValue>([
      ['fmt', 'none'],
      ['authData', authData],
      ['attStmt', new Map()],
    ]),
  );

  return { rawAttestationObject, expectedSpkiDer };
}

// ---------------------------------------------------------------------------
// 0. Guardrail: Zero Electron Imports & Zero External Dependencies
// ---------------------------------------------------------------------------

test('webauthn-macos-native.ts has zero electron imports and zero external dependencies', () => {
  const src = fs.readFileSync(
    path.resolve(desktopDir, 'src/main/webauthn-macos-native.ts'),
    'utf8',
  );
  const importMatches = [
    ...src.matchAll(/^\s*import\s+(type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm),
  ];
  for (const match of importMatches) {
    const specifier = match[2]!;
    assert.notEqual(
      specifier,
      'electron',
      'webauthn-macos-native.ts must not import from electron',
    );
    assert.ok(
      specifier.startsWith('node:') ||
        specifier.startsWith('./') ||
        specifier.startsWith('../'),
      `webauthn-macos-native.ts has disallowed import: ${specifier}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 1. Real Compiled Native `.node` Addon Load & Unentitled Capability Tests
// ---------------------------------------------------------------------------

test(
  'real compiled tilde-passkey-macos.node loads via require() and reports unentitled capability cleanly',
  { skip: process.platform !== 'darwin' },
  async () => {
    ensureCompiledNativeAddon();
    assert.ok(
      fs.existsSync(compiledAddonPath),
      `Expected compiled native addon at ${compiledAddonPath} (run bash apps/desktop/scripts/build-passkey-addon.sh first)`,
    );

    // Direct Node require() smoke check (verifies dlopen & N-API symbol resolution)
    const rawAddon = require(compiledAddonPath) as NativeModule.RawMacOsPasskeyAddon;
    assert.equal(typeof rawAddon.getCapability, 'function');
    assert.equal(typeof rawAddon.requestAuthorization, 'function');
    assert.equal(typeof rawAddon.listPlatformCredentials, 'function');
    assert.equal(typeof rawAddon.performAssertion, 'function');
    assert.equal(typeof rawAddon.performRegistration, 'function');
    assert.equal(typeof rawAddon.cancel, 'function');

    const rawCap = rawAddon.getCapability();
    assert.deepEqual(rawCap, {
      loaded: true,
      macosSupported: true,
      entitled: false,
      authorizationState: 'unsupported',
    });

    // Via typed adapter
    const adapter = nativePasskey.createMacOsPasskeyNativeAdapter({
      addonPath: compiledAddonPath,
    });
    assert.equal(adapter.getLoadError(), null);
    assert.equal(adapter.resolvedAddonPath, compiledAddonPath);
    assert.deepEqual(adapter.getCapability(), {
      loaded: true,
      macosSupported: true,
      entitled: false,
      authorizationState: 'unsupported',
    });

    // Unentitled async operations must reject cleanly with NotSupportedError (never crash/abort)
    await assert.rejects(
      () => adapter.requestAuthorization(),
      (err: unknown) => {
        assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
        assert.equal(err.name, 'NotSupportedError');
        assert.equal(err.code, 'not-supported');
        return true;
      },
    );

    await assert.rejects(
      () => adapter.listPlatformCredentials('github.com'),
      (err: unknown) => {
        assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
        assert.equal(err.name, 'NotSupportedError');
        assert.equal(err.code, 'not-supported');
        return true;
      },
    );

    await assert.rejects(
      () =>
        adapter.performAssertion({
          requestId: 'real-unentitled-assert-1',
          rpId: 'github.com',
          origin: 'https://github.com',
          challenge: Buffer.from('test-challenge-bytes'),
          allowCredentialIds: [Buffer.from('cred-1')],
          userVerification: 'preferred',
          nativeWindowHandle: Buffer.alloc(8),
        }),
      (err: unknown) => {
        assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
        assert.equal(err.name, 'NotSupportedError');
        assert.equal(err.code, 'not-supported');
        return true;
      },
    );

    await assert.rejects(
      () =>
        adapter.performRegistration({
          requestId: 'real-unentitled-reg-1',
          rpId: 'github.com',
          origin: 'https://github.com',
          challenge: Buffer.from('test-challenge-bytes'),
          userName: 'alice@example.com',
          userDisplayName: 'Alice',
          userId: Buffer.from('user-id-123'),
          excludeCredentialIds: [Buffer.from('excluded-cred-1')],
          attestation: 'none',
          userVerification: 'preferred',
          nativeWindowHandle: Buffer.alloc(8),
        }),
      (err: unknown) => {
        assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
        assert.equal(err.name, 'NotSupportedError');
        assert.equal(err.code, 'not-supported');
        return true;
      },
    );

    // Sync cancel of unknown request ID returns false cleanly
    assert.equal(adapter.cancel('nonexistent-request-id'), false);

    // Direct raw addon input validation rejects cleanly with TypeError
    await assert.rejects(
      () => rawAddon.listPlatformCredentials(''),
      (err: unknown) => {
        const e = err as Error & { code?: string };
        assert.equal(e.name, 'TypeError');
        assert.equal(e.code, 'invalid-argument');
        return true;
      },
    );
  },
);

// ---------------------------------------------------------------------------
// 2. Missing Addon, Non-Darwin & Path Resolution Fallback Tests
// ---------------------------------------------------------------------------

test('adapter gracefully degrades when .node addon is missing or fails to load', async () => {
  const missingAdapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    fileExists: () => false,
  });
  assert.deepEqual(missingAdapter.getCapability(), {
    loaded: false,
    macosSupported: true,
    entitled: false,
    authorizationState: 'unsupported',
  });
  assert.equal(missingAdapter.cancel('req-1'), false);
  await assert.rejects(
    () => missingAdapter.requestAuthorization(),
    (err: unknown) => {
      assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
      assert.equal(err.code, 'not-supported');
      assert.equal(err.name, 'NotSupportedError');
      return true;
    },
  );

  const failedLoadAdapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/fake/tilde-passkey-macos.node',
    fileExists: (p) => p === '/fake/tilde-passkey-macos.node',
    loadAddon: () => {
      throw new Error('dlopen failed');
    },
  });
  assert.equal(failedLoadAdapter.getCapability().loaded, false);
  assert.match(failedLoadAdapter.getLoadError()?.message ?? '', /dlopen failed/);

  const linuxAdapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'linux',
    addonPath: '/fake/tilde-passkey-macos.node',
    fileExists: () => true,
  });
  assert.deepEqual(linuxAdapter.getCapability(), {
    loaded: false,
    macosSupported: false,
    entitled: false,
    authorizationState: 'unsupported',
  });
});

test('resolveMacOsPasskeyAddonPath checks env override, packaged app resources, and dev dist layouts', () => {
  const envPath = '/custom/env/tilde-passkey-macos.node';
  assert.equal(
    nativePasskey.resolveMacOsPasskeyAddonPath({
      env: { TILDE_PASSKEY_ADDON_PATH: envPath },
      fileExists: (p) => p === envPath,
    }),
    envPath,
  );

  const packagedPath = '/Applications/Tilde.app/Contents/Resources/app/dist/native/tilde-passkey-macos.node';
  assert.equal(
    nativePasskey.resolveMacOsPasskeyAddonPath({
      resourcesPath: '/Applications/Tilde.app/Contents/Resources',
      env: {},
      fileExists: (p) => p === packagedPath,
    }),
    packagedPath,
  );

  const unpackedPath =
    '/Applications/Tilde.app/Contents/Resources/app.asar.unpacked/dist/native/tilde-passkey-macos.node';
  assert.equal(
    nativePasskey.resolveMacOsPasskeyAddonPath({
      resourcesPath: '/Applications/Tilde.app/Contents/Resources',
      env: {},
      fileExists: (p) => p === unpackedPath,
    }),
    unpackedPath,
  );
});

// ---------------------------------------------------------------------------
// 3. Mock Entitled Native Addon Unit Tests (Assertion, Registration, Auth, Cancel, Errors)
// ---------------------------------------------------------------------------

test('entitled mock adapter handles notDetermined authorization transition and listPlatformCredentials', async () => {
  let authState: NativeModule.MacOsPasskeyAuthorizationState = 'notDetermined';

  const mockAddon: NativeModule.RawMacOsPasskeyAddon = {
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: true,
      authorizationState: authState,
    }),
    requestAuthorization: async () => {
      authState = 'authorized';
      return 'authorized';
    },
    listPlatformCredentials: async (rpId) => [
      {
        credentialId: 'Y3JlZC0x',
        userHandle: 'dXNlci0x',
        name: 'alice@example.com',
        relyingParty: rpId,
      },
    ],
    performAssertion: async () => {
      throw new Error('unused');
    },
    performRegistration: async () => {
      throw new Error('unused');
    },
    cancel: () => false,
  };

  const adapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/mock/tilde-passkey-macos.node',
    fileExists: (p) => p === '/mock/tilde-passkey-macos.node',
    loadAddon: () => mockAddon,
  });

  assert.deepEqual(adapter.getCapability(), {
    loaded: true,
    macosSupported: true,
    entitled: true,
    authorizationState: 'notDetermined',
  });

  const nextState = await adapter.requestAuthorization();
  assert.equal(nextState, 'authorized');
  assert.equal(adapter.getCapability().authorizationState, 'authorized');

  const creds = await adapter.listPlatformCredentials('example.com');
  assert.deepEqual(creds, [
    {
      credentialId: 'Y3JlZC0x',
      userHandle: 'dXNlci0x',
      name: 'alice@example.com',
      relyingParty: 'example.com',
    },
  ]);
});

test('entitled mock adapter performs assertion and builds WebAuthn PublicKeyCredential payload', async () => {
  let receivedOpts: NativeModule.RawMacOsAssertionOptions | null = null;
  const fakeCredId = Buffer.from('mock-assert-cred-id');
  const fakeClientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: 'Y2hhbGxlbmdl',
      origin: 'https://accounts.example.com',
      crossOrigin: true,
      topOrigin: 'https://app.example.com',
    }),
  );
  const fakeAuthData = Buffer.alloc(37, 0x11);
  const fakeSignature = Buffer.from('der-ecdsa-signature-bytes');
  const fakeUserId = Buffer.from('user-handle-42');

  const mockAddon: NativeModule.RawMacOsPasskeyAddon = {
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: true,
      authorizationState: 'authorized',
    }),
    requestAuthorization: async () => 'authorized',
    listPlatformCredentials: async () => [],
    performAssertion: async (opts) => {
      receivedOpts = opts;
      return {
        credentialId: fakeCredId,
        rawClientDataJSON: fakeClientData,
        rawAuthenticatorData: fakeAuthData,
        signature: fakeSignature,
        userID: fakeUserId,
        attachment: 'platform',
      };
    },
    performRegistration: async () => {
      throw new Error('unused');
    },
    cancel: () => false,
  };

  const adapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/mock/tilde-passkey-macos.node',
    fileExists: (p) => p === '/mock/tilde-passkey-macos.node',
    loadAddon: () => mockAddon,
  });

  const challenge = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const handle = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const result = await adapter.performAssertion({
    requestId: 'assert-req-1',
    rpId: 'example.com',
    origin: 'https://accounts.example.com',
    topOrigin: 'https://app.example.com',
    crossOrigin: true,
    challenge,
    allowCredentialIds: [fakeCredId],
    userVerification: 'required',
    nativeWindowHandle: handle,
  });

  assert.ok(receivedOpts !== null);
  assert.equal((receivedOpts as NativeModule.RawMacOsAssertionOptions).requestId, 'assert-req-1');
  assert.equal((receivedOpts as NativeModule.RawMacOsAssertionOptions).crossOrigin, true);
  assert.equal(
    (receivedOpts as NativeModule.RawMacOsAssertionOptions).topOrigin,
    'https://app.example.com',
  );
  assert.equal((receivedOpts as NativeModule.RawMacOsAssertionOptions).userVerification, 'required');
  assert.ok(Buffer.isBuffer((receivedOpts as NativeModule.RawMacOsAssertionOptions).challenge));

  assert.deepEqual(result.credentialId, fakeCredId);
  assert.deepEqual(result.rawClientDataJSON, fakeClientData);
  assert.deepEqual(result.rawAuthenticatorData, fakeAuthData);
  assert.deepEqual(result.signature, fakeSignature);
  assert.deepEqual(result.userID, fakeUserId);
  assert.equal(result.attachment, 'platform');

  const payload = nativePasskey.buildWebAuthnAssertionPayload(result);
  assert.equal(payload.id, fakeCredId.toString('base64url'));
  assert.equal(payload.rawId, fakeCredId.toString('base64url'));
  assert.equal(payload.type, 'public-key');
  assert.equal(payload.authenticatorAttachment, 'platform');
  assert.equal(payload.response.clientDataJSON, fakeClientData.toString('base64url'));
  assert.equal(payload.response.authenticatorData, fakeAuthData.toString('base64url'));
  assert.equal(payload.response.signature, fakeSignature.toString('base64url'));
  assert.equal(payload.response.userHandle, fakeUserId.toString('base64url'));
});

test('entitled mock adapter performs registration and parses attestationObject / COSE key / SPKI / transports', async () => {
  const credentialId = Buffer.from('created-passkey-id-99');
  const { rawAttestationObject, expectedSpkiDer } = buildSampleAttestationObject({
    rpId: 'github.com',
    credentialId,
    backupEligible: true,
    backupState: true,
  });
  const fakeClientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge: 'cmVnLWNoYWxsZW5nZQ',
      origin: 'https://github.com',
    }),
  );

  let receivedOpts: NativeModule.RawMacOsRegistrationOptions | null = null;

  const mockAddon: NativeModule.RawMacOsPasskeyAddon = {
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: true,
      authorizationState: 'authorized',
    }),
    requestAuthorization: async () => 'authorized',
    listPlatformCredentials: async () => [],
    performAssertion: async () => {
      throw new Error('unused');
    },
    performRegistration: async (opts) => {
      receivedOpts = opts;
      return {
        credentialId,
        rawClientDataJSON: fakeClientData,
        rawAttestationObject,
        attachment: 'platform',
      };
    },
    cancel: () => false,
  };

  const adapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/mock/tilde-passkey-macos.node',
    fileExists: (p) => p === '/mock/tilde-passkey-macos.node',
    loadAddon: () => mockAddon,
  });

  const result = await adapter.performRegistration({
    requestId: 'reg-req-1',
    rpId: 'github.com',
    origin: 'https://github.com',
    challenge: Buffer.from('reg-challenge'),
    userName: 'octocat',
    userDisplayName: 'The Octocat',
    userId: Buffer.from('octocat-uid'),
    excludeCredentialIds: [Buffer.from('old-cred')],
    attestation: 'direct',
    userVerification: 'preferred',
    nativeWindowHandle: Buffer.alloc(8),
  });

  assert.ok(receivedOpts !== null);
  assert.equal((receivedOpts as NativeModule.RawMacOsRegistrationOptions).userName, 'octocat');
  assert.equal(
    (receivedOpts as NativeModule.RawMacOsRegistrationOptions).userDisplayName,
    'The Octocat',
  );
  assert.equal((receivedOpts as NativeModule.RawMacOsRegistrationOptions).attestation, 'direct');

  const parsed = nativePasskey.parseMacOsAttestationObject(result.rawAttestationObject);
  assert.equal(parsed.fmt, 'none');
  assert.equal(parsed.signCount, 7);
  assert.equal(parsed.backupEligible, true);
  assert.equal(parsed.backupState, true);
  assert.deepEqual(parsed.credentialId, credentialId);
  assert.equal(parsed.publicKeyAlgorithm, -7);
  assert.deepEqual(parsed.publicKeySpkiDer, expectedSpkiDer);

  const payload = nativePasskey.buildWebAuthnRegistrationPayload(result, {
    credPropsRequested: true,
    residentKey: true,
  });
  assert.equal(payload.id, credentialId.toString('base64url'));
  assert.equal(payload.authenticatorAttachment, 'platform');
  assert.equal(payload.response.publicKeyAlgorithm, -7);
  assert.equal(payload.response.publicKey, expectedSpkiDer.toString('base64url'));
  assert.deepEqual(payload.response.transports, ['internal', 'hybrid']);
  assert.deepEqual(payload.clientExtensionResults, { credProps: { rk: true } });

  // Non-synced platform credential vs cross-platform transports
  assert.deepEqual(
    nativePasskey.resolveMacOsCredentialTransports('platform', { backupEligible: false }),
    ['internal'],
  );
  assert.deepEqual(nativePasskey.resolveMacOsCredentialTransports('cross-platform'), [
    'hybrid',
  ]);
});

test('mock adapter maps cancelled, excluded, no-credentials, and cancel(requestId) cleanly', async () => {
  const inflight = new Map<string, (err: Error) => void>();
  let nextError: { code: string; name: string; message: string; nativeErrorCode?: number } | null =
    null;

  const mockAddon: NativeModule.RawMacOsPasskeyAddon = {
    getCapability: () => ({
      loaded: true,
      macosSupported: true,
      entitled: true,
      authorizationState: 'authorized',
    }),
    requestAuthorization: async () => 'authorized',
    listPlatformCredentials: async () => [],
    performAssertion: (opts) => {
      if (nextError) {
        const err = Object.assign(new Error(nextError.message), nextError);
        nextError = null;
        return Promise.reject(err);
      }
      return new Promise((_resolve, reject) => {
        inflight.set(opts.requestId, reject);
      });
    },
    performRegistration: () => {
      const err = Object.assign(new Error('Credential already registered'), {
        code: 'excluded',
        name: 'InvalidStateError',
        nativeErrorCode: 1006,
      });
      return Promise.reject(err);
    },
    cancel: (requestId) => {
      const reject = inflight.get(requestId);
      if (!reject) return false;
      inflight.delete(requestId);
      reject(
        Object.assign(new Error('The passkey request was cancelled.'), {
          code: 'cancelled',
          name: 'NotAllowedError',
          nativeErrorCode: 1001,
        }),
      );
      return true;
    },
  };

  const adapter = nativePasskey.createMacOsPasskeyNativeAdapter({
    platform: 'darwin',
    addonPath: '/mock/tilde-passkey-macos.node',
    fileExists: (p) => p === '/mock/tilde-passkey-macos.node',
    loadAddon: () => mockAddon,
  });

  // 1. Excluded credential -> InvalidStateError
  await assert.rejects(
    () =>
      adapter.performRegistration({
        requestId: 'err-excluded',
        rpId: 'example.com',
        origin: 'https://example.com',
        challenge: Buffer.from('ch'),
        userName: 'u',
        userId: Buffer.from('uid'),
        nativeWindowHandle: Buffer.alloc(8),
      }),
    (err: unknown) => {
      assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
      assert.equal(err.code, 'excluded');
      assert.equal(err.name, 'InvalidStateError');
      assert.equal(err.nativeErrorCode, 1006);
      return true;
    },
  );

  // 2. No credentials -> NotAllowedError
  nextError = {
    code: 'no-credentials',
    name: 'NotAllowedError',
    message: 'No matching passkeys found.',
    nativeErrorCode: 1003,
  };
  await assert.rejects(
    () =>
      adapter.performAssertion({
        requestId: 'err-nocreds',
        rpId: 'example.com',
        origin: 'https://example.com',
        challenge: Buffer.from('ch'),
        nativeWindowHandle: Buffer.alloc(8),
      }),
    (err: unknown) => {
      assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
      assert.equal(err.code, 'no-credentials');
      assert.equal(err.name, 'NotAllowedError');
      return true;
    },
  );

  // 3. In-flight cancel(requestId)
  const pendingAssertion = adapter.performAssertion({
    requestId: 'inflight-1',
    rpId: 'example.com',
    origin: 'https://example.com',
    challenge: Buffer.from('ch'),
    nativeWindowHandle: Buffer.alloc(8),
  });
  assert.equal(adapter.cancel('inflight-1'), true);
  assert.equal(adapter.cancel('inflight-1'), false);

  await assert.rejects(
    () => pendingAssertion,
    (err: unknown) => {
      assert.ok(err instanceof nativePasskey.MacOsPasskeyNativeError);
      assert.equal(err.code, 'cancelled');
      assert.equal(err.name, 'NotAllowedError');
      return true;
    },
  );
});
