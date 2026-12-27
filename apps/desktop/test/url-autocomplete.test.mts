import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as ContractModule from '../src/shared/contract';
import type * as BrowsingStoreModule from '../src/main/storage/browsing-store';
import type * as UrlModule from '../src/main/url';
import type * as TopPopoverModule from '../src/main/top-popover-window';
import type * as PathsModule from '../src/main/paths';

import {
  AUTOCOMPLETE_ANCHOR_GAP,
  AUTOCOMPLETE_EDGE_MARGIN,
  AUTOCOMPLETE_PANE_INSET,
  computeAutocompleteStyle,
  resolveReliableAutocompleteViewport,
} from '../../../packages/ui/src/shell/autocomplete-layout.ts';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const SHELL_UI_DIR = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'shell');

class FakeWebContents extends EventEmitter {
  destroyed = false;
  focusCalls = 0;
  sentMessages: Array<{ channel: string; args: unknown[] }> = [];

  isDestroyed(): boolean {
    return this.destroyed;
  }

  focus(): void {
    this.focusCalls += 1;
  }

  setUserAgent(_ua: string): void {}

  loadURL(_url: string): Promise<void> {
    return Promise.resolve();
  }

  loadFile(_file: string, _opts?: unknown): Promise<void> {
    return Promise.resolve();
  }

  send(channel: string, ...args: unknown[]): void {
    this.sentMessages.push({ channel, args });
  }

  close(): void {
    this.destroyed = true;
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  bounds: ContractModule.Rect = { x: 0, y: 0, width: 0, height: 0 };

  setBounds(rect: ContractModule.Rect): void {
    this.bounds = { ...rect };
  }

  setBackgroundColor(_color: string): void {}
}

const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalModuleLoad = moduleInternals._load;
moduleInternals._load = function patchedLoad(
  request: string,
  parent: unknown,
  isMain: boolean,
): unknown {
  if (request === 'electron') {
    return {
      WebContentsView: FakeWebContentsView,
      app: {
        isPackaged: false,
        getPath: () => '/tmp',
        getAppPath: () => process.cwd(),
      },
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const topPopoverMod = require('../dist/main/top-popover-window.js') as typeof TopPopoverModule;
const browsingStoreMod = require(
  '../dist/main/storage/browsing-store.js',
) as typeof BrowsingStoreModule;
const pathsMod = require('../dist/main/paths.js') as typeof PathsModule;
const urlMod = require('../dist/main/url.js') as typeof UrlModule;

function makeBaseSnapshot(
  overrides: Partial<ContractModule.WorkspaceSnapshot> = {},
): ContractModule.WorkspaceSnapshot {
  return {
    tabBarMode: 'top',
    sidebarWidth: 220,
    windowFocused: true,
    windowSize: { width: 1440, height: 900 },
    workspaceRect: { x: 0, y: 38, width: 1440, height: 862 },
    topBarRect: { x: 0, y: 0, width: 1440, height: 38 },
    sidebarRect: { x: 0, y: 0, width: 0, height: 0 },
    activeTabId: 'tab-1',
    tabs: [
      {
        id: 'tab-1',
        title: 'Home',
        paneCount: 1,
        isActive: true,
      },
    ],
    panes: [
      {
        id: 'pane-1',
        title: 'Example',
        url: 'https://example.com',
        rect: { x: 8, y: 46, width: 1424, height: 846 },
        headerRect: { x: 8, y: 46, width: 1424, height: 28 },
        contentRect: { x: 8, y: 74, width: 1424, height: 818 },
        isActive: true,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
      },
    ],
    floatingPanes: [],
    gutters: [],
    activePaneId: 'pane-1',
    topPopover: { kind: 'none' },
    hoveredLinkUrl: null,
    pendingPermission: null,
    pendingHttpAuth: null,
    toasts: [],
    ...overrides,
  };
}

function makeFakeHostWindow(bounds: ContractModule.Rect) {
  const children: unknown[] = [];
  return {
    children,
    isDestroyed: () => false,
    getContentBounds: () => ({ ...bounds }),
    contentView: {
      addChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
        children.push(view);
      },
      removeChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
  };
}

test('TopPopoverState carries synced selectedIndex and suggestions identically across contract, bridge-types, and window-manager IPC', () => {
  const contractSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'shared', 'contract.ts'),
    'utf8',
  );
  const bridgeTypesSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages', 'ui', 'src', 'bridge-types.ts'),
    'utf8',
  );
  const windowManagerSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );

  for (const [label, src] of [
    ['apps/desktop/src/shared/contract.ts', contractSrc],
    ['packages/ui/src/bridge-types.ts', bridgeTypesSrc],
  ]) {
    assert.match(
      src,
      /interface TopPopoverState[\s\S]*?selectedIndex\?:\s*number;/,
      `${label} TopPopoverState must declare selectedIndex?: number`,
    );
    assert.match(
      src,
      /interface TopPopoverState[\s\S]*?suggestions\?:\s*UrlSuggestion\[\];/,
      `${label} TopPopoverState must declare suggestions?: UrlSuggestion[]`,
    );
  }

  assert.match(
    windowManagerSrc,
    /sanitizeOptionalUrlSuggestions/,
    'window-manager.ts must sanitize suggestions in openTopPopover IPC',
  );
  assert.match(
    windowManagerSrc,
    /selectedIndex\s*!==\s*undefined\s*\?\s*\{\s*selectedIndex\s*\}/,
    'window-manager.ts must forward selectedIndex in openTopPopover IPC',
  );
});

test('URL autocomplete keeps coordinator mounted across edit state and defers blur cancellation so #top-popover clicks never race-kill', () => {
  const paneHeaderSrc = fs.readFileSync(path.join(SHELL_UI_DIR, 'PaneHeader.tsx'), 'utf8');
  const floatingIslandSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'FloatingPaneIsland.tsx'),
    'utf8',
  );
  const coordinatorSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'UrlAutocompletePopover.tsx'),
    'utf8',
  );
  const topPopoverHostSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'TopPopoverHost.tsx'),
    'utf8',
  );

  // Both headers must defer blur cancellation when top-layer autocomplete is active
  // and pass onExternalClose so Escape / backdrop / suggestion clicks exit editing cleanly.
  for (const [name, src] of [
    ['PaneHeader.tsx', paneHeaderSrc],
    ['FloatingPaneIsland.tsx', floatingIslandSrc],
  ]) {
    assert.match(
      src,
      /onBlur=\{handleInputBlur\}/,
      `${name} must use deferred handleInputBlur instead of synchronous cancelUrl on blur`,
    );
    assert.match(
      src,
      /onExternalClose=\{\(\) => cancelUrl\(false\)\}/,
      `${name} must wire onExternalClose on UrlAutocompletePopover`,
    );
  }

  // Coordinator must sync both selectedIndex and suggestions into openTopPopover.
  assert.match(
    coordinatorSrc,
    /openTopPopover\(\{[\s\S]*?selectedIndex,[\s\S]*?suggestions(?::\s*currentSuggestions)?,/,
    'UrlAutocompletePopover must sync selectedIndex and suggestions into #top-popover',
  );

  // TopUrlAutocompletePopover must activate on primary pointerdown (zero blur-before-click drop),
  // deduplicate against onClick, and must not render legacy footer or badge slop.
  assert.match(
    topPopoverHostSrc,
    /onPointerDown=\{\(event\)\s*=>\s*\{[\s\S]*?event\.preventDefault\(\);[\s\S]*?activateSuggestion\(item\);/,
    'TopUrlAutocompletePopover must activate suggestions on primary pointerdown',
  );
  assert.doesNotMatch(
    topPopoverHostSrc,
    /url-ac__footer/,
    'TopUrlAutocompletePopover must not render the legacy keyboard-hint footer bar',
  );
  assert.doesNotMatch(
    topPopoverHostSrc,
    /url-ac__badge/,
    'TopUrlAutocompletePopover must not render bloated pill badge capsules',
  );
});

test('TopPopoverController mounts url-autocomplete with synced suggestions & selectedIndex, updates in place, and detaches cleanly', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  const sampleSuggestions: ContractModule.UrlSuggestion[] = [
    {
      id: 'hist:hn',
      kind: 'history',
      title: 'Hacker News',
      url: 'https://news.ycombinator.com/',
    },
    {
      id: 'tab:yt',
      kind: 'tab',
      title: 'YouTube',
      url: 'https://www.youtube.com/',
      tabId: 'tab-yt',
    },
  ];

  const openSnap = makeBaseSnapshot({
    topPopover: {
      kind: 'url-autocomplete',
      paneId: 'pane-1',
      anchorRect: { x: 40, y: 46, width: 640, height: 22 },
      placement: 'below',
      query: 'hacker',
      selectedIndex: -1,
      suggestions: sampleSuggestions,
    },
  });

  assert.equal(ctrl.syncActiveState(openSnap), true);
  assert.equal(ctrl.isMounted(), true);
  assert.equal(hostWin.children.length, 1);
  const mountedView = ctrl.getView();
  assert.ok(mountedView);

  const wc = ctrl.getWebContents() as unknown as FakeWebContents;
  wc.emit('did-finish-load');

  // Updating selectedIndex (ArrowDown) must keep the exact same view mounted without churn.
  const arrowDownSnap = makeBaseSnapshot({
    topPopover: {
      ...openSnap.topPopover!,
      selectedIndex: 0,
    },
  });
  assert.equal(ctrl.syncActiveState(arrowDownSnap), true);
  assert.equal(ctrl.getView(), mountedView);
  assert.equal(hostWin.children.length, 1);
  assert.equal(wc.focusCalls, 0, 'url-autocomplete must never steal native focus from URL input');
  const lastPushed = wc.sentMessages.at(-1)?.args[0] as ContractModule.WorkspaceSnapshot | undefined;
  assert.equal(lastPushed?.topPopover?.selectedIndex, 0);
  assert.equal(lastPushed?.topPopover?.suggestions?.length, 2);

  // Closing url-autocomplete detaches the view cleanly.
  const closedSnap = makeBaseSnapshot({ topPopover: { kind: 'none' } });
  assert.equal(ctrl.syncActiveState(closedSnap), false);
  assert.equal(ctrl.isMounted(), false);
  assert.equal(hostWin.children.length, 0);

  ctrl.dispose();
});

test('BrowsingStore.querySuggestions emits unique IDs for multi-pane inactive tabs, deduplicates URLs, and ranks prefix matches above scattered fuzzy hits', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-url-ac-test-'));
  try {
    const now = 1_750_000_000_000;
    const store = new browsingStoreMod.BrowsingStore({
      dataDir: tempDir,
      autoBindBeforeQuit: false,
      now: () => now,
    });

    // Seed high-frecency pages from an inactive multi-pane tab ("Bebacaan")
    // plus older Netflix history entries.
    for (let i = 0; i < 12; i += 1) {
      store.recordVisit({
        url: 'https://github.com/resarytrew/bookworm',
        title:
          'GitHub - resarytrew/bookworm: Bookworm is a 3D PDF reader with realistic page turning effect',
        visitedAt: now - 5 * 60_000,
      });
      store.recordVisit({
        url: 'https://news.ycombinator.com/',
        title: 'Hacker News',
        visitedAt: now - 3 * 60_000,
      });
    }
    store.recordVisit({
      url: 'https://www.netflix.com/',
      title: 'Netflix',
      visitedAt: now - 3 * 24 * 3_600_000,
    });
    store.recordVisit({
      url: 'https://www.netflix.com/jp/',
      title: 'Netflix Japan - Watch TV Shows Online, Watch Movies Online',
      visitedAt: now - 4 * 24 * 3_600_000,
    });

    // Inactive tab with multiple panes sharing the exact same tabId, plus a duplicate URL pane.
    const openTargets: BrowsingStoreModule.OpenSuggestionTarget[] = [
      {
        kind: 'open-tab',
        tabId: 'tab-bebacaan',
        paneId: 'pane-gh',
        url: 'https://github.com/resarytrew/bookworm',
        title:
          'GitHub - resarytrew/bookworm: Bookworm is a 3D PDF reader with realistic page turning effect',
      },
      {
        kind: 'open-tab',
        tabId: 'tab-bebacaan',
        paneId: 'pane-hn',
        url: 'https://news.ycombinator.com/',
        title: 'Hacker News',
      },
      {
        kind: 'open-tab',
        tabId: 'tab-bebacaan',
        paneId: 'pane-hn-dup',
        url: 'https://news.ycombinator.com',
        title: 'Hacker News Duplicate',
      },
      {
        kind: 'open-tab',
        tabId: 'tab-bebacaan',
        paneId: 'pane-nyt',
        url: 'https://www.nytimes.com/',
        title: 'New York Times',
      },
    ];

    // 1. Query "n": multiple panes in the same inactive tab must ALL have unique IDs,
    //    and duplicate open URLs (with/without trailing slash) must be collapsed.
    const nHits = store.querySuggestions('n', openTargets, 8, { now });
    const nIds = nHits.map((item) => item.id);
    assert.equal(
      new Set(nIds).size,
      nIds.length,
      `expected strictly unique suggestion IDs for "n", got: ${JSON.stringify(nIds)}`,
    );
    assert.equal(
      nHits.filter((item) => item.url.includes('news.ycombinator.com')).length,
      1,
      'duplicate open target URLs must be deduplicated',
    );
    assert.ok(nHits.length <= 8);

    // 2. Query "net": exact prefix matches (Netflix, Netflix Japan) must rank first,
    //    and scattered interior-letter accidents (news.ycombinator.com, turning effect)
    //    must not outrank or pollute prefix matches.
    const netHits = store.querySuggestions('net', openTargets, 8, { now });
    assert.ok(netHits.length >= 2, 'expected Netflix history entries for "net"');
    assert.equal(netHits[0]!.url, 'https://www.netflix.com/');
    assert.equal(netHits[1]!.url, 'https://www.netflix.com/jp/');
    assert.equal(
      netHits.some((item) => item.url.includes('news.ycombinator.com')),
      false,
      'scattered interior-letter match news.ycombinator.com must not match "net"',
    );
    assert.equal(
      netHits.some((item) => item.url.includes('github.com/resarytrew/bookworm')),
      false,
      'scattered interior-letter match in bookworm title must not match "net"',
    );

    // 3. Word-boundary initials like "hn" still match Hacker News cleanly.
    const hnHits = store.querySuggestions('hn', openTargets, 5, { now });
    assert.ok(
      hnHits.some((item) => item.url === 'https://news.ycombinator.com/'),
      'word-boundary initials "hn" should still match Hacker News',
    );

    store.dispose({ flush: false });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('placeOptInSearchSuggestion ranks recommendation-first with opt-in search at index 1, search fallback at index 0 when 0 match, and caps to 8', () => {
  const recs: ContractModule.UrlSuggestion[] = Array.from({ length: 10 }, (_, i) => ({
    id: `hist:${i}`,
    kind: 'history',
    title: `Rec ${i}`,
    url: `https://example${i}.com/`,
    score: 100 - i,
  }));
  const searchEntry: ContractModule.UrlSuggestion = {
    id: 'search:youtu',
    kind: 'search',
    title: 'youtu',
    url: 'https://www.google.com/search?q=youtu',
    badge: 'Google Search',
    score: -10,
  };

  // >= 1 recommendation: index 0 = top rec, index 1 = opt-in search, index 2..7 = remaining recs (8 total).
  const withRecs = urlMod.placeOptInSearchSuggestion(recs, searchEntry, 8);
  assert.equal(withRecs.length, 8);
  assert.equal(withRecs[0]?.id, 'hist:0');
  assert.equal(withRecs[1]?.id, 'search:youtu');
  assert.equal(withRecs[1]?.kind, 'search');
  assert.equal(withRecs[2]?.id, 'hist:1');
  assert.equal(withRecs[7]?.id, 'hist:6');

  // Exactly 1 recommendation: [rec0, search].
  const singleRec = urlMod.placeOptInSearchSuggestion([recs[0]!], searchEntry, 8);
  assert.equal(singleRec.length, 2);
  assert.equal(singleRec[0]?.id, 'hist:0');
  assert.equal(singleRec[1]?.id, 'search:youtu');

  // 0 recommendations: [search] at index 0 so Return searches as usual.
  const zeroRecs = urlMod.placeOptInSearchSuggestion([], searchEntry, 8);
  assert.equal(zeroRecs.length, 1);
  assert.equal(zeroRecs[0]?.id, 'search:youtu');

  // Empty/untouched query (searchSuggestion = null): no search row, capped at 8.
  const emptyQuery = urlMod.placeOptInSearchSuggestion(recs, null, 8);
  assert.equal(emptyQuery.length, 8);
  assert.equal(emptyQuery.some((item) => item.kind === 'search'), false);
  assert.equal(emptyQuery[0]?.id, 'hist:0');

  // formatSearchEngineLabel covers all presets cleanly.
  assert.equal(urlMod.formatSearchEngineLabel('google'), 'Google Search');
  assert.equal(urlMod.formatSearchEngineLabel('duckduckgo'), 'DuckDuckGo Search');
  assert.equal(urlMod.formatSearchEngineLabel('kagi'), 'Kagi Search');
  assert.equal(urlMod.formatSearchEngineLabel('brave'), 'Brave Search');
  assert.equal(urlMod.formatSearchEngineLabel('perplexity'), 'Perplexity Search');
  assert.equal(urlMod.formatSearchEngineLabel('custom'), 'Web Search');
  assert.equal(urlMod.formatSearchEngineLabel(undefined), 'Google Search');
});

test('computeInlineUrlCompletion handles host, host+path, casing, scheme, and non-completable edge cases', () => {
  // Bare host prefix (matches screenshot: youtu -> youtube.com)
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtu', 'https://www.youtube.com/', 'tab'),
    'youtube.com',
  );
  // Preserves user's typed prefix casing
  assert.equal(
    urlMod.computeInlineUrlCompletion('YouTu', 'https://www.youtube.com/', 'tab'),
    'YouTube.com',
  );
  // Bare host prefix on deep URL completes host cleanly
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtu', 'https://www.youtube.com/watch?v=123', 'history'),
    'youtube.com',
  );
  // Host + path prefix completes full host+path
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtube.com/wa', 'https://www.youtube.com/watch?v=123', 'history'),
    'youtube.com/watch?v=123',
  );
  // Explicit www. prefix
  assert.equal(
    urlMod.computeInlineUrlCompletion('www.youtu', 'https://www.youtube.com/', 'bookmark'),
    'www.youtube.com',
  );
  // Explicit scheme prefix
  assert.equal(
    urlMod.computeInlineUrlCompletion('https://youtu', 'https://www.youtube.com/', 'history'),
    'https://youtube.com',
  );
  // Exact full match needs no suffix
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtube.com', 'https://www.youtube.com/', 'tab'),
    null,
  );
  // Whitespace query never inline-completes
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtube music', 'https://www.youtube.com/', 'history'),
    null,
  );
  // Search row never inline-completes
  assert.equal(
    urlMod.computeInlineUrlCompletion('youtu', 'https://www.google.com/search?q=youtu', 'search'),
    null,
  );
  // Mid-host substring is not a prefix
  assert.equal(
    urlMod.computeInlineUrlCompletion('tube', 'https://www.youtube.com/', 'tab'),
    null,
  );
  // Non-http(s) URL never inline-completes
  assert.equal(
    urlMod.computeInlineUrlCompletion('about', 'about:blank', 'pane'),
    null,
  );
});

test('omnibox parity & blank new tab/pane auto-focus wiring hold across desktop main and UI shell', () => {
  const windowManagerSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );
  const floatingHeaderSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'floating-header.ts'),
    'utf8',
  );
  const commandBarWindowSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'command-bar-window.ts'),
    'utf8',
  );
  const paneHeaderSrc = fs.readFileSync(path.join(SHELL_UI_DIR, 'PaneHeader.tsx'), 'utf8');
  const floatingIslandSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'FloatingPaneIsland.tsx'),
    'utf8',
  );
  const coordinatorSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'UrlAutocompletePopover.tsx'),
    'utf8',
  );
  const mockBridgeSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages', 'ui', 'src', 'mockBridge.ts'),
    'utf8',
  );

  // All three suggestion producers use recommendation-first + index-1 opt-in search placement.
  assert.match(
    windowManagerSrc,
    /placeOptInSearchSuggestion\(results,\s*searchSuggestion,\s*8\)/,
    'MainWindow.queryUrlSuggestions must use placeOptInSearchSuggestion',
  );
  assert.match(
    coordinatorSrc,
    /placeOptInSearchSuggestion\(results,\s*searchSuggestion,\s*MAX_URL_SUGGESTIONS\)/,
    'buildLocalUrlSuggestions must use placeOptInSearchSuggestion',
  );
  assert.match(
    mockBridgeSrc,
    /return \[results\[0\]!,\s*searchSuggestion,\s*\.\.\.results\.slice\(1,\s*7\)\];/,
    'buildMockUrlSuggestions must place opt-in search at index 1 when >= 1 recommendation matches',
  );

  // Both tiled/auto-hide PaneHeader and FloatingPaneIsland share useOmniboxInput.
  assert.match(paneHeaderSrc, /useOmniboxInput\(/, 'PaneHeader must use shared useOmniboxInput hook');
  assert.match(
    floatingIslandSrc,
    /useOmniboxInput\(/,
    'FloatingPaneIsland must use shared useOmniboxInput hook',
  );
  assert.match(
    coordinatorSrc,
    /input\.setSelectionRange\(typedQuery\.length,\s*inlineCompletion\.length\)/,
    'useOmniboxInput must select inline completion suffix with setSelectionRange',
  );

  // Blank new tab / split pane auto-focus suppresses pane focus-steal and guards unfocused windows.
  assert.match(
    windowManagerSrc,
    /suppressAutoFocusNewPane\s*=\s*true/,
    'MainWindow must suppress isNewlyCreatedActivePane pane focus-steal when focusing address bar',
  );
  assert.match(
    windowManagerSrc,
    /if \(this\.isWindowFocused\(\)\) \{\s*try \{\s*this\.chromeView\.webContents\.focus\(\)/,
    'MainWindow.focusActiveUrlBar must guard chromeView.webContents.focus() with isWindowFocused()',
  );
  assert.match(
    floatingHeaderSrc,
    /consumePendingFocus\(\)/,
    'FloatingHeaderController must support deferred focus across animated split frame 0',
  );
  assert.match(
    commandBarWindowSrc,
    /case 'new-tab':[\s\S]{0,80}restoreFocus:\s*false/,
    'Command Bar new-tab action must not restore focus back into the blank web pane',
  );
});

test('hover selection updates use selection-only IPC without ping-pong echoes, stale-query clobber, or duplicate keys', () => {
  const topPopoverHostSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'TopPopoverHost.tsx'),
    'utf8',
  );
  const coordinatorSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'UrlAutocompletePopover.tsx'),
    'utf8',
  );
  const windowManagerSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );

  // TopUrlAutocompletePopover must deduplicate/cap suggestions and send selection-only
  // hover updates (never spreading stale `...topPopover` with full suggestions).
  assert.match(
    topPopoverHostSrc,
    /dedupeAndCapSuggestions\(rawSuggestions\)/,
    'TopUrlAutocompletePopover must defensively deduplicate and cap rendered suggestions',
  );
  assert.doesNotMatch(
    topPopoverHostSrc,
    /handleItemMouseEnter[\s\S]{0,600}\.\.\.topPopover/,
    'handleItemMouseEnter must not spread stale topPopover objects back into openTopPopover',
  );

  // Coordinator must update lastPayloadSigRef when accepting remote hover selectedIndex
  // so it never echoes openTopPopover back to main.
  assert.match(
    coordinatorSrc,
    /lastPayloadSigRef\.current\s*=\s*`\$\{lastBaseSigRef\.current\}\|\$\{remoteIdx\}`/,
    'UrlAutocompletePopover must update lastPayloadSigRef on remote selection sync to prevent IPC ping-pong',
  );

  // MainWindow.openTopPopover must preserve authoritative query/suggestions on selection-only
  // updates, reject stale-query hovers, and skip redundant refresh calls.
  assert.match(
    windowManagerSrc,
    /topPopoverStatesEqual\(this\.topPopoverState,\s*nextState\)/,
    'MainWindow.openTopPopover must short-circuit identical state updates',
  );
  assert.match(
    windowManagerSrc,
    /state\.query\s*!==\s*undefined\s*&&\s*state\.query\s*!==\s*this\.topPopoverState\.query/,
    'MainWindow.openTopPopover must drop stale-query selection updates',
  );
  assert.match(
    windowManagerSrc,
    /if\s*\(out\.length\s*>=\s*8\)\s*break;[\s\S]*?seenIds\.has\(id\)/,
    'sanitizeOptionalUrlSuggestions must cap to 8 items and deduplicate IDs',
  );
});

test('coordinator guards remote selection sync by query, uses fresh ref on resize, and deduplicates same-title same-host history', () => {
  const coordinatorSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'UrlAutocompletePopover.tsx'),
    'utf8',
  );
  const windowManagerSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );
  const topPopoverHostSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'TopPopoverHost.tsx'),
    'utf8',
  );

  assert.match(
    coordinatorSrc,
    /\(activeTopPopoverQuery \?\? ''\) === query/,
    'UrlAutocompletePopover must ignore remote hover selection updates from an earlier query',
  );
  assert.match(
    coordinatorSrc,
    /suggestions:\s*currentSuggestions/,
    'UrlAutocompletePopover syncTopPopover must pass currentSuggestions from ref so resize never re-sends stale rows',
  );
  assert.match(
    windowManagerSrc,
    /item\.kind === 'history' && thKey && seenTitleHosts\.has\(thKey\)/,
    'MainWindow.queryUrlSuggestions must collapse duplicate-title same-host history redirect pairs (e.g. netflix.com/ vs netflix.com/browse)',
  );
  assert.match(
    topPopoverHostSrc,
    /formatAutocompleteDisplayUrl\(item\.url\)/,
    'TopUrlAutocompletePopover should display concise path suffixes so distinct URLs on one host remain distinguishable',
  );
});

test('apps/desktop start and smoke scripts build @tilde/tiling-core and @tilde/ui before launching Electron', () => {
  const desktopPkg = JSON.parse(
    fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'),
  ) as { scripts: Record<string, string> };

  for (const scriptName of ['start', 'smoke'] as const) {
    const script = desktopPkg.scripts[scriptName] ?? '';
    assert.match(
      script,
      /packages\/tiling-core\s+build/,
      `apps/desktop package.json "${scriptName}" must build @tilde/tiling-core before launching Electron`,
    );
    assert.match(
      script,
      /packages\/ui\s+build/,
      `apps/desktop package.json "${scriptName}" must build @tilde/ui before launching Electron`,
    );
    assert.match(
      script,
      /tsc -p tsconfig\.json/,
      `apps/desktop package.json "${scriptName}" must compile apps/desktop before launching Electron`,
    );
  }
});

test('checkDevWorkspaceBundleFreshness detects stale or missing UI/core dist artifacts and respects HTTP TILDE_UI_URL', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-bundle-freshness-'));
  try {
    const uiSrcFile = path.join(tempRoot, 'packages/ui/src/App.tsx');
    const uiDistFile = path.join(tempRoot, 'packages/ui/dist/index.html');
    const coreSrcFile = path.join(tempRoot, 'packages/tiling-core/src/index.ts');
    const coreDistFile = path.join(tempRoot, 'packages/tiling-core/dist/index.js');

    fs.mkdirSync(path.dirname(uiSrcFile), { recursive: true });
    fs.mkdirSync(path.dirname(uiDistFile), { recursive: true });
    fs.mkdirSync(path.dirname(coreSrcFile), { recursive: true });
    fs.mkdirSync(path.dirname(coreDistFile), { recursive: true });

    fs.writeFileSync(uiSrcFile, 'export const a = 1;');
    fs.writeFileSync(uiDistFile, '<html></html>');
    fs.writeFileSync(coreSrcFile, 'export const b = 1;');
    fs.writeFileSync(coreDistFile, 'module.exports = {};');

    const tOld = new Date(1_700_000_000_000);
    const tNew = new Date(1_700_000_010_000);

    // 1. Fresh dist (dist newer than src) -> empty list.
    fs.utimesSync(uiSrcFile, tOld, tOld);
    fs.utimesSync(uiDistFile, tNew, tNew);
    fs.utimesSync(coreSrcFile, tOld, tOld);
    fs.utimesSync(coreDistFile, tNew, tNew);
    assert.deepEqual(
      pathsMod.checkDevWorkspaceBundleFreshness({ repoRoot: tempRoot, uiDevUrl: '' }),
      [],
    );

    // 2. Stale @tilde/ui src newer than dist -> reports @tilde/ui only.
    fs.utimesSync(uiSrcFile, tNew, tNew);
    fs.utimesSync(uiDistFile, tOld, tOld);
    const uiStale = pathsMod.checkDevWorkspaceBundleFreshness({
      repoRoot: tempRoot,
      uiDevUrl: '',
    });
    assert.equal(uiStale.length, 1);
    assert.equal(uiStale[0]!.packageName, '@tilde/ui');
    assert.match(pathsMod.formatStaleBundleWarning(uiStale), /@tilde\/ui/);

    // 3. HTTP Vite dev server skips static @tilde/ui dist staleness check.
    assert.deepEqual(
      pathsMod.checkDevWorkspaceBundleFreshness({
        repoRoot: tempRoot,
        uiDevUrl: 'http://localhost:5173',
      }),
      [],
    );

    // 4. Missing @tilde/tiling-core dist -> reports both missing core and stale ui.
    fs.unlinkSync(coreDistFile);
    const bothStale = pathsMod.checkDevWorkspaceBundleFreshness({
      repoRoot: tempRoot,
      uiDevUrl: '',
    });
    assert.deepEqual(
      bothStale.map((entry) => entry.packageName).sort(),
      ['@tilde/tiling-core', '@tilde/ui'],
    );
    assert.equal(
      bothStale.find((entry) => entry.packageName === '@tilde/tiling-core')?.distMtimeMs,
      null,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('computeAutocompleteStyle spans wide panes without 680px cap and aligns symmetrically inside pane rim', () => {
  const widePane = {
    id: 'pane-wide',
    rect: { x: 232, y: 52, width: 1200, height: 840 },
    headerRect: { x: 232, y: 52, width: 1200, height: 28 },
  };
  const style = computeAutocompleteStyle({
    targetPane: widePane,
    floatingHeader: null,
    // Stale mid-animation anchorRect must be ignored when targetPane is present.
    anchorRect: { x: 1180, y: 860, width: 120, height: 22 },
    workspaceRect: { x: 224, y: 44, width: 1216, height: 856 },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
  });

  assert.equal(style.left, widePane.rect.x + AUTOCOMPLETE_PANE_INSET);
  assert.equal(style.width, widePane.rect.width - AUTOCOMPLETE_PANE_INSET * 2);
  assert.ok(style.width > 680, `expected wide pane dropdown > 680px, got ${style.width}`);
  assert.equal(
    style.top,
    widePane.headerRect.y + widePane.headerRect.height + AUTOCOMPLETE_ANCHOR_GAP,
  );
  assert.equal(style.bottom, undefined);
});

test('computeAutocompleteStyle keeps narrow split panes usable and clamped within viewport', () => {
  const narrowRightPane = {
    id: 'pane-narrow',
    rect: { x: 1212, y: 52, width: 220, height: 840 },
    headerRect: { x: 1212, y: 52, width: 220, height: 28 },
  };
  const style = computeAutocompleteStyle({
    targetPane: narrowRightPane,
    floatingHeader: null,
    workspaceRect: { x: 0, y: 44, width: 1440, height: 856 },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
  });

  assert.equal(style.width, 280);
  assert.ok(style.left >= AUTOCOMPLETE_EDGE_MARGIN);
  assert.ok(
    style.left + style.width <= 1440 - AUTOCOMPLETE_EDGE_MARGIN,
    `expected dropdown right edge <= ${1440 - AUTOCOMPLETE_EDGE_MARGIN}, got ${style.left + style.width}`,
  );
  assert.equal(style.top, 84);
  assert.equal(style.bottom, undefined);
});

test('computeAutocompleteStyle anchors cleanly under pinned, auto-hide floatingHeader, and floating pane headers', () => {
  const tiledPane = {
    id: 'pane-1',
    rect: { x: 8, y: 52, width: 1424, height: 840 },
    headerRect: { x: 8, y: 52, width: 1424, height: 28 },
  };

  // Auto-hide header active for this pane -> anchors beneath floatingHeader bottom.
  const autoHideStyle = computeAutocompleteStyle({
    targetPane: tiledPane,
    floatingHeader: {
      paneId: 'pane-1',
      rect: { x: 9, y: 53, width: 1422, height: 28 },
      visible: true,
    },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
  });
  assert.equal(autoHideStyle.top, 53 + 28 + AUTOCOMPLETE_ANCHOR_GAP);
  assert.equal(autoHideStyle.left, 8 + AUTOCOMPLETE_PANE_INSET);
  assert.equal(autoHideStyle.width, 1424 - AUTOCOMPLETE_PANE_INSET * 2);
  assert.equal(autoHideStyle.bottom, undefined);

  // Floating pane -> ignores floatingHeader belonging to a different tiled pane.
  const floatingPane = {
    id: 'pane-float',
    rect: { x: 260, y: 140, width: 780, height: 420 },
    headerRect: { x: 260, y: 140, width: 780, height: 28 },
  };
  const floatingStyle = computeAutocompleteStyle({
    targetPane: floatingPane,
    floatingHeader: {
      paneId: 'pane-1',
      rect: { x: 9, y: 53, width: 1422, height: 28 },
      visible: true,
    },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
  });
  assert.equal(floatingStyle.top, 140 + 28 + AUTOCOMPLETE_ANCHOR_GAP);
  assert.equal(floatingStyle.left, 260 + AUTOCOMPLETE_PANE_INSET);
  assert.equal(floatingStyle.width, 780 - AUTOCOMPLETE_PANE_INSET * 2);
  assert.equal(floatingStyle.bottom, undefined);
});

test('computeAutocompleteStyle never falsely flips to bottom on detached 0x0 or stale compact viewports', () => {
  const topPane = {
    id: 'pane-top',
    rect: { x: 8, y: 52, width: 1424, height: 840 },
    headerRect: { x: 8, y: 52, width: 1424, height: 28 },
  };

  // Detached 0x0 viewport with workspaceRect / windowSize known.
  const detachedStyle = computeAutocompleteStyle({
    targetPane: topPane,
    workspaceRect: { x: 0, y: 44, width: 1440, height: 856 },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 0, height: 0 },
  });
  assert.equal(detachedStyle.top, 84);
  assert.equal(detachedStyle.bottom, undefined);
  assert.equal(detachedStyle.width, 1412);

  // Detached 0x0 viewport even with no workspaceRect / windowSize falls back safely to 1200x800.
  const resolvedFallback = resolveReliableAutocompleteViewport({ width: 0, height: 0 }, null, null);
  assert.deepEqual(resolvedFallback, { width: 1200, height: 800 });

  // Stale compact permission pill viewport (580x96) must not flip top pane dropdown to bottom.
  const staleCompactStyle = computeAutocompleteStyle({
    targetPane: topPane,
    workspaceRect: { x: 0, y: 44, width: 1440, height: 856 },
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 580, height: 96 },
  });
  assert.equal(staleCompactStyle.top, 84);
  assert.equal(staleCompactStyle.bottom, undefined);
  assert.equal(staleCompactStyle.width, 1412);
});

test('computeAutocompleteStyle flips above header for genuinely bottom-positioned floating pane', () => {
  const bottomFloatingPane = {
    id: 'pane-bottom-float',
    rect: { x: 300, y: 760, width: 720, height: 130 },
    headerRect: { x: 300, y: 760, width: 720, height: 28 },
  };
  const style = computeAutocompleteStyle({
    targetPane: bottomFloatingPane,
    windowSize: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
  });

  assert.equal(style.top, undefined);
  assert.equal(style.bottom, 900 - 760 + AUTOCOMPLETE_ANCHOR_GAP);
  assert.equal(style.left, 300 + AUTOCOMPLETE_PANE_INSET);
  assert.equal(style.width, 720 - AUTOCOMPLETE_PANE_INSET * 2);
});

test('TopPopoverController initializes non-zero host window bounds synchronously on construction', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  assert.deepEqual(ctrl.getAppliedBounds(), {
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
  });
  assert.equal(ctrl.isMounted(), false, 'view stays detached until an interactive surface activates');

  ctrl.dispose();
});
