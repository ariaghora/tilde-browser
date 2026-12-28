/**
 * Sandboxed preload script registered on profile browsing sessions for
 * `chrome-extension://*` service workers (`type: 'service-worker'`) and
 * `chrome-extension://*` frames (`type: 'frame'`, e.g., action popups,
 * options pages, MV2 background pages).
 *
 * Bridges Electron 45's missing/incomplete browser-shell Chrome Extension APIs
 * (`chrome.action`, MV2 `chrome.browserAction` / `chrome.pageAction`,
 * `chrome.extension`, expanded `chrome.tabs`, `chrome.windows`, `chrome.commands`,
 * `chrome.fontSettings`, `chrome.contextMenus`, `chrome.cookies`,
 * `chrome.webNavigation`, `chrome.notifications`, `chrome.runtime.openOptionsPage`,
 * `chrome.runtime.getPlatformInfo`, `chrome.runtime.sendNativeMessage`, and
 * `chrome.runtime.connectNative`) to Tilde's per-profile main-process runtime
 * while preserving Chromium's native `chrome.runtime`, `chrome.storage`,
 * `chrome.scripting`, `chrome.alarms`, `chrome.permissions`, `chrome.i18n`, and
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

        interface ChromeUrlFilter {
          hostContains?: string;
          hostEquals?: string;
          hostPrefix?: string;
          hostSuffix?: string;
          pathContains?: string;
          pathEquals?: string;
          pathPrefix?: string;
          pathSuffix?: string;
          queryContains?: string;
          queryEquals?: string;
          queryPrefix?: string;
          querySuffix?: string;
          urlContains?: string;
          urlEquals?: string;
          urlMatches?: string;
          originAndPathMatches?: string;
          urlPrefix?: string;
          urlSuffix?: string;
          schemes?: string[];
          ports?: Array<number | [number, number]>;
        }

        interface ChromeEventFilterSpec {
          url?: ChromeUrlFilter[];
        }

        const matchesSingleUrlFilter = (rawUrl: string, filter: ChromeUrlFilter): boolean => {
          if (!filter || typeof filter !== 'object') return true;
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            return false;
          }
          const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
          const host = parsed.hostname.toLowerCase();
          const pathname = parsed.pathname;
          const query = parsed.search.replace(/^\?/, '');
          const originAndPath = `${parsed.origin}${parsed.pathname}`;
          if (Array.isArray(filter.schemes) && filter.schemes.length > 0) {
            if (!filter.schemes.some((s) => typeof s === 'string' && s.toLowerCase() === scheme)) {
              return false;
            }
          }
          if (Array.isArray(filter.ports) && filter.ports.length > 0) {
            const port = parsed.port ? Number(parsed.port) : scheme === 'https' ? 443 : 80;
            const portMatch = filter.ports.some((p) =>
              Array.isArray(p) ? port >= p[0] && port <= p[1] : port === p,
            );
            if (!portMatch) return false;
          }
          if (typeof filter.hostEquals === 'string' && host !== filter.hostEquals.toLowerCase()) return false;
          if (typeof filter.hostContains === 'string' && !host.includes(filter.hostContains.toLowerCase())) return false;
          if (typeof filter.hostPrefix === 'string' && !host.startsWith(filter.hostPrefix.toLowerCase())) return false;
          if (typeof filter.hostSuffix === 'string' && !host.endsWith(filter.hostSuffix.toLowerCase())) return false;
          if (typeof filter.pathEquals === 'string' && pathname !== filter.pathEquals) return false;
          if (typeof filter.pathContains === 'string' && !pathname.includes(filter.pathContains)) return false;
          if (typeof filter.pathPrefix === 'string' && !pathname.startsWith(filter.pathPrefix)) return false;
          if (typeof filter.pathSuffix === 'string' && !pathname.endsWith(filter.pathSuffix)) return false;
          if (typeof filter.queryEquals === 'string' && query !== filter.queryEquals) return false;
          if (typeof filter.queryContains === 'string' && !query.includes(filter.queryContains)) return false;
          if (typeof filter.queryPrefix === 'string' && !query.startsWith(filter.queryPrefix)) return false;
          if (typeof filter.querySuffix === 'string' && !query.endsWith(filter.querySuffix)) return false;
          if (typeof filter.urlEquals === 'string' && rawUrl !== filter.urlEquals) return false;
          if (typeof filter.urlContains === 'string' && !rawUrl.includes(filter.urlContains)) return false;
          if (typeof filter.urlPrefix === 'string' && !rawUrl.startsWith(filter.urlPrefix)) return false;
          if (typeof filter.urlSuffix === 'string' && !rawUrl.endsWith(filter.urlSuffix)) return false;
          if (typeof filter.urlMatches === 'string') {
            try {
              if (!new RegExp(filter.urlMatches).test(rawUrl)) return false;
            } catch {
              return false;
            }
          }
          if (typeof filter.originAndPathMatches === 'string') {
            try {
              if (!new RegExp(filter.originAndPathMatches).test(originAndPath)) return false;
            } catch {
              return false;
            }
          }
          return true;
        };

        const matchesEventFilter = (args: unknown[], filter?: ChromeEventFilterSpec): boolean => {
          if (!filter || !Array.isArray(filter.url) || filter.url.length === 0) return true;
          const first = args[0] as { url?: unknown } | undefined;
          const url = typeof first?.url === 'string' ? first.url : '';
          if (!url) return false;
          return filter.url.some((entry) => matchesSingleUrlFilter(url, entry));
        };

        // Event bus: routes main-process pushed Chrome events to extension listeners.
        const eventBuckets = new Map<
          string,
          Map<(...args: unknown[]) => void, ChromeEventFilterSpec | undefined>
        >();
        bridge.subscribe((msg) => {
          const bucket = eventBuckets.get(msg.event);
          if (!bucket || bucket.size === 0) return;
          for (const [listener, filter] of Array.from(bucket.entries())) {
            if (!matchesEventFilter(msg.args, filter)) continue;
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
            bucket = new Map();
            eventBuckets.set(eventName, bucket);
          }
          const listeners = bucket;
          return {
            addListener(
              listener: (...args: unknown[]) => void,
              filter?: ChromeEventFilterSpec,
            ) {
              if (typeof listener === 'function') {
                listeners.set(listener, filter && typeof filter === 'object' ? filter : undefined);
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

        const ELECTRON_IPC_ERROR_PREFIX =
          /^Error invoking remote method '[^']+':\s*(?:[A-Za-z_$][\w$]*Error:\s*)?/;

        const normalizeBridgeErrorMessage = (err: unknown): string => {
          const raw = err instanceof Error ? err.message : String(err);
          return raw.replace(ELECTRON_IPC_ERROR_PREFIX, '');
        };

        const withRuntimeLastError = (
          errorMessage: string | undefined,
          fn: () => void,
        ): void => {
          const runtime = chromeObj.runtime as Record<string, unknown> | undefined;
          if (!runtime || !errorMessage) {
            fn();
            return;
          }
          const hadOwn = Object.prototype.hasOwnProperty.call(runtime, 'lastError');
          const prevDesc = hadOwn
            ? Object.getOwnPropertyDescriptor(runtime, 'lastError')
            : undefined;
          const prevValue = runtime.lastError;
          try {
            defineOrAssign(runtime, 'lastError', { message: errorMessage });
          } catch {
            // ignore
          }
          try {
            fn();
          } finally {
            try {
              if (prevDesc) {
                Object.defineProperty(runtime, 'lastError', prevDesc);
              } else if (!hadOwn) {
                delete runtime.lastError;
              } else {
                defineOrAssign(runtime, 'lastError', prevValue);
              }
            } catch {
              try {
                defineOrAssign(runtime, 'lastError', prevValue);
              } catch {
                // ignore
              }
            }
          }
        };

        const createLocalChromeEvent = <TArgs extends unknown[]>() => {
          const listeners = new Set<(...args: TArgs) => void>();
          return {
            event: {
              addListener(listener: (...args: TArgs) => void) {
                if (typeof listener === 'function') {
                  listeners.add(listener);
                }
              },
              removeListener(listener: (...args: TArgs) => void) {
                listeners.delete(listener);
              },
              hasListener(listener: (...args: TArgs) => void) {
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
            },
            emit(...args: TArgs) {
              for (const listener of Array.from(listeners)) {
                try {
                  listener(...args);
                } catch {
                  // Isolate individual extension listener errors.
                }
              }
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
                const message = normalizeBridgeErrorMessage(err);
                withRuntimeLastError(message, () => {
                  try {
                    callback(undefined as unknown as T);
                  } catch {
                    // ignore callback errors
                  }
                });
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

        // Serializes DOM/OffscreenCanvas ImageData values safely for Electron IPC.
        const serializeImageDataEntry = (value: unknown): unknown => {
          if (!value || typeof value !== 'object') return value;
          const candidate = value as {
            width?: unknown;
            height?: unknown;
            data?: unknown;
            dataBase64?: unknown;
          };
          if (
            typeof candidate.width === 'number' &&
            typeof candidate.height === 'number' &&
            (candidate.data !== undefined || typeof candidate.dataBase64 === 'string')
          ) {
            if (candidate.data instanceof Uint8ClampedArray || candidate.data instanceof Uint8Array) {
              return {
                width: candidate.width,
                height: candidate.height,
                data: new Uint8Array(
                  candidate.data.buffer,
                  candidate.data.byteOffset,
                  candidate.data.byteLength,
                ),
              };
            }
            return {
              width: candidate.width,
              height: candidate.height,
              ...(candidate.data !== undefined ? { data: candidate.data } : {}),
              ...(typeof candidate.dataBase64 === 'string'
                ? { dataBase64: candidate.dataBase64 }
                : {}),
            };
          }
          return value;
        };

        const serializeIconDetails = (rawDetails: unknown): Record<string, unknown> => {
          const details =
            rawDetails && typeof rawDetails === 'object'
              ? { ...(rawDetails as Record<string, unknown>) }
              : {};
          const img = details.imageData;
          if (img && typeof img === 'object') {
            const asImg = img as { width?: unknown; height?: unknown; data?: unknown };
            if (typeof asImg.width === 'number' && typeof asImg.height === 'number') {
              details.imageData = serializeImageDataEntry(img);
            } else {
              const mapped: Record<string, unknown> = {};
              for (const [sizeKey, entry] of Object.entries(img as Record<string, unknown>)) {
                mapped[sizeKey] = serializeImageDataEntry(entry);
              }
              details.imageData = mapped;
            }
          }
          return details;
        };

        // ------------------------------------------------------------------
        // 0. chrome.runtime helpers (preserve all native runtime APIs)
        // ------------------------------------------------------------------
        const runtimeNs = ensureNamespace('runtime');
        defineOrAssign(
          runtimeNs,
          'openOptionsPage',
          (callback?: () => void) =>
            invokeChromeMethod('runtime.openOptionsPage', [], callback, { voidResult: true }),
        );
        defineOrAssign(
          runtimeNs,
          'getPlatformInfo',
          (callback?: (platformInfo: unknown) => void) =>
            invokeChromeMethod('runtime.getPlatformInfo', [], callback),
        );

        interface NativePortController {
          handleIncomingMessage(message: unknown): void;
          handleIncomingDisconnect(error?: string): void;
        }

        const nativePortsById = new Map<string, NativePortController>();

        bridge.subscribe((msg) => {
          if (msg.event === 'runtime.nativePort.onMessage') {
            const payload = msg.args[0] as { portId?: unknown; message?: unknown } | undefined;
            if (!payload || typeof payload.portId !== 'string') return;
            nativePortsById.get(payload.portId)?.handleIncomingMessage(payload.message);
            return;
          }
          if (msg.event === 'runtime.nativePort.onDisconnect') {
            const payload = msg.args[0] as { portId?: unknown; error?: unknown } | undefined;
            if (!payload || typeof payload.portId !== 'string') return;
            const errorMessage =
              typeof payload.error === 'string' && payload.error.length > 0
                ? payload.error
                : undefined;
            nativePortsById.get(payload.portId)?.handleIncomingDisconnect(errorMessage);
          }
        });

        defineOrAssign(
          runtimeNs,
          'sendNativeMessage',
          (
            application: string,
            message: unknown,
            callback?: (response: unknown) => void,
          ) => {
            if (typeof callback === 'function') {
              return invokeChromeMethod(
                'runtime.sendNativeMessage',
                [application, message],
                callback,
              );
            }
            return bridge
              .invoke('runtime.sendNativeMessage', [application, message])
              .catch((err) => {
                const raw = err instanceof Error ? err.message : String(err);
                const cleaned = normalizeBridgeErrorMessage(err);
                if (cleaned !== raw) {
                  throw new Error(cleaned);
                }
                throw err;
              });
          },
        );

        defineOrAssign(runtimeNs, 'connectNative', (application: string) => {
          const portName = typeof application === 'string' ? application : '';
          const onMessageBus = createLocalChromeEvent<[unknown, unknown]>();
          const onDisconnectBus = createLocalChromeEvent<[unknown]>();

          let state: 'connecting' | 'connected' | 'disconnected' = 'connecting';
          let remotePortId: string | null = null;
          let disconnectRequested = false;
          let disconnectNotified = false;
          const pendingMessages: unknown[] = [];

          const notifyRemoteDisconnect = (errorMessage?: string): void => {
            if (disconnectNotified) return;
            disconnectNotified = true;
            state = 'disconnected';
            pendingMessages.length = 0;
            if (remotePortId) {
              nativePortsById.delete(remotePortId);
            }
            withRuntimeLastError(errorMessage, () => {
              onDisconnectBus.emit(port);
            });
          };

          const sendOverRemotePort = (portId: string, msg: unknown): void => {
            bridge.invoke('runtime.nativePort.postMessage', [portId, msg]).catch((err) => {
              if (state === 'disconnected' || disconnectRequested) return;
              notifyRemoteDisconnect(normalizeBridgeErrorMessage(err));
            });
          };

          const port = {
            name: portName,
            onMessage: onMessageBus.event,
            onDisconnect: onDisconnectBus.event,
            postMessage(message: unknown): void {
              if (state === 'disconnected') {
                throw new Error('Attempting to use a disconnected port object.');
              }
              if (state === 'connecting' || !remotePortId) {
                pendingMessages.push(message);
                return;
              }
              sendOverRemotePort(remotePortId, message);
            },
            disconnect(): void {
              if (state === 'disconnected') return;
              state = 'disconnected';
              disconnectRequested = true;
              pendingMessages.length = 0;
              if (remotePortId) {
                const idToDisconnect = remotePortId;
                nativePortsById.delete(idToDisconnect);
                bridge
                  .invoke('runtime.nativePort.disconnect', [idToDisconnect])
                  .catch(() => undefined);
              }
            },
          };

          const controller: NativePortController = {
            handleIncomingMessage(message: unknown): void {
              if (state === 'disconnected') return;
              onMessageBus.emit(message, port);
            },
            handleIncomingDisconnect(error?: string): void {
              if (disconnectRequested) {
                if (remotePortId) {
                  nativePortsById.delete(remotePortId);
                }
                state = 'disconnected';
                return;
              }
              notifyRemoteDisconnect(error);
            },
          };

          bridge.invoke('runtime.connectNative', [application]).then(
            (rawResult) => {
              const result = rawResult as { portId?: unknown; name?: unknown } | undefined;
              const assignedPortId =
                result && typeof result.portId === 'string' ? result.portId : '';
              if (!assignedPortId) {
                if (!disconnectRequested) {
                  notifyRemoteDisconnect('Failed to connect to native messaging host.');
                }
                return;
              }
              if (disconnectRequested || state === 'disconnected') {
                bridge
                  .invoke('runtime.nativePort.disconnect', [assignedPortId])
                  .catch(() => undefined);
                return;
              }
              remotePortId = assignedPortId;
              state = 'connected';
              nativePortsById.set(assignedPortId, controller);
              const queued = pendingMessages.splice(0, pendingMessages.length);
              for (const queuedMessage of queued) {
                if (state !== 'connected') break;
                sendOverRemotePort(assignedPortId, queuedMessage);
              }
            },
            (err) => {
              if (disconnectRequested) return;
              notifyRemoteDisconnect(normalizeBridgeErrorMessage(err));
            },
          );

          return port;
        });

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

        defineOrAssign(
          tabsNs,
          'goBack',
          (tabIdOrCb?: unknown, maybeCb?: () => void) => {
            const hasCbFirst = typeof tabIdOrCb === 'function';
            const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : null;
            const callback = hasCbFirst ? (tabIdOrCb as () => void) : maybeCb;
            return invokeChromeMethod('tabs.goBack', [tabId], callback, { voidResult: true });
          },
        );

        defineOrAssign(
          tabsNs,
          'goForward',
          (tabIdOrCb?: unknown, maybeCb?: () => void) => {
            const hasCbFirst = typeof tabIdOrCb === 'function';
            const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : null;
            const callback = hasCbFirst ? (tabIdOrCb as () => void) : maybeCb;
            return invokeChromeMethod('tabs.goForward', [tabId], callback, { voidResult: true });
          },
        );

        defineOrAssign(
          tabsNs,
          'duplicate',
          (tabId: number, callback?: (tab: unknown) => void) =>
            invokeChromeMethod('tabs.duplicate', [tabId], callback),
        );

        defineOrAssign(
          tabsNs,
          'move',
          (tabIds: number | number[], moveProperties: unknown, callback?: (tabs: unknown) => void) =>
            invokeChromeMethod(
              'tabs.move',
              [tabIds, moveProperties && typeof moveProperties === 'object' ? moveProperties : {}],
              callback,
            ),
        );

        defineOrAssign(
          tabsNs,
          'getCurrent',
          (callback?: (tab: unknown) => void) =>
            invokeChromeMethod('tabs.getCurrent', [], callback),
        );

        defineOrAssign(
          tabsNs,
          'highlight',
          (highlightInfo: unknown, callback?: (win: unknown) => void) =>
            invokeChromeMethod(
              'tabs.highlight',
              [highlightInfo && typeof highlightInfo === 'object' ? highlightInfo : {}],
              callback,
            ),
        );

        defineOrAssign(
          tabsNs,
          'discard',
          (tabIdOrCb?: unknown, maybeCb?: (tab: unknown) => void) => {
            const hasCbFirst = typeof tabIdOrCb === 'function';
            const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : null;
            const callback = hasCbFirst ? (tabIdOrCb as (tab: unknown) => void) : maybeCb;
            return invokeChromeMethod('tabs.discard', [tabId], callback);
          },
        );

        defineOrAssign(
          tabsNs,
          'getZoom',
          (tabIdOrCb?: unknown, maybeCb?: (zoomFactor: number) => void) => {
            const hasCbFirst = typeof tabIdOrCb === 'function';
            const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : null;
            const callback = hasCbFirst ? (tabIdOrCb as (zoomFactor: number) => void) : maybeCb;
            return invokeChromeMethod('tabs.getZoom', [tabId], callback);
          },
        );

        defineOrAssign(
          tabsNs,
          'setZoom',
          (tabIdOrZoom: unknown, zoomOrCb?: unknown, maybeCb?: () => void) => {
            let tabId: number | null = null;
            let zoomFactor: number;
            let callback: (() => void) | undefined;
            if (typeof zoomOrCb === 'number') {
              tabId = typeof tabIdOrZoom === 'number' ? tabIdOrZoom : null;
              zoomFactor = zoomOrCb;
              callback = typeof maybeCb === 'function' ? maybeCb : undefined;
            } else {
              zoomFactor = typeof tabIdOrZoom === 'number' ? tabIdOrZoom : 0;
              callback = typeof zoomOrCb === 'function' ? (zoomOrCb as () => void) : undefined;
            }
            return invokeChromeMethod('tabs.setZoom', [tabId, zoomFactor], callback, {
              voidResult: true,
            });
          },
        );

        defineOrAssign(
          tabsNs,
          'captureVisibleTab',
          (windowIdOrOptsOrCb?: unknown, optsOrCb?: unknown, maybeCb?: (dataUrl: string) => void) => {
            let windowId: number | undefined;
            let options: Record<string, unknown> = {};
            let callback: ((dataUrl: string) => void) | undefined;
            if (typeof windowIdOrOptsOrCb === 'function') {
              callback = windowIdOrOptsOrCb as (dataUrl: string) => void;
            } else if (typeof windowIdOrOptsOrCb === 'number') {
              windowId = windowIdOrOptsOrCb;
              if (typeof optsOrCb === 'function') {
                callback = optsOrCb as (dataUrl: string) => void;
              } else {
                options =
                  optsOrCb && typeof optsOrCb === 'object'
                    ? (optsOrCb as Record<string, unknown>)
                    : {};
                callback = typeof maybeCb === 'function' ? maybeCb : undefined;
              }
            } else if (windowIdOrOptsOrCb && typeof windowIdOrOptsOrCb === 'object') {
              options = windowIdOrOptsOrCb as Record<string, unknown>;
              callback =
                typeof optsOrCb === 'function' ? (optsOrCb as (dataUrl: string) => void) : undefined;
            }
            return invokeChromeMethod('tabs.captureVisibleTab', [windowId, options], callback);
          },
        );

        const invokeTabInject = (
          method: 'tabs.insertCSS' | 'tabs.removeCSS' | 'tabs.executeScript',
          tabIdOrDetails: unknown,
          detailsOrCb?: unknown,
          maybeCb?: (result?: unknown) => void,
          voidResult = false,
        ) => {
          let tabId: number | null = null;
          let details: Record<string, unknown> = {};
          let callback: ((result?: unknown) => void) | undefined;
          if (typeof tabIdOrDetails === 'number') {
            tabId = tabIdOrDetails;
            details =
              detailsOrCb && typeof detailsOrCb === 'object'
                ? (detailsOrCb as Record<string, unknown>)
                : {};
            callback = typeof maybeCb === 'function' ? maybeCb : undefined;
          } else {
            details =
              tabIdOrDetails && typeof tabIdOrDetails === 'object'
                ? (tabIdOrDetails as Record<string, unknown>)
                : {};
            callback =
              typeof detailsOrCb === 'function'
                ? (detailsOrCb as (result?: unknown) => void)
                : undefined;
          }
          return invokeChromeMethod(method, [tabId, details], callback, { voidResult });
        };

        defineOrAssign(tabsNs, 'insertCSS', (a: unknown, b?: unknown, c?: () => void) =>
          invokeTabInject('tabs.insertCSS', a, b, c, true),
        );
        defineOrAssign(tabsNs, 'removeCSS', (a: unknown, b?: unknown, c?: () => void) =>
          invokeTabInject('tabs.removeCSS', a, b, c, true),
        );
        defineOrAssign(tabsNs, 'executeScript', (a: unknown, b?: unknown, c?: (r: unknown[]) => void) =>
          invokeTabInject('tabs.executeScript', a, b, c as ((r?: unknown) => void) | undefined, false),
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
        // 6. chrome.action + MV2 chrome.browserAction & chrome.pageAction
        // ------------------------------------------------------------------
        const installActionMethods = (
          targetNs: Record<string, unknown>,
          clickedEventName: string,
        ): void => {
          defineOrAssign(
            targetNs,
            'setBadgeText',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod(
                'action.setBadgeText',
                [details && typeof details === 'object' ? details : {}],
                callback,
                { voidResult: true },
              ),
          );
          defineOrAssign(
            targetNs,
            'getBadgeText',
            (detailsOrCb?: unknown, maybeCb?: (text: string) => void) => {
              const hasCbFirst = typeof detailsOrCb === 'function';
              const details = !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
              const callback = hasCbFirst ? (detailsOrCb as (text: string) => void) : maybeCb;
              return invokeChromeMethod('action.getBadgeText', [details], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'setBadgeBackgroundColor',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod(
                'action.setBadgeBackgroundColor',
                [details && typeof details === 'object' ? details : {}],
                callback,
                { voidResult: true },
              ),
          );
          defineOrAssign(
            targetNs,
            'getBadgeBackgroundColor',
            (detailsOrCb?: unknown, maybeCb?: (color: number[]) => void) => {
              const hasCbFirst = typeof detailsOrCb === 'function';
              const details = !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
              const callback = hasCbFirst ? (detailsOrCb as (color: number[]) => void) : maybeCb;
              return invokeChromeMethod('action.getBadgeBackgroundColor', [details], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'setBadgeTextColor',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod(
                'action.setBadgeTextColor',
                [details && typeof details === 'object' ? details : {}],
                callback,
                { voidResult: true },
              ),
          );
          defineOrAssign(
            targetNs,
            'getBadgeTextColor',
            (detailsOrCb?: unknown, maybeCb?: (color: number[]) => void) => {
              const hasCbFirst = typeof detailsOrCb === 'function';
              const details = !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
              const callback = hasCbFirst ? (detailsOrCb as (color: number[]) => void) : maybeCb;
              return invokeChromeMethod('action.getBadgeTextColor', [details], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'setTitle',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod(
                'action.setTitle',
                [details && typeof details === 'object' ? details : {}],
                callback,
                { voidResult: true },
              ),
          );
          defineOrAssign(
            targetNs,
            'getTitle',
            (detailsOrCb?: unknown, maybeCb?: (title: string) => void) => {
              const hasCbFirst = typeof detailsOrCb === 'function';
              const details = !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
              const callback = hasCbFirst ? (detailsOrCb as (title: string) => void) : maybeCb;
              return invokeChromeMethod('action.getTitle', [details], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'setPopup',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod(
                'action.setPopup',
                [details && typeof details === 'object' ? details : {}],
                callback,
                { voidResult: true },
              ),
          );
          defineOrAssign(
            targetNs,
            'getPopup',
            (detailsOrCb?: unknown, maybeCb?: (popup: string) => void) => {
              const hasCbFirst = typeof detailsOrCb === 'function';
              const details = !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
              const callback = hasCbFirst ? (detailsOrCb as (popup: string) => void) : maybeCb;
              return invokeChromeMethod('action.getPopup', [details], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'setIcon',
            (details: unknown, callback?: () => void) =>
              invokeChromeMethod('action.setIcon', [serializeIconDetails(details)], callback, {
                voidResult: true,
              }),
          );
          defineOrAssign(
            targetNs,
            'enable',
            (tabIdOrCb?: unknown, maybeCb?: () => void) => {
              const hasCbFirst = typeof tabIdOrCb === 'function';
              const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : undefined;
              const callback = hasCbFirst ? (tabIdOrCb as () => void) : maybeCb;
              return invokeChromeMethod('action.enable', [tabId], callback, { voidResult: true });
            },
          );
          defineOrAssign(
            targetNs,
            'disable',
            (tabIdOrCb?: unknown, maybeCb?: () => void) => {
              const hasCbFirst = typeof tabIdOrCb === 'function';
              const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : undefined;
              const callback = hasCbFirst ? (tabIdOrCb as () => void) : maybeCb;
              return invokeChromeMethod('action.disable', [tabId], callback, { voidResult: true });
            },
          );
          defineOrAssign(
            targetNs,
            'isEnabled',
            (tabIdOrCb?: unknown, maybeCb?: (enabled: boolean) => void) => {
              const hasCbFirst = typeof tabIdOrCb === 'function';
              const tabId = !hasCbFirst && typeof tabIdOrCb === 'number' ? tabIdOrCb : undefined;
              const callback = hasCbFirst ? (tabIdOrCb as (enabled: boolean) => void) : maybeCb;
              return invokeChromeMethod('action.isEnabled', [tabId], callback);
            },
          );
          defineOrAssign(
            targetNs,
            'openPopup',
            (optionsOrCb?: unknown, maybeCb?: () => void) => {
              const hasCbFirst = typeof optionsOrCb === 'function';
              const opts =
                !hasCbFirst && optionsOrCb && typeof optionsOrCb === 'object' ? optionsOrCb : {};
              const callback = hasCbFirst ? (optionsOrCb as () => void) : maybeCb;
              return invokeChromeMethod('action.openPopup', [opts], callback, { voidResult: true });
            },
          );
          defineOrAssign(targetNs, 'onClicked', createChromeEvent(clickedEventName));
        };

        const actionNs = ensureNamespace('action');
        installActionMethods(actionNs, 'action.onClicked');

        const browserActionNs = ensureNamespace('browserAction');
        installActionMethods(browserActionNs, 'browserAction.onClicked');

        const pageActionNs = ensureNamespace('pageAction');
        installActionMethods(pageActionNs, 'pageAction.onClicked');
        defineOrAssign(pageActionNs, 'show', (tabId: number, callback?: () => void) =>
          invokeChromeMethod('action.enable', [tabId], callback, { voidResult: true }),
        );
        defineOrAssign(pageActionNs, 'hide', (tabId: number, callback?: () => void) =>
          invokeChromeMethod('action.disable', [tabId], callback, { voidResult: true }),
        );
        defineOrAssign(
          pageActionNs,
          'isShown',
          (details: { tabId?: number } | undefined, callback?: (shown: boolean) => void) =>
            invokeChromeMethod('action.isEnabled', [details?.tabId], callback),
        );

        // ------------------------------------------------------------------
        // 7. chrome.contextMenus (RPC-backed per-profile native pane menus)
        // ------------------------------------------------------------------
        const contextMenusNs = ensureNamespace('contextMenus');
        let nextContextMenuId = 1;
        const contextMenuOnClickHandlers = new Map<string, (info: unknown, tab: unknown) => void>();
        const contextMenusOnClicked = createChromeEvent('contextMenus.onClicked');
        contextMenusOnClicked.addListener((info: unknown, tab: unknown) => {
          if (!info || typeof info !== 'object') return;
          const menuItemId = (info as { menuItemId?: unknown }).menuItemId;
          if (typeof menuItemId !== 'string' && typeof menuItemId !== 'number') return;
          const handler = contextMenuOnClickHandlers.get(String(menuItemId));
          if (handler) {
            try {
              handler(info, tab);
            } catch {
              // ignore
            }
          }
        });
        defineOrAssign(contextMenusNs, 'onClicked', contextMenusOnClicked);
        defineOrAssign(
          contextMenusNs,
          'create',
          (createProperties: Record<string, unknown>, callback?: () => void) => {
            const props =
              createProperties && typeof createProperties === 'object'
                ? { ...createProperties }
                : {};
            const id =
              typeof props.id === 'string' && props.id.length > 0
                ? props.id
                : typeof props.id === 'number'
                  ? props.id
                  : `tilde-cm-${nextContextMenuId++}`;
            props.id = id;
            if (typeof props.onclick === 'function') {
              contextMenuOnClickHandlers.set(
                String(id),
                props.onclick as (info: unknown, tab: unknown) => void,
              );
            }
            delete props.onclick;
            const promise = invokeChromeMethod('contextMenus.create', [props], callback, {
              voidResult: true,
            });
            if (promise) {
              promise.catch(() => undefined);
            }
            return id;
          },
        );
        defineOrAssign(
          contextMenusNs,
          'update',
          (id: string | number, updateProperties: Record<string, unknown>, callback?: () => void) => {
            const props =
              updateProperties && typeof updateProperties === 'object'
                ? { ...updateProperties }
                : {};
            if (typeof props.onclick === 'function') {
              contextMenuOnClickHandlers.set(
                String(id),
                props.onclick as (info: unknown, tab: unknown) => void,
              );
            } else if (props.onclick === null) {
              contextMenuOnClickHandlers.delete(String(id));
            }
            delete props.onclick;
            return invokeChromeMethod('contextMenus.update', [id, props], callback, {
              voidResult: true,
            });
          },
        );
        defineOrAssign(
          contextMenusNs,
          'remove',
          (menuItemId: string | number, callback?: () => void) => {
            contextMenuOnClickHandlers.delete(String(menuItemId));
            return invokeChromeMethod('contextMenus.remove', [menuItemId], callback, {
              voidResult: true,
            });
          },
        );
        defineOrAssign(
          contextMenusNs,
          'removeAll',
          (callback?: () => void) => {
            contextMenuOnClickHandlers.clear();
            return invokeChromeMethod('contextMenus.removeAll', [], callback, {
              voidResult: true,
            });
          },
        );

        // ------------------------------------------------------------------
        // 8. chrome.cookies (profile-isolated Electron Session.cookies)
        // ------------------------------------------------------------------
        const cookiesNs = ensureNamespace('cookies');
        defineOrAssign(
          cookiesNs,
          'get',
          (details: unknown, callback?: (cookie: unknown) => void) =>
            invokeChromeMethod(
              'cookies.get',
              [details && typeof details === 'object' ? details : {}],
              callback,
            ),
        );
        defineOrAssign(
          cookiesNs,
          'getAll',
          (detailsOrCb?: unknown, maybeCb?: (cookies: unknown[]) => void) => {
            const hasCbFirst = typeof detailsOrCb === 'function';
            const details =
              !hasCbFirst && detailsOrCb && typeof detailsOrCb === 'object' ? detailsOrCb : {};
            const callback = hasCbFirst ? (detailsOrCb as (cookies: unknown[]) => void) : maybeCb;
            return invokeChromeMethod('cookies.getAll', [details], callback);
          },
        );
        defineOrAssign(
          cookiesNs,
          'set',
          (details: unknown, callback?: (cookie: unknown) => void) =>
            invokeChromeMethod(
              'cookies.set',
              [details && typeof details === 'object' ? details : {}],
              callback,
            ),
        );
        defineOrAssign(
          cookiesNs,
          'remove',
          (details: unknown, callback?: (details: unknown) => void) =>
            invokeChromeMethod(
              'cookies.remove',
              [details && typeof details === 'object' ? details : {}],
              callback,
            ),
        );
        defineOrAssign(
          cookiesNs,
          'getAllCookieStores',
          (callback?: (stores: unknown[]) => void) =>
            invokeChromeMethod('cookies.getAllCookieStores', [], callback),
        );
        defineOrAssign(cookiesNs, 'onChanged', createChromeEvent('cookies.onChanged'));

        // ------------------------------------------------------------------
        // 9. chrome.webNavigation
        // ------------------------------------------------------------------
        const webNavigationNs = ensureNamespace('webNavigation');
        defineOrAssign(
          webNavigationNs,
          'getFrame',
          (details: unknown, callback?: (frame: unknown) => void) =>
            invokeChromeMethod(
              'webNavigation.getFrame',
              [details && typeof details === 'object' ? details : {}],
              callback,
            ),
        );
        defineOrAssign(
          webNavigationNs,
          'getAllFrames',
          (details: unknown, callback?: (frames: unknown) => void) =>
            invokeChromeMethod(
              'webNavigation.getAllFrames',
              [details && typeof details === 'object' ? details : {}],
              callback,
            ),
        );
        defineOrAssign(
          webNavigationNs,
          'onBeforeNavigate',
          createChromeEvent('webNavigation.onBeforeNavigate'),
        );
        defineOrAssign(
          webNavigationNs,
          'onCommitted',
          createChromeEvent('webNavigation.onCommitted'),
        );
        defineOrAssign(
          webNavigationNs,
          'onDOMContentLoaded',
          createChromeEvent('webNavigation.onDOMContentLoaded'),
        );
        defineOrAssign(
          webNavigationNs,
          'onCompleted',
          createChromeEvent('webNavigation.onCompleted'),
        );
        defineOrAssign(
          webNavigationNs,
          'onErrorOccurred',
          createChromeEvent('webNavigation.onErrorOccurred'),
        );
        defineOrAssign(
          webNavigationNs,
          'onHistoryStateUpdated',
          createChromeEvent('webNavigation.onHistoryStateUpdated'),
        );
        defineOrAssign(
          webNavigationNs,
          'onReferenceFragmentUpdated',
          createChromeEvent('webNavigation.onReferenceFragmentUpdated'),
        );

        // ------------------------------------------------------------------
        // 10. chrome.notifications
        // ------------------------------------------------------------------
        const notificationsNs = ensureNamespace('notifications');
        defineOrAssign(
          notificationsNs,
          'create',
          (
            notificationIdOrOptions: unknown,
            optionsOrCb?: unknown,
            maybeCb?: (notificationId: string) => void,
          ) => {
            let notificationId: string | undefined;
            let options: Record<string, unknown> = {};
            let callback: ((notificationId: string) => void) | undefined;
            if (typeof notificationIdOrOptions === 'string') {
              notificationId = notificationIdOrOptions;
              if (typeof optionsOrCb === 'function') {
                callback = optionsOrCb as (notificationId: string) => void;
              } else {
                options =
                  optionsOrCb && typeof optionsOrCb === 'object'
                    ? (optionsOrCb as Record<string, unknown>)
                    : {};
                callback = typeof maybeCb === 'function' ? maybeCb : undefined;
              }
            } else {
              options =
                notificationIdOrOptions && typeof notificationIdOrOptions === 'object'
                  ? (notificationIdOrOptions as Record<string, unknown>)
                  : {};
              callback =
                typeof optionsOrCb === 'function'
                  ? (optionsOrCb as (notificationId: string) => void)
                  : undefined;
            }
            return invokeChromeMethod('notifications.create', [notificationId, options], callback);
          },
        );
        defineOrAssign(
          notificationsNs,
          'update',
          (notificationId: string, options: unknown, callback?: (wasUpdated: boolean) => void) =>
            invokeChromeMethod(
              'notifications.update',
              [notificationId, options && typeof options === 'object' ? options : {}],
              callback,
            ),
        );
        defineOrAssign(
          notificationsNs,
          'clear',
          (notificationId: string, callback?: (wasCleared: boolean) => void) =>
            invokeChromeMethod('notifications.clear', [notificationId], callback),
        );
        defineOrAssign(
          notificationsNs,
          'getAll',
          (callback?: (notifications: Record<string, true>) => void) =>
            invokeChromeMethod('notifications.getAll', [], callback),
        );
        defineOrAssign(notificationsNs, 'onClicked', createChromeEvent('notifications.onClicked'));
        defineOrAssign(notificationsNs, 'onClosed', createChromeEvent('notifications.onClosed'));
        defineOrAssign(
          notificationsNs,
          'onButtonClicked',
          createChromeEvent('notifications.onButtonClicked'),
        );
      },
    });
  } catch {
    // Best-effort installation; never crash extension boot.
  }
}
