import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as SettingsStoreModule from '../src/main/storage/settings-store';
import type * as UrlModule from '../src/main/url';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const distSettingsPath = path.resolve(testDir, '../dist/main/storage/settings-store.js');

let atomicFs: typeof AtomicFsModule;
let settingsMod: typeof SettingsStoreModule;
let urlMod: typeof UrlModule;
let storageBarrel: Record<string, unknown>;

if (fs.existsSync(distSettingsPath)) {
  atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
  settingsMod = require('../dist/main/storage/settings-store.js') as typeof SettingsStoreModule;
  urlMod = require('../dist/main/url.js') as typeof UrlModule;
  storageBarrel = require('../dist/main/storage/index.js') as Record<string, unknown>;
} else {
  // Support running `node --test apps/desktop/test/settings-store.test.mts` directly
  // without a prior `tsc` build by resolving extensionless relative `.ts` imports.
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith('file:')
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (fs.existsSync(tsCandidate)) {
            return {
              url: pathToFileURL(tsCandidate).href,
              shortCircuit: true,
            };
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  atomicFs = (await import('../src/main/storage/atomic-fs.ts')) as typeof AtomicFsModule;
  settingsMod = (await import('../src/main/storage/settings-store.ts')) as typeof SettingsStoreModule;
  urlMod = (await import('../src/main/url.ts')) as typeof UrlModule;
  storageBarrel = (await import('../src/main/storage/index.ts')) as Record<string, unknown>;
}

const { TILDE_DATA_DIR_ENV } = atomicFs;
const {
  DEFAULT_TILDE_SETTINGS,
  DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
  SETTINGS_FILE_NAME,
  VALID_THEME_PREFERENCES,
  VALID_TRANSLATION_DISPLAY_MODES,
  SettingsStore,
  createSettingsStore,
  normalizeSettings,
  normalizeNeverTranslateLanguages,
  normalizeNeverTranslateSites,
  normalizeTranslationLanguageBaseTag,
  normalizeTranslationSiteHost,
  resolveDefaultTranslationLanguage,
} = settingsMod;
const {
  SEARCH_ENGINE_TEMPLATES,
  isValidCustomSearchUrl,
  normalizeAddressInput,
  searchUrl,
} = urlMod;

function makeTempDir(prefix = 'tilde-settings-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('DEFAULT_TILDE_SETTINGS exposes canonical defaults and storage barrel re-exports', () => {
  assert.equal(SETTINGS_FILE_NAME, 'settings.json');
  assert.deepEqual(DEFAULT_TILDE_SETTINGS, {
    general: {
      searchEngine: 'google',
      customSearchUrl: '',
      startupBehavior: 'restore',
      homepageUrl: 'about:blank',
      newLinkBehavior: 'split',
      downloadDirectory: '',
      askWhereToSave: false,
      autoCheckUpdates: true,
    },
    appearance: {
      theme: 'system',
      defaultTabBarMode: 'top',
      paneHeaderAutoHide: true,
      defaultZoomFactor: 1.0,
      reducedMotion: false,
    },
    privacy: {
      clearCacheOnExit: false,
      clearCookiesOnExit: false,
      clearHistoryOnExit: false,
      sendDoNotTrack: false,
      blockThirdPartyCookies: false,
    },
    memorySaver: {
      enabled: true,
      idleTimeoutMinutes: 30,
      excludedDomains: [],
      neverSleepPinned: true,
      neverSleepAudible: true,
    },
    passwords: {
      enabled: true,
      autoOfferSave: true,
      requireTouchId: true,
    },
    translation: {
      preferredLanguage: DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
      defaultMode: 'replace',
      neverTranslateSites: [],
      neverTranslateLanguages: [],
    },
  });
  assert.match(
    DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
    /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?$/,
  );

  assert.equal(storageBarrel.SettingsStore, SettingsStore);
  assert.equal(storageBarrel.createSettingsStore, createSettingsStore);
  assert.equal(storageBarrel.DEFAULT_TILDE_SETTINGS, DEFAULT_TILDE_SETTINGS);
  assert.equal(storageBarrel.VALID_THEME_PREFERENCES, VALID_THEME_PREFERENCES);
  assert.equal(
    storageBarrel.VALID_TRANSLATION_DISPLAY_MODES,
    VALID_TRANSLATION_DISPLAY_MODES,
  );
  assert.equal(
    storageBarrel.DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
    DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
  );
});

test('SettingsStore honors TILDE_DATA_DIR, starts with defaults, and returns defensive clones', () => {
  const dir = makeTempDir();
  try {
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(store.dataDir, path.resolve(dir));
    assert.equal(store.filePath, path.join(path.resolve(dir), 'settings.json'));
    assert.equal(fs.existsSync(store.filePath), false);

    const snapshot = store.get();
    assert.deepEqual(snapshot, DEFAULT_TILDE_SETTINGS);

    // Mutating returned snapshot must not affect store state.
    snapshot.general.searchEngine = 'kagi';
    snapshot.memorySaver.excludedDomains.push('example.com');
    snapshot.translation.neverTranslateSites.push('example.com');
    snapshot.translation.neverTranslateLanguages.push('ja');
    assert.equal(store.get().general.searchEngine, 'google');
    assert.deepEqual(store.get().memorySaver.excludedDomains, []);
    assert.deepEqual(store.get().translation.neverTranslateSites, []);
    assert.deepEqual(store.get().translation.neverTranslateLanguages, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore performs atomic deep-merge update and reloads persisted settings', () => {
  const dir = makeTempDir();
  try {
    const store = new SettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });

    const afterGeneral = store.update({
      general: {
        searchEngine: 'kagi',
        startupBehavior: 'homepage',
        homepageUrl: 'https://news.ycombinator.com',
        newLinkBehavior: 'tab',
        downloadDirectory: '/tmp/tilde-downloads',
        askWhereToSave: true,
      },
      appearance: {
        defaultTabBarMode: 'side',
        paneHeaderAutoHide: false,
        defaultZoomFactor: 1.25,
        reducedMotion: true,
      },
      privacy: {
        clearCacheOnExit: true,
        sendDoNotTrack: true,
        blockThirdPartyCookies: true,
      },
      memorySaver: {
        enabled: true,
        idleTimeoutMinutes: 45,
        excludedDomains: ['GitHub.com', 'docs.rs'],
        neverSleepPinned: false,
      },
    });

    assert.equal(fs.existsSync(store.filePath), true);
    // Atomic write leaves no sibling temp files behind.
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['settings.json']);

    // Partial deep-merge preserves untouched fields in the same section and other sections.
    const afterPartial = store.update({
      general: { customSearchUrl: 'https://search.example.com/?q=%s' },
      privacy: { clearHistoryOnExit: true },
    });
    assert.equal(afterPartial.general.searchEngine, 'kagi');
    assert.equal(afterPartial.general.homepageUrl, 'https://news.ycombinator.com');
    assert.equal(afterPartial.general.customSearchUrl, 'https://search.example.com/?q=%s');
    assert.equal(afterPartial.privacy.clearCacheOnExit, true);
    assert.equal(afterPartial.privacy.clearHistoryOnExit, true);
    assert.equal(afterPartial.privacy.clearCookiesOnExit, false);
    assert.equal(afterPartial.appearance.defaultTabBarMode, 'side');
    assert.deepEqual(afterPartial.memorySaver.excludedDomains, ['github.com', 'docs.rs']);
    assert.equal(afterGeneral.memorySaver.neverSleepAudible, true);

    // Reload in a brand-new SettingsStore instance pointing at the same TILDE_DATA_DIR.
    const reloaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(reloaded.get(), afterPartial);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore quarantines corrupt JSON and malformed root payloads, recovering to defaults', () => {
  const dir = makeTempDir();
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const logs: string[] = [];

    // 1. Truncated / invalid JSON syntax.
    fs.writeFileSync(settingsPath, '{"general": {"searchEngine": "kagi"', 'utf8');
    const store1 = createSettingsStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      log: (msg) => logs.push(msg),
    });
    assert.deepEqual(store1.get(), DEFAULT_TILDE_SETTINGS);

    const filesAfterSyntax = fs.readdirSync(dir);
    assert.equal(
      filesAfterSyntax.some((f) => f.startsWith('settings.json.corrupt.')),
      true,
      `expected quarantined corrupt file, got: ${filesAfterSyntax.join(', ')}`,
    );
    assert.equal(fs.existsSync(settingsPath), false);

    // Subsequent save recovers cleanly with a valid JSON file.
    store1.update({ general: { searchEngine: 'brave' } });
    assert.equal(fs.existsSync(settingsPath), true);
    assert.equal(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().general.searchEngine,
      'brave',
    );

    // 2. Valid JSON with non-object root (array) is also quarantined and recovered.
    fs.writeFileSync(settingsPath, '["not", "an", "object"]', 'utf8');
    const store2 = createSettingsStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      log: (msg) => logs.push(msg),
    });
    assert.deepEqual(store2.get(), DEFAULT_TILDE_SETTINGS);
    const corruptFiles = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.corrupt.'));
    assert.equal(corruptFiles.length, 2);
    assert.equal(logs.length > 0, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore clamps numeric bounds, falls back invalid enums, and normalizes excludedDomains', () => {
  const dir = makeTempDir();
  try {
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });

    // Lower bounds + invalid enums + messy domains.
    const low = store.update({
      general: {
        searchEngine: 'unknown-engine' as never,
        startupBehavior: 'invalid-startup' as never,
        newLinkBehavior: 'popup' as never,
        homepageUrl: '   ',
        askWhereToSave: 'yes' as never,
      },
      appearance: {
        defaultTabBarMode: 'bottom' as never,
        defaultZoomFactor: 0.1,
        paneHeaderAutoHide: 'no' as never,
      },
      memorySaver: {
        idleTimeoutMinutes: 1,
        excludedDomains: [
          '  GitHub.COM ',
          'EXAMPLE.ORG',
          'github.com',
          '',
          '   ',
          'Docs.Example.org',
          'example.org',
          42 as never,
        ],
        neverSleepPinned: null as never,
      },
    });

    assert.equal(low.general.searchEngine, 'google');
    assert.equal(low.general.startupBehavior, 'restore');
    assert.equal(low.general.newLinkBehavior, 'split');
    assert.equal(low.general.homepageUrl, 'about:blank');
    assert.equal(low.general.askWhereToSave, false);
    assert.equal(low.appearance.defaultTabBarMode, 'top');
    assert.equal(low.appearance.defaultZoomFactor, 0.5);
    assert.equal(low.appearance.paneHeaderAutoHide, true);
    assert.equal(low.memorySaver.idleTimeoutMinutes, 5);
    assert.deepEqual(low.memorySaver.excludedDomains, [
      'github.com',
      'example.org',
      'docs.example.org',
    ]);
    assert.equal(low.memorySaver.neverSleepPinned, true);

    // Upper bounds and non-finite fallbacks.
    const high = store.update({
      appearance: { defaultZoomFactor: 9.5 },
      memorySaver: { idleTimeoutMinutes: 999 },
    });
    assert.equal(high.appearance.defaultZoomFactor, 3.0);
    assert.equal(high.memorySaver.idleTimeoutMinutes, 240);

    const nonFinite = store.update({
      appearance: { defaultZoomFactor: Number.NaN },
      memorySaver: { idleTimeoutMinutes: Number.POSITIVE_INFINITY },
    });
    assert.equal(nonFinite.appearance.defaultZoomFactor, 1.0);
    assert.equal(nonFinite.memorySaver.idleTimeoutMinutes, 30);

    // Rounding behavior for fractional idleTimeoutMinutes and direct normalizeSettings.
    const rounded = normalizeSettings({
      appearance: { defaultZoomFactor: 1.3333 },
      memorySaver: { idleTimeoutMinutes: 14.6, excludedDomains: 'not-an-array' },
    });
    assert.equal(rounded.appearance.defaultZoomFactor, 1.33);
    assert.equal(rounded.memorySaver.idleTimeoutMinutes, 15);
    assert.deepEqual(rounded.memorySaver.excludedDomains, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore persists valid appearance.theme values and normalizes missing/invalid values to system', () => {
  const dir = makeTempDir();
  try {
    assert.deepEqual([...VALID_THEME_PREFERENCES], ['system', 'light', 'dark']);

    // 1. Fresh store defaults appearance.theme to 'system'.
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(store.get().appearance.theme, 'system');

    const themeEvents: Array<{ prev: string; next: string }> = [];
    store.onChange((next, prev) => {
      themeEvents.push({ prev: prev.appearance.theme, next: next.appearance.theme });
    });

    // 2. Valid 'light' / 'dark' / 'system' updates notify listeners and round-trip through disk.
    for (const theme of ['light', 'dark', 'system'] as const) {
      const updated = store.update({ appearance: { theme } });
      assert.equal(updated.appearance.theme, theme);

      // No-op update with identical theme must not fire duplicate notifications.
      const beforeCount = themeEvents.length;
      store.update({ appearance: { theme } });
      assert.equal(themeEvents.length, beforeCount);

      const reloaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
      assert.equal(reloaded.get().appearance.theme, theme);
    }
    assert.deepEqual(themeEvents, [
      { prev: 'system', next: 'light' },
      { prev: 'light', next: 'dark' },
      { prev: 'dark', next: 'system' },
    ]);

    // 3. Updating an unrelated appearance field preserves persisted theme.
    store.update({ appearance: { theme: 'light' } });
    const afterOtherAppearance = store.update({ appearance: { reducedMotion: true } });
    assert.equal(afterOtherAppearance.appearance.theme, 'light');
    assert.equal(afterOtherAppearance.appearance.reducedMotion, true);

    // 4. Persisted legacy settings.json without appearance.theme safely defaults to 'system'.
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({
        appearance: {
          defaultTabBarMode: 'side',
          paneHeaderAutoHide: false,
          defaultZoomFactor: 1.1,
          reducedMotion: true,
        },
      }),
      'utf8',
    );
    const legacyLoaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(legacyLoaded.get().appearance.theme, 'system');
    assert.equal(legacyLoaded.get().appearance.defaultTabBarMode, 'side');

    // 5. Invalid persisted or patched values fall back to 'system'.
    for (const invalid of ['sepia', 'DARK', '', 123, null, {}]) {
      assert.equal(
        normalizeSettings({ appearance: { theme: invalid } }).appearance.theme,
        'system',
      );
      const patched = store.update({ appearance: { theme: invalid as never } });
      assert.equal(patched.appearance.theme, 'system');
    }

    fs.writeFileSync(
      store.filePath,
      JSON.stringify({ appearance: { theme: 'high-contrast' } }),
      'utf8',
    );
    assert.equal(createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().appearance.theme, 'system');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore persists general.autoCheckUpdates and normalizes missing/invalid values to true', () => {
  const dir = makeTempDir();
  try {
    // 1. Fresh store defaults general.autoCheckUpdates to true.
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(store.get().general.autoCheckUpdates, true);

    const events: Array<{ prev: boolean; next: boolean }> = [];
    store.onChange((next, prev) => {
      events.push({
        prev: prev.general.autoCheckUpdates,
        next: next.general.autoCheckUpdates,
      });
    });

    // 2. Toggling false -> true persists to disk and emits onChange without duplicates.
    const disabled = store.update({ general: { autoCheckUpdates: false } });
    assert.equal(disabled.general.autoCheckUpdates, false);
    assert.equal(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().general.autoCheckUpdates,
      false,
    );

    store.update({ general: { autoCheckUpdates: false } });
    assert.equal(events.length, 1);

    // Updating an unrelated general field preserves autoCheckUpdates: false.
    const afterUnrelated = store.update({ general: { askWhereToSave: true } });
    assert.equal(afterUnrelated.general.autoCheckUpdates, false);
    assert.equal(afterUnrelated.general.askWhereToSave, true);

    const reenabled = store.update({ general: { autoCheckUpdates: true } });
    assert.equal(reenabled.general.autoCheckUpdates, true);
    assert.equal(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().general.autoCheckUpdates,
      true,
    );
    assert.deepEqual(events, [
      { prev: true, next: false },
      { prev: false, next: false },
      { prev: false, next: true },
    ]);

    // 3. Legacy settings.json missing general.autoCheckUpdates defaults to true.
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({
        general: {
          searchEngine: 'duckduckgo',
          askWhereToSave: true,
        },
      }),
      'utf8',
    );
    const legacyLoaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(legacyLoaded.get().general.autoCheckUpdates, true);
    assert.equal(legacyLoaded.get().general.searchEngine, 'duckduckgo');
    assert.equal(legacyLoaded.get().general.askWhereToSave, true);

    // 4. Invalid non-boolean values fall back to true in normalizeSettings, update(), and disk reload.
    for (const invalid of ['false', 'true', 0, 1, null, {}]) {
      assert.equal(
        normalizeSettings({ general: { autoCheckUpdates: invalid } }).general.autoCheckUpdates,
        true,
      );
      const patched = store.update({ general: { autoCheckUpdates: invalid as never } });
      assert.equal(patched.general.autoCheckUpdates, true);
    }

    fs.writeFileSync(
      store.filePath,
      JSON.stringify({ general: { autoCheckUpdates: 'no' } }),
      'utf8',
    );
    assert.equal(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().general.autoCheckUpdates,
      true,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore persists passwords settings, supports partial patches, normalizes legacy/invalid payloads, and resets cleanly', () => {
  const dir = makeTempDir();
  try {
    // 1. Fresh store defaults all passwords flags to true and returns defensive clones.
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(store.get().passwords, {
      enabled: true,
      autoOfferSave: true,
      requireTouchId: true,
    });

    const snapshot = store.get();
    snapshot.passwords.enabled = false;
    assert.equal(store.get().passwords.enabled, true);

    const events: Array<{
      prev: SettingsStoreModule.PasswordManagerSettings;
      next: SettingsStoreModule.PasswordManagerSettings;
    }> = [];
    store.onChange((next, prev) => {
      events.push({ prev: prev.passwords, next: next.passwords });
    });

    // 2. Partial patch updates only targeted field and preserves untouched fields.
    const afterDisable = store.update({ passwords: { enabled: false } });
    assert.deepEqual(afterDisable.passwords, {
      enabled: false,
      autoOfferSave: true,
      requireTouchId: true,
    });

    // No-op update with identical passwords value must not fire duplicate notifications.
    store.update({ passwords: { enabled: false } });
    assert.equal(events.length, 1);

    // Patching another passwords field preserves enabled: false.
    const afterPartial = store.update({
      passwords: { autoOfferSave: false, requireTouchId: false },
    });
    assert.deepEqual(afterPartial.passwords, {
      enabled: false,
      autoOfferSave: false,
      requireTouchId: false,
    });
    assert.equal(events.length, 2);

    // Patching an unrelated section preserves passwords values.
    const afterUnrelated = store.update({ general: { searchEngine: 'kagi' } });
    assert.deepEqual(afterUnrelated.passwords, {
      enabled: false,
      autoOfferSave: false,
      requireTouchId: false,
    });
    assert.equal(afterUnrelated.general.searchEngine, 'kagi');

    // 3. Reloading from disk preserves persisted passwords settings.
    const reloaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(reloaded.get().passwords, {
      enabled: false,
      autoOfferSave: false,
      requireTouchId: false,
    });

    // 4. reset() restores passwords defaults on disk and notifies listeners.
    const afterReset = store.reset();
    assert.deepEqual(afterReset.passwords, {
      enabled: true,
      autoOfferSave: true,
      requireTouchId: true,
    });
    assert.deepEqual(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get().passwords,
      DEFAULT_TILDE_SETTINGS.passwords,
    );

    // 5. Backward-compatible normalization for legacy settings.json lacking `passwords`.
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({
        general: { searchEngine: 'duckduckgo' },
        memorySaver: { enabled: false },
      }),
      'utf8',
    );
    const legacyLoaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(legacyLoaded.get().passwords, {
      enabled: true,
      autoOfferSave: true,
      requireTouchId: true,
    });
    assert.equal(legacyLoaded.get().general.searchEngine, 'duckduckgo');
    assert.equal(legacyLoaded.get().memorySaver.enabled, false);

    // 6. Invalid non-boolean values fall back safely to true.
    const normalizedInvalid = normalizeSettings({
      passwords: { enabled: 'no', autoOfferSave: 0, requireTouchId: null },
    });
    assert.deepEqual(normalizedInvalid.passwords, {
      enabled: true,
      autoOfferSave: true,
      requireTouchId: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore persists translation settings, sanitizes hosts and BCP-47 language tags, and round-trips cleanly', () => {
  const dir = makeTempDir();
  try {
    assert.deepEqual([...VALID_TRANSLATION_DISPLAY_MODES], ['replace', 'bilingual']);

    // 1. Default locale resolution and fallback behavior.
    assert.equal(resolveDefaultTranslationLanguage('en-US'), 'en');
    assert.equal(resolveDefaultTranslationLanguage('ko_KR.UTF-8'), 'ko');
    assert.equal(resolveDefaultTranslationLanguage('JA-jp'), 'ja');
    assert.equal(resolveDefaultTranslationLanguage('zh-hans-CN'), 'zh-Hans');
    assert.equal(resolveDefaultTranslationLanguage('zh_HANT_TW.UTF-8'), 'zh-Hant');
    assert.equal(resolveDefaultTranslationLanguage(''), 'en');
    assert.equal(resolveDefaultTranslationLanguage('invalid-locale-tag!'), 'en');

    // 2. Hostname and BCP-47 base tag sanitization helpers.
    assert.equal(normalizeTranslationSiteHost('Example.COM'), 'example.com');
    assert.equal(
      normalizeTranslationSiteHost('https://News.YCombinator.com:443/item?id=1'),
      'news.ycombinator.com',
    );
    assert.equal(normalizeTranslationSiteHost('http://localhost:5173/path'), 'localhost');
    assert.equal(normalizeTranslationSiteHost('docs.github.com.'), 'docs.github.com');
    assert.equal(normalizeTranslationSiteHost('sub.example.org:8443/page'), 'sub.example.org');
    assert.equal(normalizeTranslationSiteHost('about:blank'), null);
    assert.equal(normalizeTranslationSiteHost('javascript:alert(1)'), null);
    assert.equal(normalizeTranslationSiteHost('file:///Users/test'), null);
    assert.equal(normalizeTranslationSiteHost('alice@example.com'), null);
    assert.equal(normalizeTranslationSiteHost('not a host'), null);
    assert.equal(normalizeTranslationSiteHost(''), null);

    assert.deepEqual(
      normalizeNeverTranslateSites([
        '  GitHub.COM ',
        'https://github.com/tilde',
        'github.com.',
        'https://Docs.RS:443/tokio',
        'localhost:3000',
        'about:blank',
        'file:///etc/hosts',
        '',
        '   ',
        42,
      ]),
      ['github.com', 'docs.rs', 'localhost'],
    );

    assert.equal(normalizeTranslationLanguageBaseTag('EN-us'), 'en');
    assert.equal(normalizeTranslationLanguageBaseTag('ko_KR.UTF-8'), 'ko');
    assert.equal(normalizeTranslationLanguageBaseTag('zh-Hans-CN'), 'zh');
    assert.equal(normalizeTranslationLanguageBaseTag('FIL-ph'), 'fil');
    assert.equal(normalizeTranslationLanguageBaseTag('123'), null);
    assert.equal(normalizeTranslationLanguageBaseTag('english'), null);
    assert.equal(normalizeTranslationLanguageBaseTag('en/us'), null);

    assert.deepEqual(
      normalizeNeverTranslateLanguages([
        'EN-us',
        'en',
        '  ko_KR.UTF-8 ',
        'KO',
        'ja-JP',
        'zh-Hans-CN',
        'zh-Hant-TW',
        'invalid!',
        '',
        null,
        99,
      ]),
      ['en', 'ko', 'ja', 'zh'],
    );

    // 3. Fresh store defaults and defensive cloning.
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(store.get().translation, {
      preferredLanguage: DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
      defaultMode: 'replace',
      neverTranslateSites: [],
      neverTranslateLanguages: [],
    });

    const events: Array<{
      prev: SettingsStoreModule.TranslationSettings;
      next: SettingsStoreModule.TranslationSettings;
    }> = [];
    store.onChange((next, prev) => {
      events.push({ prev: prev.translation, next: next.translation });
    });

    // 4. Sanitized update + round-trip persistence + no-op deduplication.
    const updated = store.update({
      translation: {
        preferredLanguage: 'KO-kr',
        defaultMode: 'bilingual',
        neverTranslateSites: [
          'https://Example.COM/docs',
          'example.com.',
          'Docs.Example.org:8080/guide',
          'javascript:void(0)',
        ],
        neverTranslateLanguages: ['EN-us', 'en_GB', 'ja-JP', 'bad-tag!'],
      },
    });
    assert.deepEqual(updated.translation, {
      preferredLanguage: 'ko',
      defaultMode: 'bilingual',
      neverTranslateSites: ['example.com', 'docs.example.org'],
      neverTranslateLanguages: ['en', 'ja'],
    });
    assert.equal(events.length, 1);

    // Semantically identical patch must not emit a duplicate onChange event.
    store.update({
      translation: {
        preferredLanguage: 'ko_KR.UTF-8',
        defaultMode: 'bilingual',
        neverTranslateSites: ['EXAMPLE.COM', 'https://docs.example.org/'],
        neverTranslateLanguages: ['en', 'JA'],
      },
    });
    assert.equal(events.length, 1);

    // Partial patch preserves untouched translation fields and unrelated sections.
    const afterPartial = store.update({
      translation: { preferredLanguage: 'zh-hans-CN' },
      general: { searchEngine: 'kagi' },
    });
    assert.deepEqual(afterPartial.translation, {
      preferredLanguage: 'zh-Hans',
      defaultMode: 'bilingual',
      neverTranslateSites: ['example.com', 'docs.example.org'],
      neverTranslateLanguages: ['en', 'ja'],
    });
    assert.equal(afterPartial.general.searchEngine, 'kagi');
    assert.equal(events.length, 2);

    // Reloading from disk preserves persisted translation settings verbatim.
    const reloaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(reloaded.get().translation, afterPartial.translation);

    // 5. Legacy settings.json without `translation` falls back cleanly to defaults.
    fs.writeFileSync(
      store.filePath,
      JSON.stringify({ general: { searchEngine: 'brave' } }),
      'utf8',
    );
    const legacyLoaded = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.deepEqual(legacyLoaded.get().translation, DEFAULT_TILDE_SETTINGS.translation);
    assert.equal(legacyLoaded.get().general.searchEngine, 'brave');

    // 6. Flat translation keys and invalid values normalize safely.
    const normalizedFromFlat = normalizeSettings({
      translationPreferredLanguage: 'fr-CA',
      translationDefaultMode: 'bilingual',
      translationNeverTranslateSites: ['https://MDN.mozilla.org/en-US/'],
      translationNeverTranslateLanguages: ['de-DE', 'DE'],
    });
    assert.deepEqual(normalizedFromFlat.translation, {
      preferredLanguage: 'fr',
      defaultMode: 'bilingual',
      neverTranslateSites: ['mdn.mozilla.org'],
      neverTranslateLanguages: ['de'],
    });

    const normalizedInvalid = normalizeSettings({
      translation: {
        preferredLanguage: 'not-valid!!!',
        defaultMode: 'side-by-side',
        neverTranslateSites: 'example.com',
        neverTranslateLanguages: 123,
      },
    });
    assert.deepEqual(normalizedInvalid.translation, DEFAULT_TILDE_SETTINGS.translation);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SettingsStore reset() restores defaults on disk and onChange notifies subscribers safely', () => {
  const dir = makeTempDir();
  try {
    const store = createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    const events: Array<{ nextEngine: string; prevEngine: string; zoom: number }> = [];

    const unsub = store.onChange((next, prev) => {
      events.push({
        nextEngine: next.general.searchEngine,
        prevEngine: prev.general.searchEngine,
        zoom: next.appearance.defaultZoomFactor,
      });
    });

    // Throwing subscriber must not disrupt other listeners.
    const errors: string[] = [];
    const storeWithLogs = createSettingsStore({
      filePath: store.filePath,
      log: (msg) => errors.push(msg),
    });
    let secondListenerCalled = false;
    storeWithLogs.onChange(() => {
      throw new Error('boom');
    });
    storeWithLogs.onChange(() => {
      secondListenerCalled = true;
    });
    storeWithLogs.update({ general: { searchEngine: 'perplexity' } });
    assert.equal(secondListenerCalled, true);
    assert.equal(errors.some((m) => m.includes('boom')), true);

    store.update({
      general: { searchEngine: 'duckduckgo' },
      appearance: { defaultZoomFactor: 1.5 },
    });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      nextEngine: 'duckduckgo',
      prevEngine: 'google',
      zoom: 1.5,
    });

    // No-op update with identical normalized values should not emit duplicate notification.
    store.update({
      general: { searchEngine: 'duckduckgo' },
      appearance: { defaultZoomFactor: 1.5 },
    });
    assert.equal(events.length, 1);

    // reset() restores defaults, persists to disk, and emits onChange.
    const afterReset = store.reset();
    assert.deepEqual(afterReset, DEFAULT_TILDE_SETTINGS);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], {
      nextEngine: 'google',
      prevEngine: 'duckduckgo',
      zoom: 1.0,
    });
    assert.deepEqual(
      createSettingsStore({ env: { [TILDE_DATA_DIR_ENV]: dir } }).get(),
      DEFAULT_TILDE_SETTINGS,
    );

    // Unsubscribe is idempotent and stops future notifications.
    unsub();
    unsub();
    store.update({ general: { searchEngine: 'kagi' } });
    assert.equal(events.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SEARCH_ENGINE_TEMPLATES and normalizeAddressInput support all engines, custom %s URLs, and fallbacks', () => {
  assert.deepEqual(Object.keys(SEARCH_ENGINE_TEMPLATES).sort(), [
    'brave',
    'duckduckgo',
    'google',
    'kagi',
    'perplexity',
  ]);
  for (const template of Object.values(SEARCH_ENGINE_TEMPLATES)) {
    assert.equal(template.includes('%s'), true);
    assert.equal(isValidCustomSearchUrl(template), true);
  }

  // Backward compatibility with 1-argument calls.
  assert.equal(
    normalizeAddressInput('hello world & more'),
    'https://www.google.com/search?q=hello%20world%20%26%20more',
  );
  assert.equal(normalizeAddressInput(''), 'about:blank');
  assert.equal(normalizeAddressInput('example.com/docs'), 'https://example.com/docs');
  assert.equal(normalizeAddressInput('localhost:5173/test'), 'http://localhost:5173/test');
  assert.equal(normalizeAddressInput('https://tilde.dev/path'), 'https://tilde.dev/path');

  // Direct URLs/hosts remain untouched even when a custom/alternate search engine is configured.
  assert.equal(
    normalizeAddressInput('github.com/tilde', { searchEngine: 'kagi' }),
    'https://github.com/tilde',
  );
  assert.equal(
    normalizeAddressInput('http://127.0.0.1:8080', {
      searchEngine: 'custom',
      customSearchUrl: 'https://search.example.com/?q=%s',
    }),
    'http://127.0.0.1:8080',
  );

  // Built-in search engines.
  const query = 'electron webcontentsview $&?';
  const encoded = encodeURIComponent(query);
  assert.equal(
    normalizeAddressInput(query, { searchEngine: 'google' }),
    `https://www.google.com/search?q=${encoded}`,
  );
  assert.equal(
    normalizeAddressInput(query, { searchEngine: 'duckduckgo' }),
    `https://duckduckgo.com/?q=${encoded}`,
  );
  assert.equal(
    normalizeAddressInput(query, { searchEngine: 'kagi' }),
    `https://kagi.com/search?q=${encoded}`,
  );
  assert.equal(
    normalizeAddressInput(query, { searchEngine: 'brave' }),
    `https://search.brave.com/search?q=${encoded}`,
  );
  assert.equal(
    normalizeAddressInput(query, { searchEngine: 'perplexity' }),
    `https://www.perplexity.ai/search?q=${encoded}`,
  );

  // Built-in engine ignores any leftover customSearchUrl.
  assert.equal(
    normalizeAddressInput('cats', {
      searchEngine: 'duckduckgo',
      customSearchUrl: 'https://custom.example.com/?q=%s',
    }),
    'https://duckduckgo.com/?q=cats',
  );

  // Valid custom %s templates (https and http, including multiple placeholders).
  assert.equal(
    normalizeAddressInput('rust borrow checker', {
      searchEngine: 'custom',
      customSearchUrl: 'https://search.example.org/find?q=%s&source=tilde',
    }),
    'https://search.example.org/find?q=rust%20borrow%20checker&source=tilde',
  );
  assert.equal(
    normalizeAddressInput('local docs', {
      searchEngine: 'custom',
      customSearchUrl: 'http://localhost:8080/search?q=%s&echo=%s',
    }),
    'http://localhost:8080/search?q=local%20docs&echo=local%20docs',
  );
  assert.equal(
    searchUrl('cats', { customSearchUrl: 'https://searx.example.com/?q=%s' }),
    'https://searx.example.com/?q=cats',
  );

  // Invalid/empty custom templates fall back gracefully to Google.
  const invalidTemplates = [
    '',
    '   ',
    'https://example.com/search?q=missing-placeholder',
    'javascript:alert(%s)',
    'file:///etc/passwd?q=%s',
    'ftp://example.com/search?q=%s',
    'data:text/html,%s',
    'https://%s',
    'https://exa mple.com/?q=%s',
    'not-a-url-%s',
  ];
  for (const invalid of invalidTemplates) {
    assert.equal(isValidCustomSearchUrl(invalid), false, `expected invalid template: ${invalid}`);
    assert.equal(
      normalizeAddressInput('fallback query', {
        searchEngine: 'custom',
        customSearchUrl: invalid,
      }),
      'https://www.google.com/search?q=fallback%20query',
      `expected Google fallback for template: ${invalid}`,
    );
  }
});
