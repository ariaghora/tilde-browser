import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PaneResilienceManager,
  clampLoadProgress,
  classifyLoadError,
  classifySecurityState,
  createCrashError,
  isCertificateErrorCode,
  normalizeHoverUrl,
  type PaneResilienceChangeEvent,
} from '../src/main/pane-resilience.ts';

test('classifyLoadError ignores benign ERR_ABORTED cancellations', () => {
  assert.equal(classifyLoadError(-3, 'ERR_ABORTED', 'https://example.com/', true), null);
  assert.equal(classifyLoadError(-3, '', 'https://example.com/', false), null);
  assert.equal(classifyLoadError(-999, '  err_aborted ', 'https://example.com/', true), null);
});

test('classifyLoadError maps DNS, offline, refused, reset, timeout, SSL, redirects, blocked, file, and unknown codes', () => {
  const fixedNow = () => 1_700_000_000_000;

  const dns = classifyLoadError(-105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.example.test/path', true, fixedNow);
  assert.ok(dns);
  assert.equal(dns.kind, 'dns');
  assert.equal(dns.code, -105);
  assert.equal(dns.canGoBack, true);
  assert.equal(dns.canRetry, true);
  assert.equal(dns.isCrash, false);
  assert.equal(dns.timestamp, 1_700_000_000_000);
  assert.match(dns.title, /server not found/i);
  assert.match(dns.description, /missing\.example\.test/);
  assert.ok(dns.hints.length >= 2);

  const offline = classifyLoadError(-106, 'ERR_INTERNET_DISCONNECTED', 'https://example.com/', false, fixedNow);
  assert.ok(offline);
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.canGoBack, false);
  assert.match(offline.title, /no internet/i);
  assert.ok(offline.hints.length >= 1);

  const netChanged = classifyLoadError(-21, 'ERR_NETWORK_CHANGED', 'https://example.com/', true, fixedNow);
  assert.ok(netChanged);
  assert.equal(netChanged.kind, 'offline');
  assert.match(netChanged.title, /network connection changed/i);

  const refused = classifyLoadError(-102, 'ERR_CONNECTION_REFUSED', 'http://localhost:9999/', true, fixedNow);
  assert.ok(refused);
  assert.equal(refused.kind, 'connection-refused');
  assert.match(refused.title, /refused/i);
  assert.match(refused.description, /localhost:9999/);

  const reset = classifyLoadError(-101, 'ERR_CONNECTION_RESET', 'https://example.com/', true, fixedNow);
  assert.ok(reset);
  assert.equal(reset.kind, 'connection-reset');

  const timeout = classifyLoadError(-118, 'ERR_CONNECTION_TIMED_OUT', 'https://slow.example.com/', true, fixedNow);
  assert.ok(timeout);
  assert.equal(timeout.kind, 'timeout');
  assert.match(timeout.title, /timed out/i);
  assert.match(timeout.description, /slow\.example\.com/);

  // Certificate range -200..-215 plus SSL protocol errors
  for (let code = -200; code >= -215; code -= 1) {
    assert.equal(isCertificateErrorCode(code), true, `expected ${code} to be cert error`);
    const ssl = classifyLoadError(code, `ERR_CERT_${Math.abs(code)}`, 'https://badssl.example.com/', true, fixedNow);
    assert.ok(ssl, `expected snapshot for ${code}`);
    assert.equal(ssl.kind, 'ssl');
    assert.match(ssl.title, /not private/i);
  }

  const expiredCert = classifyLoadError(-201, 'ERR_CERT_DATE_INVALID', 'https://expired.badssl.com/', true, fixedNow);
  assert.ok(expiredCert);
  assert.match(expiredCert.description, /expired/i);

  const revokedCert = classifyLoadError(-206, 'ERR_CERT_REVOKED', 'https://revoked.badssl.com/', true, fixedNow);
  assert.ok(revokedCert);
  assert.match(revokedCert.description, /revoked/i);

  const sslProtocol = classifyLoadError(-107, 'ERR_SSL_PROTOCOL_ERROR', 'https://tls.example.com/', true, fixedNow);
  assert.ok(sslProtocol);
  assert.equal(sslProtocol.kind, 'ssl');

  const redirects = classifyLoadError(-310, 'ERR_TOO_MANY_REDIRECTS', 'https://loop.example.com/', true, fixedNow);
  assert.ok(redirects);
  assert.equal(redirects.kind, 'too-many-redirects');

  const blocked = classifyLoadError(-20, 'ERR_BLOCKED_BY_CLIENT', 'https://ads.example.com/', false, fixedNow);
  assert.ok(blocked);
  assert.equal(blocked.kind, 'blocked');

  const missingFile = classifyLoadError(-6, 'ERR_FILE_NOT_FOUND', 'file:///tmp/missing.html', false, fixedNow);
  assert.ok(missingFile);
  assert.equal(missingFile.kind, 'file-not-found');

  const unknown = classifyLoadError(-499, 'ERR_SOMETHING_EXOTIC', 'https://example.com/', true, fixedNow);
  assert.ok(unknown);
  assert.equal(unknown.kind, 'unknown');
  assert.match(unknown.description, /ERR_SOMETHING_EXOTIC/);
  assert.match(unknown.description, /-499/);
});

test('createCrashError handles render-process-gone reasons cleanly', () => {
  const fixedNow = () => 1_700_000_000_123;

  const crashed = createCrashError('crashed', 'https://app.example.com/', true, fixedNow);
  assert.equal(crashed.kind, 'crash');
  assert.equal(crashed.code, null);
  assert.equal(crashed.isCrash, true);
  assert.equal(crashed.canGoBack, true);
  assert.equal(crashed.canRetry, true);
  assert.equal(crashed.errorDescription, 'crashed');
  assert.equal(crashed.timestamp, 1_700_000_000_123);
  assert.match(crashed.title, /crashed/i);

  const oom = createCrashError('OOM', 'https://heavy.example.com/', false, fixedNow);
  assert.equal(oom.kind, 'crash');
  assert.equal(oom.errorDescription, 'oom');
  assert.match(oom.title, /out of memory/i);
  assert.equal(oom.canGoBack, false);

  const killed = createCrashError('killed', 'https://example.com/', true, fixedNow);
  assert.match(killed.title, /terminated/i);

  const launchFailed = createCrashError('launch-failed', 'https://example.com/', false, fixedNow);
  assert.match(launchFailed.title, /start page process/i);

  const integrity = createCrashError('integrity-failure', 'https://example.com/', true, fixedNow);
  assert.match(integrity.title, /integrity/i);

  const fallback = createCrashError('  ', 'https://example.com/', false, fixedNow);
  assert.equal(fallback.errorDescription, 'crashed');
  assert.equal(fallback.kind, 'crash');
});

test('classifySecurityState covers https, cert warnings, local loopback/file, internal schemes, and plain http', () => {
  // HTTPS secure vs cert warning
  assert.equal(classifySecurityState('https://example.com/dashboard'), 'secure');
  assert.equal(classifySecurityState('https://example.com/dashboard', false), 'secure');
  assert.equal(classifySecurityState('https://example.com/dashboard', true), 'warning');
  assert.equal(classifySecurityState('https://self-signed.local:8443/', 'ERR_CERT_AUTHORITY_INVALID'), 'warning');
  assert.equal(classifySecurityState('https://localhost:8443/'), 'secure');
  assert.equal(classifySecurityState('https://localhost:8443/', true), 'warning');

  // Local targets
  assert.equal(classifySecurityState('http://localhost:3000/'), 'local');
  assert.equal(classifySecurityState('http://LOCALHOST/app'), 'local');
  assert.equal(classifySecurityState('http://api.localhost:5173/'), 'local');
  assert.equal(classifySecurityState('http://127.0.0.1:8080/'), 'local');
  assert.equal(classifySecurityState('http://127.0.1.5:8080/'), 'local');
  assert.equal(classifySecurityState('http://[::1]:3000/'), 'local');
  assert.equal(classifySecurityState('http://0.0.0.0:3000/'), 'local');
  assert.equal(classifySecurityState('file:///Users/demo/index.html'), 'local');

  // Internal schemes
  assert.equal(classifySecurityState('about:blank'), 'internal');
  assert.equal(classifySecurityState('about:srcdoc'), 'internal');
  assert.equal(classifySecurityState('chrome-extension://abcdefghijklmnop/popup.html'), 'internal');
  assert.equal(classifySecurityState('devtools://devtools/bundled/inspector.html'), 'internal');
  assert.equal(classifySecurityState('chrome://settings'), 'internal');
  assert.equal(classifySecurityState('tilde://settings'), 'internal');
  assert.equal(classifySecurityState('data:text/html,<h1>Hi</h1>'), 'internal');
  assert.equal(classifySecurityState(''), 'internal');
  assert.equal(classifySecurityState('   '), 'internal');

  // Plain HTTP and spoofing edge cases
  assert.equal(classifySecurityState('http://example.com/'), 'insecure');
  assert.equal(classifySecurityState('http://example.com/', true), 'insecure');
  assert.equal(classifySecurityState('http://192.168.1.25:8080/'), 'insecure');
  assert.equal(classifySecurityState('http://localhost.evil.com/'), 'insecure');
  assert.equal(classifySecurityState('http://127.0.0.1.evil.com/'), 'insecure');
  assert.equal(classifySecurityState('not a valid url'), 'insecure');

  // view-source unwrapping
  assert.equal(classifySecurityState('view-source:https://example.com/'), 'secure');
  assert.equal(classifySecurityState('view-source:https://example.com/', true), 'warning');
  assert.equal(classifySecurityState('view-source:http://example.com/'), 'insecure');
  assert.equal(classifySecurityState('view-source:http://localhost:3000/'), 'local');
});

test('hover URL normalization, deduplication, and clearing on pane switch, window blur, and navigation', () => {
  assert.equal(normalizeHoverUrl('  https://example.com/docs\n\t '), 'https://example.com/docs');
  assert.equal(normalizeHoverUrl('   '), null);
  assert.equal(normalizeHoverUrl(null), null);

  const events: PaneResilienceChangeEvent[] = [];
  const manager = new PaneResilienceManager({
    onChange: (event) => events.push(event),
  });

  // Setting a trimmed hover URL emits once; duplicate values do not emit again.
  assert.equal(manager.setHoverUrl('pane-1', '  https://example.com/guide  '), true);
  assert.equal(manager.getHoverUrl(), 'https://example.com/guide');
  assert.equal(manager.getPaneState('pane-1').hoverUrl, 'https://example.com/guide');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.reason, 'hover');

  assert.equal(manager.setHoverUrl('pane-1', 'https://example.com/guide'), false);
  assert.equal(events.length, 1);

  // Hovering in another pane moves the active hover URL cleanly.
  assert.equal(manager.setHoverUrl('pane-2', 'https://other.example.com/'), true);
  assert.equal(manager.getHoverUrl(), 'https://other.example.com/');
  assert.equal(manager.getPaneState('pane-1').hoverUrl, null);
  assert.equal(manager.getPaneState('pane-2').hoverUrl, 'https://other.example.com/');

  // Pane switch clears hover URL.
  assert.equal(manager.setActivePane('pane-1'), true);
  assert.equal(manager.getHoverUrl(), null);
  assert.equal(manager.getPaneState('pane-2').hoverUrl, null);
  assert.equal(events.at(-1)?.reason, 'pane-switch');

  // Window blur clears hover URL (and is a no-op when already clear).
  manager.setHoverUrl('pane-1', 'https://example.com/link');
  assert.equal(manager.handleWindowBlur(), true);
  assert.equal(manager.getHoverUrl(), null);
  assert.equal(events.at(-1)?.reason, 'window-blur');
  assert.equal(manager.handleWindowBlur(), false);

  // Navigation start & commit clear hover URL for that pane.
  manager.setHoverUrl('pane-1', 'https://example.com/next');
  manager.handleNavigationStart('pane-1', 'https://example.com/next');
  assert.equal(manager.getHoverUrl(), null);
  assert.equal(manager.getPaneState('pane-1').hoverUrl, null);

  manager.setHoverUrl('pane-1', 'https://example.com/after');
  manager.handleNavigationCommit('pane-1', 'https://example.com/after');
  assert.equal(manager.getHoverUrl(), null);

  // Empty string clears hover URL.
  manager.setHoverUrl('pane-1', 'https://example.com/temp');
  assert.equal(manager.setHoverUrl('pane-1', '   '), true);
  assert.equal(manager.getHoverUrl(), null);
});

test('per-pane resilience state tracks loadProgress, securityState, certificateInfo, loadError, and crashes', () => {
  assert.equal(clampLoadProgress(-0.5), 0);
  assert.equal(clampLoadProgress(0.42), 0.42);
  assert.equal(clampLoadProgress(2.5), 1);
  assert.equal(clampLoadProgress(Number.NaN), 0);

  let tick = 1000;
  const manager = new PaneResilienceManager({ now: () => (tick += 10) });
  const reasons: string[] = [];
  const unsubscribe = manager.onChange((event) => reasons.push(event.reason));

  manager.handleNavigationStart('pane-1', 'https://secure.example.com/');
  let state = manager.getPaneState('pane-1');
  assert.equal(state.securityState, 'secure');
  assert.equal(state.loadProgress, 0.1);
  assert.equal(state.loadError, null);

  assert.equal(manager.setLoadProgress('pane-1', 0.65), true);
  assert.equal(manager.setLoadProgress('pane-1', 0.65), false); // deduplicated
  assert.equal(manager.getPaneState('pane-1').loadProgress, 0.65);

  assert.equal(
    manager.setCertificateInfo('pane-1', {
      issuer: '  Let’s Encrypt R3 ',
      subject: 'secure.example.com',
      validTo: '2027-06-01T00:00:00.000Z',
    }),
    true,
  );
  // Deduplicated identical certificate info
  assert.equal(
    manager.setCertificateInfo('pane-1', {
      issuer: 'Let’s Encrypt R3',
      subject: 'secure.example.com',
      validTo: '2027-06-01T00:00:00.000Z',
    }),
    false,
  );
  assert.deepEqual(manager.getPaneState('pane-1').certificateInfo, {
    issuer: 'Let’s Encrypt R3',
    subject: 'secure.example.com',
    validTo: '2027-06-01T00:00:00.000Z',
  });

  manager.handleNavigationFinish('pane-1');
  assert.equal(manager.getPaneState('pane-1').loadProgress, 0);

  // ERR_ABORTED does not clobber state or emit change.
  const countBeforeAbort = reasons.length;
  assert.equal(
    manager.recordLoadError('pane-1', -3, 'ERR_ABORTED', 'https://secure.example.com/', true),
    null,
  );
  assert.equal(reasons.length, countBeforeAbort);
  assert.equal(manager.getPaneState('pane-1').loadError, null);

  // SSL load error records error, resets progress, and downgrades securityState to warning.
  manager.setLoadProgress('pane-1', 0.5);
  const sslErr = manager.recordLoadError(
    'pane-1',
    -201,
    'ERR_CERT_DATE_INVALID',
    'https://expired.example.com/',
    true,
  );
  assert.ok(sslErr);
  state = manager.getPaneState('pane-1');
  assert.equal(state.loadError?.kind, 'ssl');
  assert.equal(state.securityState, 'warning');
  assert.equal(state.loadProgress, 0);

  // Cross-origin navigation clears stale certificateInfo and error.
  manager.handleNavigationStart('pane-1', 'http://localhost:4000/');
  state = manager.getPaneState('pane-1');
  assert.equal(state.loadError, null);
  assert.equal(state.certificateInfo, null);
  assert.equal(state.securityState, 'local');

  // Crash error sets crash snapshot and resets loadProgress.
  const crash = manager.recordCrash('pane-1', 'oom', 'http://localhost:4000/', true);
  assert.equal(crash.kind, 'crash');
  assert.equal(manager.getPaneState('pane-1').loadError?.isCrash, true);
  assert.equal(manager.getPaneState('pane-1').loadProgress, 0);

  unsubscribe();
  const countAfterUnsub = reasons.length;
  manager.clearLoadError('pane-1');
  assert.equal(reasons.length, countAfterUnsub);
  assert.equal(manager.getPaneState('pane-1').loadError, null);
});

test('HTTP Basic Auth queue enforces FIFO ordering, at-most-once settlement, and cancellation on close/navigation', () => {
  let clock = 5_000;
  const manager = new PaneResilienceManager({ now: () => ++clock });
  const events: PaneResilienceChangeEvent[] = [];
  manager.onChange((event) => events.push(event));

  const calls: Array<{ id: string; args: Array<string | undefined> }> = [];

  const prompt1 = manager.enqueueAuth(
    {
      paneId: 'pane-1',
      host: 'intranet.example.com',
      port: 443,
      realm: 'Engineering Portal',
      scheme: 'Basic',
      isProxy: false,
      url: 'https://intranet.example.com/admin',
    },
    (u, p) => calls.push({ id: 'p1', args: [u, p] }),
  );

  const prompt2 = manager.enqueueAuth(
    {
      paneId: 'pane-2',
      host: 'proxy.corp.local',
      port: 8080,
      realm: 'Corporate Proxy',
      scheme: 'digest',
      isProxy: true,
    },
    (u, p) => calls.push({ id: 'p2', args: [u, p] }),
  );

  const prompt3 = manager.enqueueAuth(
    {
      paneId: 'pane-1',
      host: 'api.example.com',
      port: 443,
      realm: 'API',
      scheme: 'basic',
      isProxy: false,
    },
    (u, p) => calls.push({ id: 'p3', args: [u, p] }),
  );

  assert.equal(prompt1.scheme, 'basic');
  assert.equal(prompt1.isProxy, false);
  assert.equal(prompt2.isProxy, true);
  assert.equal(manager.getActiveAuthPrompt()?.requestId, prompt1.requestId);
  assert.equal(manager.getPendingAuthPrompts().length, 3);
  assert.equal(manager.getPendingAuthPrompts('pane-1').length, 2);

  // Responding with credentials resolves prompt1 and advances queue to prompt2.
  assert.equal(
    manager.respondAuth(prompt1.requestId, { username: 'alice', password: 'secret' }),
    true,
  );
  assert.deepEqual(calls, [{ id: 'p1', args: ['alice', 'secret'] }]);
  assert.equal(manager.getActiveAuthPrompt()?.requestId, prompt2.requestId);

  // Double-responding to the same requestId is a safe no-op.
  assert.equal(
    manager.respondAuth(prompt1.requestId, { username: 'bob', password: 'other' }),
    false,
  );
  assert.equal(calls.length, 1);

  // Responding with null cancels prompt2 cleanly (invokes callback with undefineds).
  assert.equal(manager.respondAuth(prompt2.requestId, null), true);
  assert.deepEqual(calls[1], { id: 'p2', args: [undefined, undefined] });
  assert.equal(manager.getActiveAuthPrompt()?.requestId, prompt3.requestId);

  // Navigation on pane-1 automatically cancels pending prompt3 so its callback never leaks.
  manager.handleNavigationStart('pane-1', 'https://other.example.com/');
  assert.deepEqual(calls[2], { id: 'p3', args: [undefined, undefined] });
  assert.equal(manager.getPendingAuthPrompts().length, 0);
  assert.equal(manager.getActiveAuthPrompt(), null);

  // Explicit cancelForPane cancels all prompts for that pane while leaving other panes untouched.
  const pA = manager.enqueueAuth(
    { paneId: 'pane-a', host: 'a.example.com', port: 443 },
    (u, p) => calls.push({ id: 'a1', args: [u, p] }),
  );
  const pB = manager.enqueueAuth(
    { paneId: 'pane-b', host: 'b.example.com', port: 443 },
    (u, p) => calls.push({ id: 'b1', args: [u, p] }),
  );
  const pA2 = manager.enqueueAuth(
    { paneId: 'pane-a', host: 'a2.example.com', port: 443 },
    (u, p) => calls.push({ id: 'a2', args: [u, p] }),
  );

  assert.equal(manager.cancelForPane('pane-a'), 2);
  assert.equal(manager.cancelForPane('pane-a'), 0);
  assert.deepEqual(calls.slice(-2), [
    { id: 'a1', args: [undefined, undefined] },
    { id: 'a2', args: [undefined, undefined] },
  ]);
  assert.deepEqual(
    manager.getPendingAuthPrompts().map((p) => p.requestId),
    [pB.requestId],
  );
  assert.equal(manager.respondAuth(pA.requestId, { username: 'x', password: 'y' }), false);
  assert.equal(manager.respondAuth(pA2.requestId, null), false);

  // Crash on pane-b cancels pane-b's pending auth prompt too.
  manager.recordCrash('pane-b', 'crashed', 'https://b.example.com/', false);
  assert.deepEqual(calls.at(-1), { id: 'b1', args: [undefined, undefined] });
  assert.equal(manager.getPendingAuthPrompts().length, 0);

  assert.ok(events.some((e) => e.reason === 'auth-enqueued'));
  assert.ok(events.some((e) => e.reason === 'auth-responded'));
  assert.ok(events.some((e) => e.reason === 'auth-cancelled'));
});

test('clearPane and dispose clean up pane state, hover state, and pending auth callbacks without leaks', () => {
  const manager = new PaneResilienceManager();
  const events: PaneResilienceChangeEvent[] = [];
  manager.onChange((event) => events.push(event));

  const cancelled: string[] = [];

  manager.setActivePane('pane-1');
  manager.handleNavigationStart('pane-1', 'https://example.com/');
  manager.setCertificateInfo('pane-1', {
    issuer: 'DigiCert',
    subject: 'example.com',
    validTo: 1_800_000_000_000,
  });
  manager.setHoverUrl('pane-1', 'https://example.com/about');
  manager.enqueueAuth(
    { paneId: 'pane-1', host: 'example.com', port: 443, realm: 'Private' },
    (u, p) => {
      assert.equal(u, undefined);
      assert.equal(p, undefined);
      cancelled.push('pane-1-auth');
    },
  );

  manager.handleNavigationStart('pane-2', 'https://keep.example.com/');
  manager.enqueueAuth(
    { paneId: 'pane-2', host: 'keep.example.com', port: 443, realm: 'Keep' },
    (u, p) => {
      assert.equal(u, undefined);
      assert.equal(p, undefined);
      cancelled.push('pane-2-auth');
    },
  );

  // clearPane cleans pane-1 completely while leaving pane-2 intact.
  assert.equal(manager.clearPane('pane-1'), true);
  assert.equal(manager.hasPane('pane-1'), false);
  assert.equal(manager.hasPane('pane-2'), true);
  assert.equal(manager.getHoverUrl(), null);
  assert.equal(manager.getSnapshot().activePaneId, null);
  assert.deepEqual(cancelled, ['pane-1-auth']);
  assert.equal(manager.getPendingAuthPrompts().length, 1);
  assert.equal(events.at(-1)?.reason, 'pane-cleared');

  // Calling clearPane again on an absent pane is a no-op.
  assert.equal(manager.clearPane('pane-1'), false);

  // dispose cancels remaining pending auth prompts and detaches listeners.
  manager.dispose();
  assert.deepEqual(cancelled, ['pane-1-auth', 'pane-2-auth']);
  assert.equal(manager.hasPane('pane-2'), false);
  assert.equal(manager.getPendingAuthPrompts().length, 0);
  assert.equal(events.at(-1)?.reason, 'disposed');

  const countAfterDispose = events.length;
  manager.setHoverUrl('pane-3', 'https://after-dispose.example.com/');
  assert.equal(events.length, countAfterDispose);
});
