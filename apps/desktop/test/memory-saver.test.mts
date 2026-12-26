import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MEMORY_SAVER_CONFIG,
  DEFAULT_MEMORY_SAVER_SWEEP_INTERVAL_MS,
  MemorySaverScheduler,
  isPaneEligibleToSleep,
  matchesExcludedDomain,
  selectPanesToSleep,
  type MemorySaverConfig,
  type MemorySaverSchedulerTimer,
  type SleepCandidatePane,
  type TimerHandle,
} from '../src/main/memory-saver.ts';

const MINUTE = 60_000;
const BASE_NOW = 1_700_000_000_000;

function makeConfig(overrides: Partial<MemorySaverConfig> = {}): MemorySaverConfig {
  return {
    enabled: true,
    idleTimeoutMinutes: 15,
    excludedDomains: [],
    neverSleepPinned: true,
    neverSleepAudible: true,
    ...overrides,
  };
}

function makePane(overrides: Partial<SleepCandidatePane> = {}): SleepCandidatePane {
  return {
    paneId: 'pane-1',
    tabId: 'tab-1',
    url: 'https://news.ycombinator.com/item?id=1',
    isActivePane: false,
    isVisibleInActiveTab: false,
    isAudible: false,
    isPinnedTab: false,
    isLoading: false,
    isSleeping: false,
    hasDevTools: false,
    isFloating: false,
    lastActiveAt: BASE_NOW - 20 * MINUTE,
    ...overrides,
  };
}

interface FakeIntervalEntry {
  id: number;
  callback: () => void;
  intervalMs: number;
}

class FakeTimer implements MemorySaverSchedulerTimer {
  private nextId: number;
  readonly active = new Map<number, FakeIntervalEntry>();
  setCount = 0;
  clearCount = 0;

  constructor(startId = 1) {
    this.nextId = startId;
  }

  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    const id = this.nextId++;
    this.setCount += 1;
    this.active.set(id, { id, callback, intervalMs });
    return id;
  }

  clearInterval(handle: TimerHandle): void {
    this.clearCount += 1;
    this.active.delete(handle as number);
  }

  tickAll(): void {
    // Snapshot entries so callbacks that call stop/dispose are safe.
    for (const entry of [...this.active.values()]) {
      if (this.active.has(entry.id)) {
        entry.callback();
      }
    }
  }
}

test('matchesExcludedDomain supports exact host, apex-with-subdomains, and wildcard prefix rules', () => {
  // Exact host match (case-insensitive, ports, paths, trailing FQDN dot)
  assert.equal(matchesExcludedDomain('https://docs.google.com/document/d/1', ['docs.google.com']), true);
  assert.equal(matchesExcludedDomain('http://docs.google.com:8080/edit', ['docs.google.com']), true);
  assert.equal(matchesExcludedDomain('HTTPS://DOCS.GOOGLE.COM/sheet', ['  docs.google.com  ']), true);
  assert.equal(matchesExcludedDomain('https://docs.google.com./sheet', ['docs.google.com.']), true);
  assert.equal(matchesExcludedDomain('https://google.com', ['docs.google.com']), false);
  assert.equal(matchesExcludedDomain('https://drive.google.com', ['docs.google.com']), false);
  assert.equal(matchesExcludedDomain('https://mydocs.google.com', ['docs.google.com']), false);

  // Apex-with-subdomains match
  assert.equal(matchesExcludedDomain('https://example.com', ['example.com']), true);
  assert.equal(matchesExcludedDomain('https://example.com/pricing', ['example.com']), true);
  assert.equal(matchesExcludedDomain('https://sub.example.com/dashboard', ['example.com']), true);
  assert.equal(matchesExcludedDomain('https://a.b.example.com', ['example.com']), true);
  assert.equal(matchesExcludedDomain('https://notexample.com', ['example.com']), false);
  assert.equal(matchesExcludedDomain('https://evil-example.com', ['example.com']), false);
  assert.equal(matchesExcludedDomain('https://example.com.evil.org', ['example.com']), false);

  // Wildcard prefix (*.slack.com)
  assert.equal(matchesExcludedDomain('https://app.slack.com/client/T1', ['*.slack.com']), true);
  assert.equal(matchesExcludedDomain('https://team.slack.com', ['*.slack.com']), true);
  assert.equal(matchesExcludedDomain('https://a.b.slack.com', ['*.Slack.COM']), true);
  assert.equal(matchesExcludedDomain('https://slack.com', ['*.slack.com']), false);
  assert.equal(matchesExcludedDomain('https://notslack.com', ['*.slack.com']), false);
  assert.equal(matchesExcludedDomain('https://slack.com.attacker.test', ['*.slack.com']), false);

  // Full URL passed as rule is normalized gracefully
  assert.equal(
    matchesExcludedDomain('https://docs.google.com/presentation', ['https://docs.google.com/document']),
    true,
  );
});

test('matchesExcludedDomain safely ignores non-HTTP(S), malformed URLs, and invalid rules', () => {
  const rules = ['example.com', '*.slack.com', 'docs.google.com'];

  for (const url of [
    '',
    '   ',
    'about:blank',
    'about:srcdoc',
    'chrome-extension://abcdefghijklmnop/popup.html',
    'devtools://devtools/bundled/inspector.html',
    'file:///Users/alice/example.com/index.html',
    'data:text/html,<h1>example.com</h1>',
    'javascript:void(0)',
    'ftp://example.com/archive.zip',
    'tilde://settings',
    'not a url at all',
    'http://',
    '://missing-scheme.example.com',
  ]) {
    assert.equal(matchesExcludedDomain(url, rules), false, `expected false for URL: ${url}`);
  }

  assert.equal(matchesExcludedDomain('https://example.com', []), false);
  assert.equal(
    matchesExcludedDomain('https://example.com', ['', '   ', '*', '*.', '.', '*.*.com', 'bad host', 'foo/bar']),
    false,
  );
});

test('isPaneEligibleToSleep enforces active, visible, sleeping, loading, devTools, internal URL, and excluded domain rules', () => {
  const config = makeConfig({
    excludedDomains: ['docs.google.com', 'example.com', '*.slack.com'],
  });

  // Baseline idle background pane is eligible.
  assert.equal(isPaneEligibleToSleep(makePane(), config, BASE_NOW), true);

  // Already sleeping
  assert.equal(isPaneEligibleToSleep(makePane({ isSleeping: true }), config, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(makePane({ isSleeping: true }), config, BASE_NOW, { force: true }), false);

  // Active pane
  assert.equal(isPaneEligibleToSleep(makePane({ isActivePane: true }), config, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(makePane({ isActivePane: true }), config, BASE_NOW, { force: true }), false);

  // Visible in active tab (non-active sibling pane)
  const visibleSibling = makePane({ isVisibleInActiveTab: true, isActivePane: false });
  assert.equal(isPaneEligibleToSleep(visibleSibling, config, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(visibleSibling, config, BASE_NOW, { force: true }), true);

  // Visible + active still never sleeps even with force
  const visibleActive = makePane({ isVisibleInActiveTab: true, isActivePane: true });
  assert.equal(isPaneEligibleToSleep(visibleActive, config, BASE_NOW, { force: true }), false);

  // Actively loading pane
  assert.equal(isPaneEligibleToSleep(makePane({ isLoading: true }), config, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(makePane({ isLoading: true }), config, BASE_NOW, { force: true }), false);

  // DevTools attached
  assert.equal(isPaneEligibleToSleep(makePane({ hasDevTools: true }), config, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(makePane({ hasDevTools: true }), config, BASE_NOW, { force: true }), false);

  // Internal / blank URLs
  for (const url of [
    '',
    'about:blank',
    'ABOUT:BLANK',
    'about:srcdoc',
    'chrome-extension://abcdef/options.html',
    'devtools://devtools/bundled/inspector.html',
  ]) {
    assert.equal(isPaneEligibleToSleep(makePane({ url }), config, BASE_NOW), false, `normal ${url}`);
    assert.equal(
      isPaneEligibleToSleep(makePane({ url }), config, BASE_NOW, { force: true }),
      false,
      `forced ${url}`,
    );
  }

  // Excluded domains
  for (const url of [
    'https://docs.google.com/document/d/42',
    'https://sub.example.com/app',
    'https://team.slack.com/client',
  ]) {
    assert.equal(isPaneEligibleToSleep(makePane({ url }), config, BASE_NOW), false, `normal ${url}`);
    assert.equal(
      isPaneEligibleToSleep(makePane({ url }), config, BASE_NOW, { force: true }),
      false,
      `forced ${url}`,
    );
  }

  // Floating panes follow visibility rules
  assert.equal(
    isPaneEligibleToSleep(makePane({ isFloating: true, isVisibleInActiveTab: true }), config, BASE_NOW),
    false,
  );
  assert.equal(
    isPaneEligibleToSleep(makePane({ isFloating: true, isVisibleInActiveTab: false }), config, BASE_NOW),
    true,
  );
  assert.equal(
    isPaneEligibleToSleep(
      makePane({ isFloating: true, isVisibleInActiveTab: true, isActivePane: false }),
      config,
      BASE_NOW,
      { force: true },
    ),
    true,
  );
});

test('isPaneEligibleToSleep respects neverSleepAudible and neverSleepPinned flags', () => {
  const audiblePane = makePane({ isAudible: true });
  assert.equal(isPaneEligibleToSleep(audiblePane, makeConfig({ neverSleepAudible: true }), BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(audiblePane, makeConfig({ neverSleepAudible: false }), BASE_NOW), true);

  const pinnedPane = makePane({ isPinnedTab: true });
  assert.equal(isPaneEligibleToSleep(pinnedPane, makeConfig({ neverSleepPinned: true }), BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(pinnedPane, makeConfig({ neverSleepPinned: false }), BASE_NOW), true);
});

test('isPaneEligibleToSleep checks enabled flag, exact threshold timing, and force bypass', () => {
  const config = makeConfig({ enabled: true, idleTimeoutMinutes: 15 });

  // 1 ms before threshold -> not eligible
  assert.equal(
    isPaneEligibleToSleep(makePane({ lastActiveAt: BASE_NOW - (15 * MINUTE - 1) }), config, BASE_NOW),
    false,
  );

  // Exactly at threshold -> eligible
  assert.equal(
    isPaneEligibleToSleep(makePane({ lastActiveAt: BASE_NOW - 15 * MINUTE }), config, BASE_NOW),
    true,
  );

  // Future timestamp (clock skew) -> not eligible
  assert.equal(
    isPaneEligibleToSleep(makePane({ lastActiveAt: BASE_NOW + 1_000 }), config, BASE_NOW),
    false,
  );

  // Manual force bypasses idle threshold
  assert.equal(
    isPaneEligibleToSleep(makePane({ lastActiveAt: BASE_NOW }), config, BASE_NOW, { force: true }),
    true,
  );

  // Disabled config blocks automatic sleep, but manual force still works
  const disabledConfig = makeConfig({ enabled: false, idleTimeoutMinutes: 15 });
  assert.equal(isPaneEligibleToSleep(makePane(), disabledConfig, BASE_NOW), false);
  assert.equal(isPaneEligibleToSleep(makePane({ lastActiveAt: BASE_NOW }), disabledConfig, BASE_NOW, { force: true }), true);

  // Invalid / non-positive timeout or non-finite timestamps fail closed
  assert.equal(
    isPaneEligibleToSleep(makePane(), makeConfig({ idleTimeoutMinutes: 0 }), BASE_NOW),
    false,
  );
  assert.equal(
    isPaneEligibleToSleep(makePane(), makeConfig({ idleTimeoutMinutes: -5 }), BASE_NOW),
    false,
  );
  assert.equal(
    isPaneEligibleToSleep(makePane(), makeConfig({ idleTimeoutMinutes: Number.NaN }), BASE_NOW),
    false,
  );
  assert.equal(
    isPaneEligibleToSleep(makePane({ lastActiveAt: Number.NaN }), config, BASE_NOW),
    false,
  );
});

test('selectPanesToSleep filters, deduplicates, and sorts oldest-idle first without mutating input', () => {
  const config = makeConfig({ idleTimeoutMinutes: 10, excludedDomains: ['docs.google.com'] });
  const panes: SleepCandidatePane[] = [
    makePane({ paneId: 'recent', lastActiveAt: BASE_NOW - 5 * MINUTE }),
    makePane({ paneId: 'idle-mid', lastActiveAt: BASE_NOW - 15 * MINUTE }),
    makePane({ paneId: 'excluded', url: 'https://docs.google.com/d/1', lastActiveAt: BASE_NOW - 60 * MINUTE }),
    makePane({ paneId: 'idle-oldest', lastActiveAt: BASE_NOW - 45 * MINUTE }),
    makePane({ paneId: 'idle-tie-a', lastActiveAt: BASE_NOW - 20 * MINUTE }),
    makePane({ paneId: 'idle-tie-b', lastActiveAt: BASE_NOW - 20 * MINUTE }),
    makePane({ paneId: 'idle-oldest', lastActiveAt: BASE_NOW - 50 * MINUTE }), // duplicate paneId
    makePane({ paneId: 'active', isActivePane: true, lastActiveAt: BASE_NOW - 90 * MINUTE }),
  ];
  const originalOrder = panes.map((p) => p.paneId);

  const selected = selectPanesToSleep(panes, config, BASE_NOW);
  assert.deepEqual(
    selected.map((p) => p.paneId),
    ['idle-oldest', 'idle-tie-a', 'idle-tie-b', 'idle-mid'],
  );
  assert.deepEqual(
    panes.map((p) => p.paneId),
    originalOrder,
    'input array order must not be mutated',
  );

  // Force mode includes the recently active non-active pane too
  const forced = selectPanesToSleep(panes, makeConfig({ enabled: false }), BASE_NOW, { force: true });
  assert.equal(forced.some((p) => p.paneId === 'recent'), true);
  assert.equal(forced.some((p) => p.paneId === 'active'), false);
});

test('MemorySaverScheduler sweeps periodically using injected clock and timer with clean lifecycle', () => {
  let now = BASE_NOW;
  const timer = new FakeTimer(0); // Start at falsy handle 0 to verify handle bookkeeping!
  const sleptBatches: string[][] = [];

  const panes: SleepCandidatePane[] = [
    makePane({ paneId: 'p-active', isActivePane: true, isVisibleInActiveTab: true, lastActiveAt: BASE_NOW }),
    makePane({ paneId: 'p-bg-1', lastActiveAt: BASE_NOW - 5 * MINUTE }),
    makePane({ paneId: 'p-bg-2', lastActiveAt: BASE_NOW - 10 * MINUTE }),
  ];

  const scheduler = new MemorySaverScheduler({
    config: makeConfig({ enabled: true, idleTimeoutMinutes: 15 }),
    getCandidatePanes: () => panes,
    onSleepPanes: (paneIds) => {
      sleptBatches.push(paneIds);
      for (const id of paneIds) {
        const target = panes.find((p) => p.paneId === id);
        if (target) target.isSleeping = true;
      }
    },
    sweepIntervalMs: 30_000,
    now: () => now,
    timer,
  });

  assert.equal(scheduler.getSweepIntervalMs(), 30_000);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.isStarted(), false);

  // Starting twice is idempotent and creates only one timer.
  scheduler.start();
  scheduler.start();
  assert.equal(scheduler.isRunning(), true);
  assert.equal(scheduler.isStarted(), true);
  assert.equal(timer.active.size, 1);
  assert.equal(timer.setCount, 1);

  // First tick at BASE_NOW: neither background pane has reached 15 minutes idle yet.
  timer.tickAll();
  assert.deepEqual(sleptBatches, []);

  // Advance 5 minutes -> p-bg-2 hits 15 minutes idle, p-bg-1 is at 10 minutes.
  now += 5 * MINUTE;
  timer.tickAll();
  assert.deepEqual(sleptBatches, [['p-bg-2']]);

  // Tick again at same timestamp -> p-bg-2 is already sleeping, so callback is not invoked.
  timer.tickAll();
  assert.deepEqual(sleptBatches, [['p-bg-2']]);

  // Advance another 5 minutes -> p-bg-1 hits 15 minutes idle.
  now += 5 * MINUTE;
  timer.tickAll();
  assert.deepEqual(sleptBatches, [['p-bg-2'], ['p-bg-1']]);

  // Stop clears the falsy handle (0) cleanly and is idempotent.
  scheduler.stop();
  scheduler.stop();
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.isStarted(), false);
  assert.equal(timer.active.size, 0);
  assert.equal(timer.clearCount, 1);

  // Restarting after stop works cleanly.
  scheduler.start();
  assert.equal(scheduler.isRunning(), true);
  assert.equal(timer.active.size, 1);

  // Dispose tears down the timer and prevents any future start/update/sweep.
  scheduler.dispose();
  scheduler.dispose();
  assert.equal(scheduler.isDisposed(), true);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.isStarted(), false);
  assert.equal(timer.active.size, 0);

  scheduler.start();
  scheduler.updateConfig(makeConfig({ enabled: true, idleTimeoutMinutes: 1 }));
  assert.equal(timer.active.size, 0);
  assert.deepEqual(scheduler.sweepNow({ force: true }), []);
});

test('MemorySaverScheduler updateConfig toggles timers, isolates config mutations, and guards re-entrancy', () => {
  const timer = new FakeTimer();
  const slept: string[][] = [];
  const externalConfig = makeConfig({ enabled: false, idleTimeoutMinutes: 20, excludedDomains: ['example.com'] });
  const panes: SleepCandidatePane[] = [
    makePane({ paneId: 'p1', url: 'https://example.com/a', lastActiveAt: BASE_NOW - 30 * MINUTE }),
    makePane({ paneId: 'p2', url: 'https://mozilla.org', lastActiveAt: BASE_NOW - 12 * MINUTE }),
  ];

  let scheduler!: MemorySaverScheduler;
  scheduler = new MemorySaverScheduler({
    config: externalConfig,
    getCandidatePanes: () => panes,
    onSleepPanes: (paneIds) => {
      slept.push(paneIds);
      // Attempt synchronous re-entrant sweep; must be ignored cleanly.
      assert.deepEqual(scheduler.sweepNow(), []);
    },
    now: () => BASE_NOW,
    timer,
  });

  // Mutating the caller's config object/array does not affect scheduler state.
  externalConfig.enabled = true;
  externalConfig.excludedDomains.push('mozilla.org');
  assert.equal(scheduler.getConfig().enabled, false);
  assert.deepEqual(scheduler.getConfig().excludedDomains, ['example.com']);

  // Starting while disabled arms zero timers.
  scheduler.start();
  assert.equal(scheduler.isStarted(), true);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(timer.active.size, 0);
  assert.deepEqual(scheduler.sweepNow(), []);

  // Force sweep still works while disabled, respecting excludedDomains.
  assert.deepEqual(scheduler.sweepNow({ force: true }), ['p2']);
  assert.deepEqual(slept, [['p2']]);

  // Enabling via updateConfig arms the timer automatically because scheduler was started.
  scheduler.updateConfig(makeConfig({ enabled: true, idleTimeoutMinutes: 10, excludedDomains: [] }));
  assert.equal(scheduler.isRunning(), true);
  assert.equal(timer.active.size, 1);

  // Tick now sleeps both p1 (excludedDomains cleared) and p2 (idle 12m >= 10m).
  timer.tickAll();
  assert.deepEqual(slept, [['p2'], ['p1', 'p2']]);

  // Disabling via updateConfig clears the timer immediately.
  scheduler.updateConfig(makeConfig({ enabled: false, idleTimeoutMinutes: 10 }));
  assert.equal(scheduler.isRunning(), false);
  assert.equal(timer.active.size, 0);

  // Stopping then re-enabling via updateConfig does NOT auto-start the timer.
  scheduler.stop();
  scheduler.updateConfig(makeConfig({ enabled: true, idleTimeoutMinutes: 10 }));
  assert.equal(scheduler.isRunning(), false);
  assert.equal(timer.active.size, 0);

  scheduler.dispose();
  assert.equal(timer.active.size, 0);
});

test('MemorySaverScheduler defaults and real-timer dispose leave zero dangling timers', async () => {
  assert.equal(DEFAULT_MEMORY_SAVER_CONFIG.enabled, false);
  assert.equal(DEFAULT_MEMORY_SAVER_CONFIG.idleTimeoutMinutes, 30);
  assert.equal(DEFAULT_MEMORY_SAVER_CONFIG.neverSleepPinned, true);
  assert.equal(DEFAULT_MEMORY_SAVER_CONFIG.neverSleepAudible, true);
  assert.equal(DEFAULT_MEMORY_SAVER_SWEEP_INTERVAL_MS, 60_000);

  const calls: string[][] = [];
  const pane = makePane({ paneId: 'real-timer-pane', lastActiveAt: Date.now() - 60 * MINUTE });
  const scheduler = new MemorySaverScheduler({
    config: makeConfig({ enabled: true, idleTimeoutMinutes: 5 }),
    getCandidatePanes: () => [pane],
    onSleepPanes: (ids) => {
      calls.push(ids);
      pane.isSleeping = true;
    },
    sweepIntervalMs: 10,
  });

  scheduler.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  scheduler.dispose();

  assert.deepEqual(calls, [['real-timer-pane']]);
  assert.equal(scheduler.isRunning(), false);
  assert.equal(scheduler.isDisposed(), true);
});
