import test from 'node:test';
import assert from 'node:assert/strict';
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
  SHELL_SESSION_PARTITION,
  EXTENSIONS_REGISTRY_FILENAME,
  parseExtensionManifest,
  extractCrxFile,
  parseCrxBuffer,
  deriveExtensionIdFromBytes,
  encodeChromiumExtensionId,
} = extensionsMod;

// Valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeTempDir(prefix = 'tilde-ext-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExtensionDir(
  rootDir: string,
  manifest: Record<string, unknown>,
  extraFiles: Record<string, Buffer | string> = {},
): string {
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const full = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return rootDir;
}

// IEEE 802.3 CRC-32 helper for constructing valid ZIP / CRX test fixtures.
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

function buildCrx2(zipBuf: Buffer, pubKey: Buffer): Buffer {
  const sig = Buffer.from('test-signature');
  const header = Buffer.alloc(16);
  header.write('Cr24', 0, 'ascii');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(pubKey.length, 8);
  header.writeUInt32LE(sig.length, 12);
  return Buffer.concat([header, pubKey, sig, zipBuf]);
}

function buildCrx3(zipBuf: Buffer, crxId16: Buffer): Buffer {
  // SignedData { field 1 (bytes): crx_id }
  const signedData = Buffer.concat([
    encodeVarint((1 << 3) | 2),
    encodeVarint(crxId16.length),
    crxId16,
  ]);
  // CrxFileHeader { field 10000 (bytes): signed_header_data }
  const crxHeader = Buffer.concat([
    encodeVarint((10_000 << 3) | 2),
    encodeVarint(signedData.length),
    signedData,
  ]);
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'ascii');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(crxHeader.length, 8);
  return Buffer.concat([prefix, crxHeader, zipBuf]);
}

class FakeSessionExtensions extends EventEmitter {
  readonly loaded = new Map<string, ExtensionsModule.ElectronExtensionLike>();
  readonly loadCalls: Array<{ dirPath: string; options?: { allowFileAccess: boolean } }> = [];
  readonly removeCalls: string[] = [];
  failForPath: string | null = null;

  async loadExtension(
    dirPath: string,
    options?: { allowFileAccess: boolean },
  ): Promise<ExtensionsModule.ElectronExtensionLike> {
    this.loadCalls.push({ dirPath, options });
    if (this.failForPath && path.resolve(dirPath) === path.resolve(this.failForPath)) {
      throw new Error('Simulated Chromium extension load failure');
    }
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

test('parseExtensionManifest supports MV3 action, MV2 browser_action, _locales, icon data URLs, and rejects path traversal', () => {
  const tempRoot = makeTempDir();
  try {
    // 1. MV3 extension with _locales and icons
    const mv3Dir = writeExtensionDir(
      path.join(tempRoot, 'mv3-ext'),
      {
        manifest_version: 3,
        default_locale: 'en',
        name: '__MSG_extName__',
        version: '2.4.1',
        description: '__MSG_extDesc__',
        icons: {
          '16': 'icons/icon16.png',
          '48': 'icons/icon48.png',
        },
        action: {
          default_popup: '/ui/popup.html',
          default_title: '__MSG_actionTitle__',
        },
        options_ui: {
          page: 'ui/options.html',
          open_in_tab: true,
        },
      },
      {
        '_locales/en/messages.json': JSON.stringify({
          extName: { message: 'Tilde MV3 Helper' },
          extDesc: { message: 'Localized MV3 description' },
          actionTitle: { message: 'Open Helper' },
        }),
        'icons/icon16.png': TINY_PNG,
        'icons/icon48.png': TINY_PNG,
        'ui/popup.html': '<!doctype html><h1>Popup</h1>',
        'ui/options.html': '<!doctype html><h1>Options</h1>',
      },
    );

    const mv3 = parseExtensionManifest(mv3Dir);
    assert.equal(mv3.manifestVersion, 3);
    assert.equal(mv3.name, 'Tilde MV3 Helper');
    assert.equal(mv3.version, '2.4.1');
    assert.equal(mv3.description, 'Localized MV3 description');
    assert.equal(mv3.defaultPopup, 'ui/popup.html');
    assert.equal(mv3.actionTitle, 'Open Helper');
    assert.equal(mv3.optionsPage, 'ui/options.html');
    assert.ok(mv3.iconDataUrl?.startsWith('data:image/png;base64,'));
    assert.match(mv3.derivedId, /^[a-p]{32}$/);

    // 2. MV2 extension with browser_action and SVG action icon fallback + options_page
    const mv2Dir = writeExtensionDir(
      path.join(tempRoot, 'mv2-ext'),
      {
        manifest_version: 2,
        name: 'Legacy MV2 Tool',
        version: '1.0.3',
        description: 'MV2 browser_action extension',
        browser_action: {
          default_icon: 'icon.svg',
          default_popup: 'popup.html',
          default_title: 'Legacy Popup',
        },
        options_page: 'settings.html',
      },
      {
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"></svg>',
        'popup.html': '<!doctype html><p>MV2</p>',
        'settings.html': '<!doctype html><p>Settings</p>',
      },
    );

    const mv2 = parseExtensionManifest(mv2Dir);
    assert.equal(mv2.manifestVersion, 2);
    assert.equal(mv2.name, 'Legacy MV2 Tool');
    assert.equal(mv2.defaultPopup, 'popup.html');
    assert.equal(mv2.actionTitle, 'Legacy Popup');
    assert.equal(mv2.optionsPage, 'settings.html');
    assert.ok(mv2.iconDataUrl?.startsWith('data:image/svg+xml;base64,'));

    // 3. Path traversal in icon/popup/options is safely ignored
    fs.writeFileSync(path.join(tempRoot, 'secret.png'), TINY_PNG);
    const traversalDir = writeExtensionDir(path.join(tempRoot, 'traversal-ext'), {
      manifest_version: 3,
      name: 'Traversal Test',
      version: '1.0.0',
      icons: { '48': '../secret.png' },
      action: { default_popup: '../../etc/passwd' },
      options_page: '../outside.html',
    });
    const traversal = parseExtensionManifest(traversalDir);
    assert.equal(traversal.iconDataUrl, undefined);
    assert.equal(traversal.defaultPopup, undefined);
    assert.equal(traversal.optionsPage, undefined);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CRX2 and CRX3 archives extract safely (Store + Deflate) and reject zip-slip traversal', () => {
  const tempRoot = makeTempDir();
  try {
    const manifestJson = JSON.stringify({
      manifest_version: 3,
      name: 'Packed CRX Extension',
      version: '3.1.0',
      description: 'Extracted from CRX',
      icons: { '48': 'icon.png' },
      action: { default_popup: 'popup.html' },
    });

    const zipPayload = buildZipBuffer([
      { name: 'manifest.json', content: manifestJson, deflate: true },
      { name: 'popup.html', content: '<!doctype html><p>CRX Popup</p>', deflate: true },
      { name: 'icon.png', content: TINY_PNG, deflate: false },
    ]);

    // CRX3 with explicit 16-byte crx_id
    const crxIdBytes = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const expectedCrx3Id = encodeChromiumExtensionId(crxIdBytes);
    const crx3Buf = buildCrx3(zipPayload, crxIdBytes);
    const crx3Path = path.join(tempRoot, 'sample.crx');
    fs.writeFileSync(crx3Path, crx3Buf);

    const parsed3 = parseCrxBuffer(crx3Buf);
    assert.equal(parsed3.formatVersion, 3);
    assert.equal(parsed3.extensionId, expectedCrx3Id);

    const extracted3 = extractCrxFile(crx3Path, path.join(tempRoot, 'extracted'));
    assert.equal(extracted3.extensionId, expectedCrx3Id);
    assert.equal(extracted3.fileCount, 3);
    assert.equal(parseExtensionManifest(extracted3.extractedDir).name, 'Packed CRX Extension');

    // CRX2 with public key
    const pubKey = Buffer.from('mock-rsa-der-public-key-bytes');
    const expectedCrx2Id = deriveExtensionIdFromBytes(pubKey);
    const crx2Path = path.join(tempRoot, 'legacy.crx');
    fs.writeFileSync(crx2Path, buildCrx2(zipPayload, pubKey));

    const extracted2 = extractCrxFile(crx2Path, path.join(tempRoot, 'extracted'));
    assert.equal(extracted2.formatVersion, 2);
    assert.equal(extracted2.extensionId, expectedCrx2Id);
    assert.equal(parseExtensionManifest(extracted2.extractedDir).version, '3.1.0');

    // Zip-slip traversal must be rejected without writing outside target
    const evilZip = buildZipBuffer([
      { name: 'manifest.json', content: manifestJson },
      { name: '../escaped.txt', content: 'pwned' },
    ]);
    const evilCrxPath = path.join(tempRoot, 'evil.crx');
    fs.writeFileSync(evilCrxPath, buildCrx3(evilZip, crxIdBytes));
    assert.throws(
      () => extractCrxFile(evilCrxPath, path.join(tempRoot, 'evil-out')),
      /traversal|escapes/i,
    );
    assert.equal(fs.existsSync(path.join(tempRoot, 'escaped.txt')), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ExtensionManager loads unpacked & CRX extensions, persists to TILDE_DATA_DIR/extensions.json, auto-loads on restart, and handles toggle/pin/reload/remove', async () => {
  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, 'tilde-data');
  try {
    const extDir = writeExtensionDir(
      path.join(tempRoot, 'my-unpacked-ext'),
      {
        manifest_version: 3,
        name: 'Unpacked Ext',
        version: '1.0.0',
        description: 'Initial version',
        icons: { '32': 'icon.png' },
        action: { default_popup: 'popup.html', default_title: 'Run Ext' },
        options_ui: { page: 'options.html' },
      },
      {
        'icon.png': TINY_PNG,
        'popup.html': '<!doctype html>Popup',
        'options.html': '<!doctype html>Options',
      },
    );

    const crxZip = buildZipBuffer([
      {
        name: 'manifest.json',
        content: JSON.stringify({
          manifest_version: 2,
          name: 'CRX Ext',
          version: '0.9.0',
          description: 'Packed MV2 extension',
          browser_action: { default_popup: 'mv2.html' },
        }),
        deflate: true,
      },
      { name: 'mv2.html', content: '<!doctype html>MV2', deflate: true },
    ]);
    const crxPath = path.join(tempRoot, 'packed.crx');
    fs.writeFileSync(crxPath, buildCrx3(crxZip, Buffer.alloc(16, 0xab)));

    const fakeExtApi = new FakeSessionExtensions();
    const emitted: ExtensionsModule.ExtensionManager[] = [];
    let changeEvents = 0;

    let dialogResponse: { canceled: boolean; filePaths: string[] } = {
      canceled: false,
      filePaths: [extDir],
    };
    const fakeDialog: ExtensionsModule.ExtensionDialogLike = {
      showOpenDialog: async () => dialogResponse,
    };

    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: fakeExtApi },
      dialog: fakeDialog,
      onChange: () => {
        changeEvents += 1;
      },
    });
    assert.equal(manager.getRegistryPath(), path.join(dataDir, EXTENSIONS_REGISTRY_FILENAME));
    await manager.initialize();
    assert.deepEqual(manager.listExtensions(), []);

    // 1. Pick and load unpacked extension via native dialog
    const picked = await manager.pickAndLoadExtension();
    assert.equal(picked.canceled, false);
    assert.ok(picked.extension);
    assert.equal(picked.extension.name, 'Unpacked Ext');
    assert.equal(picked.extension.enabled, true);
    assert.equal(picked.extension.pinned, true);
    assert.equal(picked.extension.loaded, true);
    assert.equal(picked.extension.defaultPopup, 'popup.html');
    assert.equal(picked.extension.hasPopup, true);
    assert.equal(picked.extension.optionsPage, 'options.html');
    assert.equal(picked.extension.hasOptionsPage, true);
    assert.ok(picked.extension.iconDataUrl?.startsWith('data:image/png;base64,'));
    assert.equal(picked.extension.iconUrl, picked.extension.iconDataUrl);
    assert.deepEqual(fakeExtApi.loadCalls[0]?.options, { allowFileAccess: true });

    // Canceled dialog returns { canceled: true } without mutating registry
    dialogResponse = { canceled: true, filePaths: [] };
    const canceledPick = await manager.pickAndLoadExtension();
    assert.equal(canceledPick.canceled, true);
    assert.equal(manager.listExtensions().length, 1);

    // 2. Load packed .crx (extracts into <TILDE_DATA_DIR>/extensions/<id>)
    const crxSnap = await manager.loadExtension(crxPath);
    assert.equal(crxSnap.name, 'CRX Ext');
    assert.equal(crxSnap.source, 'crx');
    assert.ok(crxSnap.path.startsWith(path.join(fs.realpathSync(dataDir), 'extensions')));
    assert.equal(fs.existsSync(path.join(crxSnap.path, 'manifest.json')), true);

    // 3. Toggle pinned & enabled state
    const unpinned = manager.togglePinned(picked.extension.id, false);
    assert.equal(unpinned?.pinned, false);

    const disabled = await manager.toggleEnabled(crxSnap.id, false);
    assert.equal(disabled?.enabled, false);
    assert.equal(disabled?.loaded, false);
    assert.ok(fakeExtApi.removeCalls.includes(crxSnap.id));

    // 4. Reload unpacked extension picks up updated manifest version
    fs.writeFileSync(
      path.join(extDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Unpacked Ext v2',
        version: '2.0.0',
        description: 'Updated version',
        icons: { '32': 'icon.png' },
        action: { default_popup: 'popup.html' },
      }),
      'utf8',
    );
    const reloaded = await manager.reloadExtension(picked.extension.id);
    assert.equal(reloaded?.name, 'Unpacked Ext v2');
    assert.equal(reloaded?.version, '2.0.0');
    assert.equal(reloaded?.loaded, true);

    // Verify extensions.json persisted on disk
    assert.equal(fs.existsSync(path.join(dataDir, EXTENSIONS_REGISTRY_FILENAME)), true);
    assert.ok(changeEvents >= 5);
    manager.dispose();

    // 5. Cold restart into a fresh ExtensionManager: auto-loads enabled, skips disabled
    const freshExtApi = new FakeSessionExtensions();
    const restarted = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: freshExtApi },
    });
    const hydrated = await restarted.initialize();
    assert.equal(hydrated.length, 2);

    const hydratedUnpacked = hydrated.find((e) => e.id === picked.extension!.id);
    const hydratedCrx = hydrated.find((e) => e.id === crxSnap.id);
    assert.ok(hydratedUnpacked);
    assert.equal(hydratedUnpacked.enabled, true);
    assert.equal(hydratedUnpacked.loaded, true);
    assert.equal(hydratedUnpacked.pinned, false);
    assert.equal(hydratedUnpacked.name, 'Unpacked Ext v2');
    assert.equal(freshExtApi.loaded.has(hydratedUnpacked.id), true);

    assert.ok(hydratedCrx);
    assert.equal(hydratedCrx.enabled, false);
    assert.equal(hydratedCrx.loaded, false);
    assert.equal(freshExtApi.loaded.has(hydratedCrx.id), false);

    // 6. Remove CRX extension deletes extracted directory; removing unpacked keeps original source folder
    assert.equal(restarted.removeExtension(crxSnap.id), true);
    assert.equal(fs.existsSync(crxSnap.path), false);

    assert.equal(restarted.removeExtension(picked.extension.id), true);
    assert.equal(fs.existsSync(extDir), true);
    assert.deepEqual(restarted.listExtensions(), []);

    restarted.dispose();
    void emitted;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ExtensionManager recovers gracefully if a persisted extension fails to load on startup', async () => {
  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, 'data');
  try {
    const goodDir = writeExtensionDir(path.join(tempRoot, 'good-ext'), {
      manifest_version: 3,
      name: 'Good Extension',
      version: '1.0.0',
    });

    // Write a registry containing one missing path and one valid path.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, EXTENSIONS_REGISTRY_FILENAME),
      JSON.stringify({
        version: 1,
        extensions: [
          {
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            path: path.join(tempRoot, 'deleted-ext'),
            enabled: true,
            pinned: true,
            source: 'unpacked',
            addedAt: 1,
            name: 'Deleted Extension',
            version: '1.0.0',
          },
          {
            id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            path: goodDir,
            enabled: true,
            pinned: true,
            source: 'unpacked',
            addedAt: 2,
          },
        ],
      }),
      'utf8',
    );

    const fakeExtApi = new FakeSessionExtensions();
    const manager = new ExtensionManager({
      env: { [TILDE_DATA_DIR_ENV]: dataDir },
      session: { extensions: fakeExtApi },
      log: () => undefined,
    });

    const list = await manager.initialize();
    assert.equal(list.length, 2);

    const missing = list.find((e) => e.name === 'Deleted Extension');
    const good = list.find((e) => e.name === 'Good Extension');
    assert.ok(missing?.error);
    assert.equal(missing?.loaded, false);
    assert.ok(good);
    assert.equal(good.loaded, true);
    assert.equal(good.error, undefined);
    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('SHELL_SESSION_PARTITION isolates shell views from default browsing session', () => {
  assert.equal(SHELL_SESSION_PARTITION, 'tilde-shell');
  assert.equal(SHELL_SESSION_PARTITION.startsWith('persist:'), false);

  const shellViews = [
    'src/main/window-manager.ts',
    'src/main/command-bar-window.ts',
    'src/main/find-bar-window.ts',
    'src/main/floating-header.ts',
    'src/main/floating-pane-chrome.ts',
    'src/main/overlay-window.ts',
  ];
  for (const rel of shellViews) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert.ok(
      src.includes('partition: SHELL_SESSION_PARTITION'),
      `${rel} must isolate its WebContents onto SHELL_SESSION_PARTITION`,
    );
  }

  // Browsing panes must remain on the default persistent browsing session (Widevine + extensions).
  const paneSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/main/pane-view-manager.ts'),
    'utf8',
  );
  assert.equal(paneSrc.includes('SHELL_SESSION_PARTITION'), false);
});
