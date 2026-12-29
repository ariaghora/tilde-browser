import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const MAIN_DIR = path.join(DESKTOP_DIR, 'src', 'main');
const requireFromTest = createRequire(import.meta.url);

const suitesMod = requireFromTest('../dist/main/smoke/suites.js') as {
  SMOKE_SUITE_NAMES: readonly string[];
  DEFAULT_SMOKE_SUITES: readonly string[];
  SMOKE_SUITE_REGISTRY: Record<
    string,
    {
      name: string;
      description: string;
      defaultEnabled: boolean;
      requiresVisibleWindows: boolean;
      needsMainWindow: boolean;
      needsHttpServer: boolean;
      needsDrm: boolean;
      needsExtensions: boolean;
      needsPrivacyServices: boolean;
    }
  >;
  parseSmokeCliArgs: (
    argv: readonly string[],
    env?: Readonly<Record<string, string | undefined>>,
  ) => {
    ok: boolean;
    error?: string;
    listSuites: boolean;
    allowVisibleWindows: boolean;
    explicitSelection: boolean;
    suites: readonly string[];
    needsDrm: boolean;
    needsMainWindow: boolean;
    needsHttpServer: boolean;
    needsExtensions: boolean;
    needsPrivacyServices: boolean;
  };
  formatSuiteList: () => string;
};

function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '');
}

test('index.ts hides macOS Dock icon in SMOKE_CHECK and VERIFY_DRM modes before window creation', () => {
  const indexSource = stripCommentsPreserveLines(
    fs.readFileSync(path.join(MAIN_DIR, 'index.ts'), 'utf8'),
  );

  assert.match(
    indexSource,
    /dock\?\.\s*hide\?\.\s*\(\s*\)/,
    'index.ts must invoke app.dock?.hide?.() on macOS for headless smoke/DRM runs',
  );
  assert.match(
    indexSource,
    /if\s*\(\s*SMOKE_CHECK\s*\|\|\s*VERIFY_DRM\s*\)\s*\{\s*hideDockForHeadlessMode\(\s*\)/,
    'index.ts must hide the macOS Dock whenever SMOKE_CHECK or VERIFY_DRM is active',
  );

  // Confirm SMOKE_CHECK and VERIFY_DRM both return before applyDockIcon() is called.
  const smokeReturnIdx = indexSource.indexOf('runSmokeCheck(');
  const drmReturnIdx = indexSource.indexOf('runDrmVerify(');
  const applyDockCallIdx = indexSource.indexOf('\n  applyDockIcon();');
  assert.ok(smokeReturnIdx > 0, 'index.ts must invoke runSmokeCheck');
  assert.ok(drmReturnIdx > 0, 'index.ts must invoke runDrmVerify');
  assert.ok(applyDockCallIdx > smokeReturnIdx, 'SMOKE_CHECK must return before applyDockIcon()');
  assert.ok(applyDockCallIdx > drmReturnIdx, 'VERIFY_DRM must return before applyDockIcon()');
});

test('default smoke-check.ts paths NEVER steal focus or show visible OS windows', () => {
  const smokeSource = stripCommentsPreserveLines(
    fs.readFileSync(path.join(MAIN_DIR, 'smoke-check.ts'), 'utf8'),
  );

  const forbiddenInDefaultSmoke: Array<{ label: string; regex: RegExp }> = [
    { label: 'app.focus(...)', regex: /\bapp\.focus\s*\(/g },
    { label: 'show: true', regex: /\bshow\s*:\s*true\b/g },
    { label: '.window.show()', regex: /\.window\.show\s*\(/g },
    { label: '.window.focus()', regex: /\.window\.focus\s*\(/g },
    { label: 'new BrowserWindow(', regex: /\bnew\s+BrowserWindow\s*\(/g },
    { label: 'CGWindowListCopyWindowInfo', regex: /\bCGWindowListCopyWindowInfo\b/g },
  ];

  const violations: string[] = [];
  for (const rule of forbiddenInDefaultSmoke) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(smokeSource)) !== null) {
      const line = smokeSource.slice(0, match.index).split('\n').length;
      violations.push(`smoke-check.ts:${line} forbidden pattern: ${rule.label}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Default smoke-check.ts must stay 100% hidden/silent:\n${violations.join('\n')}`,
  );

  // Confirm opt-in visible window suite is strictly gated behind allowVisibleWindows.
  assert.match(
    smokeSource,
    /if\s*\(\s*hasSuite\('window-focus-os'\)\s*&&\s*allowVisibleWindows\s*\)/,
    'runWindowFocusOsSuite must only be invoked inside an explicit allowVisibleWindows gate',
  );
});

test('window-focus-os.ts enforces runtime allowVisibleWindows guard', () => {
  const focusOsSource = stripCommentsPreserveLines(
    fs.readFileSync(path.join(MAIN_DIR, 'smoke', 'window-focus-os.ts'), 'utf8'),
  );
  assert.match(
    focusOsSource,
    /if\s*\(\s*!options\.allowVisibleWindows\s*\)\s*\{\s*throw\s+new\s+Error/,
    'window-focus-os.ts must throw if invoked without options.allowVisibleWindows === true',
  );
});

test('child overlay/HUD controllers guard showInactive() on host window visibility', () => {
  const overlaySource = stripCommentsPreserveLines(
    fs.readFileSync(path.join(MAIN_DIR, 'overlay-window.ts'), 'utf8'),
  );
  const hudSource = stripCommentsPreserveLines(
    fs.readFileSync(path.join(MAIN_DIR, 'passive-hud-window.ts'), 'utf8'),
  );

  assert.match(
    overlaySource,
    /if\s*\(\s*hostVisible\s*\)\s*\{[\s\S]{0,160}win\.showInactive\(\)/,
    'OverlayWindowController must not call win.showInactive() when its parent window is hidden',
  );
  assert.match(
    hudSource,
    /hostVisible\s*&&\s*!win\.isVisible\(\)\s*&&\s*this\.isHostFocused\(\)/,
    'PassiveHudController must not call win.showInactive() when its parent window is hidden',
  );
});

test('parseSmokeCliArgs defaults to all silent suites and excludes window-focus-os', () => {
  const parsed = suitesMod.parseSmokeCliArgs(['electron', '.', '--smoke-check'], {});
  assert.equal(parsed.ok, true);
  assert.equal(parsed.listSuites, false);
  assert.equal(parsed.allowVisibleWindows, false);
  assert.equal(parsed.explicitSelection, false);
  assert.deepEqual(parsed.suites, suitesMod.DEFAULT_SMOKE_SUITES);
  assert.equal(parsed.suites.includes('window-focus-os'), false);
  assert.equal(parsed.suites.includes('settings'), true);
  assert.equal(parsed.suites.includes('theme'), true);
  assert.equal(parsed.suites.includes('updater'), true);
  assert.equal(parsed.suites.includes('passwords'), true);
  assert.equal(parsed.suites.includes('translation'), true);
});

test('parseSmokeCliArgs supports --suite, --smoke-suite, TILDE_SMOKE_SUITES, and --list-suites', () => {
  const single = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=updater'], {});
  assert.equal(single.ok, true);
  assert.deepEqual(single.suites, ['updater']);
  assert.equal(single.needsMainWindow, false);
  assert.equal(single.needsHttpServer, false);
  assert.equal(single.needsDrm, false);

  const passwordsOnly = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=passwords'], {});
  assert.equal(passwordsOnly.ok, true);
  assert.deepEqual(passwordsOnly.suites, ['passwords']);
  assert.equal(passwordsOnly.needsMainWindow, false);
  assert.equal(passwordsOnly.needsHttpServer, true);
  assert.equal(passwordsOnly.needsDrm, false);
  assert.equal(suitesMod.SMOKE_SUITE_REGISTRY.passwords.requiresVisibleWindows, false);

  const translationOnly = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=translation'], {});
  assert.equal(translationOnly.ok, true);
  assert.deepEqual(translationOnly.suites, ['translation']);
  assert.equal(translationOnly.needsMainWindow, false);
  assert.equal(translationOnly.needsHttpServer, true);
  assert.equal(translationOnly.needsDrm, false);
  assert.equal(suitesMod.SMOKE_SUITE_REGISTRY.translation.requiresVisibleWindows, false);

  const multi = suitesMod.parseSmokeCliArgs(
    ['--smoke-check', '--suite', 'theme,settings', '--smoke-suite=updater,theme'],
    {},
  );
  assert.equal(multi.ok, true);
  assert.deepEqual(multi.suites, ['theme', 'settings', 'updater']);
  assert.equal(multi.needsMainWindow, true);
  assert.equal(multi.needsHttpServer, true);
  assert.equal(multi.needsDrm, false);

  const fromEnv = suitesMod.parseSmokeCliArgs(['--smoke-check'], {
    TILDE_SMOKE_SUITES: 'core,drm',
  });
  assert.equal(fromEnv.ok, true);
  assert.deepEqual(fromEnv.suites, ['core', 'drm']);
  assert.equal(fromEnv.needsDrm, true);

  const listed = suitesMod.parseSmokeCliArgs(['--smoke-check', '--list-suites'], {});
  assert.equal(listed.ok, true);
  assert.equal(listed.listSuites, true);
  const formatted = suitesMod.formatSuiteList();
  for (const name of suitesMod.SMOKE_SUITE_NAMES) {
    assert.ok(formatted.includes(name), `formatSuiteList() should include suite ${name}`);
  }
});

test('parseSmokeCliArgs fails fast on unknown suites and ungated window-focus-os', () => {
  const unknown = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=bogus-suite'], {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error ?? '', /Unknown smoke suite/i);
  assert.match(unknown.error ?? '', /settings/);

  const gatedFail = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=window-focus-os'], {});
  assert.equal(gatedFail.ok, false);
  assert.match(gatedFail.error ?? '', /--allow-visible-windows/);

  const gatedFlagOk = suitesMod.parseSmokeCliArgs(
    ['--smoke-check', '--suite=window-focus-os', '--allow-visible-windows'],
    {},
  );
  assert.equal(gatedFlagOk.ok, true);
  assert.equal(gatedFlagOk.allowVisibleWindows, true);
  assert.deepEqual(gatedFlagOk.suites, ['window-focus-os']);

  const gatedEnvOk = suitesMod.parseSmokeCliArgs(['--smoke-check', '--suite=window-focus-os'], {
    TILDE_SMOKE_ALLOW_VISIBLE: '1',
  });
  assert.equal(gatedEnvOk.ok, true);
  assert.equal(gatedEnvOk.allowVisibleWindows, true);
});
