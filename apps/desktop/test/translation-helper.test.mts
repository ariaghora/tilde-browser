import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import type * as TranslationHelperModule from '../src/main/translation-helper';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(testDir, '..');
const srcPath = path.resolve(testDir, '../src/main/translation-helper.ts');
const distPath = path.resolve(testDir, '../dist/main/translation-helper.js');

const hasBuiltDist = fs.existsSync(distPath);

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

const helperMod = require(hasBuiltDist ? distPath : srcPath) as typeof TranslationHelperModule;

// ---------------------------------------------------------------------------
// Deterministic Fake Transport & Fake ChildProcess Helpers
// ---------------------------------------------------------------------------

interface RecordedCommand {
  readonly id: string;
  readonly cmd: string;
  readonly raw: Record<string, unknown>;
}

class FakeTranslationTransport implements TranslationHelperModule.TranslationHelperTransport {
  readonly sentLines: string[] = [];
  readonly sentCommands: RecordedCommand[] = [];
  closed = false;
  closedGracefully: boolean | null = null;

  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly stderrListeners = new Set<(chunk: string) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();

  onCommand?: (command: RecordedCommand, transport: FakeTranslationTransport) => void;

  writeLine(line: string): void {
    if (this.closed) {
      throw new Error('Transport already closed');
    }
    this.sentLines.push(line);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const recorded: RecordedCommand = {
      id: typeof parsed.id === 'string' ? parsed.id : '',
      cmd: typeof parsed.cmd === 'string' ? parsed.cmd : '',
      raw: parsed,
    };
    this.sentCommands.push(recorded);
    this.onCommand?.(recorded, this);
  }

  emitLine(line: string): void {
    for (const listener of [...this.lineListeners]) {
      listener(line);
    }
  }

  emitJson(payload: unknown): void {
    this.emitLine(JSON.stringify(payload));
  }

  emitReady(overrides: Partial<TranslationHelperModule.TranslationHelperCapabilities> = {}): void {
    this.emitJson({
      type: 'ready',
      protocolVersion: 1,
      capabilities: {
        naturalLanguage: true,
        translationFramework: true,
        headlessInstalled: true,
        macosVersion: '27.0.1',
        ...overrides,
      },
    });
  }

  emitStderr(chunk: string): void {
    for (const listener of [...this.stderrListeners]) {
      listener(chunk);
    }
  }

  emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) {
      listener(error);
    }
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    for (const listener of [...this.exitListeners]) {
      listener(code, signal);
    }
  }

  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener);
    return () => this.lineListeners.delete(listener);
  }

  onStderr(listener: (chunk: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => this.stderrListeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  onExit(
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  close(graceful = true): void {
    this.closed = true;
    this.closedGracefully = graceful;
  }
}

class FakeChildProcess
  extends EventEmitter
  implements TranslationHelperModule.TranslationHelperChildProcess
{
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly receivedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.receivedSignals.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      queueMicrotask(() => {
        this.emit('exit', null, this.signalCode);
      });
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// 1. Module Hygiene, Protocol Parsing & Binary Path Resolution
// ---------------------------------------------------------------------------

test('translation-helper.ts has zero top-level Electron imports', () => {
  const source = fs.readFileSync(srcPath, 'utf8');
  assert.equal(
    /from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/.test(source),
    false,
    'translation-helper.ts must not import electron',
  );
});

test('parseTranslationHelperLine parses ready, selfTest, success, error, and ignores garbage', () => {
  assert.equal(helperMod.parseTranslationHelperLine(''), null);
  assert.equal(helperMod.parseTranslationHelperLine('   '), null);
  assert.equal(helperMod.parseTranslationHelperLine('not-json'), null);
  assert.equal(helperMod.parseTranslationHelperLine('[1,2,3]'), null);

  const ready = helperMod.parseTranslationHelperLine(
    JSON.stringify({
      type: 'ready',
      selfTest: true,
      protocolVersion: 1,
      capabilities: {
        naturalLanguage: true,
        translationFramework: true,
        headlessInstalled: true,
        macosVersion: '27.0.1',
      },
      selfTestCheck: { detectedLanguage: 'en' },
    }),
  );
  assert.deepEqual(ready, {
    kind: 'ready',
    selfTest: true,
    protocolVersion: 1,
    capabilities: {
      naturalLanguage: true,
      translationFramework: true,
      headlessInstalled: true,
      macosVersion: '27.0.1',
    },
    detectedLanguage: 'en',
  });

  const okResp = helperMod.parseTranslationHelperLine(
    JSON.stringify({ id: 'req-1', ok: true, result: { language: 'ja', confidence: 0.99 } }),
  );
  assert.deepEqual(okResp, {
    kind: 'response',
    id: 'req-1',
    ok: true,
    result: { language: 'ja', confidence: 0.99 },
  });

  const errResp = helperMod.parseTranslationHelperLine(
    JSON.stringify({
      id: 'req-2',
      ok: false,
      error: { code: 'not_installed', message: 'Pack not installed' },
    }),
  );
  assert.deepEqual(errResp, {
    kind: 'response',
    id: 'req-2',
    ok: false,
    error: { code: 'not_installed', message: 'Pack not installed' },
  });
});

test('resolveTranslationHelperBinaryPath respects precedence and packaged paths', () => {
  const explicit = helperMod.resolveTranslationHelperBinaryPath({
    helperBinaryPath: '/custom/helper',
    env: { TILDE_TRANSLATE_HELPER_PATH: '/env/helper' },
    fileExists: (p) => p === '/custom/helper' || p === '/env/helper',
  });
  assert.equal(explicit, '/custom/helper');

  const fromEnv = helperMod.resolveTranslationHelperBinaryPath({
    env: { TILDE_TRANSLATE_HELPER_PATH: '/env/helper' },
    fileExists: (p) => p === '/env/helper',
  });
  assert.equal(fromEnv, '/env/helper');

  const fromResources = helperMod.resolveTranslationHelperBinaryPath({
    resourcesPath: '/Applications/Tilde.app/Contents/Resources',
    env: {},
    fileExists: (p) =>
      p === '/Applications/Tilde.app/Contents/Resources/app/dist/native/tilde-translate-helper',
  });
  assert.equal(
    fromResources,
    '/Applications/Tilde.app/Contents/Resources/app/dist/native/tilde-translate-helper',
  );

  const missing = helperMod.resolveTranslationHelperBinaryPath({
    env: {},
    fileExists: () => false,
  });
  assert.equal(missing, null);
});

// ---------------------------------------------------------------------------
// 2. Lazy Start, Request Multiplexing & Out-of-Order Responses
// ---------------------------------------------------------------------------

test('client lazy-starts once for concurrent requests and multiplexes out-of-order responses', async () => {
  const transports: FakeTranslationTransport[] = [];
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => {
      const t = new FakeTranslationTransport();
      transports.push(t);
      return t;
    },
  });

  // Lazy start: no transport created on construction
  assert.equal(transports.length, 0);
  assert.equal(client.isRunning, false);

  const p1 = client.translate({
    source: 'ja',
    target: 'en',
    items: [{ id: 'a', text: 'こんにちは' }],
  });
  const p2 = client.detect({ text: 'Bonjour tout le monde' });

  // Both coalesce onto a single spawned helper
  assert.equal(transports.length, 1);
  const t = transports[0]!;
  assert.equal(t.sentCommands.length, 0, 'commands must wait until ready banner');

  t.emitReady();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(t.sentCommands.length, 2);
  const translateCmd = t.sentCommands[0]!;
  const detectCmd = t.sentCommands[1]!;
  assert.equal(translateCmd.cmd, 'translate');
  assert.equal(detectCmd.cmd, 'detect');
  assert.notEqual(translateCmd.id, detectCmd.id);

  // Respond out-of-order: detect finishes before translate
  t.emitJson({
    id: detectCmd.id,
    ok: true,
    result: {
      language: 'fr',
      confidence: 0.98,
      hypotheses: [{ language: 'fr', confidence: 0.98 }],
    },
  });
  const detectRes = await p2;
  assert.equal(detectRes.language, 'fr');
  assert.equal(detectRes.confidence, 0.98);

  t.emitJson({
    id: translateCmd.id,
    ok: true,
    result: {
      source: 'ja',
      target: 'en',
      usedHeadless: true,
      translations: [{ id: 'a', text: 'Hello' }],
    },
  });
  const translateRes = await p1;
  assert.equal(translateRes.usedHeadless, true);
  assert.deepEqual(translateRes.translations, [{ id: 'a', text: 'Hello' }]);
  assert.equal(client.pendingCount, 0);
  assert.equal(client.capabilities?.headlessInstalled, true);

  client.dispose();
});

// ---------------------------------------------------------------------------
// 3. Idle Timeout & Transparent Respawn
// ---------------------------------------------------------------------------

test('idle timeout shuts down warm helper and next request lazily respawns', async () => {
  const transports: FakeTranslationTransport[] = [];
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 40,
    transportFactory: () => {
      const t = new FakeTranslationTransport();
      t.onCommand = (cmd) => {
        if (cmd.cmd === 'ping') {
          t.emitJson({
            id: cmd.id,
            ok: true,
            result: {
              pong: true,
              capabilities: {
                naturalLanguage: true,
                translationFramework: true,
                headlessInstalled: true,
                macosVersion: '27.0.1',
              },
            },
          });
        }
      };
      transports.push(t);
      queueMicrotask(() => t.emitReady());
      return t;
    },
  });

  const first = await client.ping();
  assert.equal(first.pong, true);
  assert.equal(transports.length, 1);
  assert.equal(client.isRunning, true);

  // Wait past idle timeout
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(client.isRunning, false);
  assert.equal(transports[0]!.closed, true);
  assert.equal(
    transports[0]!.sentCommands.some((c) => c.cmd === 'shutdown'),
    true,
    'idle shutdown should send shutdown command',
  );

  // Next request transparently starts a fresh helper
  const second = await client.ping();
  assert.equal(second.pong, true);
  assert.equal(transports.length, 2);
  assert.equal(client.isRunning, true);

  client.dispose();
});

// ---------------------------------------------------------------------------
// 4. Request Timeouts & Strict Cancellation (AbortSignal + Pane Scope)
// ---------------------------------------------------------------------------

test('request timeout rejects with helper_timeout and sends cancel to warm helper', async () => {
  const t = new FakeTranslationTransport();
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => {
      queueMicrotask(() => t.emitReady());
      return t;
    },
  });

  const slowPromise = client.translate(
    { source: 'ja', target: 'en', items: [{ id: '0', text: 'テスト' }] },
    { timeoutMs: 60 },
  );

  await assert.rejects(
    () => slowPromise,
    (err: unknown) =>
      helperMod.isTranslationHelperError(err) && err.code === 'helper_timeout',
  );

  const translateCmd = t.sentCommands.find((c) => c.cmd === 'translate');
  const cancelCmd = t.sentCommands.find((c) => c.cmd === 'cancel');
  assert.ok(translateCmd, 'translate command should have been sent');
  assert.ok(cancelCmd, 'timeout must send cancel command to helper');
  assert.equal(cancelCmd.raw.targetId, translateCmd.id);
  assert.equal(client.isRunning, true, 'helper stays warm after single request timeout');

  client.dispose();
});

test('strict cancellation supports pre-aborted signal, in-flight AbortSignal, and cancelScope for pane navigation/close', async () => {
  let spawnCount = 0;
  const t = new FakeTranslationTransport();
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => {
      spawnCount += 1;
      queueMicrotask(() => t.emitReady());
      return t;
    },
  });

  // 1. Pre-aborted signal must reject immediately without even spawning helper
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => client.detect({ text: 'hello' }, { signal: preAborted.signal }),
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'cancelled',
  );
  assert.equal(spawnCount, 0, 'pre-aborted request must not spawn helper');

  // 2. Concurrent requests across pane-A and pane-B
  const paneBController = new AbortController();
  const paneA1 = client.translate(
    { source: 'ja', target: 'en', items: [{ id: '1', text: '一' }] },
    { scopeId: 'pane-A' },
  );
  const paneA2 = client.translate(
    { source: 'ja', target: 'en', items: [{ id: '2', text: '二' }] },
    { scopeId: 'pane-A' },
  );
  const paneB1 = client.translate(
    { source: 'fr', target: 'en', items: [{ id: '3', text: 'Bonjour' }] },
    { scopeId: 'pane-B' },
  );
  const paneB2 = client.detect(
    { text: 'Hallo Welt' },
    { scopeId: 'pane-B', signal: paneBController.signal },
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(t.sentCommands.length, 4);

  // Simulate pane-A navigating or closing -> cancels ONLY pane-A requests
  const cancelledCount = client.cancelScope('pane-A');
  assert.equal(cancelledCount, 2);

  await assert.rejects(
    () => paneA1,
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'cancelled',
  );
  await assert.rejects(
    () => paneA2,
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'cancelled',
  );

  const cancelTargetIds = t.sentCommands
    .filter((c) => c.cmd === 'cancel')
    .map((c) => c.raw.targetId);
  assert.equal(cancelTargetIds.length, 2);

  // Abort individual request via AbortSignal
  paneBController.abort();
  await assert.rejects(
    () => paneB2,
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'cancelled',
  );
  assert.equal(
    t.sentCommands.filter((c) => c.cmd === 'cancel').length,
    3,
    'AbortSignal should send cancel command for aborted in-flight request',
  );

  // paneB1 is still live and completes normally!
  const paneB1Cmd = t.sentCommands.find(
    (c) => c.cmd === 'translate' && c.raw.source === 'fr',
  )!;
  t.emitJson({
    id: paneB1Cmd.id,
    ok: true,
    result: {
      source: 'fr',
      target: 'en',
      usedHeadless: true,
      translations: [{ id: '3', text: 'Hello' }],
    },
  });

  const paneB1Res = await paneB1;
  assert.deepEqual(paneB1Res.translations, [{ id: '3', text: 'Hello' }]);
  assert.equal(client.pendingCount, 0);

  client.dispose();
});

test('cancelling a request while helper is still starting prevents writing it to stdin', async () => {
  const t = new FakeTranslationTransport();
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => t,
  });

  const p = client.detect({ text: 'hello' }, { scopeId: 'pane-nav' });
  assert.equal(client.cancelScope('pane-nav'), 1);

  await assert.rejects(
    () => p,
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'cancelled',
  );

  // Helper now becomes ready — cancelled request must NOT be sent
  t.emitReady();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(t.sentCommands.length, 0);

  client.dispose();
});

// ---------------------------------------------------------------------------
// 5. Crash Recovery & Rapid Crash Circuit Breaker
// ---------------------------------------------------------------------------

test('helper crash rejects in-flight request with diagnostics and next request recovers transparently', async () => {
  const transports: FakeTranslationTransport[] = [];
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => {
      const t = new FakeTranslationTransport();
      transports.push(t);
      queueMicrotask(() => t.emitReady());
      return t;
    },
  });

  const p1 = client.detect({ text: 'crash me' });
  await new Promise((r) => setTimeout(r, 10));

  const first = transports[0]!;
  first.emitStderr('fatal: simulated helper segfault\n');
  first.emitExit(139, null);

  await assert.rejects(
    () => p1,
    (err: unknown) =>
      helperMod.isTranslationHelperError(err) &&
      err.code === 'helper_crashed' &&
      err.message.includes('simulated helper segfault'),
  );
  assert.equal(client.isRunning, false);

  // Next request transparently respawns a healthy helper
  const p2 = client.detect({ text: 'Hello world' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(transports.length, 2);
  const second = transports[1]!;
  const cmd2 = second.sentCommands[0]!;
  second.emitJson({
    id: cmd2.id,
    ok: true,
    result: {
      language: 'en',
      confidence: 0.99,
      hypotheses: [{ language: 'en', confidence: 0.99 }],
    },
  });

  const res2 = await p2;
  assert.equal(res2.language, 'en');

  client.dispose();
});

test('consecutive crash throttle prevents tight crash loops and recovers after window', async () => {
  let fakeNow = 1000;
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    maxConsecutiveCrashes: 2,
    crashThrottleWindowMs: 5000,
    now: () => fakeNow,
    transportFactory: () => {
      const t = new FakeTranslationTransport();
      queueMicrotask(() => t.emitExit(1, null));
      return t;
    },
  });

  await assert.rejects(
    () => client.ping(),
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'helper_crashed',
  );
  await assert.rejects(
    () => client.ping(),
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'helper_crashed',
  );
  // 3rd attempt within window is throttled without spawning
  await assert.rejects(
    () => client.ping(),
    (err: unknown) =>
      helperMod.isTranslationHelperError(err) && err.code === 'helper_restart_throttled',
  );

  // Advancing past throttle window allows retrying again
  fakeNow += 6000;
  await assert.rejects(
    () => client.ping(),
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'helper_crashed',
  );

  client.dispose();
});

// ---------------------------------------------------------------------------
// 6. Clean dispose() & Injectable spawnProcess Line-Buffered Transport
// ---------------------------------------------------------------------------

test('dispose() rejects in-flight requests, sends shutdown, and is idempotent', async () => {
  const t = new FakeTranslationTransport();
  const client = helperMod.createTranslationHelperClient({
    idleTimeoutMs: 0,
    transportFactory: () => {
      queueMicrotask(() => t.emitReady());
      return t;
    },
  });

  const inFlight = client.detect({ text: 'pending' });
  await new Promise((r) => setTimeout(r, 10));

  client.dispose();
  client.dispose(); // idempotent

  await assert.rejects(
    () => inFlight,
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'helper_disposed',
  );
  assert.equal(t.closed, true);
  assert.equal(
    t.sentCommands.some((c) => c.cmd === 'shutdown'),
    true,
  );

  await assert.rejects(
    () => client.ping(),
    (err: unknown) => helperMod.isTranslationHelperError(err) && err.code === 'helper_disposed',
  );
});

test('injectable spawnProcess adapter handles chunked NDJSON stdout and clean teardown', async () => {
  let fakeProc: FakeChildProcess | null = null;
  const receivedStdin: string[] = [];

  const client = helperMod.createTranslationHelperClient({
    helperBinaryPath: '/fake/tilde-translate-helper',
    fileExists: (p) => p === '/fake/tilde-translate-helper',
    idleTimeoutMs: 0,
    spawnProcess: () => {
      fakeProc = new FakeChildProcess();
      fakeProc.stdin.on('data', (chunk: Buffer) => {
        receivedStdin.push(chunk.toString('utf8'));
      });
      // Emit ready banner split across multiple TCP/pipe-like chunks
      const banner =
        JSON.stringify({
          type: 'ready',
          protocolVersion: 1,
          capabilities: {
            naturalLanguage: true,
            translationFramework: true,
            headlessInstalled: true,
            macosVersion: '27.0.1',
          },
        }) + '\n';
      queueMicrotask(() => {
        fakeProc!.stdout.write(banner.slice(0, 17));
        fakeProc!.stdout.write(banner.slice(17));
      });
      return fakeProc;
    },
  });

  const p = client.detect({ text: 'Hola mundo' });
  await new Promise((r) => setTimeout(r, 15));

  assert.ok(fakeProc);
  const reqLine = receivedStdin.join('').trim();
  const reqObj = JSON.parse(reqLine) as { id: string; cmd: string; text: string };
  assert.equal(reqObj.cmd, 'detect');
  assert.equal(reqObj.text, 'Hola mundo');

  // Deliver response split across two chunks with CRLF
  const respLine =
    JSON.stringify({
      id: reqObj.id,
      ok: true,
      result: {
        language: 'es',
        confidence: 0.99,
        hypotheses: [{ language: 'es', confidence: 0.99 }],
      },
    }) + '\r\n';
  fakeProc.stdout.write(respLine.slice(0, 25));
  fakeProc.stdout.write(respLine.slice(25));

  const result = await p;
  assert.equal(result.language, 'es');

  client.dispose();
  assert.equal(fakeProc.stdin.writableEnded, true);
});

// ---------------------------------------------------------------------------
// 7. Real macOS Build, `--self-test`, and Live Warm Helper Integration
// ---------------------------------------------------------------------------

test('build-translate-helper.sh compiles cleanly, --self-test passes, and live helper serves NDJSON', async () => {
  if (process.platform !== 'darwin') return;

  const buildScript = path.join(desktopDir, 'scripts', 'build-translate-helper.sh');
  const swiftSource = path.join(desktopDir, 'native', 'tilde-translate-helper.swift');
  assert.equal(fs.existsSync(buildScript), true, 'build-translate-helper.sh must exist');
  assert.equal(fs.existsSync(swiftSource), true, 'tilde-translate-helper.swift must exist');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-translate-helper-test-'));
  const outBin = path.join(tempRoot, 'tilde-translate-helper');

  try {
    execFileSync('bash', [buildScript, '--out', outBin, '--force'], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    assert.equal(fs.existsSync(outBin), true, 'compiled binary must exist');

    const expectedArch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const actualArchs = execFileSync('lipo', ['-archs', outBin], { encoding: 'utf8' }).trim();
    assert.equal(actualArchs, expectedArch, 'default build must match host architecture');

    // Re-running without --force must skip recompilation cleanly
    const mtimeBefore = fs.lstatSync(outBin).mtimeMs;
    execFileSync('bash', [buildScript, '--out', outBin], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    const mtimeAfter = fs.lstatSync(outBin).mtimeMs;
    assert.equal(mtimeAfter, mtimeBefore, 'up-to-date binary should skip recompilation');

    // Verify --self-test via runTranslationHelperSelfTest
    const selfTest = await helperMod.runTranslationHelperSelfTest({
      helperBinaryPath: outBin,
    });
    assert.equal(selfTest.ok, true, `self-test failed: ${selfTest.error ?? 'unknown'}`);
    assert.equal(selfTest.protocolVersion, 1);
    assert.equal(selfTest.capabilities?.naturalLanguage, true);
    assert.equal(selfTest.detectedLanguage, 'en');

    // Live warm NDJSON session (headless, zero UI)
    const client = helperMod.createTranslationHelperClient({
      helperBinaryPath: outBin,
      idleTimeoutMs: 0,
    });

    try {
      const pong = await client.ping();
      assert.equal(pong.pong, true);
      assert.equal(pong.capabilities.naturalLanguage, true);

      const [enDetect, jaDetect, emptyDetect] = await Promise.all([
        client.detect({ text: 'The quick brown fox jumps over the lazy dog.' }),
        client.detect({ text: 'こんにちは世界。これは日本語のテスト文章です。' }),
        client.detect({ text: '   ' }),
      ]);
      assert.equal(enDetect.language, 'en');
      assert.equal(jaDetect.language, 'ja');
      assert.equal(emptyDetect.language, null);
      assert.deepEqual(emptyDetect.hypotheses, []);

      if (pong.capabilities.translationFramework) {
        const langs = await client.listLanguages();
        assert.ok(langs.languages.length > 0, 'supported languages should be non-empty on macOS 15+');

        const avail = await client.checkAvailability({ source: 'ja', target: 'en' });
        assert.ok(
          avail.status === 'installed' ||
            avail.status === 'supported' ||
            avail.status === 'unsupported',
        );

        // If ja -> en is already installed on macOS 26+, verify zero-window headless translation
        if (pong.capabilities.headlessInstalled && avail.status === 'installed') {
          const translated = await client.translate({
            source: 'ja',
            target: 'en',
            allowDownloadUI: false,
            items: [
              { id: 'greeting', text: 'こんにちは世界' },
              { id: 'blank', text: '  ' },
            ],
          });
          assert.equal(translated.usedHeadless, true);
          assert.equal(translated.translations.length, 2);
          assert.equal(translated.translations[0]!.id, 'greeting');
          assert.ok(translated.translations[0]!.text.trim().length > 0);
          assert.equal(translated.translations[1]!.id, 'blank');
          assert.equal(translated.translations[1]!.text, '  ');
        }
      }
    } finally {
      client.dispose();
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('tilde-translate-helper.swift also compiles cleanly without macOS 26 SDK symbols (macOS 15 SDK compat)', async () => {
  if (process.platform !== 'darwin') return;

  const swiftSource = path.join(desktopDir, 'native', 'tilde-translate-helper.swift');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-translate-helper-sdk15-'));
  const outBin = path.join(tempRoot, 'tilde-translate-helper-sdk15');

  try {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const sdkPath = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
    const args = [
      'swiftc',
      '-O',
      '-target',
      `${arch}-apple-macos13.0`,
      ...(sdkPath ? ['-sdk', sdkPath] : []),
      '-framework',
      'NaturalLanguage',
      '-framework',
      'Translation',
      '-framework',
      'SwiftUI',
      '-framework',
      'AppKit',
      '-framework',
      'Foundation',
      swiftSource,
      '-o',
      outBin,
    ];
    // Intentionally omit -D TILDE_HAS_MACOS26_SDK to verify macOS 15 SDK compatibility
    execFileSync('xcrun', args, { encoding: 'utf8', stdio: 'pipe' });

    const selfTest = await helperMod.runTranslationHelperSelfTest({
      helperBinaryPath: outBin,
    });
    assert.equal(selfTest.ok, true, `sdk15 self-test failed: ${selfTest.error ?? 'unknown'}`);
    assert.equal(selfTest.capabilities?.naturalLanguage, true);
    assert.equal(selfTest.capabilities?.headlessInstalled, false);
    assert.equal(selfTest.detectedLanguage, 'en');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
