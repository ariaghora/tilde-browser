import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const SHELL_UI_DIR = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'shell');

/**
 * Explicit, tight allowlist of modules under `packages/ui/src/shell/` that are
 * dedicated top-layer overlay hosts (mounted in top-layer `WebContentsView`s
 * stacked strictly above all tiled and floating pane views in
 * `MainWindow.reconcileViewStack`) or subcomponents rendered exclusively inside
 * those top-layer hosts.
 *
 * Default-deny: any existing or newly added base shell chrome component MUST NOT
 * render menus, popovers, dialogs, listboxes, or `createPortal` overlays.
 */
const TOP_LAYER_HOST_ALLOWLIST = new Set<string>([
  'TopPopoverHost.tsx', // #top-popover unified top-layer host
  'SiteInfoPopover.tsx', // rendered inside TopPopoverHost
  'HttpAuthPrompt.tsx', // rendered inside TopPopoverHost
  'PermissionPromptPill.tsx', // rendered inside TopPopoverHost
  'ToastStack.tsx', // rendered inside TopPopoverHost
  'LinkHoverPill.tsx', // rendered inside TopPopoverHost
  'SettingsModal.tsx', // #settings top-layer host
  'ClearBrowsingDataPanel.tsx', // rendered inside SettingsModal
  'FindInPageBar.tsx', // #find-bar top-layer host
  'ExtensionsControl.tsx', // hosts #extensions-manager top-layer view (ExtensionsManagerHostApp)
]);

/**
 * Base shell chrome components hosted in `chromeView`, `#pane-header`, or
 * `#floating-pane` where local portals and menu/dialog/listbox roles are
 * strictly forbidden because native pane `WebContentsView`s sit above them.
 */
const STRICTLY_FORBIDDEN_BASE_SHELL_FILES = [
  'TabItem.tsx',
  'TopTabBar.tsx',
  'SideTabBar.tsx',
  'PaneHeader.tsx',
  'FloatingPaneHeader.tsx',
  'FloatingPaneChrome.tsx',
  'PaneIsland.tsx',
  'FloatingPaneIsland.tsx',
  'DownloadsControl.tsx',
  'UrlAutocompletePopover.tsx',
  'App.tsx',
];

const FORBIDDEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'createPortal(', regex: /\bcreatePortal\s*\(/g },
  { label: 'createPortal import', regex: /\bimport\b[^;\n]*\bcreatePortal\b/g },
  { label: 'role="menu"', regex: /\brole\s*=\s*(?:"menu"|'menu'|\{\s*['"]menu['"]\s*\})/g },
  { label: 'role="listbox"', regex: /\brole\s*=\s*(?:"listbox"|'listbox'|\{\s*['"]listbox['"]\s*\})/g },
  { label: 'role="dialog"', regex: /\brole\s*=\s*(?:"dialog"|'dialog'|\{\s*['"]dialog['"]\s*\})/g },
  { label: 'aria-modal', regex: /\baria-modal\b/g },
];

/**
 * Strips single-line and block comments while preserving newlines so line
 * numbers remain accurate and doc-comments referencing the invariant do not
 * trigger false positives.
 */
function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (match) => ' '.repeat(match.length));
}

function collectShellTsFiles(dir: string, prefix = ''): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectShellTsFiles(full, rel));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      results.push(rel);
    }
  }
  return results.sort();
}

function findLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

test('overlay layering guardrail: base shell chrome components never render local portals or menus/dialogs/listboxes', () => {
  const files = collectShellTsFiles(SHELL_UI_DIR);
  assert.ok(files.length > 0, `Expected TypeScript files under ${SHELL_UI_DIR}`);

  // Ensure none of the strictly forbidden base shell files ever slip into the allowlist.
  for (const forbiddenFile of STRICTLY_FORBIDDEN_BASE_SHELL_FILES) {
    assert.ok(
      !TOP_LAYER_HOST_ALLOWLIST.has(forbiddenFile),
      `Base shell chrome component "${forbiddenFile}" must never be in TOP_LAYER_HOST_ALLOWLIST`,
    );
    assert.ok(
      files.includes(forbiddenFile),
      `Expected base shell chrome component "${forbiddenFile}" to exist under packages/ui/src/shell/`,
    );
  }

  const violations: string[] = [];

  for (const relPath of files) {
    if (TOP_LAYER_HOST_ALLOWLIST.has(relPath)) {
      continue;
    }
    const fullPath = path.join(SHELL_UI_DIR, relPath);
    const raw = fs.readFileSync(fullPath, 'utf8');
    const code = stripCommentsPreserveLines(raw);

    for (const { label, regex } of FORBIDDEN_PATTERNS) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(code)) !== null) {
        const line = findLineNumber(code, match.index);
        violations.push(`packages/ui/src/shell/${relPath}:${line} uses forbidden pattern "${label}"`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'Base shell chrome components must NEVER render local DOM portals, menus, listboxes, or dialogs.',
      'In Electron, chromeView and #pane-header sit BELOW live pane WebContentsViews, so local DOM',
      'menus/popovers are occluded or clipped. See AGENTS.md ("Electron WebContentsView Layering &',
      'Zero-Occlusion Rule") and migrate every menu/popover to #top-popover (TopPopoverHost.tsx +',
      'bridge.openTopPopover(...)) instead:',
      '',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('overlay layering guardrail: ExtensionsControl only uses createPortal when native #extensions-manager bridge is absent', () => {
  const extPath = path.join(SHELL_UI_DIR, 'ExtensionsControl.tsx');
  const raw = fs.readFileSync(extPath, 'utf8');
  assert.match(
    raw,
    /const useNativeTopLayer = typeof bridge\.toggleExtensionsManager === 'function'/,
    'ExtensionsControl must prefer native top-layer #extensions-manager in Electron mode',
  );
  assert.match(
    raw,
    /!useNativeTopLayer && localOpen[\s\S]{0,160}createPortal\(/,
    'Any createPortal fallback in ExtensionsControl must be strictly gated behind !useNativeTopLayer',
  );
});

test('overlay layering guardrail: TopPopoverKind parity across contract, bridge-types, and window-manager sanitizer', () => {
  const requiredMenuKinds = [
    'tab-context-menu',
    'pane-devtools-menu',
    'pane-overflow-menu',
    'tabbar-overflow-menu',
    'profile-switcher',
    'translation',
  ];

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
  const topPopoverHostSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'TopPopoverHost.tsx'),
    'utf8',
  );

  for (const kind of requiredMenuKinds) {
    assert.ok(
      contractSrc.includes(`'${kind}'`),
      `apps/desktop/src/shared/contract.ts must declare TopPopoverKind '${kind}'`,
    );
    assert.ok(
      bridgeTypesSrc.includes(`'${kind}'`),
      `packages/ui/src/bridge-types.ts must declare TopPopoverKind '${kind}'`,
    );
    assert.ok(
      windowManagerSrc.includes(`value === '${kind}'`),
      `apps/desktop/src/main/window-manager.ts sanitizeTopPopoverKind must allow '${kind}'`,
    );
    assert.ok(
      topPopoverHostSrc.includes(`'${kind}'`),
      `packages/ui/src/shell/TopPopoverHost.tsx must handle TopPopoverKind '${kind}'`,
    );
  }
});

test('overlay layering guardrail: repo-root AGENTS.md documents WebContentsView z-order invariant', () => {
  const agentsPath = path.join(REPO_ROOT, 'AGENTS.md');
  assert.ok(fs.existsSync(agentsPath), 'Expected repo-root AGENTS.md to exist');
  const content = fs.readFileSync(agentsPath, 'utf8');
  assert.ok(content.includes('reconcileViewStack'), 'AGENTS.md must document MainWindow.reconcileViewStack');
  assert.ok(content.includes('#top-popover'), 'AGENTS.md must document #top-popover');
  assert.ok(content.includes('TopPopoverHost.tsx'), 'AGENTS.md must reference TopPopoverHost.tsx');
  assert.ok(
    content.includes('overlay-layering-guardrail.test.mts'),
    'AGENTS.md must reference overlay-layering-guardrail.test.mts',
  );
});
