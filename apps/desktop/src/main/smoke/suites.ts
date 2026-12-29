/**
 * Pure-Node registry and CLI/env parser for Tilde's live Electron E2E runner
 * (`--smoke-check`). Kept strictly free of `electron` imports so unit tests
 * and static guardrails can import and validate it directly in Node.
 */

export const SMOKE_SUITE_NAMES = [
  'core',
  'drm',
  'floating',
  'command-bar',
  'drag-drop',
  'browsing',
  'identity',
  'extensions',
  'fullscreen',
  'settings',
  'autocomplete',
  'overlays',
  'navigation',
  'profiles',
  'theme',
  'updater',
  'webauthn',
  'passwords',
  'translation',
  'window-focus-os',
] as const;

export type SmokeSuiteName = (typeof SMOKE_SUITE_NAMES)[number];

export interface SmokeSuiteMeta {
  readonly name: SmokeSuiteName;
  readonly description: string;
  /** Included in default `--smoke-check` runs (must be 100% silent & hidden). */
  readonly defaultEnabled: boolean;
  /** Opens visible OS windows / calls `app.focus({ steal: true })`; requires explicit opt-in. */
  readonly requiresVisibleWindows: boolean;
  /** Needs the shared hidden primary `MainWindow` harness. */
  readonly needsMainWindow: boolean;
  /** Needs the local loopback smoke HTTP server. */
  readonly needsHttpServer: boolean;
  /** Needs Widevine CDM component initialization (`initDrm`). */
  readonly needsDrm: boolean;
  /** Needs `ExtensionManager` initialized on the shared harness. */
  readonly needsExtensions: boolean;
  /** Needs `PermissionManager` & `SiteDataManager` on the shared harness. */
  readonly needsPrivacyServices: boolean;
}

export const SMOKE_SUITE_REGISTRY: Readonly<Record<SmokeSuiteName, SmokeSuiteMeta>> = {
  core: {
    name: 'core',
    description:
      'Boot, shell/overlay/command UI, layout, gutters, traffic lights, border-radius, auto-hide titlebar, tiling ergonomics',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  drm: {
    name: 'drm',
    description: 'Widevine CDM components & EME requestMediaKeySystemAccess check',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: false,
    needsDrm: true,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  floating: {
    name: 'floating',
    description: 'Floating panes, z-order, move/resize, focus promotion, border-radius, dock-back',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  'command-bar': {
    name: 'command-bar',
    description: 'Command Bar (⌘K) open, z-order, query/execute action, pane jump, clean close',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  'drag-drop': {
    name: 'drag-drop',
    description:
      'Link drag-to-split, external URL drop, ⌥-float, tab-bar drop, unsafe URL rejection, ⌥-click',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  browsing: {
    name: 'browsing',
    description:
      'History, bookmarks, zoom, mute, find-in-page, popups, reopen, redirects, real-click nav stability, tab naming, workspace restore',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  identity: {
    name: 'identity',
    description:
      'Browser identity UA/Sec-CH-UA* Client Hints, JS consistency, Google auth cross-boundary redirect stability',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  extensions: {
    name: 'extensions',
    description:
      'MV3 extensions load/unload, content script isolation, popups, Extensions Manager z-order, companion & detached DevTools',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: true,
    needsPrivacyServices: false,
  },
  fullscreen: {
    name: 'fullscreen',
    description: 'HTML5 fullscreen full-bleed takeover, 0pt radius, suppressed overlays, clean restore',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  settings: {
    name: 'settings',
    description:
      'Settings modal & Appearance/Tab bar mode live sync, search defaults, site data cleanup, Clear Browsing Data, permissions, resilience/errors, Memory Saver',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: true,
    needsPrivacyServices: true,
  },
  autocomplete: {
    name: 'autocomplete',
    description:
      'URL omnibox autocomplete, ranking, n→ne hover sweep, recommendation-first Return, new tab/pane URL auto-focus',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  overlays: {
    name: 'overlays',
    description:
      'Top-layer popovers, migrated shell menus, #settings z-order invariants, click-to-focus / pointer focus / passive HUD',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  navigation: {
    name: 'navigation',
    description: 'Keyboard tab cycling, ⌘1–⌘9, ⌥⌘Arrows directional focus, MRU close order',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: true,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  profiles: {
    name: 'profiles',
    description: 'Flat sidebar, legacy migration, multi-profile isolation, profile switcher popover',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  theme: {
    name: 'theme',
    description: 'White #ffffff web canvas pixels, color-scheme: dark, about:blank & live dark/light adaptive theme',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  updater: {
    name: 'updater',
    description: 'Auto-update preload IPC, Settings About (dark & light + z-order), autoCheckUpdates persistence',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  webauthn: {
    name: 'webauthn',
    description:
      'WebAuthn Hybrid Passkey (QR / caBLEv2) + Touch ID E2E, top-layer QR/method sheets, Cancel/Esc/Abort/close teardown, IPC shell isolation, Google BotGuard coexistence, and BLE scanner self-test',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: false,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  passwords: {
    name: 'passwords',
    description:
      'Built-in per-profile Password Manager E2E: encrypted save prompt & #top-popover z-order, autofill + input/change events, strong password generation, Settings opt-out toggle, and Profile A/B isolation',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  translation: {
    name: 'translation',
    description:
      'Native on-device page translation E2E: tilde-translate-helper --self-test, language detection, #top-popover z-order above tiled+floating panes, Replace/Bilingual/Show Original DOM integrity, SPA MutationObserver, Alt-hover peek tooltip, Never translate site persistence, and BotGuard prototype safety',
    defaultEnabled: true,
    requiresVisibleWindows: false,
    needsMainWindow: false,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
  'window-focus-os': {
    name: 'window-focus-os',
    description:
      'Opt-in OS-level CGWindowListCopyWindowInfo visible-window hover & focus-steal z-order check (requires --allow-visible-windows)',
    defaultEnabled: false,
    requiresVisibleWindows: true,
    needsMainWindow: false,
    needsHttpServer: true,
    needsDrm: false,
    needsExtensions: false,
    needsPrivacyServices: false,
  },
};

export const DEFAULT_SMOKE_SUITES: readonly SmokeSuiteName[] = SMOKE_SUITE_NAMES.filter(
  (name) => SMOKE_SUITE_REGISTRY[name].defaultEnabled,
);

const SUITE_NAME_SET = new Set<string>(SMOKE_SUITE_NAMES);

export function isSmokeSuiteName(value: string): value is SmokeSuiteName {
  return SUITE_NAME_SET.has(value);
}

export interface ParsedSmokeCliArgs {
  readonly ok: boolean;
  readonly error?: string;
  readonly listSuites: boolean;
  readonly allowVisibleWindows: boolean;
  readonly explicitSelection: boolean;
  readonly suites: readonly SmokeSuiteName[];
  readonly needsDrm: boolean;
  readonly needsMainWindow: boolean;
  readonly needsHttpServer: boolean;
  readonly needsExtensions: boolean;
  readonly needsPrivacyServices: boolean;
}

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function splitSuiteTokens(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function parseSmokeCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): ParsedSmokeCliArgs {
  let listSuites = false;
  let allowVisibleWindows = isTruthyEnvFlag(env.TILDE_SMOKE_ALLOW_VISIBLE);
  const rawTokens: string[] = [];
  let explicitSelection = false;

  if (env.TILDE_SMOKE_SUITES && env.TILDE_SMOKE_SUITES.trim().length > 0) {
    explicitSelection = true;
    rawTokens.push(...splitSuiteTokens(env.TILDE_SMOKE_SUITES));
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--list-suites' || arg === '--smoke-list-suites') {
      listSuites = true;
      continue;
    }
    if (arg === '--allow-visible-windows') {
      allowVisibleWindows = true;
      continue;
    }
    if (arg.startsWith('--suite=') || arg.startsWith('--smoke-suite=')) {
      explicitSelection = true;
      const value = arg.slice(arg.indexOf('=') + 1);
      rawTokens.push(...splitSuiteTokens(value));
      continue;
    }
    if (arg === '--suite' || arg === '--smoke-suite') {
      explicitSelection = true;
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return {
          ok: false,
          error: `Missing suite name after ${arg}. Valid suites: ${SMOKE_SUITE_NAMES.join(', ')}`,
          listSuites,
          allowVisibleWindows,
          explicitSelection,
          suites: [],
          needsDrm: false,
          needsMainWindow: false,
          needsHttpServer: false,
          needsExtensions: false,
          needsPrivacyServices: false,
        };
      }
      rawTokens.push(...splitSuiteTokens(next));
      i += 1;
    }
  }

  if (listSuites) {
    return {
      ok: true,
      listSuites: true,
      allowVisibleWindows,
      explicitSelection,
      suites: [],
      needsDrm: false,
      needsMainWindow: false,
      needsHttpServer: false,
      needsExtensions: false,
      needsPrivacyServices: false,
    };
  }

  const selected: SmokeSuiteName[] = [];
  const unknown: string[] = [];

  if (!explicitSelection) {
    selected.push(...DEFAULT_SMOKE_SUITES);
  } else {
    if (rawTokens.length === 0) {
      return {
        ok: false,
        error: `Empty --suite selection. Valid suites: ${SMOKE_SUITE_NAMES.join(', ')}`,
        listSuites: false,
        allowVisibleWindows,
        explicitSelection: true,
        suites: [],
        needsDrm: false,
        needsMainWindow: false,
        needsHttpServer: false,
        needsExtensions: false,
        needsPrivacyServices: false,
      };
    }
    for (const token of rawTokens) {
      if (token === 'all') {
        for (const name of DEFAULT_SMOKE_SUITES) {
          if (!selected.includes(name)) selected.push(name);
        }
        continue;
      }
      if (!isSmokeSuiteName(token)) {
        if (!unknown.includes(token)) unknown.push(token);
        continue;
      }
      if (!selected.includes(token)) {
        selected.push(token);
      }
    }
  }

  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Unknown smoke suite(s): ${unknown.join(', ')}. Valid suites: ${SMOKE_SUITE_NAMES.join(', ')}`,
      listSuites: false,
      allowVisibleWindows,
      explicitSelection,
      suites: [],
      needsDrm: false,
      needsMainWindow: false,
      needsHttpServer: false,
      needsExtensions: false,
      needsPrivacyServices: false,
    };
  }

  const visibleSuites = selected.filter((name) => SMOKE_SUITE_REGISTRY[name].requiresVisibleWindows);
  if (visibleSuites.length > 0 && !allowVisibleWindows) {
    return {
      ok: false,
      error: `Suite(s) ${visibleSuites.join(', ')} open visible OS windows and steal focus. Pass --allow-visible-windows (or TILDE_SMOKE_ALLOW_VISIBLE=1) to opt in.`,
      listSuites: false,
      allowVisibleWindows,
      explicitSelection,
      suites: [],
      needsDrm: false,
      needsMainWindow: false,
      needsHttpServer: false,
      needsExtensions: false,
      needsPrivacyServices: false,
    };
  }

  return {
    ok: true,
    listSuites: false,
    allowVisibleWindows,
    explicitSelection,
    suites: selected,
    needsDrm: selected.some((name) => SMOKE_SUITE_REGISTRY[name].needsDrm),
    needsMainWindow: selected.some((name) => SMOKE_SUITE_REGISTRY[name].needsMainWindow),
    needsHttpServer: selected.some((name) => SMOKE_SUITE_REGISTRY[name].needsHttpServer),
    needsExtensions: selected.some((name) => SMOKE_SUITE_REGISTRY[name].needsExtensions),
    needsPrivacyServices: selected.some((name) => SMOKE_SUITE_REGISTRY[name].needsPrivacyServices),
  };
}

export function formatSuiteList(): string {
  const maxNameLen = Math.max(...SMOKE_SUITE_NAMES.map((n) => n.length));
  const lines: string[] = [
    'Available Tilde E2E smoke suites (--suite=<name1,name2>):',
    '',
  ];
  for (const name of SMOKE_SUITE_NAMES) {
    const meta = SMOKE_SUITE_REGISTRY[name];
    const tag = meta.requiresVisibleWindows ? ' [opt-in: --allow-visible-windows]' : '';
    lines.push(`  ${name.padEnd(maxNameLen + 2)}${meta.description}${tag}`);
  }
  lines.push('');
  lines.push('Examples:');
  lines.push('  pnpm --dir apps/desktop smoke -- --suite=settings');
  lines.push('  pnpm --dir apps/desktop smoke -- --suite=theme,updater');
  lines.push('  pnpm --dir apps/desktop smoke -- --suite=window-focus-os --allow-visible-windows');
  return lines.join('\n');
}
