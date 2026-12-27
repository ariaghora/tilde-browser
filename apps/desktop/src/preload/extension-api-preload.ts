/**
 * Sandboxed preload script registered on profile browsing sessions for
 * `chrome-extension://*` service workers (`type: 'service-worker'`) and
 * `chrome-extension://*` frames (`type: 'frame'`, e.g., action popups,
 * options pages, MV2 background pages).
 *
 * Bridges Electron 45's missing/incomplete browser-shell Chrome Extension APIs
 * (`chrome.extension.isAllowedFileSchemeAccess`, `chrome.tabs`, `chrome.windows`,
 * `chrome.commands`, `chrome.fontSettings`, `chrome.contextMenus`, and MV2
 * `chrome.browserAction`) to Tilde's per-profile main-process runtime while
 * preserving Chromium's native `chrome.runtime`, `chrome.storage`, `chrome.scripting`,
 * `chrome.alarms`, `chrome.permissions`, `chrome.i18n`, `chrome.action`, and
 * `chrome.tabs.sendMessage` / `chrome.tabs.connect`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so IPC channel
 * names are declared inline.
 */

import { contextBridge, ipcRenderer } from 'electron';

const CHROME_EXT_RPC_CHANNEL = 'tilde:ext-api:rpc';
const CHROME_EXT_EVENT_CHANNEL = 'tilde:ext-api:event';
const BRIDGE_GLOBAL_KEY = '__tildeChromeExtBridge__';

interface BridgeEventMessage {
  event: string;
  args: unknown[];
}

interface MainWorldBridge {
  invoke(method: string, args: unknown[]): Promise<unknown>;
  subscribe(listener: (message: BridgeEventMessage) => void): () => void;
}

const eventListeners = new Set<(message: BridgeEventMessage) => void>();

ipcRenderer.on(CHROME_EXT_EVENT_CHANNEL, (_event, payload: unknown) => {
  if (!payload || typeof payload !== 'object') return;
  const record = payload as { event?: unknown; args?: unknown };
  if (typeof record.event !== 'string') return;
  const msg: BridgeEventMessage = {
    event: record.event,
    args: Array.isArray(record.args) ? record.args : [],
  };
  for (const listener of eventListeners) {
    try {
      listener(msg);
    } catch {
      // Isolate individual listener failures.
    }
  }
});

// Double-guard: only install inside real `chrome-extension://` execution realms
// that already possess Chromium's native `chrome.runtime.id`.
let isExtensionContext = false;
try {
  isExtensionContext = Boolean(
    contextBridge.executeInMainWorld({
      func: () => {
        const g = globalThis as unknown as {
          chrome?: { runtime?: { id?: unknown } };
        };
        return Boolean(
          g.chrome &&
            g.chrome.runtime &&
            typeof g.chrome.runtime.id === 'string' &&
            g.chrome.runtime.id.length > 0,
        );
      },
    }),
  );
} catch {
  isExtensionContext = false;
}

if (isExtensionContext) {
  const mainWorldBridge: MainWorldBridge = {
    invoke: (method: string, args: unknown[]) =>
      ipcRenderer.invoke(CHROME_EXT_RPC_CHANNEL, method, args),
    subscribe: (listener: (message: BridgeEventMessage) => void) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  };

  try {
    contextBridge.exposeInMainWorld(BRIDGE_GLOBAL_KEY, mainWorldBridge);
  } catch {
    // Already exposed in this realm.
  }

  try {
    contextBridge.executeInMainWorld({
      func: () => {
        const g = globalThis as unknown as Record<string, unknown>;
        const chromeObj = g.chrome as Record<string, unknown> | undefined;
        const bridge = g['__tildeChromeExtBridge__'] as MainWorldBridge | undefined;
        if (!chromeObj || !bridge) return;

        const installedSymbol = Symbol.for('tilde.chromeExtApiBridgeInstalled');
        if ((chromeObj as Record<symbol, unknown>)[installedSymbol]) return;
        try {
          Object.defineProperty(chromeObj, installedSymbol, {
            value: true,
            enumerable: false,
            configurable: false,
            writable: false,
          });
        } catch {
          // ignore
        }

        const defineOrAssign = (
          target: Record<string, unknown>,
          key: string,
          value: unknown,
        ): void => {
          try {
            target[key] = value;
            if (target[key] === value) return;
          } catch {
            // fall through to defineProperty
          }
          try {
            Object.defineProperty(target, key, {
              value,
              configurable: true,
              writable: true,
              enumerable: true,
            });
          } catch {
            // ignore non-configurable native slots
          }
        };

        const ensureNamespace = (name: string): Record<string, unknown> => {
          const existing = chromeObj[name];
          if (existing && typeof existing === 'object') {
            return existing as Record<string, unknown>;
          }
          const created: Record<string, unknown> = {};
          defineOrAssign(chromeObj, name, created);
          return created;
        };

        // Event bus: routes main-process pushed Chrome events to extension listeners.
        const eventBuckets = new Map<string, Set<(...args: unknown[]) => void>>();
        bridge.subscribe((msg) => {
          const bucket = eventBuckets.get(msg.event);
          if (!bucket || bucket.size === 0) return;
          for (const listener of Array.from(bucket)) {
            try {
              listener(...msg.args);
            } catch {
              // Isolate individual extension listener errors.
            }
          }
        });

        const createChromeEvent = (eventName: string) => {
          let bucket = eventBuckets.get(eventName);
          if (!bucket) {
            bucket = new Set();
            eventBuckets.set(eventName, bucket);
          }
          const listeners = bucket;
          return {
            addListener(listener: (...args: unknown[]) => void) {
              if (typeof listener === 'function') {
                listeners.add(listener);
              }
            },
            removeListener(listener: (...args: unknown[]) => void) {
              listeners.delete(listener);
            },
            hasListener(listener: (...args: unknown[]) => void) {
              return listeners.has(listener);
            },
            hasListeners() {
              return listeners.size > 0;
            },
            addRules(_rules: unknown, cb?: (rules: unknown[]) => void) {
              if (typeof cb === 'function') queueMicrotask(() => cb([]));
            },
            getRules(_ruleIdsOrCb?: unknown, cb?: (rules: unknown[]) => void) {
              const callback = typeof _ruleIdsOrCb === 'function' ? _ruleIdsOrCb : cb;
              if (typeof callback === 'function') queueMicrotask(() => callback([]));
            },
            removeRules(_ruleIdsOrCb?: unknown, cb?: () => void) {
              const callback = typeof _ruleIdsOrCb === 'function' ? _ruleIdsOrCb : cb;
              if (typeof callback === 'function') queueMicrotask(() => callback());
            },
          };
        };

        // Helper supporting both MV2 callback style and MV3 Promise style.
        const invokeChromeMethod = <T = unknown>(
          method: string,
          args: unknown[],
          callback?: (result: T) => void,
          options?: { voidResult?: boolean },
        ): Promise<T> | undefined => {
          const promise = bridge.invoke(method, args) as Promise<T>;
          if (typeof callback === 'function') {
            promise.then(
              (result) => {
                try {
                  if (options?.voidResult) {
                    (callback as () => void)();
                  } else {
                    callback(result);
                  }
                } catch {
                  // ignore callback errors
                }
              },
              (err) => {
                const runtime = chromeObj.runtime as Record<string, unknown> | undefined;
                const message = err instanceof Error ? err.message : String(err);
                const prevLastError = runtime ? runtime.lastError : undefined;
                if (runtime) {
                  try {
                    defineOrAssign(runtime, 'lastError', { message });
                  } catch {
                    // ignore
                  }
                }
                try {
                  callback(undefined as unknown as T);
                } catch {
                  // ignore callback errors
                } finally {
                  if (runtime) {
                    try {
                      defineOrAssign(runtime, 'lastError', prevLastError);
                    } catch {
                      // ignore
                    }
                  }
                }
              },
            );
            return undefined;
          }
          return promise;
        };

        const resolveImmediate = <T>(
          value: T,
          callback?: (result: T) => void,
        ): Promise<T> | undefined => {
          if (typeof callback === 'function') {
            queueMicrotask(() => {
              try {
                callback(value);
              } catch {
                // ignore
              }
            });
            return undefined;
          }
          return Promise.resolve(value);
        };

        // ------------------------------------------------------------------
        // 1. chrome.extension (missing isAllowedFileSchemeAccess, etc.)
        // ------------------------------------------------------------------
        const extensionNs = ensureNamespace('extension');
        if (typeof extensionNs.isAllowedFileSchemeAccess !== 'function') {
          defineOrAssign(
            extensionNs,
            'isAllowedFileSchemeAccess',
            (callback?: (isAllowedAccess: boolean) => void) =>
              invokeChromeMethod<boolean>('extension.isAllowedFileSchemeAccess', [], callback),
          );
        }
        if (typeof extensionNs.isAllowedIncognitoAccess !== 'function') {
          defineOrAssign(
            extensionNs,
            'isAllowedIncognitoAccess',
            (callback?: (isAllowedAccess: boolean) => void) =>
              invokeChromeMethod<boolean>('extension.isAllowedIncognitoAccess', [], callback),
          );
        }
        if (typeof extensionNs.getURL !== 'function') {
          const runtime = chromeObj.runtime as { getURL?: (p: string) => string } | undefined;
          if (runtime && typeof runtime.getURL === 'function') {
            defineOrAssign(extensionNs, 'getURL', (path: string) => runtime.getURL!(path));
          }
        }
        if (typeof extensionNs.getViews !== 'function') {
          defineOrAssign(extensionNs, 'getViews', () => []);
        }

        // ------------------------------------------------------------------
        // 2. chrome.tabs (Tilde multi-pane & multi-profile tab mapping)
        // ------------------------------------------------------------------
        const tabsNs = ensureNamespace('tabs');
        defineOrAssign(
          tabsNs,
          'query',
          (queryInfoOrCb?: unknown, maybeCb?: (tabs: unknown[]) => void) => {
            const hasCallbackAsFirst = typeof queryInfoOrCb === 'function';
            const queryInfo =
              !hasCallbackAsFirst && queryInfoOrCb && typeof queryInfoOrCb === 'object'
                ? queryInfoOrCb
                : {};
            const callback = hasCallbackAsFirst
              ? (queryInfoOrCb as (tabs: unknown[]) => void)
              : maybeCb;
            return invokeChromeMethod('tabs.query', [queryInfo], callback);
          },
        );

        defineOrAssign(
          tabsNs,
          'get',
          (tabId: number, callback?: (tab: unknown) => void) =>
            invokeChromeMethod('tabs.get', [tabId], callback),
        );

        defineOrAssign(
          tabsNs,
          'create',
          (createProperties: unknown, callback?: (tab: unknown) => void) =>
            invokeChromeMethod(
              'tabs.create',
              [createProperties && typeof createProperties === 'object' ? createProperties : {}],
              callback,
            ),
        );

        defineOrAssign(
          tabsNs,
          'update',
          (
            tabIdOrProps: unknown,
            updatePropsOrCb?: unknown,
            maybeCb?: (tab: unknown) => void,
          ) => {
            let tabId: number | null = null;
            let props: Record<string, unknown> = {};
            let callback: ((tab?: unknown) => void) | undefined;
            if (typeof tabIdOrProps === 'number') {
              tabId = tabIdOrProps;
              if (typeof updatePropsOrCb === 'function') {
                callback = updatePropsOrCb as (tab?: unknown) => void;
              } else {
                props =
                  updatePropsOrCb && typeof updatePropsOrCb === 'object'
                    ? (updatePropsOrCb as Record<string, unknown>)
                    : {};
                callback = typeof maybeCb === 'function' ? maybeCb : undefined;
              }
            } else if (tabIdOrProps && typeof tabIdOrProps === 'object') {
              props = tabIdOrProps as Record<string, unknown>;
              callback =
                typeof updatePropsOrCb === 'function'
                  ? (updatePropsOrCb as (tab?: unknown) => void)
                  : undefined;
            }
            return invokeChromeMethod('tabs.update', [tabId, props], callback);
          },
        );

        defineOrAssign(
          tabsNs,
          'remove',
          (tabIds: number | number[], callback?: () => void) =>
            invokeChromeMethod('tabs.remove', [tabIds], callback, { voidResult: true }),
        );

        defineOrAssign(
          tabsNs,
          'reload',
          (tabIdOrPropsOrCb?: unknown, propsOrCb?: unknown, maybeCb?: () => void) => {
            let tabId: number | null = null;
            let props: Record<string, unknown> = {};
            let callback: (() => void) | undefined;
            if (typeof tabIdOrPropsOrCb === 'number') {
              tabId = tabIdOrPropsOrCb;
              if (typeof propsOrCb === 'function') {
                callback = propsOrCb as () => void;
              } else {
                props =
                  propsOrCb && typeof propsOrCb === 'object'
                    ? (propsOrCb as Record<string, unknown>)
                    : {};
                callback = typeof maybeCb === 'function' ? maybeCb : undefined;
              }
            } else if (typeof tabIdOrPropsOrCb === 'function') {
              callback = tabIdOrPropsOrCb as () => void;
            } else if (tabIdOrPropsOrCb && typeof tabIdOrPropsOrCb === 'object') {
              props = tabIdOrPropsOrCb as Record<string, unknown>;
              callback = typeof propsOrCb === 'function' ? (propsOrCb as () => void) : undefined;
            }
            return invokeChromeMethod('tabs.reload', [tabId, props], callback, {
              voidResult: true,
            });
          },
        );

        defineOrAssign(tabsNs, 'onActivated', createChromeEvent('tabs.onActivated'));
        defineOrAssign(tabsNs, 'onUpdated', createChromeEvent('tabs.onUpdated'));
        defineOrAssign(tabsNs, 'onCreated', createChromeEvent('tabs.onCreated'));
        defineOrAssign(tabsNs, 'onRemoved', createChromeEvent('tabs.onRemoved'));

        // ------------------------------------------------------------------
        // 3. chrome.windows (profile-scoped MainWindow mapping)
        // ------------------------------------------------------------------
        const windowsNs = ensureNamespace('windows');
        defineOrAssign(windowsNs, 'WINDOW_ID_NONE', -1);
        defineOrAssign(windowsNs, 'WINDOW_ID_CURRENT', -2);

        defineOrAssign(
          windowsNs,
          'getAll',
          (queryOptionsOrCb?: unknown, maybeCb?: (windows: unknown[]) => void) => {
            const hasCbFirst = typeof queryOptionsOrCb === 'function';
            const opts =
              !hasCbFirst && queryOptionsOrCb && typeof queryOptionsOrCb === 'object'
                ? queryOptionsOrCb
                : {};
            const callback = hasCbFirst
              ? (queryOptionsOrCb as (windows: unknown[]) => void)
              : maybeCb;
            return invokeChromeMethod('windows.getAll', [opts], callback);
          },
        );

        defineOrAssign(
          windowsNs,
          'getCurrent',
          (queryOptionsOrCb?: unknown, maybeCb?: (win: unknown) => void) => {
            const hasCbFirst = typeof queryOptionsOrCb === 'function';
            const opts =
              !hasCbFirst && queryOptionsOrCb && typeof queryOptionsOrCb === 'object'
                ? queryOptionsOrCb
                : {};
            const callback = hasCbFirst ? (queryOptionsOrCb as (win: unknown) => void) : maybeCb;
            return invokeChromeMethod('windows.getCurrent', [opts], callback);
          },
        );

        defineOrAssign(
          windowsNs,
          'getLastFocused',
          (queryOptionsOrCb?: unknown, maybeCb?: (win: unknown) => void) => {
            const hasCbFirst = typeof queryOptionsOrCb === 'function';
            const opts =
              !hasCbFirst && queryOptionsOrCb && typeof queryOptionsOrCb === 'object'
                ? queryOptionsOrCb
                : {};
            const callback = hasCbFirst ? (queryOptionsOrCb as (win: unknown) => void) : maybeCb;
            return invokeChromeMethod('windows.getLastFocused', [opts], callback);
          },
        );

        defineOrAssign(
          windowsNs,
          'get',
          (windowId: number, queryOptionsOrCb?: unknown, maybeCb?: (win: unknown) => void) => {
            const hasCbSecond = typeof queryOptionsOrCb === 'function';
            const opts =
              !hasCbSecond && queryOptionsOrCb && typeof queryOptionsOrCb === 'object'
                ? queryOptionsOrCb
                : {};
            const callback = hasCbSecond ? (queryOptionsOrCb as (win: unknown) => void) : maybeCb;
            return invokeChromeMethod('windows.get', [windowId, opts], callback);
          },
        );

        defineOrAssign(
          windowsNs,
          'create',
          (createDataOrCb?: unknown, maybeCb?: (win: unknown) => void) => {
            const hasCbFirst = typeof createDataOrCb === 'function';
            const data =
              !hasCbFirst && createDataOrCb && typeof createDataOrCb === 'object'
                ? createDataOrCb
                : {};
            const callback = hasCbFirst ? (createDataOrCb as (win: unknown) => void) : maybeCb;
            return invokeChromeMethod('windows.create', [data], callback);
          },
        );

        defineOrAssign(
          windowsNs,
          'update',
          (windowId: number, updateInfo: unknown, callback?: (win: unknown) => void) =>
            invokeChromeMethod(
              'windows.update',
              [windowId, updateInfo && typeof updateInfo === 'object' ? updateInfo : {}],
              callback,
            ),
        );

        defineOrAssign(
          windowsNs,
          'remove',
          (windowId: number, callback?: () => void) =>
            invokeChromeMethod('windows.remove', [windowId], callback, { voidResult: true }),
        );

        defineOrAssign(windowsNs, 'onCreated', createChromeEvent('windows.onCreated'));
        defineOrAssign(windowsNs, 'onRemoved', createChromeEvent('windows.onRemoved'));
        defineOrAssign(windowsNs, 'onFocusChanged', createChromeEvent('windows.onFocusChanged'));

        // ------------------------------------------------------------------
        // 4. chrome.commands
        // ------------------------------------------------------------------
        const commandsNs = ensureNamespace('commands');
        if (typeof commandsNs.getAll !== 'function') {
          defineOrAssign(
            commandsNs,
            'getAll',
            (callback?: (commands: unknown[]) => void) =>
              invokeChromeMethod('commands.getAll', [], callback),
          );
        }
        if (!commandsNs.onCommand) {
          defineOrAssign(commandsNs, 'onCommand', createChromeEvent('commands.onCommand'));
        }

        // ------------------------------------------------------------------
        // 5. chrome.fontSettings
        // ------------------------------------------------------------------
        const fontSettingsNs = ensureNamespace('fontSettings');
        if (typeof fontSettingsNs.getFontList !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'getFontList',
            (callback?: (fonts: unknown[]) => void) =>
              invokeChromeMethod('fontSettings.getFontList', [], callback),
          );
        }
        if (typeof fontSettingsNs.getFont !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'getFont',
            (_details: unknown, callback?: (res: { fontId: string; levelOfControl: string }) => void) =>
              resolveImmediate({ fontId: '', levelOfControl: 'controllable_by_this_extension' }, callback),
          );
        }
        if (typeof fontSettingsNs.setFont !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'setFont',
            (_details: unknown, callback?: () => void) => resolveImmediate(undefined, callback),
          );
        }
        if (typeof fontSettingsNs.clearFont !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'clearFont',
            (_details: unknown, callback?: () => void) => resolveImmediate(undefined, callback),
          );
        }
        if (typeof fontSettingsNs.getDefaultFontSize !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'getDefaultFontSize',
            (
              _detailsOrCb?: unknown,
              maybeCb?: (res: { pixelSize: number; levelOfControl: string }) => void,
            ) => {
              const callback =
                typeof _detailsOrCb === 'function'
                  ? (_detailsOrCb as (res: { pixelSize: number; levelOfControl: string }) => void)
                  : maybeCb;
              return resolveImmediate(
                { pixelSize: 16, levelOfControl: 'controllable_by_this_extension' },
                callback,
              );
            },
          );
        }
        if (typeof fontSettingsNs.setDefaultFontSize !== 'function') {
          defineOrAssign(
            fontSettingsNs,
            'setDefaultFontSize',
            (_details: unknown, callback?: () => void) => resolveImmediate(undefined, callback),
          );
        }
        if (!fontSettingsNs.onFontChanged) {
          defineOrAssign(fontSettingsNs, 'onFontChanged', createChromeEvent('fontSettings.onFontChanged'));
        }

        // ------------------------------------------------------------------
        // 6. chrome.contextMenus (non-throwing registry + onClicked event)
        // ------------------------------------------------------------------
        const contextMenusNs = ensureNamespace('contextMenus');
        if (typeof contextMenusNs.create !== 'function') {
          let nextMenuId = 1;
          const registeredMenus = new Map<string, Record<string, unknown>>();
          defineOrAssign(
            contextMenusNs,
            'create',
            (createProperties: Record<string, unknown>, callback?: () => void) => {
              const id =
                createProperties &&
                (typeof createProperties.id === 'string' || typeof createProperties.id === 'number')
                  ? String(createProperties.id)
                  : `tilde-ctx-menu-${nextMenuId++}`;
              registeredMenus.set(id, { ...(createProperties ?? {}), id });
              if (typeof callback === 'function') {
                queueMicrotask(() => {
                  try {
                    callback();
                  } catch {
                    // ignore
                  }
                });
              }
              return id;
            },
          );
          defineOrAssign(
            contextMenusNs,
            'update',
            (id: string | number, updateProperties: Record<string, unknown>, callback?: () => void) => {
              const key = String(id);
              const existing = registeredMenus.get(key) ?? { id: key };
              registeredMenus.set(key, { ...existing, ...(updateProperties ?? {}) });
              return resolveImmediate(undefined, callback);
            },
          );
          defineOrAssign(
            contextMenusNs,
            'remove',
            (menuItemId: string | number, callback?: () => void) => {
              registeredMenus.delete(String(menuItemId));
              return resolveImmediate(undefined, callback);
            },
          );
          defineOrAssign(
            contextMenusNs,
            'removeAll',
            (callback?: () => void) => {
              registeredMenus.clear();
              return resolveImmediate(undefined, callback);
            },
          );
        }
        if (!contextMenusNs.onClicked) {
          defineOrAssign(contextMenusNs, 'onClicked', createChromeEvent('contextMenus.onClicked'));
        }

        // ------------------------------------------------------------------
        // 7. chrome.browserAction (MV2 compatibility alias over chrome.action)
        // ------------------------------------------------------------------
        if (!chromeObj.browserAction && chromeObj.action && typeof chromeObj.action === 'object') {
          defineOrAssign(chromeObj, 'browserAction', chromeObj.action);
        }
      },
    });
  } catch {
    // Best-effort installation; never crash extension boot.
  }
}
