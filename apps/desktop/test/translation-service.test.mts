import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as TranslationServiceModule from '../src/main/translation-service';
import type * as TranslationHelperModule from '../src/main/translation-helper';
import type * as SettingsStoreModule from '../src/main/storage/settings-store';
import type { PaneTranslationState } from '../src/shared/contract';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcServicePath = path.resolve(testDir, '../src/main/translation-service.ts');
const distServicePath = path.resolve(testDir, '../dist/main/translation-service.js');
const preloadPath = path.resolve(testDir, '../src/preload/pane-preload.ts');

const useDist =
  fs.existsSync(distServicePath) &&
  fs.statSync(distServicePath).mtimeMs >= fs.statSync(srcServicePath).mtimeMs;

if (!useDist && typeof registerHooks === 'function') {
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

const serviceMod = (
  useDist
    ? require(distServicePath)
    : await import(pathToFileURL(srcServicePath).href)
) as typeof TranslationServiceModule;

const helperMod = (
  useDist
    ? require(path.resolve(testDir, '../dist/main/translation-helper.js'))
    : await import(pathToFileURL(path.resolve(testDir, '../src/main/translation-helper.ts')).href)
) as typeof TranslationHelperModule;

const settingsMod = (
  useDist
    ? require(path.resolve(testDir, '../dist/main/storage/settings-store.js'))
    : await import(pathToFileURL(path.resolve(testDir, '../src/main/storage/settings-store.ts')).href)
) as typeof SettingsStoreModule;

const {
  TranslationLruCache,
  TranslationService,
  createTranslationService,
  isSameTranslationLanguage,
  normalizeTranslationCacheText,
} = serviceMod;

const { TranslationHelperError } = helperMod;
const { createSettingsStore } = settingsMod;

// ---------------------------------------------------------------------------
// Deterministic Fake Backend & Fake Pane Messenger
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RecordedTranslateCall {
  options: TranslationHelperModule.TranslateBatchOptions;
  control?: TranslationHelperModule.TranslationRequestControl;
}

class FakeTranslationBackend implements TranslationServiceModule.TranslationBackend {
  detectCalls: Array<{
    options: TranslationHelperModule.DetectLanguageOptions;
    control?: TranslationHelperModule.TranslationRequestControl;
  }> = [];
  listLanguagesCalls: Array<TranslationHelperModule.ListLanguagesOptions | undefined> = [];
  availabilityCalls: Array<TranslationHelperModule.CheckAvailabilityOptions> = [];
  prepareCalls: Array<TranslationHelperModule.PrepareLanguageOptions> = [];
  translateCalls: RecordedTranslateCall[] = [];
  cancelledScopes: Array<{ scopeId: string; reason?: string }> = [];
  cancelAllCalls: Array<string | undefined> = [];
  disposedCount = 0;

  detectImpl: (
    options: TranslationHelperModule.DetectLanguageOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ) => Promise<TranslationHelperModule.DetectLanguageResult> = async () => ({
    language: 'ja',
    confidence: 0.96,
    hypotheses: [{ language: 'ja', confidence: 0.96 }],
  });

  listLanguagesImpl: (
    options?: TranslationHelperModule.ListLanguagesOptions,
  ) => Promise<TranslationHelperModule.ListLanguagesResult> = async () => ({
    languages: [
      {
        identifier: 'en-US',
        languageCode: 'en',
        script: null,
        region: 'US',
        displayName: 'English',
        nativeName: 'English',
        statusToTarget: 'installed',
      },
      {
        identifier: 'ja-JP',
        languageCode: 'ja',
        script: null,
        region: 'JP',
        displayName: 'Japanese',
        nativeName: '日本語',
        statusToTarget: 'installed',
      },
      {
        identifier: 'ko-KR',
        languageCode: 'ko',
        script: null,
        region: 'KR',
        displayName: 'Korean',
        nativeName: '한국어',
        statusToTarget: 'supported',
      },
    ],
  });

  availabilityImpl: (
    options: TranslationHelperModule.CheckAvailabilityOptions,
  ) => Promise<TranslationHelperModule.AvailabilityResult> = async (options) => ({
    source: options.source ?? null,
    target: options.target,
    status: 'installed',
  });

  prepareImpl: (
    options: TranslationHelperModule.PrepareLanguageOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ) => Promise<TranslationHelperModule.PrepareLanguageResult> = async (options) => ({
    source: options.source,
    target: options.target,
    status: 'installed',
    prepared: true,
  });

  translateImpl: (
    options: TranslationHelperModule.TranslateBatchOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ) => Promise<TranslationHelperModule.TranslateBatchResult> = async (options) => ({
    source: options.source ?? 'ja',
    target: options.target,
    usedHeadless: true,
    translations: options.items.map((item, idx) => ({
      id: item.id ?? String(idx),
      text: `[${options.target}] ${item.text}`,
    })),
  });

  async detect(
    options: TranslationHelperModule.DetectLanguageOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ): Promise<TranslationHelperModule.DetectLanguageResult> {
    this.detectCalls.push({ options, control });
    return this.detectImpl(options, control);
  }

  async listLanguages(
    options?: TranslationHelperModule.ListLanguagesOptions,
  ): Promise<TranslationHelperModule.ListLanguagesResult> {
    this.listLanguagesCalls.push(options);
    return this.listLanguagesImpl(options);
  }

  async checkAvailability(
    options: TranslationHelperModule.CheckAvailabilityOptions,
  ): Promise<TranslationHelperModule.AvailabilityResult> {
    this.availabilityCalls.push(options);
    return this.availabilityImpl(options);
  }

  async prepare(
    options: TranslationHelperModule.PrepareLanguageOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ): Promise<TranslationHelperModule.PrepareLanguageResult> {
    this.prepareCalls.push(options);
    return this.prepareImpl(options, control);
  }

  async translate(
    options: TranslationHelperModule.TranslateBatchOptions,
    control?: TranslationHelperModule.TranslationRequestControl,
  ): Promise<TranslationHelperModule.TranslateBatchResult> {
    this.translateCalls.push({ options, control });
    return this.translateImpl(options, control);
  }

  cancelScope(scopeId: string, reason?: string): number {
    this.cancelledScopes.push({ scopeId, reason });
    return 1;
  }

  cancelAll(reason?: string): number {
    this.cancelAllCalls.push(reason);
    return 1;
  }

  dispose(): void {
    this.disposedCount += 1;
  }
}

class FakePaneMessenger implements TranslationServiceModule.PaneTranslationMessenger {
  extractSampleCalls: Array<{
    paneId: string;
    payload: TranslationServiceModule.PaneTranslationExtractSampleCommand;
  }> = [];
  startCalls: Array<{
    paneId: string;
    payload: TranslationServiceModule.PaneTranslationStartCommand;
  }> = [];
  applyBatchCalls: Array<{
    paneId: string;
    payload: TranslationServiceModule.PaneTranslationApplyBatchCommand;
  }> = [];
  setModeCalls: Array<{
    paneId: string;
    payload: TranslationServiceModule.PaneTranslationSetModeCommand;
  }> = [];
  revertCalls: Array<{
    paneId: string;
    payload: TranslationServiceModule.PaneTranslationRevertCommand;
  }> = [];

  sendExtractSample(
    paneId: string,
    payload: TranslationServiceModule.PaneTranslationExtractSampleCommand,
  ): void {
    this.extractSampleCalls.push({ paneId, payload });
  }

  sendStart(paneId: string, payload: TranslationServiceModule.PaneTranslationStartCommand): void {
    this.startCalls.push({ paneId, payload });
  }

  sendApplyBatch(
    paneId: string,
    payload: TranslationServiceModule.PaneTranslationApplyBatchCommand,
  ): void {
    this.applyBatchCalls.push({ paneId, payload });
  }

  sendSetMode(
    paneId: string,
    payload: TranslationServiceModule.PaneTranslationSetModeCommand,
  ): void {
    this.setModeCalls.push({ paneId, payload });
  }

  sendRevert(paneId: string, payload: TranslationServiceModule.PaneTranslationRevertCommand): void {
    this.revertCalls.push({ paneId, payload });
  }
}

// ---------------------------------------------------------------------------
// Architecture Guardrails
// ---------------------------------------------------------------------------

test('translation-service.ts has zero top-level Electron imports', () => {
  const source = fs.readFileSync(srcServicePath, 'utf8');
  assert.equal(/\bfrom\s+['"]electron['"]/.test(source), false);
  assert.equal(/\brequire\(\s*['"]electron['"]\s*\)/.test(source), false);
});

test('pane-preload.ts isolated translator never injects main-world scripts', () => {
  const source = fs.readFileSync(preloadPath, 'utf8');
  const startIdx = source.indexOf('function installIsolatedPageTranslator');
  assert.ok(startIdx > 0, 'installIsolatedPageTranslator should exist in pane-preload.ts');
  const translatorSection = source.slice(startIdx);
  assert.equal(translatorSection.includes('executeJavaScript'), false);
  assert.ok(translatorSection.includes("attachShadow({ mode: 'closed' })"));
  assert.ok(translatorSection.includes('IntersectionObserver'));
  assert.ok(translatorSection.includes('MutationObserver'));
});

// ---------------------------------------------------------------------------
// Bounded LRU Cache Tests
// ---------------------------------------------------------------------------

test('TranslationLruCache normalizes whitespace, isolates language pairs, and evicts LRU entries', () => {
  const cache = new TranslationLruCache({ maxEntries: 2, maxChars: 10_000 });

  assert.equal(normalizeTranslationCacheText('  Hello\n  world\t!  '), 'Hello world !');

  cache.set('ja-JP', 'en-US', '  こんにちは   世界  ', 'Hello world');
  cache.set('ja', 'ko', 'こんにちは 世界', '안녕하세요 세계');

  // Whitespace-normalized lookup hits and promotes ('ja', 'en') to MRU.
  assert.equal(cache.get('ja', 'en', 'こんにちは\n世界'), 'Hello world');
  assert.equal(cache.size, 2);

  // Inserting a 3rd entry evicts the least-recently-used ('ja', 'ko'), keeping ('ja', 'en').
  cache.set('ja', 'en', 'さようなら', 'Goodbye');
  assert.equal(cache.size, 2);
  assert.equal(cache.get('ja', 'ko', 'こんにちは 世界'), undefined);
  assert.equal(cache.get('ja', 'en', 'こんにちは 世界'), 'Hello world');
  assert.equal(cache.get('ja', 'en', 'さようなら'), 'Goodbye');

  const stats = cache.stats();
  assert.equal(stats.evictions, 1);
  assert.equal(stats.hits, 3);
  assert.equal(stats.misses, 1);
});

test('TranslationLruCache enforces character budget bounds', () => {
  const cache = new TranslationLruCache({ maxEntries: 100, maxChars: 160 });

  cache.set('ja', 'en', 'a'.repeat(40), 'b'.repeat(40));
  cache.set('ja', 'en', 'c'.repeat(40), 'd'.repeat(40));
  assert.equal(cache.size, 1);
  assert.equal(cache.get('ja', 'en', 'a'.repeat(40)), undefined);
  assert.equal(cache.get('ja', 'en', 'c'.repeat(40)), 'd'.repeat(40));

  // Oversized single entry larger than maxChars is skipped without corrupting cache.
  cache.set('ja', 'en', 'x'.repeat(200), 'y'.repeat(200));
  assert.equal(cache.size, 1);
});

test('isSameTranslationLanguage distinguishes zh-Hans vs zh-Hant while normalizing regions', () => {
  assert.equal(isSameTranslationLanguage('en-US', 'en'), true);
  assert.equal(isSameTranslationLanguage('ja-JP', 'ja'), true);
  assert.equal(isSameTranslationLanguage('zh-Hans', 'zh-Hant'), false);
  assert.equal(isSameTranslationLanguage('zh-Hans-CN', 'zh-Hans'), true);
  assert.equal(isSameTranslationLanguage('ko', 'en'), false);
});

// ---------------------------------------------------------------------------
// State Machine Transitions & Language Detection
// ---------------------------------------------------------------------------

test('state transitions: idle -> detecting -> idle -> downloading-pack -> translating -> translated', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();
  const observedStatuses: Array<PaneTranslationState['status']> = [];

  backend.availabilityImpl = async (opts) => ({
    source: opts.source ?? null,
    target: opts.target,
    status: backend.prepareCalls.length === 0 ? 'supported' : 'installed',
  });

  const service = createTranslationService({
    backend,
    paneMessenger: messenger,
    config: {
      translationPreferredLanguage: 'en',
      translationDefaultMode: 'replace',
    },
    batchCoalesceMs: 10,
    onStateChange: (_paneId, state) => {
      if (state) observedStatuses.push(state.status);
    },
  });

  service.registerPane('pane-1', 'https://ja.wikipedia.org/wiki/Tilde');
  const detected = await service.handleSampleReport('pane-1', {
    url: 'https://ja.wikipedia.org/wiki/Tilde',
    htmlLang: 'en', // intentionally mismatched HTML lang; confident text detection should win
    sampleText: 'これは日本語のサンプルテキストです。機械翻訳のテストを行います。',
  });

  assert.equal(detected.status, 'idle');
  assert.equal(detected.detectedLanguage, 'ja');
  assert.equal(detected.available, true);
  assert.equal(service.shouldOfferTranslation('pane-1'), true);

  const started = await service.translatePane('pane-1');
  assert.ok(started);
  assert.equal(started.status, 'translating');
  assert.equal(backend.prepareCalls.length, 1);
  assert.equal(messenger.startCalls.length, 1);

  const sessionId = messenger.startCalls[0]!.payload.sessionId;
  service.handleExtractedBlocks('pane-1', {
    sessionId,
    blocks: [
      { id: 'tb-1', text: '見出し', inViewport: true },
      { id: 'tb-2', text: '本文の段落です。', inViewport: true },
    ],
    totalDiscoveredBlocks: 2,
  });

  const finalState = await service.waitForPaneIdle('pane-1');
  assert.ok(finalState);
  assert.equal(finalState.status, 'translated');
  assert.equal(finalState.translatedBlockCount, 2);
  assert.equal(finalState.totalBlockCount, 2);
  assert.equal(messenger.applyBatchCalls.length, 1);
  assert.deepEqual(messenger.applyBatchCalls[0]!.payload.translations, [
    { id: 'tb-1', translatedText: '[en] 見出し' },
    { id: 'tb-2', translatedText: '[en] 本文の段落です。' },
  ]);

  // Verify expected lifecycle sequence occurred in order.
  assert.ok(observedStatuses.includes('detecting'));
  assert.ok(observedStatuses.includes('downloading-pack'));
  assert.ok(observedStatuses.includes('translating'));
  assert.equal(observedStatuses[observedStatuses.length - 1], 'translated');

  service.dispose();
});

test('falls back to htmlLang when sample text confidence is low and marks unsupported pair as error', async () => {
  const backend = new FakeTranslationBackend();
  backend.detectImpl = async () => ({
    language: 'fr',
    confidence: 0.25, // low confidence -> fall back to htmlLang
    hypotheses: [{ language: 'fr', confidence: 0.25 }],
  });
  backend.availabilityImpl = async (opts) => ({
    source: opts.source ?? null,
    target: opts.target,
    status: 'unsupported',
  });

  const service = createTranslationService({
    backend,
    config: { preferredLanguage: 'en' },
  });

  const state = await service.handleSampleReport('pane-2', {
    url: 'https://example.de/page',
    htmlLang: 'de-DE',
    sampleText: 'Kurztext Beispiel',
  });
  assert.equal(state.detectedLanguage, 'de');
  assert.equal(state.available, false);
  assert.equal(state.status, 'idle');

  const errorState = await service.translatePane('pane-2');
  assert.ok(errorState);
  assert.equal(errorState.status, 'error');
  assert.ok(errorState.error && errorState.error.length > 0);

  service.dispose();
});

// ---------------------------------------------------------------------------
// Coalescing, Deduplication, Viewport Priority & Cache Reuse
// ---------------------------------------------------------------------------

test('coalesces rapid block extractions, prioritizes viewport blocks, deduplicates strings, and reuses LRU cache', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();

  const service = createTranslationService({
    backend,
    paneMessenger: messenger,
    config: {
      translationPreferredLanguage: 'en',
      translationDefaultMode: 'replace',
    },
    batchCoalesceMs: 25,
    maxBatchItems: 2,
    maxConcurrentBatchesPerPane: 1,
  });

  await service.handleSampleReport('pane-batch', {
    url: 'https://news.example.jp/article',
    htmlLang: 'ja',
    sampleText: '日本語の記事本文です。',
  });
  await service.translatePane('pane-batch');
  const sessionId = messenger.startCalls[0]!.payload.sessionId;

  // Send two rapid bursts within the coalesce window: an offscreen block first (below maxBatchItems),
  // followed immediately by viewport blocks including duplicates.
  service.handleExtractedBlocks('pane-batch', {
    sessionId,
    blocks: [
      { id: 'off-1', text: 'フッターの項目', inViewport: false },
    ],
    totalDiscoveredBlocks: 4,
  });
  service.handleExtractedBlocks('pane-batch', {
    sessionId,
    blocks: [
      { id: 'dup-1', text: '続きを読む', inViewport: true },
      { id: 'vis-1', text: '最初の見出し', inViewport: true },
      { id: 'dup-2', text: '続きを読む', inViewport: true },
    ],
    totalDiscoveredBlocks: 4,
  });

  const done = await service.waitForPaneIdle('pane-batch');
  assert.equal(done?.status, 'translated');
  assert.equal(done?.translatedBlockCount, 4);

  // Batch 1 should have strictly prioritized the 2 unique viewport texts ('続きを読む' deduplicated + '最初の見出し'),
  // and Batch 2 should translate the offscreen block ('フッターの項目').
  assert.equal(backend.translateCalls.length, 2);
  assert.deepEqual(
    backend.translateCalls[0]!.options.items.map((i) => i.text),
    ['続きを読む', '最初の見出し'],
  );
  assert.deepEqual(
    backend.translateCalls[1]!.options.items.map((i) => i.text),
    ['フッターの項目'],
  );

  // Toggling Replace <-> Bilingual sends sendSetMode immediately with ZERO backend calls.
  const bilingualState = service.setDisplayMode('pane-batch', 'bilingual');
  assert.equal(bilingualState?.mode, 'bilingual');
  assert.equal(messenger.setModeCalls.length, 1);
  assert.equal(messenger.setModeCalls[0]!.payload.mode, 'bilingual');
  assert.equal(backend.translateCalls.length, 2);

  // Reloading (cross-document nav) and translating the same blocks hits LRU cache with ZERO backend calls!
  service.handlePaneNavigation('pane-batch', 'https://news.example.jp/article');
  await service.handleSampleReport('pane-batch', {
    url: 'https://news.example.jp/article',
    htmlLang: 'ja',
    sampleText: '日本語の記事本文です。',
  });
  await service.translatePane('pane-batch');
  const reloadSessionId = messenger.startCalls[1]!.payload.sessionId;
  const applyCountBeforeReload = messenger.applyBatchCalls.length;

  service.handleExtractedBlocks('pane-batch', {
    sessionId: reloadSessionId,
    blocks: [
      { id: 'reload-1', text: '最初の見出し', inViewport: true },
      { id: 'reload-2', text: '  続きを読む  ', inViewport: true },
    ],
    totalDiscoveredBlocks: 2,
  });

  // Applied synchronously from cache without waiting for batch timer or backend!
  assert.equal(backend.translateCalls.length, 2);
  assert.equal(messenger.applyBatchCalls.length, applyCountBeforeReload + 1);
  assert.equal(service.getPaneState('pane-batch')?.status, 'translated');
  assert.equal(service.getPaneState('pane-batch')?.translatedBlockCount, 2);
  assert.ok(service.getCacheStats().hits >= 2);

  service.dispose();
});

// ---------------------------------------------------------------------------
// Preferences & Never-Translate Site / Language Rules
// ---------------------------------------------------------------------------

test('honors translation settings, SettingsStore sync, and never-translate site/language rules', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-translation-svc-'));
  try {
    const store = createSettingsStore({ dataDir: tmpDir });
    store.update({
      translation: {
        preferredLanguage: 'ko',
        defaultMode: 'bilingual',
        neverTranslateSites: ['https://Docs.Example.COM/guide'],
        neverTranslateLanguages: ['fr-FR'],
      },
    });

    const backend = new FakeTranslationBackend();
    const messenger = new FakePaneMessenger();
    const service = createTranslationService({
      backend,
      settingsStore: store,
      paneMessenger: messenger,
      batchCoalesceMs: 5,
    });

    const cfg = service.getConfig();
    assert.equal(cfg.preferredLanguage, 'ko');
    assert.equal(cfg.defaultMode, 'bilingual');
    assert.deepEqual(cfg.neverTranslateSites, ['docs.example.com']);
    assert.deepEqual(cfg.neverTranslateLanguages, ['fr']);

    // Site already in neverTranslateSites suppresses offer.
    const siteBlocked = await service.handleSampleReport('pane-site', {
      url: 'https://docs.example.com/intro',
      htmlLang: 'ja',
      sampleText: 'これはドキュメントの導入ページです。',
    });
    assert.equal(siteBlocked.targetLanguage, 'ko');
    assert.equal(siteBlocked.mode, 'bilingual');
    assert.equal(siteBlocked.siteNeverTranslate, true);
    assert.equal(siteBlocked.languageNeverTranslate, false);
    assert.equal(service.shouldOfferTranslation('pane-site'), false);

    // Language already in neverTranslateLanguages suppresses offer.
    backend.detectImpl = async () => ({
      language: 'fr-CA',
      confidence: 0.94,
      hypotheses: [{ language: 'fr-CA', confidence: 0.94 }],
    });
    const langBlocked = await service.handleSampleReport('pane-fr', {
      url: 'https://journal.example.org/article',
      htmlLang: 'fr',
      sampleText: 'Bonjour tout le monde, ceci est un article en français.',
    });
    assert.equal(langBlocked.languageNeverTranslate, true);
    assert.equal(service.shouldOfferTranslation('pane-fr'), false);

    // Actively translated pane reverts cleanly when its site or language is added to never-translate.
    backend.detectImpl = async () => ({
      language: 'ja',
      confidence: 0.98,
      hypotheses: [{ language: 'ja', confidence: 0.98 }],
    });
    await service.handleSampleReport('pane-active', {
      url: 'https://blog.example.jp/post/1',
      htmlLang: 'ja',
      sampleText: 'ブログの新しい投稿です。',
    });
    assert.equal(service.shouldOfferTranslation('pane-active'), true);

    await service.translatePane('pane-active');
    const sessionId = messenger.startCalls[0]!.payload.sessionId;
    service.handleExtractedBlocks('pane-active', {
      sessionId,
      blocks: [{ id: 'b1', text: 'ブログの新しい投稿です。', inViewport: true }],
      totalDiscoveredBlocks: 1,
    });
    await service.waitForPaneIdle('pane-active');
    assert.equal(service.getPaneState('pane-active')?.status, 'translated');

    assert.equal(service.setNeverTranslateSite('https://blog.example.jp/post/1', true), true);
    assert.equal(service.getPaneState('pane-active')?.siteNeverTranslate, true);
    assert.equal(service.getPaneState('pane-active')?.status, 'idle');
    assert.equal(messenger.revertCalls.length, 1);
    assert.ok(store.get().translation.neverTranslateSites.includes('blog.example.jp'));

    // Removing site from never-translate updates pane state back.
    assert.equal(service.setNeverTranslateSite('blog.example.jp', false), true);
    assert.equal(service.getPaneState('pane-active')?.siteNeverTranslate, false);
    assert.equal(service.shouldOfferTranslation('pane-active'), true);

    // Adding detected language to never-translate reverts active translation and persists.
    await service.translatePane('pane-active');
    assert.equal(service.setNeverTranslateLanguage('ja-JP', true), true);
    assert.equal(service.getPaneState('pane-active')?.languageNeverTranslate, true);
    assert.equal(service.getPaneState('pane-active')?.status, 'idle');
    assert.ok(store.get().translation.neverTranslateLanguages.includes('ja'));

    service.dispose();
    store.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Cancellation, Navigation Reset, Pane Close & Disposal
// ---------------------------------------------------------------------------

test('revertPane cancels in-flight translation cleanly without entering error state', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();
  const inflight = createDeferred<TranslationHelperModule.TranslateBatchResult>();
  let observedSignalAborted = false;

  backend.translateImpl = async (_options, control) => {
    control?.signal?.addEventListener('abort', () => {
      observedSignalAborted = true;
    });
    return inflight.promise;
  };

  const service = createTranslationService({
    backend,
    paneMessenger: messenger,
    batchCoalesceMs: 0,
  });

  await service.handleSampleReport('pane-cancel', {
    url: 'https://example.jp/doc',
    htmlLang: 'ja',
    sampleText: 'テストドキュメントです。',
  });
  await service.translatePane('pane-cancel');
  const sessionId = messenger.startCalls[0]!.payload.sessionId;

  service.handleExtractedBlocks('pane-cancel', {
    sessionId,
    blocks: [{ id: 'c1', text: '段落1', inViewport: true }],
    totalDiscoveredBlocks: 1,
  });

  assert.equal(backend.translateCalls.length, 1);

  const reverted = service.revertPane('pane-cancel');
  assert.equal(reverted?.status, 'idle');
  assert.equal(observedSignalAborted, true);
  assert.ok(backend.cancelledScopes.some((c) => c.scopeId === 'pane:pane-cancel'));
  assert.equal(messenger.revertCalls.length, 1);

  // Even if the cancelled backend promise later rejects or resolves, state remains clean 'idle'
  // and no stale applyBatch is dispatched.
  inflight.reject(new TranslationHelperError('cancelled', 'Cancelled by test'));
  await new Promise((r) => setTimeout(r, 15));

  const after = service.getPaneState('pane-cancel');
  assert.equal(after?.status, 'idle');
  assert.equal(after?.error, null);
  assert.equal(messenger.applyBatchCalls.length, 0);

  service.dispose();
});

test('cross-document navigation clears state and cancels in-flight work while SPA navigation preserves session', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();
  const inflight = createDeferred<TranslationHelperModule.TranslateBatchResult>();
  backend.translateImpl = async () => inflight.promise;

  const service = createTranslationService({
    backend,
    paneMessenger: messenger,
    batchCoalesceMs: 0,
  });

  await service.handleSampleReport('pane-nav', {
    url: 'https://example.jp/page-1',
    htmlLang: 'ja',
    sampleText: '最初のページです。',
  });
  await service.translatePane('pane-nav');
  const sessionId = messenger.startCalls[0]!.payload.sessionId;

  // In-page SPA navigation preserves active translation session.
  const spaState = service.handlePaneNavigation('pane-nav', 'https://example.jp/page-1#section-2', {
    isInPage: true,
  });
  assert.equal(spaState.status, 'translating');
  assert.equal(spaState.detectedLanguage, 'ja');

  service.handleExtractedBlocks('pane-nav', {
    sessionId,
    blocks: [{ id: 'n1', text: 'セクション2', inViewport: true }],
    totalDiscoveredBlocks: 1,
  });

  // Cross-document navigation resets state and cancels scope.
  const navState = service.handlePaneNavigation('pane-nav', 'https://example.com/other');
  assert.equal(navState.status, 'idle');
  assert.equal(navState.detectedLanguage, null);
  assert.equal(navState.sourceLanguage, null);
  assert.equal(navState.available, false);
  assert.equal(navState.translatedBlockCount, 0);
  assert.ok(backend.cancelledScopes.some((c) => c.scopeId === 'pane:pane-nav'));

  // Late resolution from pre-navigation batch is ignored.
  inflight.resolve({
    source: 'ja',
    target: 'en',
    usedHeadless: true,
    translations: [{ id: 'u0', text: 'Section 2' }],
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(messenger.applyBatchCalls.length, 0);
  assert.equal(service.getPaneState('pane-nav')?.status, 'idle');

  service.dispose();
});

test('handlePaneClosed and dispose clean up timers, panes, cache, and backend cleanly', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();
  const closedEvents: Array<{ paneId: string | null; state: PaneTranslationState | null }> = [];

  const service = createTranslationService({
    backend,
    disposeBackend: true,
    paneMessenger: messenger,
    batchCoalesceMs: 500, // deliberately long so pending timer must be cleared cleanly on close/dispose
    onStateChange: (paneId, state) => {
      if (state === null) closedEvents.push({ paneId, state });
    },
  });

  await service.handleSampleReport('pane-a', {
    url: 'https://example.jp/a',
    htmlLang: 'ja',
    sampleText: 'ページAのテキストです。',
  });
  await service.translatePane('pane-a');
  service.handleExtractedBlocks('pane-a', {
    sessionId: messenger.startCalls[0]!.payload.sessionId,
    blocks: [{ id: 'a1', text: '待機中テキスト', inViewport: true }],
    totalDiscoveredBlocks: 1,
  });

  service.handlePaneClosed('pane-a');
  assert.equal(service.getPaneState('pane-a'), null);
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0]!.paneId, 'pane-a');
  assert.ok(backend.cancelledScopes.some((c) => c.scopeId === 'pane:pane-a'));

  service.registerPane('pane-b', 'https://example.jp/b');
  service.dispose();
  assert.equal(service.isDisposed, true);
  assert.equal(service.getAllPaneStates().size, 0);
  assert.equal(backend.cancelAllCalls.length, 1);
  assert.equal(backend.disposedCount, 1);

  // Dispose is idempotent.
  service.dispose();
  assert.equal(backend.disposedCount, 1);
});

test('setTargetLanguage re-translates active pane, caches listLanguages, and ignores non-HTTP URLs', async () => {
  const backend = new FakeTranslationBackend();
  const messenger = new FakePaneMessenger();
  let nowMs = 1_000;

  const service = createTranslationService({
    backend,
    paneMessenger: messenger,
    config: { preferredLanguage: 'en' },
    batchCoalesceMs: 0,
    languagesCacheTtlMs: 60_000,
    now: () => nowMs,
  });

  // Non-HTTP pages stay idle and unavailable.
  const blankState = await service.handleSampleReport('pane-blank', {
    url: 'about:blank',
    htmlLang: 'ja',
    sampleText: '日本語のサンプル',
  });
  assert.equal(blankState.status, 'idle');
  assert.equal(blankState.available, false);
  assert.equal(blankState.detectedLanguage, null);

  // listLanguages caches within TTL.
  const langs1 = await service.listLanguages('en');
  const langs2 = await service.listLanguages('en');
  assert.equal(backend.listLanguagesCalls.length, 1);
  assert.equal(langs1.length, 3);
  assert.equal(langs2.length, 3);
  assert.equal(langs1.find((l) => l.code === 'ja')?.installed, true);
  assert.equal(langs1.find((l) => l.code === 'ko')?.installed, false);

  // Active translated pane switches target language and triggers a fresh translation session.
  await service.handleSampleReport('pane-lang', {
    url: 'https://example.jp/story',
    htmlLang: 'ja',
    sampleText: 'これは物語の始まりです。',
  });
  await service.translatePane('pane-lang');
  service.handleExtractedBlocks('pane-lang', {
    sessionId: messenger.startCalls[0]!.payload.sessionId,
    blocks: [{ id: 's1', text: '物語の始まり', inViewport: true }],
    totalDiscoveredBlocks: 1,
  });
  await service.waitForPaneIdle('pane-lang');
  assert.equal(service.getPaneState('pane-lang')?.status, 'translated');

  const switched = await service.setTargetLanguage('pane-lang', 'ko');
  assert.equal(switched?.targetLanguage, 'ko');
  assert.equal(switched?.status, 'translating');
  assert.equal(messenger.startCalls.length, 2);
  assert.equal(messenger.startCalls[1]!.payload.targetLanguage, 'ko');

  // Advance clock past TTL to verify listLanguages refreshes cleanly.
  nowMs += 61_000;
  await service.listLanguages('en');
  assert.equal(backend.listLanguagesCalls.length, 2);

  service.dispose();
});
