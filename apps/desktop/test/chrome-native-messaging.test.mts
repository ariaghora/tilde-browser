import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

import type * as NativeMessagingMod from '../src/main/extensions/chrome-native-messaging';
import type { NativeMessagingError } from '../src/main/extensions/chrome-native-messaging';

const require = createRequire(import.meta.url);
const nativeMessagingMod = require(
  '../dist/main/extensions/chrome-native-messaging.js',
) as typeof NativeMessagingMod;

const {
  ChromeNativeMessagingManager,
  NativeMessageFrameDecoder,
  NATIVE_MESSAGING_HOST_NAME_REGEX,
  NATIVE_MESSAGING_MAX_INCOMING_BYTES,
  NATIVE_MESSAGING_MAX_OUTGOING_BYTES,
  TILDE_NATIVE_MESSAGING_DIRS_ENV,
  encodeNativeMessage,
  getDefaultMacOsNativeMessagingDirs,
  isValidNativeHostName,
  resolveAndValidateNativeHostManifest,
  resolveNativeMessagingSearchDirs,
  validateNativeHostName,
} = nativeMessagingMod;

const EXT_ALLOWED = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_DENIED = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function createTempDir(prefix = 'tilde-nm-test-'): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Creates a real executable native messaging host binary backed by Node.js.
 * Uses a `/bin/sh` wrapper calling `exec "<process.execPath>" "<script>" "$@"`
 * so the executable works even if `node` is not in default PATH or path has spaces.
 */
function createNodeHostExecutable(dir: string, baseName: string, jsSource: string): string {
  const scriptPath = path.join(dir, `${baseName}.cjs`);
  const launcherPath = path.join(dir, `${baseName}.sh`);
  fs.writeFileSync(scriptPath, jsSource, { mode: 0o644 });

  const escapeSh = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  const wrapper = `#!/bin/sh\nexec ${escapeSh(process.execPath)} ${escapeSh(scriptPath)} "$@"\n`;
  fs.writeFileSync(launcherPath, wrapper, { mode: 0o755 });
  fs.chmodSync(launcherPath, 0o755);
  return launcherPath;
}

function writeHostManifest(
  manifestDir: string,
  hostName: string,
  manifest: Record<string, unknown>,
): string {
  fs.mkdirSync(manifestDir, { recursive: true });
  const manifestPath = path.join(manifestDir, `${hostName}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifestPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ESRCH';
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.ok(predicate(), `Condition did not become true within ${timeoutMs}ms`);
}

// ===========================================================================
// 1. Host name validation & macOS search directory precedence
// ===========================================================================

test('isValidNativeHostName & validateNativeHostName enforce Chrome spec strictly', () => {
  assert.equal(NATIVE_MESSAGING_HOST_NAME_REGEX.source, '^[a-z0-9_]+(\\.[a-z0-9_]+)*$');

  const valid = [
    'com.onepassword.browser_helper',
    'com.8bit.bitwarden',
    'org.keepassxc.keepassxc_browser',
    'a',
    'host_1.sub_2.leaf_3',
  ];
  for (const name of valid) {
    assert.equal(isValidNativeHostName(name), true, `expected valid: ${name}`);
    assert.equal(validateNativeHostName(name), name);
  }

  const invalid: unknown[] = [
    '',
    'Com.Example.Host',
    'com.example.Host',
    '../etc/passwd',
    'com..example',
    '.leading.dot',
    'trailing.dot.',
    'com/example',
    'com\\example',
    'com.example host',
    'com.example-dash',
    'com.example\x00host',
    'com.example\nhost',
    'com.example.*',
    null,
    undefined,
    123,
  ];
  for (const bad of invalid) {
    assert.equal(isValidNativeHostName(bad), false, `expected invalid: ${String(bad)}`);
    assert.throws(
      () => validateNativeHostName(bad),
      (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_HOST_NAME',
    );
  }
});

test('getDefaultMacOsNativeMessagingDirs & resolveNativeMessagingSearchDirs preserve exact precedence', () => {
  const defaults = getDefaultMacOsNativeMessagingDirs('/Users/alice');
  assert.deepEqual(defaults, [
    '/Users/alice/Library/Application Support/Tilde/NativeMessagingHosts',
    '/Users/alice/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    '/Users/alice/Library/Application Support/Chromium/NativeMessagingHosts',
    '/Library/Application Support/Tilde/NativeMessagingHosts',
    '/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    '/Library/Application Support/Chromium/NativeMessagingHosts',
  ]);

  const fromEnv = resolveNativeMessagingSearchDirs({
    homeDir: '/Users/alice',
    env: {
      [TILDE_NATIVE_MESSAGING_DIRS_ENV]: `/tmp/first${path.delimiter} /tmp/second ${path.delimiter}`,
    },
  });
  assert.deepEqual(fromEnv, ['/tmp/first', '/tmp/second']);

  const explicit = resolveNativeMessagingSearchDirs({
    searchDirs: ['/tmp/explicit-only'],
    env: {
      [TILDE_NATIVE_MESSAGING_DIRS_ENV]: '/tmp/ignored',
    },
  });
  assert.deepEqual(explicit, ['/tmp/explicit-only']);
});

// ===========================================================================
// 2. Manifest lookup, precedence, and security validation
// ===========================================================================

test('manifest discovery respects search directory precedence and shadows lower dirs', () => {
  const tmp = createTempDir();
  try {
    const dirHigh = path.join(tmp.dir, 'tilde-hosts');
    const dirLow = path.join(tmp.dir, 'chrome-hosts');
    const binHigh = createNodeHostExecutable(tmp.dir, 'high', 'process.exit(0);');
    const binLow = createNodeHostExecutable(tmp.dir, 'low', 'process.exit(0);');

    const hostName = 'com.tilde.test_precedence';
    writeHostManifest(dirHigh, hostName, {
      name: hostName,
      description: 'High precedence host',
      path: binHigh,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    writeHostManifest(dirLow, hostName, {
      name: hostName,
      description: 'Low precedence host',
      path: binLow,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`, `chrome-extension://${EXT_DENIED}/`],
    });

    const resolved = resolveAndValidateNativeHostManifest(hostName, EXT_ALLOWED, {
      searchDirs: [dirHigh, dirLow],
    });
    assert.equal(resolved.manifest.path, binHigh);
    assert.equal(resolved.manifestPath, path.join(dirHigh, `${hostName}.json`));

    // Higher-precedence manifest denying EXT_DENIED MUST NOT fall through to lower dir.
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest(hostName, EXT_DENIED, {
          searchDirs: [dirHigh, dirLow],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'ACCESS_FORBIDDEN',
    );

    // Host present only in lower-precedence dir resolves cleanly.
    const lowOnlyHost = 'com.tilde.chrome_only';
    writeHostManifest(dirLow, lowOnlyHost, {
      name: lowOnlyHost,
      description: 'Fallback Chrome dir host',
      path: binLow,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    const fallbackResolved = resolveAndValidateNativeHostManifest(lowOnlyHost, EXT_ALLOWED, {
      searchDirs: [dirHigh, dirLow],
    });
    assert.equal(fallbackResolved.manifest.path, binLow);
  } finally {
    tmp.cleanup();
  }
});

test('manifest validation rejects forbidden origins, wildcards, bad type/name, relative or non-executable paths', () => {
  const tmp = createTempDir();
  try {
    const hostsDir = path.join(tmp.dir, 'hosts');
    const execBin = createNodeHostExecutable(tmp.dir, 'ok', 'process.exit(0);');
    const nonExecBin = path.join(tmp.dir, 'non-exec.sh');
    fs.writeFileSync(nonExecBin, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    fs.chmodSync(nonExecBin, 0o644);

    // 1. Missing host
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.missing', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'HOST_NOT_FOUND',
    );

    // 2. Wildcard or missing trailing slash in allowed_origins is rejected
    writeHostManifest(hostsDir, 'com.tilde.bad_origin', {
      name: 'com.tilde.bad_origin',
      description: 'Bad origin',
      path: execBin,
      type: 'stdio',
      allowed_origins: ['chrome-extension://*/', `chrome-extension://${EXT_ALLOWED}`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.bad_origin', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'ACCESS_FORBIDDEN',
    );

    // 3. Mismatched manifest.name
    writeHostManifest(hostsDir, 'com.tilde.wrong_name', {
      name: 'com.tilde.other_name',
      description: 'Wrong name',
      path: execBin,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.wrong_name', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_MANIFEST',
    );

    // 4. Unsupported type
    writeHostManifest(hostsDir, 'com.tilde.bad_type', {
      name: 'com.tilde.bad_type',
      description: 'Bad type',
      path: execBin,
      type: 'socket',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.bad_type', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_MANIFEST',
    );

    // 5. Relative path
    writeHostManifest(hostsDir, 'com.tilde.rel_path', {
      name: 'com.tilde.rel_path',
      description: 'Relative path',
      path: './ok.sh',
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.rel_path', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_MANIFEST',
    );

    // 6. Non-executable binary
    writeHostManifest(hostsDir, 'com.tilde.non_exec', {
      name: 'com.tilde.non_exec',
      description: 'Non-exec',
      path: nonExecBin,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.non_exec', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'HOST_BINARY_INVALID',
    );

    // 7. Directory path instead of file
    writeHostManifest(hostsDir, 'com.tilde.dir_path', {
      name: 'com.tilde.dir_path',
      description: 'Directory path',
      path: tmp.dir,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
    });
    assert.throws(
      () =>
        resolveAndValidateNativeHostManifest('com.tilde.dir_path', EXT_ALLOWED, {
          searchDirs: [hostsDir],
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'HOST_BINARY_INVALID',
    );
  } finally {
    tmp.cleanup();
  }
});

// ===========================================================================
// 3. Stdio length-prefixed framing protocol unit tests
// ===========================================================================

test('encodeNativeMessage & NativeMessageFrameDecoder handle fragmented chunks, coalesced frames, Unicode, and endianness', () => {
  assert.equal(NATIVE_MESSAGING_MAX_INCOMING_BYTES, 1024 * 1024);
  assert.equal(NATIVE_MESSAGING_MAX_OUTGOING_BYTES, 64 * 1024 * 1024);

  const msg1 = { action: 'unlock', emoji: '🔑🛡️', cjk: 'パスワード管理' };
  const msg2 = [1, 2, 3, { ok: true, nested: 'hello' }];
  const msg3 = 'plain-string-payload';

  for (const endianness of ['LE', 'BE'] as const) {
    const f1 = encodeNativeMessage(msg1, { endianness });
    const f2 = encodeNativeMessage(msg2, { endianness });
    const f3 = encodeNativeMessage(msg3, { endianness });

    // Coalesced single chunk containing all 3 frames
    const coalescedDecoder = new NativeMessageFrameDecoder({ endianness });
    assert.deepEqual(coalescedDecoder.decodeAll(Buffer.concat([f1, f2, f3])), [msg1, msg2, msg3]);
    assert.equal(coalescedDecoder.hasPartialFrame(), false);

    // Extreme fragmentation: 1 byte at a time (splits headers AND multi-byte UTF-8 chars)
    const combined = Buffer.concat([f1, f2, f3]);
    const byteDecoder = new NativeMessageFrameDecoder({ endianness });
    const decoded: unknown[] = [];
    for (let i = 0; i < combined.byteLength; i += 1) {
      decoded.push(...byteDecoder.decodeAll(combined.subarray(i, i + 1)));
    }
    assert.deepEqual(decoded, [msg1, msg2, msg3]);
    assert.equal(byteDecoder.hasPartialFrame(), false);
  }
});

test('framing protocol enforces 1 MiB incoming limit, 64 MiB outgoing limit, and rejects malformed frames', () => {
  // Exact 1 MiB incoming payload is accepted
  const overhead = Buffer.byteLength('""', 'utf8');
  const exactMaxJson = `"${'a'.repeat(NATIVE_MESSAGING_MAX_INCOMING_BYTES - overhead)}"`;
  assert.equal(Buffer.byteLength(exactMaxJson, 'utf8'), NATIVE_MESSAGING_MAX_INCOMING_BYTES);
  const exactHeader = Buffer.alloc(4);
  if (os.endianness() === 'BE') {
    exactHeader.writeUInt32BE(NATIVE_MESSAGING_MAX_INCOMING_BYTES, 0);
  } else {
    exactHeader.writeUInt32LE(NATIVE_MESSAGING_MAX_INCOMING_BYTES, 0);
  }
  const exactDecoder = new NativeMessageFrameDecoder();
  const exactOut = exactDecoder.decodeAll(
    Buffer.concat([exactHeader, Buffer.from(exactMaxJson, 'utf8')]),
  );
  assert.equal(exactOut.length, 1);
  assert.equal((exactOut[0] as string).length, NATIVE_MESSAGING_MAX_INCOMING_BYTES - overhead);

  // 1 MiB + 1 byte is rejected IMMEDIATELY upon receiving only the 4-byte header
  const overHeader = Buffer.alloc(4);
  if (os.endianness() === 'BE') {
    overHeader.writeUInt32BE(NATIVE_MESSAGING_MAX_INCOMING_BYTES + 1, 0);
  } else {
    overHeader.writeUInt32LE(NATIVE_MESSAGING_MAX_INCOMING_BYTES + 1, 0);
  }
  const overDecoder = new NativeMessageFrameDecoder();
  assert.throws(
    () => overDecoder.decodeAll(overHeader),
    (err: unknown) => (err as NativeMessagingError)?.code === 'MESSAGE_TOO_LARGE',
  );

  // 0-byte frame rejected
  const zeroDecoder = new NativeMessageFrameDecoder();
  assert.throws(
    () => zeroDecoder.decodeAll(Buffer.alloc(4)),
    (err: unknown) => (err as NativeMessagingError)?.code === 'MALFORMED_MESSAGE',
  );

  // Malformed JSON rejected
  const badJsonBody = Buffer.from('{bad json', 'utf8');
  const badJsonHeader = Buffer.alloc(4);
  if (os.endianness() === 'BE') {
    badJsonHeader.writeUInt32BE(badJsonBody.byteLength, 0);
  } else {
    badJsonHeader.writeUInt32LE(badJsonBody.byteLength, 0);
  }
  const badJsonDecoder = new NativeMessageFrameDecoder();
  assert.throws(
    () => badJsonDecoder.decodeAll(Buffer.concat([badJsonHeader, badJsonBody])),
    (err: unknown) => (err as NativeMessagingError)?.code === 'MALFORMED_MESSAGE',
  );

  // Invalid UTF-8 rejected
  const badUtf8Body = Buffer.from([0x22, 0xff, 0xfe, 0x22]);
  const badUtf8Header = Buffer.alloc(4);
  if (os.endianness() === 'BE') {
    badUtf8Header.writeUInt32BE(badUtf8Body.byteLength, 0);
  } else {
    badUtf8Header.writeUInt32LE(badUtf8Body.byteLength, 0);
  }
  const badUtf8Decoder = new NativeMessageFrameDecoder();
  assert.throws(
    () => badUtf8Decoder.decodeAll(Buffer.concat([badUtf8Header, badUtf8Body])),
    (err: unknown) => (err as NativeMessagingError)?.code === 'MALFORMED_MESSAGE',
  );

  // Outgoing size limit & non-JSON-serializable payloads
  assert.throws(
    () => encodeNativeMessage({ payload: 'x'.repeat(200) }, { maxOutgoingBytes: 64 }),
    (err: unknown) => (err as NativeMessagingError)?.code === 'MESSAGE_TOO_LARGE',
  );
  assert.throws(
    () => encodeNativeMessage(undefined),
    (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_MESSAGE',
  );
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(
    () => encodeNativeMessage(circular),
    (err: unknown) => (err as NativeMessagingError)?.code === 'INVALID_MESSAGE',
  );
});

// ===========================================================================
// 4. Real child-process integration tests
// ===========================================================================

const ECHO_HOST_JS = `
'use strict';
const os = require('node:os');
const isBE = os.endianness() === 'BE';

function encode(msg) {
  const payload = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.alloc(4);
  if (isBE) header.writeUInt32BE(payload.byteLength, 0);
  else header.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.byteLength >= 4) {
    const len = isBE ? buf.readUInt32BE(0) : buf.readUInt32LE(0);
    if (buf.byteLength < 4 + len) break;
    const body = buf.subarray(4, 4 + len).toString('utf8');
    buf = buf.subarray(4 + len);
    const msg = JSON.parse(body);

    if (msg && msg.cmd === 'fragmented_multi') {
      const f1 = encode({ seq: 1, label: 'coalesced-a' });
      const f2 = encode({ seq: 2, label: 'coalesced-b' });
      process.stdout.write(Buffer.concat([f1, f2]));

      const f3 = encode({ seq: 3, label: 'split-utf8-🔐日本語' });
      let idx = 0;
      const sendSlice = () => {
        if (idx >= f3.byteLength) return;
        const step = idx < 4 ? 1 : 2;
        process.stdout.write(f3.subarray(idx, Math.min(f3.byteLength, idx + step)));
        idx += step;
        setTimeout(sendSlice, 2);
      };
      sendSlice();
      continue;
    }

    if (msg && msg.cmd === 'send_oversized') {
      const header = Buffer.alloc(4);
      const tooBig = 1024 * 1024 + 1;
      if (isBE) header.writeUInt32BE(tooBig, 0);
      else header.writeUInt32LE(tooBig, 0);
      process.stdout.write(header);
      continue;
    }

    if (msg && msg.cmd === 'send_malformed_json') {
      const bad = Buffer.from('{not-json', 'utf8');
      const header = Buffer.alloc(4);
      if (isBE) header.writeUInt32BE(bad.byteLength, 0);
      else header.writeUInt32LE(bad.byteLength, 0);
      process.stdout.write(Buffer.concat([header, bad]));
      continue;
    }

    if (msg && msg.cmd === 'exit_silent') {
      process.exit(0);
    }

    if (msg && msg.cmd === 'reply_and_exit') {
      process.stdout.write(encode({ fastReply: true, seq: msg.seq, pid: process.pid }));
      process.exit(0);
    }

    if (msg && msg.cmd === 'exit_nonzero') {
      process.exit(7);
    }

    if (msg && msg.cmd === 'hang_silent') {
      continue;
    }

    process.stdout.write(encode({
      echo: msg,
      argvOrigin: process.argv[2] || null,
      pid: process.pid,
    }));
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
`;

test('connectNative: real child-process bidirectional messaging, fragmented/coalesced replies, and clean disconnect', async () => {
  const tmp = createTempDir();
  const hostsDir = path.join(tmp.dir, 'hosts');
  const hostName = 'com.tilde.echo_host';
  const binPath = createNodeHostExecutable(tmp.dir, 'echo-host', ECHO_HOST_JS);
  writeHostManifest(hostsDir, hostName, {
    name: hostName,
    description: 'Echo test host',
    path: binPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
  });

  const manager = new ChromeNativeMessagingManager({
    env: { ...process.env, [TILDE_NATIVE_MESSAGING_DIRS_ENV]: hostsDir },
    gracefulShutdownMs: 100,
    forceKillMs: 200,
  });

  try {
    const received: unknown[] = [];
    const disconnects: Array<string | undefined> = [];

    const port = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      ownerKey: 42,
      onMessage: (msg) => received.push(msg),
      onDisconnect: (err) => disconnects.push(err),
    });

    assert.ok(typeof port.pid === 'number' && port.pid > 0);
    const childPid = port.pid!;
    assert.equal(manager.getActivePortCount(), 1);
    assert.deepEqual(manager.getActivePortsForOwner(42), [port.portId]);
    assert.deepEqual(manager.getActivePortsForExtension(EXT_ALLOWED), [port.portId]);

    // 1. Bidirectional echo & verify chrome-extension://<id>/ CLI argument
    port.postMessage({ hello: 'world', n: 1 });
    manager.postMessage(port.portId, { hello: 'via-manager', unicode: '🚀' });
    await waitUntil(() => received.length === 2);

    assert.deepEqual(received[0], {
      echo: { hello: 'world', n: 1 },
      argvOrigin: `chrome-extension://${EXT_ALLOWED}/`,
      pid: childPid,
    });
    assert.deepEqual(received[1], {
      echo: { hello: 'via-manager', unicode: '🚀' },
      argvOrigin: `chrome-extension://${EXT_ALLOWED}/`,
      pid: childPid,
    });

    // 2. Fragmented + coalesced multi-message reception over real OS pipe
    port.postMessage({ cmd: 'fragmented_multi' });
    await waitUntil(() => received.length === 5);
    assert.deepEqual(received.slice(2), [
      { seq: 1, label: 'coalesced-a' },
      { seq: 2, label: 'coalesced-b' },
      { seq: 3, label: 'split-utf8-🔐日本語' },
    ]);

    // 3. Disconnect & verify clean termination (zero lingering PIDs)
    port.disconnect();
    assert.equal(port.isDisconnected(), true);
    assert.equal(manager.getActivePortCount(), 0);
    assert.throws(
      () => port.postMessage({ after: 'disconnect' }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'PORT_DISCONNECTED',
    );

    await manager.waitForPendingExits();
    await waitUntil(() => !isPidAlive(childPid));
    assert.equal(isPidAlive(childPid), false);
    assert.equal(disconnects.length, 0);
  } finally {
    await manager.dispose();
    tmp.cleanup();
  }
});

test('connectNative: rejects 1 MiB overflow & malformed JSON over real pipe and kills child cleanly', async () => {
  const tmp = createTempDir();
  const hostsDir = path.join(tmp.dir, 'hosts');
  const hostName = 'com.tilde.overflow_host';
  const binPath = createNodeHostExecutable(tmp.dir, 'overflow-host', ECHO_HOST_JS);
  writeHostManifest(hostsDir, hostName, {
    name: hostName,
    description: 'Overflow test host',
    path: binPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
  });

  const manager = new ChromeNativeMessagingManager({
    searchDirs: [hostsDir],
    gracefulShutdownMs: 100,
    forceKillMs: 200,
  });

  try {
    // 1 MiB overflow over real pipe
    let overflowError: string | undefined;
    const port1 = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      onMessage: () => {
        assert.fail('should not deliver oversized message');
      },
      onDisconnect: (err) => {
        overflowError = err;
      },
    });
    const pid1 = port1.pid!;
    port1.postMessage({ cmd: 'send_oversized' });

    await waitUntil(() => overflowError !== undefined);
    assert.match(overflowError!, /exceeds maximum allowed size/);
    assert.equal(port1.isDisconnected(), true);
    assert.equal(manager.getActivePortCount(), 0);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(pid1), false);

    // Malformed JSON over real pipe
    let malformedError: string | undefined;
    const port2 = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      onMessage: () => {
        assert.fail('should not deliver malformed JSON');
      },
      onDisconnect: (err) => {
        malformedError = err;
      },
    });
    const pid2 = port2.pid!;
    port2.postMessage({ cmd: 'send_malformed_json' });

    await waitUntil(() => malformedError !== undefined);
    assert.match(malformedError!, /malformed JSON/);
    assert.equal(port2.isDisconnected(), true);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(pid2), false);
  } finally {
    await manager.dispose();
    tmp.cleanup();
  }
});

test('sendNativeMessage: one-shot request/reply, silent exit rejection, timeout rejection, and zero lingering PIDs', async () => {
  const tmp = createTempDir();
  const hostsDir = path.join(tmp.dir, 'hosts');
  const hostName = 'com.tilde.oneshot_host';
  const binPath = createNodeHostExecutable(tmp.dir, 'oneshot-host', ECHO_HOST_JS);
  writeHostManifest(hostsDir, hostName, {
    name: hostName,
    description: 'One-shot test host',
    path: binPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ALLOWED}/`],
  });

  const manager = new ChromeNativeMessagingManager({
    searchDirs: [hostsDir],
    gracefulShutdownMs: 80,
    forceKillMs: 150,
  });

  try {
    // 1. Successful one-shot exchange
    const reply = (await manager.sendNativeMessage({
      extensionId: EXT_ALLOWED,
      hostName,
      message: { request: 'get_credentials', domain: 'example.com' },
    })) as { echo: unknown; argvOrigin: string; pid: number };

    assert.deepEqual(reply.echo, { request: 'get_credentials', domain: 'example.com' });
    assert.equal(reply.argvOrigin, `chrome-extension://${EXT_ALLOWED}/`);
    assert.equal(manager.getActivePortCount(), 0);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(reply.pid), false);

    // 1b. Fast host that writes reply and immediately calls process.exit(0) never loses final frame
    for (let i = 0; i < 5; i += 1) {
      const fast = (await manager.sendNativeMessage({
        extensionId: EXT_ALLOWED,
        hostName,
        message: { cmd: 'reply_and_exit', seq: i },
      })) as { fastReply: boolean; seq: number; pid: number };
      assert.equal(fast.fastReply, true);
      assert.equal(fast.seq, i);
      await manager.waitForPendingExits();
      assert.equal(isPidAlive(fast.pid), false);
    }

    // 1c. connectNative receives onDisconnect with Chrome error when host exits on its own
    let cleanExitMsg: string | undefined;
    const cleanExitPort = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      onMessage: () => undefined,
      onDisconnect: (err) => {
        cleanExitMsg = err;
      },
    });
    const cleanPid = cleanExitPort.pid!;
    cleanExitPort.postMessage({ cmd: 'exit_silent' });
    await waitUntil(() => cleanExitMsg !== undefined);
    assert.equal(cleanExitMsg, 'Native host has exited.');
    assert.equal(cleanExitPort.isDisconnected(), true);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(cleanPid), false);

    let nonZeroExitMsg: string | undefined;
    const nonZeroPort = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      onMessage: () => undefined,
      onDisconnect: (err) => {
        nonZeroExitMsg = err;
      },
    });
    const nonZeroPid = nonZeroPort.pid!;
    nonZeroPort.postMessage({ cmd: 'exit_nonzero' });
    await waitUntil(() => nonZeroExitMsg !== undefined);
    assert.equal(nonZeroExitMsg, 'Native host has exited with status 7.');
    assert.equal(nonZeroPort.isDisconnected(), true);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(nonZeroPid), false);

    // 2. Host exits cleanly without sending a response
    await assert.rejects(
      () =>
        manager.sendNativeMessage({
          extensionId: EXT_ALLOWED,
          hostName,
          message: { cmd: 'exit_silent' },
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'HOST_EXITED',
    );
    await manager.waitForPendingExits();

    // 3. Timeout kills silent hanging host cleanly
    await assert.rejects(
      () =>
        manager.sendNativeMessage({
          extensionId: EXT_ALLOWED,
          hostName,
          message: { cmd: 'hang_silent' },
          timeoutMs: 120,
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'TIMEOUT',
    );
    assert.equal(manager.getActivePortCount(), 0);
    await manager.waitForPendingExits();
  } finally {
    await manager.dispose();
    tmp.cleanup();
  }
});

test('owner/extension bulk disconnect and SIGTERM -> SIGKILL escalation leave zero orphan processes', async () => {
  const tmp = createTempDir();
  const hostsDir = path.join(tmp.dir, 'hosts');

  // Stubborn host: ignores stdin EOF AND traps SIGTERM so only SIGKILL can stop it.
  const STUBBORN_HOST_JS = `
'use strict';
const os = require('node:os');
const isBE = os.endianness() === 'BE';
process.on('SIGTERM', () => { /* intentionally ignore SIGTERM to test SIGKILL escalation */ });
process.stdin.resume();
process.stdin.on('end', () => { /* intentionally stay alive on stdin EOF */ });
const payload = Buffer.from(JSON.stringify({ ready: true, pid: process.pid }), 'utf8');
const header = Buffer.alloc(4);
if (isBE) header.writeUInt32BE(payload.byteLength, 0);
else header.writeUInt32LE(payload.byteLength, 0);
process.stdout.write(Buffer.concat([header, payload]));
setInterval(() => {}, 10000);
`;

  const hostName = 'com.tilde.stubborn_host';
  const binPath = createNodeHostExecutable(tmp.dir, 'stubborn-host', STUBBORN_HOST_JS);
  writeHostManifest(hostsDir, hostName, {
    name: hostName,
    description: 'Stubborn SIGTERM-ignoring test host',
    path: binPath,
    type: 'stdio',
    allowed_origins: [
      `chrome-extension://${EXT_ALLOWED}/`,
      `chrome-extension://${EXT_DENIED}/`,
    ],
  });

  const manager = new ChromeNativeMessagingManager({
    searchDirs: [hostsDir],
    gracefulShutdownMs: 60,
    forceKillMs: 80,
  });

  try {
    const readyPids: number[] = [];
    const onReady = (msg: unknown): void => {
      const rec = msg as { pid?: number };
      if (typeof rec?.pid === 'number') readyPids.push(rec.pid);
    };

    const p1 = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      ownerKey: 101,
      onMessage: onReady,
    });
    const p2 = manager.connectNative({
      extensionId: EXT_ALLOWED,
      hostName,
      ownerKey: 102,
      onMessage: onReady,
    });
    const p3 = manager.connectNative({
      extensionId: EXT_DENIED,
      hostName,
      ownerKey: 102,
      onMessage: onReady,
    });

    await waitUntil(() => readyPids.length === 3);
    assert.equal(manager.getActivePortCount(), 3);

    const pid1 = p1.pid!;
    const pid2 = p2.pid!;
    const pid3 = p3.pid!;

    // disconnectForOwner(101) terminates only p1 (via SIGKILL escalation)
    assert.equal(manager.disconnectForOwner(101), 1);
    assert.equal(manager.getActivePortCount(), 2);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(pid1), false);
    assert.equal(isPidAlive(pid2), true);
    assert.equal(isPidAlive(pid3), true);

    // disconnectForExtension(EXT_DENIED) terminates only p3
    assert.equal(manager.disconnectForExtension(EXT_DENIED), 1);
    assert.equal(manager.getActivePortCount(), 1);
    await manager.waitForPendingExits();
    assert.equal(isPidAlive(pid3), false);
    assert.equal(isPidAlive(pid2), true);

    // dispose() terminates all remaining ports and resolves once pid2 is dead
    await manager.dispose();
    assert.equal(manager.getActivePortCount(), 0);
    assert.equal(isPidAlive(pid2), false);

    // Manager rejects new connections after dispose
    assert.throws(
      () =>
        manager.connectNative({
          extensionId: EXT_ALLOWED,
          hostName,
          onMessage: () => undefined,
        }),
      (err: unknown) => (err as NativeMessagingError)?.code === 'MANAGER_DISPOSED',
    );
  } finally {
    await manager.dispose();
    tmp.cleanup();
  }
});
