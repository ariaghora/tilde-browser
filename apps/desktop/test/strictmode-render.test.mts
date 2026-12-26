import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const UI_DIR = path.join(REPO_ROOT, 'packages', 'ui');
const ELECTRON_BIN = path.join(DESKTOP_DIR, 'node_modules', '.bin', 'electron');
const VITE_ENTRY = path.join(UI_DIR, 'node_modules', 'vite', 'dist', 'node', 'index.js');

interface StrictModeHarnessReport {
  isDevMode: boolean;
  scenarios: {
    app: {
      ok: boolean;
      mountedIslands: number;
      extensionsManagerOpened: boolean;
      urlAutocompleteTyped: boolean;
      urlSuggestionCount: number;
    };
    settingsModal: {
      ok: boolean;
      sectionsVisited: number;
    };
    topPopoverHost: {
      ok: boolean;
      kindsVerified: string[];
    };
    commandBar: {
      ok: boolean;
      resultsRendered: number;
    };
    extensionsControl: {
      ok: boolean;
      popoverOpened: boolean;
    };
  };
  consoleErrors: string[];
  consoleWarnings: string[];
  pageErrors: string[];
  electronConsoleErrors: Array<{ level: number; message: string }>;
  renderProcessGone: string[];
  loadFailures: string[];
}

const HARNESS_MODULE_ID = '/__strictmode_harness.tsx';
const HARNESS_HTML_ROUTE = '/__strictmode_harness.html';

const HARNESS_SOURCE = `
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/tokens.css';
import '/src/primitives/primitives.css';
import '/src/shared/shared.css';
import '/src/shell/shell.css';
import '/src/command/command.css';
import { getCommandBridge, getShellBridge } from '/src/bridge';
import { App } from '/src/shell/App';
import { SettingsModal, type SettingsSectionId } from '/src/shell/SettingsModal';
import { ClearBrowsingDataPanel } from '/src/shell/ClearBrowsingDataPanel';
import { TopPopoverHost } from '/src/shell/TopPopoverHost';
import { CommandBar } from '/src/command/CommandBar';
import { ExtensionsControl } from '/src/shell/ExtensionsControl';

const consoleErrors: string[] = [];
const consoleWarnings: string[] = [];
const pageErrors: string[] = [];

const origError = console.error.bind(console);
const origWarn = console.warn.bind(console);

function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) return arg.stack || arg.message;
      if (typeof arg === 'string') return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

console.error = (...args: unknown[]) => {
  consoleErrors.push(formatArgs(args));
  origError(...args);
};

console.warn = (...args: unknown[]) => {
  consoleWarnings.push(formatArgs(args));
  origWarn(...args);
};

window.addEventListener('error', (event) => {
  pageErrors.push(event.error?.stack || event.message || String(event));
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  pageErrors.push(reason instanceof Error ? reason.stack || reason.message : String(reason));
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  fn: () => T | null | false | undefined,
  timeoutMs = 5000,
  stepMs = 25,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = fn();
      if (value) return value;
    } catch {
      // retry
    }
    await delay(stepMs);
  }
  return null;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function mountHost(): { el: HTMLDivElement; cleanup: () => Promise<void>; root: ReturnType<typeof createRoot> } {
  const el = document.createElement('div');
  el.style.width = '1280px';
  el.style.height = '820px';
  document.body.appendChild(el);
  const root = createRoot(el);
  return {
    el,
    root,
    cleanup: async () => {
      root.unmount();
      await delay(40);
      el.remove();
    },
  };
}

async function runAll(): Promise<void> {
  const bridge = getShellBridge();
  const initialSnap = await bridge.getState();

  // 1. App under StrictMode (including Extensions Manager + typing in URL autocomplete)
  let appOk = false;
  let mountedIslands = 0;
  let extensionsManagerOpened = false;
  let urlAutocompleteTyped = false;
  let urlSuggestionCount = 0;

  {
    const { root, cleanup } = mountHost();
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    const islands = await waitFor(() => {
      const nodes = document.querySelectorAll('.pane-island');
      return nodes.length > 0 ? nodes : null;
    });
    mountedIslands = islands ? islands.length : 0;

    // Open Extensions Manager via toolbar button and verify dialog renders cleanly
    const extBtn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('.tilde-ext-overflow-btn'),
      3000,
    );
    if (extBtn) {
      extBtn.click();
      const extDialog = await waitFor(
        () => document.querySelector('.tilde-ext-popover[role="dialog"]'),
        3000,
      );
      extensionsManagerOpened = Boolean(extDialog);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await delay(50);
    }

    // Ensure pane headers are pinned so .pane-title is rendered inline, then open URL autocomplete and type
    const snapBeforeUrl = await bridge.getState();
    if (snapBeforeUrl.paneHeaderAutoHide) {
      await bridge.togglePaneHeaderAutoHide?.();
      await delay(50);
    }
    const paneTitle = await waitFor(
      () => document.querySelector<HTMLElement>('.pane-island .pane-title[role="button"]'),
      3000,
    );
    if (paneTitle) {
      paneTitle.click();
      const urlInput = await waitFor(
        () => document.querySelector<HTMLInputElement>('.pane-url-input'),
        3000,
      );
      if (urlInput) {
        for (const q of ['a', 'al', 'apple', 'github', 'docs']) {
          setNativeInputValue(urlInput, q);
          await delay(45);
        }
        const options = await waitFor(() => {
          const list = document.querySelectorAll(
            '.tilde-top-popover-host[data-popover-kind="url-autocomplete"] [role="option"]',
          );
          return list.length > 0 ? list : null;
        }, 3000);
        urlSuggestionCount = options ? options.length : 0;
        urlAutocompleteTyped = urlSuggestionCount > 0;
        urlInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await delay(50);
      }
    }

    appOk = mountedIslands > 0 && extensionsManagerOpened && urlAutocompleteTyped;
    await cleanup();
  }

  // 2. SettingsModal under StrictMode across all 6 sections
  let settingsOk = false;
  let sectionsVisited = 0;
  {
    const sections: SettingsSectionId[] = [
      'general',
      'appearance',
      'privacy',
      'permissions',
      'performance',
      'shortcuts',
    ];
    let setSectionExternal: ((s: SettingsSectionId) => void) | null = null;
    function SettingsHarness() {
      const [section, setSection] = useState<SettingsSectionId>('general');
      setSectionExternal = setSection;
      return (
        <SettingsModal
          open
          settings={initialSnap.settings!}
          activeSection={section}
          onSectionChange={setSection}
          onClose={() => undefined}
          onUpdateSettings={() => undefined}
          onResetSettings={() => undefined}
          clearDataSlot={<ClearBrowsingDataPanel embedded onClear={() => undefined} />}
          permissions={[]}
          sleepingPaneCount={1}
        />
      );
    }

    const { root, cleanup } = mountHost();
    root.render(
      <StrictMode>
        <SettingsHarness />
      </StrictMode>,
    );
    const dialog = await waitFor(() => document.querySelector('.tilde-settings-dialog[role="dialog"]'), 3000);
    if (dialog) {
      for (const sec of sections) {
        setSectionExternal?.(sec);
        await delay(30);
        sectionsVisited += 1;
      }
      settingsOk = sectionsVisited === sections.length;
    }
    await cleanup();
  }

  // 3. TopPopoverHost under StrictMode across menus + popovers + URL autocomplete
  let topPopoverOk = false;
  const kindsVerified: string[] = [];
  {
    const { root, cleanup } = mountHost();
    root.render(
      <StrictMode>
        <TopPopoverHost bridge={bridge} />
      </StrictMode>,
    );
    await delay(50);
    const snap = await bridge.getState();
    const activePaneId = snap.activePaneId;
    const activeTabId = snap.activeTabId;

    const payloads: Array<{ kind: string; payload: Parameters<NonNullable<typeof bridge.openTopPopover>>[0] }> = [
      {
        kind: 'site-info',
        payload: {
          kind: 'site-info',
          paneId: activePaneId,
          anchorRect: { x: 140, y: 48, width: 24, height: 24 },
          placement: 'below',
        },
      },
      {
        kind: 'downloads',
        payload: {
          kind: 'downloads',
          anchorRect: { x: 1080, y: 8, width: 24, height: 24 },
          placement: 'top',
        },
      },
      {
        kind: 'url-autocomplete',
        payload: {
          kind: 'url-autocomplete',
          paneId: activePaneId,
          query: 'apple',
          anchorRect: { x: 120, y: 48, width: 380, height: 28 },
          placement: 'below',
        },
      },
      {
        kind: 'tab-context-menu',
        payload: {
          kind: 'tab-context-menu',
          tabId: activeTabId,
          anchorRect: { x: 180, y: 24, width: 1, height: 1 },
          placement: 'top',
        },
      },
      {
        kind: 'pane-devtools-menu',
        payload: {
          kind: 'pane-devtools-menu',
          paneId: activePaneId,
          anchorRect: { x: 420, y: 48, width: 24, height: 24 },
          placement: 'below',
        },
      },
      {
        kind: 'pane-overflow-menu',
        payload: {
          kind: 'pane-overflow-menu',
          paneId: activePaneId,
          anchorRect: { x: 448, y: 48, width: 24, height: 24 },
          placement: 'below',
        },
      },
      {
        kind: 'tabbar-overflow-menu',
        payload: {
          kind: 'tabbar-overflow-menu',
          anchorRect: { x: 1120, y: 8, width: 24, height: 24 },
          placement: 'top',
        },
      },
      {
        kind: 'profile-switcher',
        payload: {
          kind: 'profile-switcher',
          anchorRect: { x: 16, y: 760, width: 120, height: 24 },
          placement: 'side',
        },
      },
    ];

    for (const item of payloads) {
      await bridge.openTopPopover?.(item.payload);
      const rendered = await waitFor(
        () =>
          document.querySelector(
            '.tilde-top-popover-host[data-popover-kind="' + item.kind + '"]',
          ),
        2000,
      );
      if (rendered) {
        kindsVerified.push(item.kind);
      }
      if (item.kind === 'url-autocomplete') {
        await bridge.openTopPopover?.({
          ...item.payload,
          query: 'github',
        });
        await delay(40);
      }
    }
    await bridge.closeTopPopover?.();
    await delay(40);
    topPopoverOk = kindsVerified.length === payloads.length;
    await cleanup();
  }

  // 4. CommandBar under StrictMode
  let commandBarOk = false;
  let resultsRendered = 0;
  {
    const commandBridge = getCommandBridge();
    const { root, cleanup } = mountHost();
    root.render(
      <StrictMode>
        <CommandBar bridge={commandBridge} standalone />
      </StrictMode>,
    );
    await bridge.openCommandBar?.('');
    const cmdInput = await waitFor(
      () => document.querySelector<HTMLInputElement>('.cmd-input'),
      3000,
    );
    if (cmdInput) {
      setNativeInputValue(cmdInput, 'split');
      await delay(50);
      setNativeInputValue(cmdInput, '>');
      await delay(50);
      resultsRendered = document.querySelectorAll('.cmd-item').length;
      commandBarOk = resultsRendered > 0;
    }
    await bridge.closeCommandBar?.();
    await delay(100);
    await cleanup();
  }

  // 5. ExtensionsControl standalone under StrictMode (opening Extensions Manager)
  let extControlOk = false;
  let extPopoverOpened = false;
  {
    const { root, cleanup } = mountHost();
    root.render(
      <StrictMode>
        <ExtensionsControl bridge={bridge} placement="top" />
      </StrictMode>,
    );
    const btn = await waitFor(
      () => document.querySelector<HTMLButtonElement>('.tilde-ext-overflow-btn'),
      3000,
    );
    if (btn) {
      btn.click();
      const popover = await waitFor(
        () => document.querySelector('.tilde-ext-popover[role="dialog"]'),
        3000,
      );
      extPopoverOpened = Boolean(popover);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await delay(50);
    }
    extControlOk = extPopoverOpened;
    await cleanup();
  }

  (window as unknown as { __strictModeReport: unknown }).__strictModeReport = {
    isDevMode: Boolean(import.meta.env.DEV),
    scenarios: {
      app: {
        ok: appOk,
        mountedIslands,
        extensionsManagerOpened,
        urlAutocompleteTyped,
        urlSuggestionCount,
      },
      settingsModal: {
        ok: settingsOk,
        sectionsVisited,
      },
      topPopoverHost: {
        ok: topPopoverOk,
        kindsVerified,
      },
      commandBar: {
        ok: commandBarOk,
        resultsRendered,
      },
      extensionsControl: {
        ok: extControlOk,
        popoverOpened: extPopoverOpened,
      },
    },
    consoleErrors,
    consoleWarnings,
    pageErrors,
  };
}

runAll().catch((err) => {
  pageErrors.push(err instanceof Error ? err.stack || err.message : String(err));
  (window as unknown as { __strictModeReport: unknown }).__strictModeReport = {
    isDevMode: Boolean(import.meta.env.DEV),
    scenarios: {
      app: { ok: false, mountedIslands: 0, extensionsManagerOpened: false, urlAutocompleteTyped: false, urlSuggestionCount: 0 },
      settingsModal: { ok: false, sectionsVisited: 0 },
      topPopoverHost: { ok: false, kindsVerified: [] },
      commandBar: { ok: false, resultsRendered: 0 },
      extensionsControl: { ok: false, popoverOpened: false },
    },
    consoleErrors,
    consoleWarnings,
    pageErrors,
  };
});
`;

const ELECTRON_RUNNER_SCRIPT = `
const { app, BrowserWindow } = require('electron');

const targetUrl = process.env.STRICTMODE_URL;
if (!targetUrl) {
  console.error('Missing STRICTMODE_URL');
  app.exit(1);
}

app.dock?.hide();

const electronConsoleErrors = [];
const renderProcessGone = [];
const loadFailures = [];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.webContents.on('console-message', (_event, level, message) => {
    // Electron console-message levels: 0=verbose, 1=info, 2=warning, 3=error
    if (level >= 2) {
      electronConsoleErrors.push({ level, message });
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    renderProcessGone.push(JSON.stringify(details));
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    loadFailures.push(errorCode + ' ' + errorDescription + ' ' + validatedURL);
  });

  await win.loadURL(targetUrl);

  const deadline = Date.now() + 25000;
  let report = null;
  while (Date.now() < deadline) {
    report = await win.webContents.executeJavaScript('window.__strictModeReport || null', true);
    if (report) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  const finalPayload = report
    ? { ...report, electronConsoleErrors, renderProcessGone, loadFailures }
    : {
        isDevMode: false,
        scenarios: {
          app: { ok: false, mountedIslands: 0, extensionsManagerOpened: false, urlAutocompleteTyped: false, urlSuggestionCount: 0 },
          settingsModal: { ok: false, sectionsVisited: 0 },
          topPopoverHost: { ok: false, kindsVerified: [] },
          commandBar: { ok: false, resultsRendered: 0 },
          extensionsControl: { ok: false, popoverOpened: false },
        },
        consoleErrors: ['StrictMode harness timed out waiting for __strictModeReport'],
        consoleWarnings: [],
        pageErrors: [],
        electronConsoleErrors,
        renderProcessGone,
        loadFailures,
      };

  process.stdout.write('STRICTMODE_RESULT:' + JSON.stringify(finalPayload) + '\\n');
  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
`;

test('React StrictMode dev-render: App, SettingsModal, TopPopoverHost, CommandBar, and ExtensionsControl emit zero console errors or update-depth warnings', async () => {
  assert.ok(fs.existsSync(ELECTRON_BIN), `Expected Electron binary at ${ELECTRON_BIN}`);
  assert.ok(fs.existsSync(VITE_ENTRY), `Expected Vite entry at ${VITE_ENTRY}`);

  const viteMod = (await import(pathToFileURL(VITE_ENTRY).href)) as {
    createServer: (config: Record<string, unknown>) => Promise<{
      listen: (port?: number) => Promise<void>;
      close: () => Promise<void>;
      httpServer: { address: () => { port: number } | string | null } | null;
      transformIndexHtml: (url: string, html: string) => Promise<string>;
    }>;
  };

  const server = await viteMod.createServer({
    root: UI_DIR,
    configFile: path.join(UI_DIR, 'vite.config.ts'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'tilde-strictmode-harness',
        resolveId(id: string) {
          if (id === HARNESS_MODULE_ID) {
            return HARNESS_MODULE_ID;
          }
          return null;
        },
        load(id: string) {
          if (id === HARNESS_MODULE_ID) {
            return HARNESS_SOURCE;
          }
          return null;
        },
        configureServer(viteServer: {
          middlewares: {
            use: (
              route: string,
              handler: (
                req: unknown,
                res: { setHeader: (k: string, v: string) => void; end: (body: string) => void },
              ) => void,
            ) => void;
          };
          transformIndexHtml: (url: string, html: string) => Promise<string>;
        }) {
          viteServer.middlewares.use(HARNESS_HTML_ROUTE, async (_req, res) => {
            const rawHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="color-scheme" content="dark" />
    <title>Tilde StrictMode Dev Harness</title>
  </head>
  <body>
    <script type="module" src="${HARNESS_MODULE_ID}"></script>
  </body>
</html>`;
            const html = await viteServer.transformIndexHtml(HARNESS_HTML_ROUTE, rawHtml);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          });
        },
      },
    ],
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-strictmode-test-'));
  const runnerPath = path.join(tmpDir, 'runner.cjs');
  fs.writeFileSync(runnerPath, ELECTRON_RUNNER_SCRIPT, 'utf8');

  let child: ChildProcess | null = null;

  try {
    await server.listen(0);
    const addr = server.httpServer?.address();
    assert.ok(addr && typeof addr === 'object' && typeof addr.port === 'number', 'Vite dev server must bind a loopback port');
    const url = `http://127.0.0.1:${addr.port}${HARNESS_HTML_ROUTE}`;

    const { stdout, stderr, code } = await new Promise<{
      stdout: string;
      stderr: string;
      code: number | null;
    }>((resolve, reject) => {
      child = spawn(ELECTRON_BIN, ['--no-sandbox', runnerPath], {
        env: {
          ...process.env,
          STRICTMODE_URL: url,
          ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try {
          child?.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error(`StrictMode Electron harness timed out after 30s.\nstdout:\n${out}\nstderr:\n${err}`));
      }, 30_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('exit', (exitCode) => {
        clearTimeout(timer);
        resolve({ stdout: out, stderr: err, code: exitCode });
      });
    });

    assert.equal(code, 0, `Electron StrictMode runner exited with code ${String(code)}.\nstderr:\n${stderr}`);

    const markerLine = stdout
      .split('\n')
      .find((line) => line.startsWith('STRICTMODE_RESULT:'));
    assert.ok(markerLine, `Missing STRICTMODE_RESULT line in stdout.\nstdout:\n${stdout}\nstderr:\n${stderr}`);

    const report = JSON.parse(markerLine.slice('STRICTMODE_RESULT:'.length)) as StrictModeHarnessReport;

    assert.equal(report.isDevMode, true, 'Harness must execute React in development mode so StrictMode double-invokes renders and effects');
    assert.equal(report.scenarios.app.ok, true, `App scenario failed: ${JSON.stringify(report.scenarios.app)}`);
    assert.equal(report.scenarios.app.extensionsManagerOpened, true, 'App scenario must open Extensions Manager');
    assert.equal(report.scenarios.app.urlAutocompleteTyped, true, 'App scenario must exercise typing in URL autocomplete');
    assert.equal(report.scenarios.settingsModal.ok, true, `SettingsModal scenario failed: ${JSON.stringify(report.scenarios.settingsModal)}`);
    assert.equal(report.scenarios.topPopoverHost.ok, true, `TopPopoverHost scenario failed: ${JSON.stringify(report.scenarios.topPopoverHost)}`);
    assert.ok(
      report.scenarios.topPopoverHost.kindsVerified.includes('profile-switcher'),
      `TopPopoverHost scenario must verify 'profile-switcher': ${JSON.stringify(report.scenarios.topPopoverHost)}`,
    );
    assert.equal(report.scenarios.commandBar.ok, true, `CommandBar scenario failed: ${JSON.stringify(report.scenarios.commandBar)}`);
    assert.equal(report.scenarios.extensionsControl.ok, true, `ExtensionsControl scenario failed: ${JSON.stringify(report.scenarios.extensionsControl)}`);

    const allMessages = [
      ...report.consoleErrors,
      ...report.consoleWarnings,
      ...report.pageErrors,
      ...report.electronConsoleErrors.map((e) => e.message),
    ];

    const maxDepthMatches = allMessages.filter((msg) => /maximum update depth exceeded/i.test(msg));
    assert.equal(
      maxDepthMatches.length,
      0,
      `Detected "Maximum update depth exceeded" under React StrictMode:\n${maxDepthMatches.join('\n')}`,
    );
    assert.equal(
      report.consoleErrors.length,
      0,
      `Expected zero console.error calls under React StrictMode:\n${report.consoleErrors.join('\n')}`,
    );
    const electronErrors = report.electronConsoleErrors.filter((e) => e.level >= 3);
    assert.equal(
      electronErrors.length,
      0,
      `Expected zero Electron renderer console errors under React StrictMode:\n${JSON.stringify(electronErrors, null, 2)}`,
    );
    assert.equal(
      report.pageErrors.length,
      0,
      `Expected zero uncaught page errors under React StrictMode:\n${report.pageErrors.join('\n')}`,
    );
    assert.equal(
      report.renderProcessGone.length,
      0,
      `Renderer crashed during StrictMode test:\n${report.renderProcessGone.join('\n')}`,
    );
    assert.equal(
      report.loadFailures.length,
      0,
      `Renderer failed to load harness:\n${report.loadFailures.join('\n')}`,
    );
  } finally {
    if (child && !child.killed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
