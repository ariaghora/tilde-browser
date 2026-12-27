import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as ExtensionsModule from '../src/main/extensions';

const require = createRequire(import.meta.url);
const atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
const extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;

const { TILDE_DATA_DIR_ENV } = atomicFs;
const {
  ExtensionManager,
  EXTENSIONS_REGISTRY_FILENAME,
  WebStoreError,
  DEFAULT_OMAHA_CHROME_VERSION,
  parseChromeWebStoreTarget,
  extractChromeWebStoreExtensionId,
  isChromeWebStoreDetailUrl,
  buildOmahaCrxUrl,
  downloadChromeWebStoreCrx,
  inspectWebStoreCrx,
  inspectWebStoreManifestInput,
  formatExtensionPermissions,
  parseExtensionManifest,
  deriveExtensionIdFromBytes,
  encodeChromiumExtensionId,
  CHROME_WEBSTORE_ORIGIN,
  isChromeWebStoreOrigin,
  verifyChromeWebStoreIpcEvent,
  assertChromeWebStoreIpcEvent,
  WebStoreInstallCoordinator,
} = extensionsMod;

// Valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeTempDir(prefix = 'tilde-webstore-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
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
    const checksum = crc32(raw);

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

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(payload.length),
    payload,
  ]);
}

function generateTestDerPublicKey(): { publicKeyDer: Buffer; crxId16: Buffer; extensionId: string } {
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const crxId16 = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const extensionId = encodeChromiumExtensionId(crxId16);
  return { publicKeyDer, crxId16, extensionId };
}

function buildCrx2(zipBuf: Buffer, pubKey: Buffer): Buffer {
  const sig = Buffer.from('synthetic-crx2-signature');
  const header = Buffer.alloc(16);
  header.write('Cr24', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(pubKey.length, 8);
  header.writeUInt32LE(sig.length, 12);
  return Buffer.concat([header, pubKey, sig, zipBuf]);
}

function buildCrx3(
  zipBuf: Buffer,
  crxId16: Buffer,
  options?: { proofPublicKeys?: Buffer[] },
): Buffer {
  const headerFields: Buffer[] = [];
  for (const pubKey of options?.proofPublicKeys ?? []) {
    const proof = Buffer.concat([
      encodeBytesField(1, pubKey),
      encodeBytesField(2, Buffer.from('synthetic-rsa-signature')),
    ]);
    headerFields.push(encodeBytesField(2, proof));
  }
  const signedData = encodeBytesField(1, crxId16);
  headerFields.push(encodeBytesField(10_000, signedData));
  const crxHeader = Buffer.concat(headerFields);

  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'ascii');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(crxHeader.length, 8);
  return Buffer.concat([prefix, crxHeader, zipBuf]);
}

function makeHeaders(record: Record<string, string>): ExtensionsModule.WebStoreHeadersLike {
  const normalized = new Map<string, string>();
  for (const [k, v] of Object.entries(record)) {
    normalized.set(k.toLowerCase(), v);
  }
  return {
    get(name: string): string | null {
      return normalized.get(name.toLowerCase()) ?? null;
    },
  };
}

class FakeSessionExtensions extends EventEmitter {
  readonly loaded = new Map<string, ExtensionsModule.ElectronExtensionLike>();
  readonly loadCalls: Array<{ dirPath: string; options?: { allowFileAccess: boolean } }> = [];
  readonly removeCalls: string[] = [];

  async loadExtension(
    dirPath: string,
    options?: { allowFileAccess: boolean },
  ): Promise<ExtensionsModule.ElectronExtensionLike> {
    this.loadCalls.push({ dirPath, options });
    const parsed = parseExtensionManifest(dirPath);
    const ext: ExtensionsModule.ElectronExtensionLike = {
      id: parsed.derivedId,
      name: parsed.name,
      version: parsed.version,
      path: dirPath,
      url: `chrome-extension://${parsed.derivedId}/`,
      manifest: parsed.raw,
    };
    this.loaded.set(ext.id, ext);
    this.emit('extension-loaded', {}, ext);
    return ext;
  }

  removeExtension(extensionId: string): void {
    this.removeCalls.push(extensionId);
    const existing = this.loaded.get(extensionId);
    this.loaded.delete(extensionId);
    if (existing) {
      this.emit('extension-unloaded', {}, existing);
    }
  }

  getAllExtensions(): ExtensionsModule.ElectronExtensionLike[] {
    return Array.from(this.loaded.values());
  }

  getExtension(extensionId: string): ExtensionsModule.ElectronExtensionLike | null {
    return this.loaded.get(extensionId) ?? null;
  }
}

// ---------------------------------------------------------------------------
// 1. CWS URL & Extension ID parsing
// ---------------------------------------------------------------------------

test('CWS URL and extension ID parsing accepts modern, legacy, and raw IDs and rejects invalid/malicious inputs', () => {
  const ublockId = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';

  // Modern URL with slug, query string, trailing slash, and mixed case ID
  const modernWithSlug = parseChromeWebStoreTarget(
    `https://chromewebstore.google.com/detail/ublock-origin/${ublockId.toUpperCase()}/?hl=en`,
  );
  assert.ok(modernWithSlug);
  assert.equal(modernWithSlug.extensionId, ublockId);
  assert.equal(modernWithSlug.source, 'url');
  assert.equal(modernWithSlug.slug, 'ublock-origin');
  assert.equal(
    modernWithSlug.canonicalUrl,
    `https://chromewebstore.google.com/detail/ublock-origin/${ublockId}`,
  );
  assert.equal(
    isChromeWebStoreDetailUrl(`https://chromewebstore.google.com/detail/ublock-origin/${ublockId}`),
    true,
  );

  // Modern URL without slug
  const modernNoSlug = parseChromeWebStoreTarget(
    `https://chromewebstore.google.com/detail/${ublockId}`,
  );
  assert.ok(modernNoSlug);
  assert.equal(modernNoSlug.extensionId, ublockId);
  assert.equal(modernNoSlug.slug, undefined);
  assert.equal(isChromeWebStoreDetailUrl(`https://chromewebstore.google.com/detail/${ublockId}`), true);

  // Legacy chrome.google.com/webstore/detail/... URL
  const legacyWithSlug = parseChromeWebStoreTarget(
    `https://chrome.google.com/webstore/detail/ublock-origin/${ublockId}`,
  );
  assert.ok(legacyWithSlug);
  assert.equal(legacyWithSlug.extensionId, ublockId);
  assert.equal(legacyWithSlug.slug, 'ublock-origin');
  assert.equal(
    isChromeWebStoreDetailUrl(`https://chrome.google.com/webstore/detail/ublock-origin/${ublockId}`),
    true,
  );

  const legacyNoSlug = parseChromeWebStoreTarget(
    `https://chrome.google.com/webstore/detail/${ublockId}`,
  );
  assert.ok(legacyNoSlug);
  assert.equal(legacyNoSlug.extensionId, ublockId);

  // Raw 32-char ID (case-insensitive normalized to lowercase)
  const rawUpper = parseChromeWebStoreTarget(`  ${ublockId.toUpperCase()}  `);
  assert.ok(rawUpper);
  assert.equal(rawUpper.extensionId, ublockId);
  assert.equal(rawUpper.source, 'id');
  assert.equal(extractChromeWebStoreExtensionId(ublockId.toUpperCase()), ublockId);
  assert.equal(isChromeWebStoreDetailUrl(ublockId), false);

  // Invalid inputs
  const rejected = [
    '',
    '   ',
    'too-short',
    'cjpalhdlnbpafiamejdnhcphjbkeiagz', // 'z' outside a-p
    'cjpalhdlnbpafiamejdnhcphjbkeiag1', // digit outside a-p
    `http://chromewebstore.google.com/detail/${ublockId}`, // non-HTTPS
    `https://example.com/detail/ublock-origin/${ublockId}`,
    `https://chromewebstore.google.com.evil.com/detail/${ublockId}`,
    `https://user:pass@chromewebstore.google.com/detail/${ublockId}`,
    `https://chromewebstore.google.com/detail/../../${ublockId}`,
    `https://chromewebstore.google.com/detail/%2e%2e/${ublockId}`,
    `https://chromewebstore.google.com/detail/foo\\bar/${ublockId}`,
    `https://chromewebstore.google.com/category/extensions`,
    `https://chrome.google.com/detail/${ublockId}`, // missing /webstore/
    `javascript:alert(1)`,
    `file:///etc/passwd`,
  ];
  for (const input of rejected) {
    assert.equal(parseChromeWebStoreTarget(input), null, `expected rejection for: ${input}`);
    assert.equal(extractChromeWebStoreExtensionId(input), null);
    assert.equal(isChromeWebStoreDetailUrl(input), false);
  }
});

// ---------------------------------------------------------------------------
// 2. Omaha URL builder & streaming downloader
// ---------------------------------------------------------------------------

test('buildOmahaCrxUrl formats official Omaha endpoint and rejects invalid IDs', () => {
  const id = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
  const explicit = buildOmahaCrxUrl(id.toUpperCase(), { prodVersion: '134.0.6998.166' });
  assert.equal(
    explicit,
    `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=134.0.6998.166&acceptformat=crx2,crx3&x=id%3D${id}%26uc`,
  );

  // Pure Node has no process.versions.chrome -> clean fallback to DEFAULT_OMAHA_CHROME_VERSION
  const fallback = buildOmahaCrxUrl(id);
  const expectedVer = process.versions.chrome || DEFAULT_OMAHA_CHROME_VERSION;
  assert.ok(fallback.includes(`prodversion=${expectedVer}`));
  assert.ok(fallback.endsWith(`&acceptformat=crx2,crx3&x=id%3D${id}%26uc`));

  assert.throws(
    () => buildOmahaCrxUrl('not-a-valid-id'),
    (err: unknown) => err instanceof WebStoreError && err.code === 'INVALID_TARGET',
  );
});

test('downloadChromeWebStoreCrx streams bytes with progress, follows redirects, handles 204, enforces size cap, and supports AbortSignal', async () => {
  const id = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';

  // A. Redirect + multi-chunk streaming + progress callbacks
  const part1 = Buffer.from('Cr24chunk-one-');
  const part2 = Buffer.from('chunk-two-');
  const part3 = Buffer.from('chunk-three');
  const fullPayload = Buffer.concat([part1, part2, part3]);
  const seenUrls: string[] = [];
  const progressEvents: ExtensionsModule.CrxDownloadProgress[] = [];

  const redirectAndStreamFetch: ExtensionsModule.WebStoreFetchLike = async (url) => {
    seenUrls.push(url);
    if (seenUrls.length === 1) {
      return {
        ok: false,
        status: 302,
        headers: makeHeaders({ location: 'https://clients2.googleusercontent.com/crx/blobs/sample.crx' }),
      };
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part1);
        controller.enqueue(part2);
        controller.enqueue(part3);
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      url,
      headers: makeHeaders({ 'content-length': String(fullPayload.length) }),
      body: stream,
    };
  };

  const result = await downloadChromeWebStoreCrx(
    `https://chromewebstore.google.com/detail/sample/${id}`,
    {
      prodVersion: '130.0.0.0',
      fetchImpl: redirectAndStreamFetch,
      progressThrottleMs: 0,
      onProgress: (p) => progressEvents.push(p),
    },
  );

  assert.equal(result.extensionId, id);
  assert.equal(Buffer.compare(result.buffer, fullPayload), 0);
  assert.equal(result.bytes, fullPayload.length);
  assert.equal(seenUrls.length, 2);
  assert.equal(result.finalUrl, 'https://clients2.googleusercontent.com/crx/blobs/sample.crx');
  assert.ok(progressEvents.length >= 3);
  assert.equal(progressEvents[0].downloadedBytes, part1.length);
  assert.equal(progressEvents[0].totalBytes, fullPayload.length);
  assert.equal(progressEvents[progressEvents.length - 1].downloadedBytes, fullPayload.length);
  assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

  // B. 204 No Content -> clear UNAVAILABLE error
  await assert.rejects(
    () =>
      downloadChromeWebStoreCrx(id, {
        fetchImpl: async () => ({
          ok: true,
          status: 204,
          headers: makeHeaders({}),
        }),
      }),
    (err: unknown) =>
      err instanceof WebStoreError &&
      err.code === 'UNAVAILABLE' &&
      err.status === 204 &&
      /204 No Content/i.test(err.message),
  );

  // C. Size cap enforcement via Content-Length header
  await assert.rejects(
    () =>
      downloadChromeWebStoreCrx(id, {
        maxBytes: 1024,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': '4096' }),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.alloc(4096));
              controller.close();
            },
          }),
        }),
      }),
    (err: unknown) => err instanceof WebStoreError && err.code === 'SIZE_LIMIT',
  );

  // D. Size cap enforcement while streaming without Content-Length
  let canceledOversizedStream = false;
  await assert.rejects(
    () =>
      downloadChromeWebStoreCrx(id, {
        maxBytes: 16,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({}),
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(Buffer.alloc(10, 0x41));
            },
            cancel() {
              canceledOversizedStream = true;
            },
          }),
        }),
      }),
    (err: unknown) => err instanceof WebStoreError && err.code === 'SIZE_LIMIT',
  );
  assert.equal(canceledOversizedStream, true);

  // E. AbortSignal cancellation mid-stream
  const controller = new AbortController();
  let chunkCount = 0;
  await assert.rejects(
    () =>
      downloadChromeWebStoreCrx(id, {
        signal: controller.signal,
        progressThrottleMs: 0,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({}),
          body: new ReadableStream<Uint8Array>({
            pull(streamController) {
              chunkCount += 1;
              if (chunkCount === 1) {
                streamController.enqueue(Buffer.from('first-chunk'));
                controller.abort();
              } else {
                streamController.enqueue(Buffer.from('second-chunk'));
              }
            },
          }),
        }),
      }),
    (err: unknown) =>
      err instanceof WebStoreError && err.code === 'ABORTED' && err.name === 'AbortError',
  );
});

// ---------------------------------------------------------------------------
// 3. CRX2/CRX3 verification, ID mismatch rejection, and manifest inspection
// ---------------------------------------------------------------------------

test('inspectWebStoreCrx verifies CRX3 & CRX2 extension IDs, rejects mismatched/tampered payloads, and extracts localized manifest metadata', () => {
  const tempRoot = makeTempDir();
  try {
    const key1 = generateTestDerPublicKey();
    const key2 = generateTestDerPublicKey();

    const zipPayload = buildZipBuffer([
      {
        name: 'manifest.json',
        content: JSON.stringify({
          manifest_version: 3,
          default_locale: 'en',
          name: '__MSG_extName__',
          short_name: 'CWS Helper',
          version: '4.2.0',
          description: '__MSG_extDesc__',
          icons: { '48': 'icons/icon48.png' },
          action: { default_popup: 'popup.html', default_title: 'Open' },
          permissions: ['tabs', 'storage', 'cookies'],
          optional_permissions: ['bookmarks'],
          host_permissions: ['https://*.github.com/*', 'https://github.com/*'],
        }),
        deflate: true,
      },
      {
        name: '_locales/en/messages.json',
        content: JSON.stringify({
          extName: { message: 'GitHub Productivity Pack' },
          extDesc: { message: 'Enhances GitHub workflows' },
        }),
        deflate: true,
      },
      { name: 'icons/icon48.png', content: TINY_PNG },
      { name: 'popup.html', content: '<!doctype html><p>Popup</p>' },
    ]);

    // A. Valid CRX3 with matching RSA proof public key
    const crx3Buf = buildCrx3(zipPayload, key1.crxId16, { proofPublicKeys: [key1.publicKeyDer] });
    const inspected3 = inspectWebStoreCrx(crx3Buf, {
      expectedId: key1.extensionId,
      stagingParentDir: tempRoot,
    });
    assert.equal(inspected3.extensionId, key1.extensionId);
    assert.equal(inspected3.formatVersion, 3);
    assert.equal(inspected3.name, 'GitHub Productivity Pack');
    assert.equal(inspected3.version, '4.2.0');
    assert.equal(inspected3.description, 'Enhances GitHub workflows');
    assert.ok(inspected3.iconDataUrl?.startsWith('data:image/png;base64,'));
    assert.deepEqual(inspected3.permissions, ['tabs', 'storage', 'cookies']);
    assert.deepEqual(inspected3.optionalPermissions, ['bookmarks']);
    assert.deepEqual(inspected3.hostPermissions, ['https://*.github.com/*', 'https://github.com/*']);
    assert.ok(inspected3.stagedDir && fs.existsSync(inspected3.stagedDir));
    // Verify DER public key was injected into staged manifest.json so derivedId matches CWS ID
    const stagedParsed = parseExtensionManifest(inspected3.stagedDir);
    assert.equal(stagedParsed.derivedId, key1.extensionId);
    // Cleanup removes staging dir idempotently
    inspected3.cleanup();
    assert.equal(fs.existsSync(inspected3.stagedDir), false);
    inspected3.cleanup();

    // B. CRX3 ID mismatch must be rejected BEFORE extraction
    assert.throws(
      () =>
        inspectWebStoreCrx(crx3Buf, {
          expectedId: key2.extensionId,
          stagingParentDir: tempRoot,
        }),
      (err: unknown) => err instanceof WebStoreError && err.code === 'ID_MISMATCH',
    );

    // C. CRX3 with forged crx_id that doesn't match proof public key must be rejected
    const forgedCrx3 = buildCrx3(zipPayload, key2.crxId16, { proofPublicKeys: [key1.publicKeyDer] });
    assert.throws(
      () =>
        inspectWebStoreCrx(forgedCrx3, {
          expectedId: key2.extensionId,
          stagingParentDir: tempRoot,
        }),
      (err: unknown) => err instanceof WebStoreError && err.code === 'INVALID_CRX',
    );

    // D. Valid CRX2 matches public-key-derived ID and rejects mismatch
    const crx2Buf = buildCrx2(zipPayload, key1.publicKeyDer);
    const inspected2 = inspectWebStoreCrx(crx2Buf, {
      expectedId: key1.extensionId,
      stagingParentDir: tempRoot,
      autoCleanup: true,
    });
    assert.equal(inspected2.formatVersion, 2);
    assert.equal(inspected2.extensionId, key1.extensionId);
    assert.equal(inspected2.stagedDir, undefined);

    assert.throws(
      () =>
        inspectWebStoreCrx(crx2Buf, {
          expectedId: key2.extensionId,
          stagingParentDir: tempRoot,
        }),
      (err: unknown) => err instanceof WebStoreError && err.code === 'ID_MISMATCH',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('inspectWebStoreManifestInput formats raw manifest JSON immediately for beginInstallWithManifest3', () => {
  const id = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
  const manifestJson = JSON.stringify({
    manifest_version: 2,
    name: '__MSG_extName__',
    version: '1.61.2',
    description: 'Finally, an efficient wide-spectrum content blocker.',
    permissions: [
      'tabs',
      'webRequest',
      'webRequestBlocking',
      'storage',
      'unlimitedStorage',
      '<all_urls>',
    ],
  });

  const inspected = inspectWebStoreManifestInput({
    id: id.toUpperCase(),
    manifest: manifestJson,
    localizedName: 'uBlock Origin',
    iconUrl: 'https://lh3.googleusercontent.com/ublock-icon',
  });

  assert.equal(inspected.extensionId, id);
  assert.equal(inspected.name, 'uBlock Origin');
  assert.equal(inspected.version, '1.61.2');
  assert.equal(inspected.iconUrl, 'https://lh3.googleusercontent.com/ublock-icon');
  assert.deepEqual(inspected.hostPermissions, ['<all_urls>']);
  assert.deepEqual(inspected.permissions, [
    'tabs',
    'webRequest',
    'webRequestBlocking',
    'storage',
    'unlimitedStorage',
  ]);
  assert.equal(inspected.permissionSummaries[0].id, 'host:all_urls');
  assert.equal(inspected.permissionSummaries[0].highImpact, true);
  // storage + unlimitedStorage deduplicated into one item
  assert.equal(inspected.permissionSummaries.filter((p) => p.id === 'storage').length, 1);
});

// ---------------------------------------------------------------------------
// 4. Human-readable permission formatting
// ---------------------------------------------------------------------------

test('formatExtensionPermissions produces clean, deduplicated macOS permission summaries', () => {
  // Broad all-sites access supersedes individual hosts and appears first
  const allSites = formatExtensionPermissions({
    permissions: ['storage', 'unlimitedStorage', 'tabs', 'cookies', '*://*/*'],
    hostPermissions: ['https://github.com/*', '<all_urls>'],
  });
  assert.equal(allSites[0].id, 'host:all_urls');
  assert.equal(allSites[0].label, 'Read and change all your data on all websites');
  assert.equal(allSites[0].highImpact, true);
  assert.equal(allSites.some((p) => p.id === 'host:github.com' || p.id === 'host:sites'), false);
  assert.equal(allSites.filter((p) => p.id === 'storage').length, 1);
  assert.ok(allSites.find((p) => p.id === 'tabs')?.label.includes('browsing activity'));
  assert.ok(allSites.find((p) => p.id === 'cookies')?.label.includes('cookies'));

  // Specific hosts deduplicate wildcards & subdomains cleanly
  const specificHosts = formatExtensionPermissions({
    permissions: ['activeTab', 'clipboardRead', 'clipboardWrite', 'downloads', 'contextMenus'],
    hostPermissions: [
      'https://*.github.com/*',
      'https://github.com/org/*',
      'https://mail.google.com/*',
      'http://stackoverflow.com/questions/*',
    ],
  });
  const sitesSummary = specificHosts.find((p) => p.id === 'host:sites');
  assert.ok(sitesSummary);
  assert.equal(sitesSummary.label, 'Read and change your data on 3 websites');
  assert.equal(sitesSummary.detail, 'github.com, mail.google.com, stackoverflow.com');
  // High-impact permissions appear before non-high-impact ones
  const firstStandardIdx = specificHosts.findIndex((p) => !p.highImpact);
  const lastHighIdx = specificHosts.reduce((acc, p, idx) => (p.highImpact ? idx : acc), -1);
  assert.ok(lastHighIdx < firstStandardIdx);

  // Single host uses domain directly in label
  const singleHost = formatExtensionPermissions({
    hostPermissions: ['https://*.example.com/*'],
  });
  assert.equal(singleHost.length, 1);
  assert.equal(singleHost[0].label, 'Read and change your data on example.com');
});

// ---------------------------------------------------------------------------
// 5. ExtensionManager CRX buffer install, per-profile persistence, & chrome.management
// ---------------------------------------------------------------------------

test('ExtensionManager.installFromCrxBuffer persists webstore source per profile, enforces expectedId, and exposes chrome.management interop + lifecycle events', async () => {
  const tempRoot = makeTempDir();
  const profileADir = path.join(tempRoot, 'profile-a');
  const profileBDir = path.join(tempRoot, 'profile-b');

  try {
    const key1 = generateTestDerPublicKey();
    const key2 = generateTestDerPublicKey();

    const zipBuf = buildZipBuffer([
      {
        name: 'manifest.json',
        content: JSON.stringify({
          manifest_version: 3,
          name: 'Web Store Color Picker',
          short_name: 'ColorPick',
          version: '2.1.0',
          description: 'Pick colors from any webpage',
          icons: { '48': 'icon.png' },
          action: { default_popup: 'popup.html' },
          permissions: ['activeTab', 'storage'],
          host_permissions: ['https://example.com/*'],
        }),
        deflate: true,
      },
      { name: 'icon.png', content: TINY_PNG },
      { name: 'popup.html', content: '<!doctype html><p>Pick</p>' },
    ]);

    const crx3Buf = buildCrx3(zipBuf, key1.crxId16, { proofPublicKeys: [key1.publicKeyDer] });

    const sessionA = new FakeSessionExtensions();
    const sessionB = new FakeSessionExtensions();
    const lifecycleEvents: ExtensionsModule.ExtensionLifecycleEvent[] = [];
    const changeReasons: Array<string | undefined> = [];

    const managerA = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: profileADir },
      session: { extensions: sessionA },
      onChange: (_list, change) => changeReasons.push(change?.reason),
      onLifecycleEvent: (ev) => lifecycleEvents.push(ev),
    });
    const managerB = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: profileBDir },
      session: { extensions: sessionB },
    });

    await managerA.initialize();
    await managerB.initialize();

    assert.equal(managerA.getWebStoreStatus(key1.extensionId), 'installable');
    assert.equal(managerA.getExtensionById(key1.extensionId), null);

    // Mismatched expectedId must fail before touching disk or registry
    await assert.rejects(
      () => managerA.installFromCrxBuffer(crx3Buf, { expectedId: key2.extensionId }),
      /mismatch/i,
    );
    assert.equal(managerA.listExtensions().length, 0);

    // Valid CRX3 buffer install
    const installed = await managerA.installFromCrxBuffer(crx3Buf, {
      expectedId: key1.extensionId,
      source: 'webstore',
    });
    assert.equal(installed.id, key1.extensionId);
    assert.equal(installed.source, 'webstore');
    assert.equal(installed.enabled, true);
    assert.equal(installed.loaded, true);
    assert.equal(installed.name, 'Web Store Color Picker');
    assert.ok(installed.path.startsWith(path.join(fs.realpathSync(profileADir), 'extensions')));

    // Profile B remains completely isolated
    assert.equal(managerB.getWebStoreStatus(key1.extensionId), 'installable');
    assert.equal(managerB.listExtensions().length, 0);

    // Web Store status & chrome.management.ExtensionInfo shape
    assert.equal(managerA.getWebStoreStatus(key1.extensionId), 'enabled');
    assert.equal(managerA.getExtensionById(key1.extensionId)?.id, key1.extensionId);

    const mgmtInfo = managerA.toChromeManagementInfo(installed);
    assert.equal(mgmtInfo.id, key1.extensionId);
    assert.equal(mgmtInfo.name, 'Web Store Color Picker');
    assert.equal(mgmtInfo.shortName, 'ColorPick');
    assert.equal(mgmtInfo.description, 'Pick colors from any webpage');
    assert.equal(mgmtInfo.version, '2.1.0');
    assert.equal(mgmtInfo.enabled, true);
    assert.equal(mgmtInfo.mayDisable, true);
    assert.equal(mgmtInfo.isApp, false);
    assert.equal(mgmtInfo.type, 'extension');
    assert.equal(mgmtInfo.installType, 'normal');
    assert.deepEqual(mgmtInfo.permissions, ['activeTab', 'storage']);
    assert.deepEqual(mgmtInfo.hostPermissions, ['https://example.com/*']);
    assert.ok(mgmtInfo.icons.length >= 1 && mgmtInfo.icons[0].url.startsWith('data:image/png;base64,'));
    assert.equal(managerA.listChromeManagementInfo().length, 1);

    // Toggle disabled -> status becomes 'disabled' and emits lifecycle event
    await managerA.toggleEnabled(key1.extensionId, false);
    assert.equal(managerA.getWebStoreStatus(key1.extensionId), 'disabled');

    // Re-enable -> status returns to 'enabled'
    await managerA.toggleEnabled(key1.extensionId, true);
    assert.equal(managerA.getWebStoreStatus(key1.extensionId), 'enabled');

    // Cold restart preserves source: 'webstore' and enabled state
    managerA.dispose();
    const restartedSession = new FakeSessionExtensions();
    const restartedA = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: profileADir },
      session: { extensions: restartedSession },
    });
    const hydrated = await restartedA.initialize();
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].id, key1.extensionId);
    assert.equal(hydrated[0].source, 'webstore');
    assert.equal(restartedA.getWebStoreStatus(key1.extensionId), 'enabled');
    assert.equal(fs.existsSync(path.join(profileADir, EXTENSIONS_REGISTRY_FILENAME)), true);

    // Removing webstore extension cleans up extracted directory and emits 'uninstalled'
    const uninstalledEvents: ExtensionsModule.ExtensionLifecycleEvent[] = [];
    restartedA.subscribeLifecycle((ev) => uninstalledEvents.push(ev));
    assert.equal(restartedA.removeExtension(key1.extensionId), true);
    assert.equal(fs.existsSync(installed.path), false);
    assert.equal(restartedA.getWebStoreStatus(key1.extensionId), 'installable');
    assert.equal(uninstalledEvents.length, 1);
    assert.equal(uninstalledEvents[0].kind, 'uninstalled');
    assert.equal(uninstalledEvents[0].extensionId, key1.extensionId);

    // Verify lifecycle sequence on original manager
    assert.deepEqual(
      lifecycleEvents.map((e) => e.kind),
      ['installed', 'disabled', 'enabled'],
    );
    assert.ok(changeReasons.includes('installed'));
    assert.ok(changeReasons.includes('disabled'));
    assert.ok(changeReasons.includes('enabled'));

    // Also test installFromStagedCrx using inspectWebStoreCrx staging dir
    const inspected = inspectWebStoreCrx(crx3Buf, {
      expectedId: key1.extensionId,
      stagingParentDir: tempRoot,
    });
    assert.ok(inspected.stagedDir);
    const committed = await managerB.installFromStagedCrx(inspected.stagedDir, {
      extensionId: inspected.extensionId,
    });
    assert.equal(committed.id, key1.extensionId);
    assert.equal(committed.source, 'webstore');
    assert.equal(managerB.getWebStoreStatus(key1.extensionId), 'enabled');

    restartedA.dispose();
    managerB.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ExtensionManager resolves webstoreId lookup even for proof-less synthetic CRX3 archives', async () => {
  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, 'data');
  try {
    const crxIdBytes = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const expectedId = encodeChromiumExtensionId(crxIdBytes);
    const zipBuf = buildZipBuffer([
      {
        name: 'manifest.json',
        content: JSON.stringify({
          manifest_version: 3,
          name: 'Synthetic CRX3 Ext',
          version: '1.0.0',
        }),
      },
    ]);
    const syntheticCrx3 = buildCrx3(zipBuf, crxIdBytes);

    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: new FakeSessionExtensions() },
    });
    await manager.initialize();

    await manager.installFromCrxBuffer(syntheticCrx3, { expectedId });
    assert.equal(manager.getWebStoreStatus(expectedId), 'enabled');
    assert.ok(manager.getExtensionById(expectedId));

    await manager.toggleEnabled(expectedId, false);
    assert.equal(manager.getWebStoreStatus(expectedId), 'disabled');

    assert.equal(manager.removeExtension(expectedId), true);
    assert.equal(manager.getWebStoreStatus(expectedId), 'installable');

    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Origin verification & Web Store IPC rejection tests
// ---------------------------------------------------------------------------

test('isChromeWebStoreOrigin and verifyChromeWebStoreIpcEvent strictly enforce top-level HTTPS origin', () => {
  assert.equal(CHROME_WEBSTORE_ORIGIN, 'https://chromewebstore.google.com');

  // Valid top-level URLs
  assert.equal(isChromeWebStoreOrigin('https://chromewebstore.google.com'), true);
  assert.equal(isChromeWebStoreOrigin('https://chromewebstore.google.com/'), true);
  assert.equal(
    isChromeWebStoreOrigin('https://chromewebstore.google.com/detail/ublock-origin/cjpalhdlnbpafiamejdnhcphjbkeiagm'),
    true,
  );
  assert.equal(isChromeWebStoreOrigin('https://chromewebstore.google.com:443/detail/foo'), true);

  // Disallowed URLs
  for (const bad of [
    '',
    '   ',
    'http://chromewebstore.google.com/detail/foo',
    'https://chromewebstore.google.com:8443/detail/foo',
    'https://evil.chromewebstore.google.com/',
    'https://chromewebstore.google.com.evil.com/',
    'https://chrome.google.com/webstore',
    'https://example.com',
    'file:///Users/test/index.html',
    'about:blank',
    'chrome-extension://cjpalhdlnbpafiamejdnhcphjbkeiagm/popup.html',
    'not-a-url',
  ]) {
    assert.equal(isChromeWebStoreOrigin(bad), false, `expected "${bad}" to be rejected`);
  }

  // Valid main-frame event
  const mainFrame = { url: 'https://chromewebstore.google.com/detail/demo/abcdefghijklmnopabcdefghijklmnop' };
  const validEvent = {
    senderFrame: mainFrame,
    sender: {
      mainFrame,
      getURL: () => mainFrame.url,
    },
  };
  assert.deepEqual(verifyChromeWebStoreIpcEvent(validEvent), {
    ok: true,
    origin: CHROME_WEBSTORE_ORIGIN,
  });
  assert.doesNotThrow(() => assertChromeWebStoreIpcEvent(validEvent));

  // Missing sender / senderFrame
  assert.equal(verifyChromeWebStoreIpcEvent(null).reason, 'missing-sender');
  assert.equal(verifyChromeWebStoreIpcEvent({ sender: null, senderFrame: mainFrame }).reason, 'missing-sender');
  assert.equal(verifyChromeWebStoreIpcEvent({ sender: { mainFrame }, senderFrame: null }).reason, 'missing-sender');

  // Subframe spoofing (even if subframe URL claims to be chromewebstore.google.com)
  const subframe = { url: 'https://chromewebstore.google.com/detail/sub' };
  const subframeRes = verifyChromeWebStoreIpcEvent({
    senderFrame: subframe,
    sender: {
      mainFrame: { url: 'https://chromewebstore.google.com/' },
      getURL: () => 'https://chromewebstore.google.com/',
    },
  });
  assert.equal(subframeRes.ok, false);
  assert.equal(subframeRes.reason, 'subframe');
  assert.throws(() =>
    assertChromeWebStoreIpcEvent({
      senderFrame: subframe,
      sender: { mainFrame: { url: 'https://example.com/' } },
    }),
    /subframe/,
  );

  // Non-CWS main frame origin
  const evilFrame = { url: 'https://evil.example.com/' };
  const evilRes = verifyChromeWebStoreIpcEvent({
    senderFrame: evilFrame,
    sender: { mainFrame: evilFrame, getURL: () => evilFrame.url },
  });
  assert.equal(evilRes.ok, false);
  assert.equal(evilRes.reason, 'disallowed-origin');
  assert.throws(() => assertChromeWebStoreIpcEvent({ senderFrame: evilFrame, sender: { mainFrame: evilFrame } }), /disallowed-origin/);

  // Sender URL mismatch (TOCTOU navigation guard)
  const mismatchRes = verifyChromeWebStoreIpcEvent({
    senderFrame: mainFrame,
    sender: { mainFrame, getURL: () => 'https://attacker.example.com/' },
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.reason, 'disallowed-origin');
});

// ---------------------------------------------------------------------------
// WebStoreInstallCoordinator lifecycle & temp-staging cleanup tests
// ---------------------------------------------------------------------------

function buildSignedTestCrx(name: string, permissions: string[] = ['storage', 'tabs']) {
  const key = generateTestDerPublicKey();
  const manifest = {
    manifest_version: 3,
    name,
    version: '1.2.3',
    description: `${name} test description`,
    permissions,
    host_permissions: ['https://example.com/*'],
    icons: { '48': 'icon48.png' },
  };
  const zip = buildZipBuffer([
    { name: 'manifest.json', content: JSON.stringify(manifest) },
    { name: 'icon48.png', content: TINY_PNG },
  ]);
  const crxBuffer = buildCrx2(zip, key.publicKeyDer);
  return { key, manifest, crxBuffer };
}

test('WebStoreInstallCoordinator shell trigger: fetching -> confirm -> installing -> clear + cleanup', async () => {
  const tempRoot = makeTempDir('tilde-ws-coord-');
  const dataDir = path.join(tempRoot, 'data');
  const stagingRoot = path.join(tempRoot, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });

  try {
    const { key, crxBuffer } = buildSignedTestCrx('Shell Flow Ext');
    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: new FakeSessionExtensions() },
    });
    await manager.initialize();

    const prompts: Array<import('../src/shared/contract').WebStoreInstallPromptSnapshot | null> = [];
    const toasts: Array<{ message: string; tone: string }> = [];

    const coordinator = new WebStoreInstallCoordinator({
      extensionManager: manager,
      getProfileName: () => 'Work',
      stagingParentDir: stagingRoot,
      onPromptChange: (prompt) => {
        prompts.push(prompt);
      },
      onToast: (message, tone) => {
        toasts.push({ message, tone });
      },
      downloadOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': String(crxBuffer.byteLength) }),
          async arrayBuffer() {
            return crxBuffer.buffer.slice(crxBuffer.byteOffset, crxBuffer.byteOffset + crxBuffer.byteLength);
          },
        }),
      },
    });

    // Reject invalid target without opening prompt
    const invalidRes = await coordinator.startShellInstall('not-a-valid-target');
    assert.equal(invalidRes.ok, false);
    assert.equal(prompts.length, 0);

    // Start valid shell install
    const installPromise = coordinator.startShellInstall(
      `https://chromewebstore.google.com/detail/shell-flow-ext/${key.extensionId}`,
      { source: 'pane-header', paneId: 'pane-1' },
    );

    // Wait until coordinator reaches confirm stage
    for (let i = 0; i < 50 && coordinator.getPrompt()?.stage !== 'confirm'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const confirmPrompt = coordinator.getPrompt();
    assert.ok(confirmPrompt, 'expected confirm prompt');
    assert.equal(confirmPrompt.stage, 'confirm');
    assert.equal(confirmPrompt.name, 'Shell Flow Ext');
    assert.equal(confirmPrompt.version, '1.2.3');
    assert.equal(confirmPrompt.profileName, 'Work');
    assert.equal(confirmPrompt.source, 'pane-header');
    assert.equal(confirmPrompt.paneId, 'pane-1');
    assert.ok(confirmPrompt.iconDataUrl?.startsWith('data:image/png;base64,'));
    assert.ok(confirmPrompt.permissions.length > 0);
    assert.deepEqual(confirmPrompt.hostPermissions, ['https://example.com/*']);
    // Staged directory exists during confirm
    assert.equal(fs.readdirSync(stagingRoot).length, 1);

    // Confirm install
    const confirmRes = await coordinator.confirmInstall(confirmPrompt.requestId);
    const shellRes = await installPromise;
    assert.equal(confirmRes.ok, true);
    assert.equal(shellRes.ok, true);
    assert.equal(shellRes.extension?.id, key.extensionId);
    assert.equal(coordinator.getPrompt(), null);
    assert.equal(fs.readdirSync(stagingRoot).length, 0, 'staged temp dir must be cleaned up after commit');
    assert.ok(toasts.some((t) => t.tone === 'success' && t.message.includes('Shell Flow Ext')));

    // Stages observed include fetching -> confirm -> installing -> null
    const stages = prompts.map((p) => (p ? p.stage : null));
    assert.ok(stages.includes('fetching'));
    assert.ok(stages.includes('confirm'));
    assert.ok(stages.includes('installing'));
    assert.equal(stages[stages.length - 1], null);

    // Reject already-installed cleanly without opening sheet
    const countBefore = prompts.length;
    const dupRes = await coordinator.startShellInstall(key.extensionId);
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.error ?? '', /already installed/i);
    assert.equal(prompts.length, countBefore);

    coordinator.dispose();
    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebStoreInstallCoordinator cleans up staged dir & aborts fetch on cancel and window dispose', async () => {
  const tempRoot = makeTempDir('tilde-ws-cleanup-');
  const dataDir = path.join(tempRoot, 'data');
  const stagingRoot = path.join(tempRoot, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });

  try {
    const { key, crxBuffer } = buildSignedTestCrx('Cancel Cleanup Ext');
    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: new FakeSessionExtensions() },
    });
    await manager.initialize();

    // 1. Cancel during fetching aborts signal
    let capturedSignal: AbortSignal | undefined;
    const coordFetchCancel = new WebStoreInstallCoordinator({
      extensionManager: manager,
      stagingParentDir: stagingRoot,
      onPromptChange: () => undefined,
      downloadOptions: {
        fetchImpl: async (_url, init) => {
          capturedSignal = init?.signal;
          return await new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      },
    });

    const fetchPromise = coordFetchCancel.startShellInstall(key.extensionId);
    const fetchPrompt = coordFetchCancel.getPrompt();
    assert.equal(fetchPrompt?.stage, 'fetching');
    assert.equal(coordFetchCancel.cancelInstall(fetchPrompt!.requestId), true);
    const fetchRes = await fetchPromise;
    assert.equal(fetchRes.ok, false);
    assert.equal(fetchRes.cancelled, true);
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(coordFetchCancel.getPrompt(), null);
    coordFetchCancel.dispose();

    // 2. Cancel during confirm cleans up staged temp dir
    const coordConfirmCancel = new WebStoreInstallCoordinator({
      extensionManager: manager,
      stagingParentDir: stagingRoot,
      onPromptChange: () => undefined,
      downloadOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': String(crxBuffer.byteLength) }),
          async arrayBuffer() {
            return crxBuffer.buffer.slice(crxBuffer.byteOffset, crxBuffer.byteOffset + crxBuffer.byteLength);
          },
        }),
      },
    });

    const cancelPromise = coordConfirmCancel.startShellInstall(key.extensionId);
    for (let i = 0; i < 50 && coordConfirmCancel.getPrompt()?.stage !== 'confirm'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.readdirSync(stagingRoot).length, 1);
    assert.equal(coordConfirmCancel.cancelInstall(coordConfirmCancel.getPrompt()!.requestId), true);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.cancelled, true);
    assert.equal(fs.readdirSync(stagingRoot).length, 0, 'staged dir must be deleted on cancel');
    coordConfirmCancel.dispose();

    // 3. Window dispose during confirm cleans up staged temp dir
    const coordDispose = new WebStoreInstallCoordinator({
      extensionManager: manager,
      stagingParentDir: stagingRoot,
      onPromptChange: () => undefined,
      downloadOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': String(crxBuffer.byteLength) }),
          async arrayBuffer() {
            return crxBuffer.buffer.slice(crxBuffer.byteOffset, crxBuffer.byteOffset + crxBuffer.byteLength);
          },
        }),
      },
    });

    const disposePromise = coordDispose.startShellInstall(key.extensionId);
    for (let i = 0; i < 50 && coordDispose.getPrompt()?.stage !== 'confirm'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.readdirSync(stagingRoot).length, 1);
    coordDispose.dispose();
    const disposeRes = await disposePromise;
    assert.equal(disposeRes.cancelled, true);
    assert.equal(fs.readdirSync(stagingRoot).length, 0, 'staged dir must be deleted on window dispose');

    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebStoreInstallCoordinator Web Store shim flow (beginInstallWithManifest3 + completeInstall)', async () => {
  const tempRoot = makeTempDir('tilde-ws-api-');
  const dataDir = path.join(tempRoot, 'data');
  const stagingRoot = path.join(tempRoot, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });

  try {
    const { key, manifest, crxBuffer } = buildSignedTestCrx('CWS API Ext');
    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: new FakeSessionExtensions() },
    });
    await manager.initialize();

    const coordinator = new WebStoreInstallCoordinator({
      extensionManager: manager,
      getProfileName: () => 'Personal',
      stagingParentDir: stagingRoot,
      onPromptChange: () => undefined,
      downloadOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': String(crxBuffer.byteLength) }),
          async arrayBuffer() {
            return crxBuffer.buffer.slice(crxBuffer.byteOffset, crxBuffer.byteOffset + crxBuffer.byteLength);
          },
        }),
      },
    });

    // Unapproved completeInstall must be rejected
    const unapproved = await coordinator.completeWebStoreApiInstall(key.extensionId);
    assert.equal(unapproved.ok, false);
    assert.match(unapproved.error ?? '', /not confirmed/i);

    // Cancel flow resolves beginInstallWithManifest3 with 'user_cancelled'
    const cancelBeginPromise = coordinator.beginWebStoreApiInstall({
      id: key.extensionId,
      manifest: JSON.stringify(manifest),
      localizedName: 'CWS API Ext',
      iconUrl: 'https://lh3.googleusercontent.com/test-icon.png',
      paneId: 'pane-cws',
    });
    const cancelPrompt = coordinator.getPrompt();
    assert.equal(cancelPrompt?.stage, 'confirm');
    assert.equal(cancelPrompt?.source, 'webstore-api');
    assert.equal(coordinator.cancelInstall(cancelPrompt!.requestId), true);
    assert.equal(await cancelBeginPromise, 'user_cancelled');
    assert.equal(coordinator.getPrompt(), null);

    // Unapproved completeInstall after cancel is still rejected
    const afterCancel = await coordinator.completeWebStoreApiInstall(key.extensionId);
    assert.equal(afterCancel.ok, false);

    // Confirm flow resolves beginInstallWithManifest3 with '' and lets completeInstall commit
    const confirmBeginPromise = coordinator.beginWebStoreApiInstall({
      id: key.extensionId,
      manifest: JSON.stringify(manifest),
      localizedName: 'CWS API Ext',
      iconUrl: 'https://lh3.googleusercontent.com/test-icon.png',
      paneId: 'pane-cws',
    });
    const confirmPrompt = coordinator.getPrompt();
    assert.equal(confirmPrompt?.stage, 'confirm');
    const confirmAck = await coordinator.confirmInstall(confirmPrompt!.requestId);
    assert.equal(confirmAck.ok, true);
    assert.equal(await confirmBeginPromise, '');
    assert.equal(coordinator.getPrompt()?.stage, 'installing');

    const completeRes = await coordinator.completeWebStoreApiInstall(key.extensionId);
    assert.equal(completeRes.ok, true);
    assert.equal(completeRes.extension?.id, key.extensionId);
    assert.equal(manager.getWebStoreStatus(key.extensionId), 'enabled');
    assert.equal(coordinator.getPrompt(), null);
    assert.equal(fs.readdirSync(stagingRoot).length, 0, 'staged temp dir must be cleaned up after completeInstall');

    coordinator.dispose();
    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('WebStoreInstallCoordinator rejects mismatched CRX signature and cleans up staging dir', async () => {
  const tempRoot = makeTempDir('tilde-ws-mismatch-');
  const dataDir = path.join(tempRoot, 'data');
  const stagingRoot = path.join(tempRoot, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true });

  try {
    const expectedKey = generateTestDerPublicKey();
    const attacker = buildSignedTestCrx('Attacker Ext');
    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: new FakeSessionExtensions() },
    });
    await manager.initialize();

    const coordinator = new WebStoreInstallCoordinator({
      extensionManager: manager,
      stagingParentDir: stagingRoot,
      onPromptChange: () => undefined,
      downloadOptions: {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: makeHeaders({ 'content-length': String(attacker.crxBuffer.byteLength) }),
          async arrayBuffer() {
            return attacker.crxBuffer.buffer.slice(
              attacker.crxBuffer.byteOffset,
              attacker.crxBuffer.byteOffset + attacker.crxBuffer.byteLength,
            );
          },
        }),
      },
    });

    const res = await coordinator.startShellInstall(expectedKey.extensionId);
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /mismatch/i);
    assert.equal(coordinator.getPrompt()?.stage, 'error');
    assert.equal(fs.readdirSync(stagingRoot).length, 0);

    // Dismissing error clears prompt cleanly
    assert.equal(coordinator.cancelInstall(coordinator.getPrompt()!.requestId), true);
    assert.equal(coordinator.getPrompt(), null);

    coordinator.dispose();
    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
