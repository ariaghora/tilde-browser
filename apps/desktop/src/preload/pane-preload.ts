/**
 * Minimal sandboxed preload for live web pane WebContentsViews.
 *
 * Security invariants:
 * - Runs with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
 * - Exposes ZERO globals, Node APIs, or privileged methods to web pages on any
 *   site or subframe other than top-level `https://chromewebstore.google.com`.
 * - Strictly on top-level `https://chromewebstore.google.com` (`window === window.top`
 *   and exact origin `https://chromewebstore.google.com`), safely merges
 *   `window.chrome.webstorePrivate` and `window.chrome.management` into the main
 *   world without clobbering existing `window.chrome` properties or exposing custom
 *   globals, backed by a private `MessageChannel` to the isolated preload.
 * - Only emits tightly scoped one-way `ipcRenderer.send` telemetry for:
 *   1. `<a>` link drags (`dragstart` / `drag` / `dragend`), staying quiet inside
 *      the page interior while letting main evaluate progressive activation.
 *   2. External URL drags entering the pane's outer edge margin (`dragenter` /
 *      `dragover` when `text/uri-list` or `URL` is present).
 *   3. `⌥`-click (vertical split) and `⌥⇧`-click (floating peek pane) on links,
 *      while leaving normal click, `⌘`-click, middle-click, and `target="_blank"`
 *      completely untouched.
 *
 * Main validates every sender against registered pane WebContents and strictly
 * sanitizes all URLs and coordinates before mutating workspace state.
 */

import { ipcRenderer, webFrame } from 'electron';

const CH_LINK_DRAG_START = 'tilde:pane-link-drag-start';
const CH_LINK_DRAG_MOVE = 'tilde:pane-link-drag-move';
const CH_LINK_DRAG_END = 'tilde:pane-link-drag-end';
const CH_LINK_DRAG_DROP = 'tilde:pane-link-drag-drop';
const CH_LINK_DRAG_OVERLAY_ACTIVE = 'tilde:pane-link-drag-overlay-active';
const CH_EXTERNAL_DRAG_ENTER = 'tilde:pane-external-drag-enter';
const CH_LINK_CLICK = 'tilde:pane-link-click';
const CH_NAV_STATE = 'tilde:pane-nav-state';
const CH_SCROLL_TOUCH_PHASE = 'tilde:pane-scroll-touch-phase';
const CH_SWIPE_GESTURE = 'tilde:pane-swipe-gesture';
const CH_PANE_POINTER_DOWN = 'tilde:pane-pointer-down';

// Chrome Web Store origin-locked IPC channels (verbatim from src/shared/contract.ts).
const CH_WS_GET_EXTENSION_STATUS = 'tilde:webstore:get-extension-status';
const CH_WS_BEGIN_INSTALL = 'tilde:webstore:begin-install';
const CH_WS_COMPLETE_INSTALL = 'tilde:webstore:complete-install';
const CH_WS_MANAGEMENT_GET_ALL = 'tilde:webstore:management-get-all';
const CH_WS_MANAGEMENT_GET = 'tilde:webstore:management-get';
const CH_WS_MANAGEMENT_SET_ENABLED = 'tilde:webstore:management-set-enabled';
const CH_WS_MANAGEMENT_UNINSTALL = 'tilde:webstore:management-uninstall';
const CH_WS_MANAGEMENT_EVENT = 'tilde:webstore:management-event';
const CHROME_WEBSTORE_ORIGIN = 'https://chromewebstore.google.com';

// WebAuthn FIDO2 Hybrid Passkey + Touch ID IPC channels (verbatim from src/shared/contract.ts).
const CH_WEBAUTHN_START_HYBRID = 'tilde:webauthn:start-hybrid-ceremony';
const CH_WEBAUTHN_CANCEL_HYBRID = 'tilde:webauthn:cancel-hybrid-ceremony';
const CH_WEBAUTHN_GET_CAPABILITY = 'tilde:webauthn:get-capability';
const CH_WEBAUTHN_PERFORM_NATIVE_GET = 'tilde:webauthn:perform-native-platform-get';
const CH_WEBAUTHN_PERFORM_NATIVE_CREATE = 'tilde:webauthn:perform-native-platform-create';
const CH_WEBAUTHN_CANCEL_NATIVE = 'tilde:webauthn:cancel-native-platform-ceremony';
const CH_WEBAUTHN_RECHECK = 'tilde:webauthn:recheck';

// Built-in password manager isolated-world IPC channels (verbatim from src/shared/contract.ts).
const CH_PASSWORD_FIELD_FOCUS = 'tilde:pane-password-field-focus';
const CH_PASSWORD_FIELD_BLUR = 'tilde:pane-password-field-blur';
const CH_PASSWORD_FIELD_ANCHOR_UPDATE = 'tilde:pane-password-field-anchor-update';
const CH_PASSWORD_FORM_SUBMITTED = 'tilde:pane-password-form-submitted';
const CH_PASSWORD_APPLY_FILL = 'tilde:pane-password-apply-fill';
const CH_PASSWORD_SET_ENABLED = 'tilde:pane-password-set-enabled';

const EXTERNAL_EDGE_MARGIN = 44;
const MOVE_THROTTLE_MS = 16;
const EXTERNAL_THROTTLE_MS = 32;
const SWIPE_DEADZONE_PX = 14;
const SWIPE_COMMIT_THRESHOLD_PX = 110;
const SWIPE_MAX_PROGRESS = 1.25;
const SWIPE_IDLE_TIMEOUT_MS = 140;
const SWIPE_COOLDOWN_MS = 420;
const SWIPE_HORIZONTAL_DOMINANCE_RATIO = 1.35;
const VISUAL_ZOOM_MIN = 1;
const VISUAL_ZOOM_MAX = 5;
const VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE = 1.01;

function sanitizeHttpHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function findAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!target) return null;
  let node: Node | null = target as Node;
  if (node.nodeType !== Node.ELEMENT_NODE) {
    node = node.parentElement;
  }
  if (!(node instanceof Element)) return null;
  const anchor = node.closest('a[href]');
  return anchor instanceof HTMLAnchorElement ? anchor : null;
}

function extractAnchorTitle(anchor: HTMLAnchorElement): string {
  const candidates = [
    anchor.textContent,
    anchor.getAttribute('aria-label'),
    anchor.getAttribute('title'),
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 200);
    }
  }
  return '';
}

function isRangeSelectionOutsideAnchor(anchor: HTMLAnchorElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.type !== 'Range' || selection.isCollapsed) return false;
  const anchorNode = selection.anchorNode;
  const focusNode = selection.focusNode;
  if (!anchorNode || !focusNode) return false;
  return !anchor.contains(anchorNode) || !anchor.contains(focusNode);
}

function hasUriTransferType(dt: DataTransfer | null): boolean {
  if (!dt || !dt.types) return false;
  for (let i = 0; i < dt.types.length; i += 1) {
    const t = dt.types[i];
    if (t === 'text/uri-list' || t === 'URL' || t === 'text/x-moz-url') {
      return true;
    }
  }
  return false;
}

/**
 * Chooses a macOS-compatible `dropEffect`. Holding Option (⌥) forces macOS's
 * `NSDragOperationCopy` mask, so requesting `'link'` while `altKey` is held
 * would intersect to `NSDragOperationNone` and cause AppKit to cancel the drop.
 */
function resolveLinkDropEffect(
  dt: DataTransfer | null,
  altKey: boolean,
): 'copy' | 'link' | 'move' {
  const allowed = dt?.effectAllowed ?? 'all';
  const unrestricted =
    !allowed || allowed === 'all' || allowed === 'uninitialized' || allowed === 'none';
  const allowsCopy =
    unrestricted ||
    allowed === 'copy' ||
    allowed === 'copyLink' ||
    allowed === 'copyMove';
  const allowsLink =
    unrestricted ||
    allowed === 'link' ||
    allowed === 'copyLink' ||
    allowed === 'linkMove';
  if (altKey && allowsCopy) return 'copy';
  if (allowsLink) return 'link';
  if (allowsCopy) return 'copy';
  return 'move';
}

function isInEdgeMargin(clientX: number, clientY: number): boolean {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w <= 0 || h <= 0) return false;
  const margin = Math.min(EXTERNAL_EDGE_MARGIN, Math.floor(Math.min(w, h) / 3));
  return (
    clientX <= margin ||
    clientX >= w - margin ||
    clientY <= margin ||
    clientY >= h - margin
  );
}

function isVisualViewportZoomed(): boolean {
  const vv = window.visualViewport;
  return Boolean(vv && Number.isFinite(vv.scale) && vv.scale > VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE);
}

/**
 * Inspects `target` and its ancestors up to `document.documentElement` to see
 * whether any horizontal scroll container still has room to scroll in the
 * requested direction. Prevents two-finger back/forward swipe from hijacking
 * wide tables, code blocks, carousels, canvases, or visually pinched viewports.
 */
function canAncestorsScrollHorizontally(target: EventTarget | null, dir: 'left' | 'right'): boolean {
  const vv = window.visualViewport;
  if (vv) {
    if (Number.isFinite(vv.scale) && vv.scale > VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE) {
      return true;
    }
    if (dir === 'left' && Number.isFinite(vv.offsetLeft) && vv.offsetLeft > 1) {
      return true;
    }
    if (
      dir === 'right' &&
      Number.isFinite(vv.offsetLeft) &&
      Number.isFinite(vv.width) &&
      window.innerWidth - (vv.offsetLeft + vv.width) > 1
    ) {
      return true;
    }
  }

  let node: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

  while (node && node !== document.documentElement) {
    const maxScroll = node.scrollWidth - node.clientWidth;
    if (maxScroll > 1) {
      const style = window.getComputedStyle(node);
      const overflowX = style.overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') {
        if (dir === 'left' && node.scrollLeft > 1) return true;
        if (dir === 'right' && node.scrollLeft < maxScroll - 1) return true;
      }
    }
    node = node.parentElement;
  }

  const root = document.scrollingElement || document.documentElement;
  if (root) {
    const maxRootScroll = root.scrollWidth - root.clientWidth;
    if (maxRootScroll > 1) {
      const rootStyle = window.getComputedStyle(root);
      if (rootStyle.overflowX !== 'hidden' && rootStyle.overflowX !== 'clip') {
        const left = root.scrollLeft || window.scrollX || 0;
        if (dir === 'left' && left > 1) return true;
        if (dir === 'right' && left < maxRootScroll - 1) return true;
      }
    }
  }

  return false;
}

function isTrustedChromeWebStoreTopFrame(): boolean {
  try {
    if (window !== window.top) return false;
    const loc = window.location;
    if (!loc) return false;
    return (
      loc.protocol === 'https:' &&
      loc.hostname === 'chromewebstore.google.com' &&
      (loc.port === '' || loc.port === '443') &&
      loc.origin === CHROME_WEBSTORE_ORIGIN
    );
  } catch {
    return false;
  }
}

function createWebStoreHandshakeNonce(): string {
  const bytes = new Uint8Array(16);
  window.crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Builds the self-contained main-world script injected ONLY on top-level
 * `https://chromewebstore.google.com`. Merges `chrome.webstorePrivate` and
 * `chrome.management` onto `window.chrome` without clobbering existing
 * properties or exposing any custom global on `window`.
 */
function buildChromeWebStoreMainWorldScript(handshakeNonce: string): string {
  const serializedNonce = JSON.stringify(handshakeNonce);
  return `(() => {
    'use strict';
    const NONCE = ${serializedNonce};
    if (window !== window.top) return;
    try {
      const loc = window.location;
      if (
        !loc ||
        loc.protocol !== 'https:' ||
        loc.hostname !== 'chromewebstore.google.com' ||
        (loc.port !== '' && loc.port !== '443') ||
        loc.origin !== 'https://chromewebstore.google.com'
      ) {
        return;
      }
    } catch {
      return;
    }

    const rootChrome =
      typeof window.chrome === 'object' && window.chrome !== null ? window.chrome : {};
    if (window.chrome !== rootChrome) {
      try {
        Object.defineProperty(window, 'chrome', {
          value: rootChrome,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } catch {
        try {
          window.chrome = rootChrome;
        } catch {
          return;
        }
      }
    }

    let port = null;
    let nextReqId = 1;
    const pending = new Map();
    const outboundQueue = [];

    const createEvent = () => {
      const listeners = new Set();
      return {
        addListener(fn) {
          if (typeof fn === 'function') listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        },
        hasListener(fn) {
          return listeners.has(fn);
        },
        hasListeners() {
          return listeners.size > 0;
        },
        _dispatch(...args) {
          for (const listener of Array.from(listeners)) {
            try {
              listener(...args);
            } catch (err) {
              try {
                console.error(err);
              } catch {}
            }
          }
        },
      };
    };

    const onInstalled = createEvent();
    const onUninstalled = createEvent();
    const onEnabled = createEvent();
    const onDisabled = createEvent();

    const exposeEvent = (ev) => ({
      addListener: ev.addListener,
      removeListener: ev.removeListener,
      hasListener: ev.hasListener,
      hasListeners: ev.hasListeners,
    });

    const handlePortMessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'management-event') {
        const payload = msg.payload;
        if (!payload || typeof payload !== 'object') return;
        if (payload.kind === 'installed' || payload.kind === 'updated') {
          if (payload.info) onInstalled._dispatch(payload.info);
        } else if (payload.kind === 'uninstalled') {
          if (typeof payload.extensionId === 'string') onUninstalled._dispatch(payload.extensionId);
        } else if (payload.kind === 'enabled') {
          if (payload.info) onEnabled._dispatch(payload.info);
        } else if (payload.kind === 'disabled') {
          if (payload.info) onDisabled._dispatch(payload.info);
        }
        return;
      }
      if (msg.type === 'response' && typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(typeof msg.error === 'string' && msg.error ? msg.error : 'Web Store request failed'));
        }
      }
    };

    const onHandshake = (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.__tildeWsInit !== NONCE) return;
      if (!event.ports || event.ports.length === 0) return;
      event.stopImmediatePropagation();
      window.removeEventListener('message', onHandshake, true);
      port = event.ports[0];
      port.onmessage = handlePortMessage;
      if (typeof port.start === 'function') port.start();
      while (outboundQueue.length > 0) {
        const item = outboundQueue.shift();
        port.postMessage(item);
      }
    };
    window.addEventListener('message', onHandshake, true);

    const sendRpc = (method, args) =>
      new Promise((resolve, reject) => {
        const id = nextReqId++;
        pending.set(id, { resolve, reject });
        const message = { type: 'request', id, method, args };
        if (port) {
          port.postMessage(message);
        } else {
          outboundQueue.push(message);
        }
      });

    const invokeWithLastError = (callback, errorMessage, args) => {
      let runtimeObj = rootChrome.runtime;
      let createdRuntime = false;
      if (!runtimeObj || typeof runtimeObj !== 'object') {
        runtimeObj = {};
        try {
          rootChrome.runtime = runtimeObj;
          createdRuntime = true;
        } catch {
          runtimeObj = null;
        }
      }
      const hadPrev = runtimeObj ? Object.prototype.hasOwnProperty.call(runtimeObj, 'lastError') : false;
      const prevVal = runtimeObj && hadPrev ? runtimeObj.lastError : undefined;
      if (runtimeObj) {
        try {
          runtimeObj.lastError = { message: errorMessage };
        } catch {}
      }
      try {
        callback(...args);
      } finally {
        if (runtimeObj) {
          try {
            if (hadPrev) {
              runtimeObj.lastError = prevVal;
            } else {
              delete runtimeObj.lastError;
            }
          } catch {}
        }
        if (createdRuntime && Object.keys(runtimeObj || {}).length === 0) {
          try {
            delete rootChrome.runtime;
          } catch {}
        }
      }
    };

    const wrapAsync = (promiseFactory, callback, voidResult) => {
      const p = promiseFactory();
      if (typeof callback === 'function') {
        p.then(
          (value) => {
            if (voidResult) {
              callback();
            } else {
              callback(value);
            }
          },
          (err) => {
            const message = err && typeof err.message === 'string' ? err.message : String(err);
            invokeWithLastError(callback, message, voidResult ? [] : [undefined]);
          },
        );
        return undefined;
      }
      return p;
    };

    const resolveStatic = (value, callback, voidResult) =>
      wrapAsync(() => Promise.resolve(value), callback, voidResult);

    const webstorePrivate = {
      Result: Object.freeze({
        EMPTY_STRING: '',
        SUCCESS: 'success',
        USER_GESTURE_REQUIRED: 'user_gesture_required',
        UNKNOWN_ERROR: 'unknown_error',
        FEATURE_DISABLED: 'feature_disabled',
        UNSUPPORTED_EXTENSION_TYPE: 'unsupported_extension_type',
        MISSING_DEPENDENCIES: 'missing_dependencies',
        INSTALL_ERROR: 'install_error',
        USER_CANCELLED: 'user_cancelled',
        INVALID_ID: 'invalid_id',
        BLACKLISTED: 'blacklisted',
        BLOCKED_BY_POLICY: 'blocked_by_policy',
        INSTALL_IN_PROGRESS: 'install_in_progress',
        LAUNCH_IN_PROGRESS: 'launch_in_progress',
        MANIFEST_ERROR: 'manifest_error',
        ICON_ERROR: 'icon_error',
        INVALID_ICON_URL: 'invalid_icon_url',
        ALREADY_INSTALLED: 'already_installed',
        BLOCKED_FOR_CHILD_ACCOUNT: 'blocked_for_child_account',
      }),
      ExtensionInstallStatus: Object.freeze({
        CAN_REQUEST: 'can_request',
        REQUEST_PENDING: 'request_pending',
        BLOCKED_BY_POLICY: 'blocked_by_policy',
        INSTALLABLE: 'installable',
        ENABLED: 'enabled',
        DISABLED: 'disabled',
        TERMINATED: 'terminated',
        BLACKLISTED: 'blacklisted',
        CUSTODIAN_APPROVAL_REQUIRED: 'custodian_approval_required',
        FORCE_INSTALLED: 'force_installed',
        DEPRECATED_MANIFEST_VERSION: 'deprecated_manifest_version',
        CORRUPTED: 'corrupted',
      }),
      getExtensionStatus(id, manifestOrCallback, maybeCallback) {
        let manifest;
        let callback;
        if (typeof manifestOrCallback === 'function') {
          callback = manifestOrCallback;
        } else {
          manifest = manifestOrCallback;
          callback = maybeCallback;
        }
        return wrapAsync(() => sendRpc('getExtensionStatus', [id, manifest]), callback, false);
      },
      beginInstallWithManifest3(details, callback) {
        return wrapAsync(() => sendRpc('beginInstall', [details]), callback, false);
      },
      completeInstall(expectedId, callback) {
        return wrapAsync(() => sendRpc('completeInstall', [expectedId]), callback, true);
      },
      getIsLauncherEnabled(callback) {
        return resolveStatic(false, callback, false);
      },
      isInIncognitoMode(callback) {
        return resolveStatic(false, callback, false);
      },
      getBrowserLogin(callback) {
        return resolveStatic({ login: '' }, callback, false);
      },
      getStoreLogin(callback) {
        return resolveStatic('', callback, false);
      },
      setStoreLogin(_login, callback) {
        return resolveStatic(undefined, callback, true);
      },
      getReferrerChain(callback) {
        return resolveStatic('', callback, false);
      },
      getWebGLStatus(callback) {
        return resolveStatic('webgl_allowed', callback, false);
      },
    };

    const management = {
      getAll(callback) {
        return wrapAsync(() => sendRpc('managementGetAll', []), callback, false);
      },
      get(id, callback) {
        return wrapAsync(() => sendRpc('managementGet', [id]), callback, false);
      },
      setEnabled(id, enabled, callback) {
        return wrapAsync(() => sendRpc('managementSetEnabled', [id, Boolean(enabled)]), callback, true);
      },
      uninstall(id, optionsOrCallback, maybeCallback) {
        let options;
        let callback;
        if (typeof optionsOrCallback === 'function') {
          callback = optionsOrCallback;
        } else {
          options = optionsOrCallback;
          callback = maybeCallback;
        }
        return wrapAsync(() => sendRpc('managementUninstall', [id, options]), callback, true);
      },
      onInstalled: exposeEvent(onInstalled),
      onUninstalled: exposeEvent(onUninstalled),
      onEnabled: exposeEvent(onEnabled),
      onDisabled: exposeEvent(onDisabled),
    };

    try {
      Object.defineProperty(rootChrome, 'webstorePrivate', {
        value: webstorePrivate,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(rootChrome, 'management', {
        value: management,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch {
      rootChrome.webstorePrivate = webstorePrivate;
      rootChrome.management = management;
    }
  })();`;
}

function installChromeWebStoreShimIfAllowed(): void {
  if (!isTrustedChromeWebStoreTopFrame()) return;

  const postMessageToSelf = window.postMessage.bind(window);
  const handshakeNonce = createWebStoreHandshakeNonce();
  const channel = new MessageChannel();
  const port = channel.port1;

  const handleRpc = async (method: string, args: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'getExtensionStatus':
        return ipcRenderer.invoke(CH_WS_GET_EXTENSION_STATUS, args[0], args[1]);
      case 'beginInstall':
        return ipcRenderer.invoke(CH_WS_BEGIN_INSTALL, args[0]);
      case 'completeInstall': {
        const res = (await ipcRenderer.invoke(CH_WS_COMPLETE_INSTALL, args[0])) as
          | { ok?: boolean; error?: string }
          | undefined;
        if (res && res.ok === false) {
          throw new Error(res.error || 'Extension installation failed.');
        }
        return undefined;
      }
      case 'managementGetAll':
        return ipcRenderer.invoke(CH_WS_MANAGEMENT_GET_ALL);
      case 'managementGet': {
        const res = (await ipcRenderer.invoke(CH_WS_MANAGEMENT_GET, args[0])) as
          | { ok?: boolean; info?: unknown; error?: string }
          | undefined;
        if (!res || res.ok !== true) {
          throw new Error(res?.error || 'Failed to find extension.');
        }
        return res.info;
      }
      case 'managementSetEnabled': {
        const res = (await ipcRenderer.invoke(CH_WS_MANAGEMENT_SET_ENABLED, {
          id: args[0],
          enabled: args[1] === true,
        })) as { ok?: boolean; error?: string } | undefined;
        if (res && res.ok === false) {
          throw new Error(res.error || 'Failed to update extension enabled state.');
        }
        return undefined;
      }
      case 'managementUninstall': {
        const rawOpts =
          args[1] && typeof args[1] === 'object' ? (args[1] as Record<string, unknown>) : {};
        const res = (await ipcRenderer.invoke(CH_WS_MANAGEMENT_UNINSTALL, {
          id: args[0],
          showConfirmDialog: rawOpts.showConfirmDialog === true,
        })) as { ok?: boolean; error?: string } | undefined;
        if (res && res.ok === false) {
          throw new Error(res.error || 'Failed to uninstall extension.');
        }
        return undefined;
      }
      default:
        throw new Error(`Unsupported Web Store method: ${method}`);
    }
  };

  port.onmessage = (event: MessageEvent) => {
    const data = event.data as
      | { type?: unknown; id?: unknown; method?: unknown; args?: unknown }
      | null;
    if (!data || data.type !== 'request' || typeof data.id !== 'number' || typeof data.method !== 'string') {
      return;
    }
    const id = data.id;
    const method = data.method;
    const args = Array.isArray(data.args) ? data.args : [];
    void handleRpc(method, args).then(
      (result) => {
        port.postMessage({ type: 'response', id, ok: true, result });
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        port.postMessage({ type: 'response', id, ok: false, error: message });
      },
    );
  };
  port.start();

  ipcRenderer.on(CH_WS_MANAGEMENT_EVENT, (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') return;
    port.postMessage({ type: 'management-event', payload });
  });

  void webFrame
    .executeJavaScript(buildChromeWebStoreMainWorldScript(handshakeNonce), false)
    .then(() => {
      if (!isTrustedChromeWebStoreTopFrame()) return;
      postMessageToSelf({ __tildeWsInit: handshakeNonce }, CHROME_WEBSTORE_ORIGIN, [channel.port2]);
    })
    .catch(() => {
      // Frame navigated or destroyed before shim injection completed.
    });
}

installChromeWebStoreShimIfAllowed();

const REGIONAL_GOOGLE_AUTH_HOST_RE = /^accounts\.google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const GOOGLE_PASSKEY_CHALLENGE_PATH_RE =
  /\/(?:(?:v\d+\/)?signin\/(?:v\d+\/)?)?challenge\/(?:pk|sk)(?:\/|$)/i;

function isGoogleAuthHostName(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'accounts.google.com' ||
    host.endsWith('.accounts.google.com') ||
    REGIONAL_GOOGLE_AUTH_HOST_RE.test(host) ||
    host === 'accounts.youtube.com' ||
    host.endsWith('.accounts.youtube.com') ||
    host === 'myaccount.google.com'
  );
}

/**
 * Determines whether Tilde's WebAuthn Touch ID + Hybrid QR bridge may activate
 * on the current document:
 * - Strictly HTTPS origins, OR loopback `http://localhost` / `http://127.0.0.1`
 *   for local development and E2E tests.
 * - Strictly skips `file:`, `devtools:`, `about:`, `chrome-extension:`, etc.
 * - Strictly skips `accounts.google.*` (and related Google auth hosts) EXCEPT
 *   on passkey / security-key challenge paths (`/challenge/pk`, `/challenge/sk`,
 *   `/signin/v2/challenge/pk`, `/signin/v2/challenge/sk`, etc.) so Google
 *   BotGuard (`rrk=46`) on identifier/password pages sees 100% native
 *   `CredentialsContainer.prototype` and `PublicKeyCredential`.
 */
function isWebAuthnHybridAllowedHere(): boolean {
  try {
    const loc = window.location;
    if (!loc) return false;
    const protocol = loc.protocol;
    const hostname = (loc.hostname || '').toLowerCase();
    if (!hostname) return false;
    if (protocol === 'https:') {
      // allowed below
    } else if (protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1')) {
      // allowed loopback dev / E2E origin
    } else {
      return false;
    }
    if (!loc.origin || loc.origin === 'null') return false;
    if (isGoogleAuthHostName(hostname)) {
      return GOOGLE_PASSKEY_CHALLENGE_PATH_RE.test(loc.pathname || '');
    }
    if (
      protocol === 'http:' &&
      (hostname === 'localhost' || hostname === '127.0.0.1') &&
      (loc.pathname || '').startsWith('/mock-google-auth/')
    ) {
      return GOOGLE_PASSKEY_CHALLENGE_PATH_RE.test(loc.pathname || '');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the isolated main-world WebAuthn orchestration IIFE.
 *
 * Hard invariants:
 * - ZERO custom globals on `window` or `navigator`.
 * - ZERO custom symbols or properties stamped onto `CredentialsContainer.prototype`
 *   or `PublicKeyCredential` (all state lives strictly in IIFE closure variables).
 * - Wraps `CredentialsContainer.prototype.get` / `.create` (NEVER own properties
 *   on `navigator.credentials`), so password-manager extensions (1Password,
 *   Bitwarden) that override `navigator.credentials` run first.
 * - Communicates with the sandboxed preload exclusively via a nonce-authenticated
 *   private `MessageChannel`.
 */
function buildWebAuthnHybridMainWorldScript(handshakeNonce: string): string {
  const serializedNonce = JSON.stringify(handshakeNonce);
  return `(() => {
    'use strict';
    const NONCE = ${serializedNonce};
    const proto =
      typeof CredentialsContainer === 'function' ? CredentialsContainer.prototype : null;
    if (!proto) return;
    const origGet = proto.get;
    const origCreate = proto.create;
    if (typeof origGet !== 'function' || typeof origCreate !== 'function') return;

    let port = null;
    let nextRpcId = 1;
    let clientReqSeq = 1;
    const pendingRpc = new Map();
    const outboundQueue = [];

    const handlePortMessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'response' && typeof msg.id === 'number') {
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        pendingRpc.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(
            new Error(
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'WebAuthn bridge request failed',
            ),
          );
        }
      }
    };

    const onHandshake = (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.__tildeWaInit !== NONCE) return;
      if (!event.ports || event.ports.length === 0) return;
      event.stopImmediatePropagation();
      window.removeEventListener('message', onHandshake, true);
      port = event.ports[0];
      port.onmessage = handlePortMessage;
      if (typeof port.start === 'function') port.start();
      while (outboundQueue.length > 0) {
        port.postMessage(outboundQueue.shift());
      }
    };
    window.addEventListener('message', onHandshake, true);

    const sendRpc = (method, args) =>
      new Promise((resolve, reject) => {
        const id = nextRpcId++;
        pendingRpc.set(id, { resolve, reject });
        const message = { type: 'request', id, method, args };
        if (port) {
          port.postMessage(message);
        } else {
          outboundQueue.push(message);
        }
      });

    const makeDomException = (message, name) => {
      try {
        return new DOMException(message, name);
      } catch {
        const err = new Error(message);
        err.name = name;
        return err;
      }
    };

    const bufferSourceToBase64Url = (input) => {
      if (typeof input === 'string') return input;
      let bytes = null;
      if (input instanceof ArrayBuffer) {
        bytes = new Uint8Array(input);
      } else if (ArrayBuffer.isView(input)) {
        bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      }
      if (!bytes) return null;
      const CHUNK = 0x8000;
      let binary = '';
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
        binary += String.fromCharCode.apply(null, slice);
      }
      return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    };

    const base64UrlToArrayBuffer = (b64url) => {
      const normalized = String(b64url || '').replace(/-/g, '+').replace(/_/g, '/');
      const padLen = (4 - (normalized.length % 4)) % 4;
      const padded = normalized + '='.repeat(padLen);
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes.buffer;
    };

    const sanitizeJsonValue = (value, depth) => {
      if (depth > 6 || value === undefined || value === null) return value;
      const t = typeof value;
      if (t === 'boolean' || t === 'number' || t === 'string') return value;
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        return bufferSourceToBase64Url(value);
      }
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeJsonValue(item, depth + 1));
      }
      if (t === 'object') {
        const out = {};
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          const v = sanitizeJsonValue(value[k], depth + 1);
          if (v !== undefined) out[k] = v;
        }
        return out;
      }
      return undefined;
    };

    const serializeDescriptors = (list) => {
      if (!Array.isArray(list)) return undefined;
      const out = [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const id = bufferSourceToBase64Url(item.id);
        if (!id) continue;
        const entry = {
          type: typeof item.type === 'string' && item.type ? item.type : 'public-key',
          id,
        };
        if (Array.isArray(item.transports)) {
          const transports = item.transports.filter((t) => typeof t === 'string' && t);
          if (transports.length > 0) entry.transports = transports;
        }
        out.push(entry);
      }
      return out.length > 0 ? out : undefined;
    };

    const resolveGetAttachment = (pk) => {
      if (!pk || typeof pk !== 'object') return undefined;
      if (pk.authenticatorAttachment === 'platform' || pk.authenticatorAttachment === 'cross-platform') {
        return pk.authenticatorAttachment;
      }
      if (Array.isArray(pk.allowCredentials) && pk.allowCredentials.length > 0) {
        const allInternalOnly = pk.allowCredentials.every(
          (entry) =>
            entry &&
            Array.isArray(entry.transports) &&
            entry.transports.length > 0 &&
            entry.transports.every((transport) => transport === 'internal'),
        );
        if (allInternalOnly) return 'platform';
      }
      if (Array.isArray(pk.hints) && pk.hints.length > 0) {
        const hasClientDevice = pk.hints.includes('client-device');
        const hasExternal = pk.hints.includes('hybrid') || pk.hints.includes('security-key');
        if (hasExternal && !hasClientDevice) return 'cross-platform';
      }
      return undefined;
    };

    const serializeGetOptions = (pk) => {
      const challenge = bufferSourceToBase64Url(pk.challenge);
      if (!challenge) {
        throw new TypeError('PublicKeyCredentialRequestOptions.challenge is required.');
      }
      const rpId =
        typeof pk.rpId === 'string' && pk.rpId.trim()
          ? pk.rpId.trim()
          : window.location.hostname;
      const allowCredentials = serializeDescriptors(pk.allowCredentials);
      const userVerification =
        pk.userVerification === 'required' ||
        pk.userVerification === 'preferred' ||
        pk.userVerification === 'discouraged'
          ? pk.userVerification
          : undefined;
      const timeout =
        typeof pk.timeout === 'number' && Number.isFinite(pk.timeout) && pk.timeout > 0
          ? pk.timeout
          : undefined;
      const extensions =
        pk.extensions && typeof pk.extensions === 'object'
          ? sanitizeJsonValue(pk.extensions, 0)
          : undefined;
      return {
        challenge,
        rpId,
        ...(allowCredentials ? { allowCredentials } : {}),
        ...(userVerification ? { userVerification } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(extensions ? { extensions } : {}),
      };
    };

    const serializeCreateOptions = (pk) => {
      const challenge = bufferSourceToBase64Url(pk.challenge);
      if (!challenge) {
        throw new TypeError('PublicKeyCredentialCreationOptions.challenge is required.');
      }
      const rpObj = pk.rp && typeof pk.rp === 'object' ? pk.rp : {};
      const rpId =
        typeof rpObj.id === 'string' && rpObj.id.trim()
          ? rpObj.id.trim()
          : window.location.hostname;
      const rpName = typeof rpObj.name === 'string' ? rpObj.name : rpId;

      const userObj = pk.user && typeof pk.user === 'object' ? pk.user : null;
      const userId = userObj ? bufferSourceToBase64Url(userObj.id) : null;
      if (!userId) {
        throw new TypeError('PublicKeyCredentialCreationOptions.user.id is required.');
      }
      const user = {
        id: userId,
        ...(typeof userObj.name === 'string' ? { name: userObj.name } : {}),
        ...(typeof userObj.displayName === 'string' ? { displayName: userObj.displayName } : {}),
      };

      const pubKeyCredParams = Array.isArray(pk.pubKeyCredParams)
        ? pk.pubKeyCredParams
            .filter((p) => p && typeof p === 'object' && typeof p.alg === 'number' && Number.isFinite(p.alg))
            .map((p) => ({
              type: typeof p.type === 'string' && p.type ? p.type : 'public-key',
              alg: p.alg,
            }))
        : undefined;

      const excludeCredentials = serializeDescriptors(pk.excludeCredentials);

      let authenticatorSelection;
      if (pk.authenticatorSelection && typeof pk.authenticatorSelection === 'object') {
        const sel = pk.authenticatorSelection;
        authenticatorSelection = {
          ...(sel.authenticatorAttachment === 'platform' ||
          sel.authenticatorAttachment === 'cross-platform'
            ? { authenticatorAttachment: sel.authenticatorAttachment }
            : {}),
          ...(sel.residentKey === 'discouraged' ||
          sel.residentKey === 'preferred' ||
          sel.residentKey === 'required'
            ? { residentKey: sel.residentKey }
            : {}),
          ...(typeof sel.requireResidentKey === 'boolean'
            ? { requireResidentKey: sel.requireResidentKey }
            : {}),
          ...(sel.userVerification === 'required' ||
          sel.userVerification === 'preferred' ||
          sel.userVerification === 'discouraged'
            ? { userVerification: sel.userVerification }
            : {}),
        };
      }

      const attestation =
        pk.attestation === 'none' ||
        pk.attestation === 'indirect' ||
        pk.attestation === 'direct' ||
        pk.attestation === 'enterprise'
          ? pk.attestation
          : undefined;
      const timeout =
        typeof pk.timeout === 'number' && Number.isFinite(pk.timeout) && pk.timeout > 0
          ? pk.timeout
          : undefined;
      const extensions =
        pk.extensions && typeof pk.extensions === 'object'
          ? sanitizeJsonValue(pk.extensions, 0)
          : undefined;

      return {
        challenge,
        rp: { id: rpId, name: rpName },
        user,
        ...(pubKeyCredParams && pubKeyCredParams.length > 0 ? { pubKeyCredParams } : {}),
        ...(excludeCredentials ? { excludeCredentials } : {}),
        ...(authenticatorSelection ? { authenticatorSelection } : {}),
        ...(attestation ? { attestation } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(extensions ? { extensions } : {}),
      };
    };

    const cloneExtensionResults = (rawExt) => {
      if (!rawExt || typeof rawExt !== 'object') return {};
      try {
        return JSON.parse(JSON.stringify(rawExt));
      } catch {
        return Object.assign({}, rawExt);
      }
    };

    const buildPublicKeyCredential = (operation, rawCred) => {
      const id = String(rawCred.id || '');
      const rawIdStr = String(rawCred.rawId || id);
      const rawIdBuf = base64UrlToArrayBuffer(rawIdStr);
      const attachment = rawCred.authenticatorAttachment || 'cross-platform';
      const extSnapshot = cloneExtensionResults(rawCred.clientExtensionResults);

      const credProto =
        typeof PublicKeyCredential === 'function'
          ? PublicKeyCredential.prototype
          : Object.prototype;
      const cred = Object.create(credProto);

      let response;
      let toJsonFn;

      if (operation === 'create') {
        const respProto =
          typeof AuthenticatorAttestationResponse === 'function'
            ? AuthenticatorAttestationResponse.prototype
            : Object.prototype;
        response = Object.create(respProto);

        const clientDataBuf = base64UrlToArrayBuffer(rawCred.response.clientDataJSON);
        const attestationBuf = base64UrlToArrayBuffer(rawCred.response.attestationObject);
        const authDataBuf = base64UrlToArrayBuffer(rawCred.response.authenticatorData);
        const pubKeyBuf =
          typeof rawCred.response.publicKey === 'string' && rawCred.response.publicKey
            ? base64UrlToArrayBuffer(rawCred.response.publicKey)
            : null;
        const pubKeyAlg =
          typeof rawCred.response.publicKeyAlgorithm === 'number'
            ? rawCred.response.publicKeyAlgorithm
            : -7;
        const baseTransports = Array.isArray(rawCred.response.transports)
          ? rawCred.response.transports.filter((t) => typeof t === 'string' && t)
          : [];
        const transports = [];
        const seedTransports =
          rawCred.authenticatorAttachment === 'platform' && baseTransports.length > 0
            ? baseTransports
            : ['hybrid', 'internal', ...baseTransports];
        for (const t of seedTransports) {
          if (!transports.includes(t)) transports.push(t);
        }

        Object.defineProperties(response, {
          clientDataJSON: { value: clientDataBuf, enumerable: true, configurable: true, writable: false },
          attestationObject: { value: attestationBuf, enumerable: true, configurable: true, writable: false },
          getTransports: {
            value: function getTransports() {
              return transports.slice();
            },
            enumerable: true,
            configurable: true,
            writable: true,
          },
          getAuthenticatorData: {
            value: function getAuthenticatorData() {
              return authDataBuf.slice(0);
            },
            enumerable: true,
            configurable: true,
            writable: true,
          },
          getPublicKey: {
            value: function getPublicKey() {
              return pubKeyBuf ? pubKeyBuf.slice(0) : null;
            },
            enumerable: true,
            configurable: true,
            writable: true,
          },
          getPublicKeyAlgorithm: {
            value: function getPublicKeyAlgorithm() {
              return pubKeyAlg;
            },
            enumerable: true,
            configurable: true,
            writable: true,
          },
        });

        toJsonFn = function toJSON() {
          return {
            id,
            rawId: rawIdStr,
            type: 'public-key',
            authenticatorAttachment: attachment,
            response: {
              clientDataJSON: rawCred.response.clientDataJSON,
              authenticatorData: rawCred.response.authenticatorData,
              transports: transports.slice(),
              publicKeyAlgorithm: pubKeyAlg,
              ...(typeof rawCred.response.publicKey === 'string' && rawCred.response.publicKey
                ? { publicKey: rawCred.response.publicKey }
                : {}),
              attestationObject: rawCred.response.attestationObject,
            },
            clientExtensionResults: cloneExtensionResults(extSnapshot),
          };
        };
      } else {
        const respProto =
          typeof AuthenticatorAssertionResponse === 'function'
            ? AuthenticatorAssertionResponse.prototype
            : Object.prototype;
        response = Object.create(respProto);

        const clientDataBuf = base64UrlToArrayBuffer(rawCred.response.clientDataJSON);
        const authDataBuf = base64UrlToArrayBuffer(rawCred.response.authenticatorData);
        const signatureBuf = base64UrlToArrayBuffer(rawCred.response.signature);
        const userHandleBuf =
          typeof rawCred.response.userHandle === 'string' && rawCred.response.userHandle.length > 0
            ? base64UrlToArrayBuffer(rawCred.response.userHandle)
            : null;

        Object.defineProperties(response, {
          clientDataJSON: { value: clientDataBuf, enumerable: true, configurable: true, writable: false },
          authenticatorData: { value: authDataBuf, enumerable: true, configurable: true, writable: false },
          signature: { value: signatureBuf, enumerable: true, configurable: true, writable: false },
          userHandle: { value: userHandleBuf, enumerable: true, configurable: true, writable: false },
        });

        toJsonFn = function toJSON() {
          return {
            id,
            rawId: rawIdStr,
            type: 'public-key',
            authenticatorAttachment: attachment,
            response: {
              clientDataJSON: rawCred.response.clientDataJSON,
              authenticatorData: rawCred.response.authenticatorData,
              signature: rawCred.response.signature,
              ...(typeof rawCred.response.userHandle === 'string' &&
              rawCred.response.userHandle.length > 0
                ? { userHandle: rawCred.response.userHandle }
                : {}),
            },
            clientExtensionResults: cloneExtensionResults(extSnapshot),
          };
        };
      }

      Object.defineProperties(cred, {
        id: { value: id, enumerable: true, configurable: true, writable: false },
        rawId: { value: rawIdBuf, enumerable: true, configurable: true, writable: false },
        type: { value: 'public-key', enumerable: true, configurable: true, writable: false },
        authenticatorAttachment: {
          value: attachment,
          enumerable: true,
          configurable: true,
          writable: false,
        },
        response: { value: response, enumerable: true, configurable: true, writable: false },
        getClientExtensionResults: {
          value: function getClientExtensionResults() {
            return cloneExtensionResults(extSnapshot);
          },
          enumerable: true,
          configurable: true,
          writable: true,
        },
        toJSON: {
          value: toJsonFn,
          enumerable: true,
          configurable: true,
          writable: true,
        },
      });

      return cred;
    };

    const runHybridCeremony = (
      operation,
      options,
      allowMethodChoice,
      attachment,
      touchIdAllowed = true,
    ) => {
      const signal = options.signal;
      if (signal && signal.aborted) {
        return Promise.reject(makeDomException('The operation was aborted.', 'AbortError'));
      }

      let publicKey;
      try {
        publicKey =
          operation === 'create'
            ? serializeCreateOptions(options.publicKey)
            : serializeGetOptions(options.publicKey);
      } catch (err) {
        return Promise.reject(err);
      }

      const clientRequestId = 'wa-' + Date.now() + '-' + (clientReqSeq++);
      const crossOrigin = window !== window.top;
      let topOrigin;
      if (crossOrigin) {
        try {
          if (window.top && window.top.location && window.top.location.origin) {
            topOrigin = window.top.location.origin;
          }
        } catch {
          // Cross-origin top frame: leave topOrigin undefined.
        }
      }

      const payload = {
        clientRequestId,
        operation,
        allowMethodChoice: Boolean(allowMethodChoice),
        touchIdAllowed: Boolean(touchIdAllowed),
        origin: window.location.origin,
        crossOrigin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(attachment ? { authenticatorAttachment: attachment } : {}),
        ...(typeof publicKey.timeout === 'number' ? { timeoutMs: publicKey.timeout } : {}),
        publicKey,
      };

      return new Promise((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          sendRpc('cancelHybridCeremony', [clientRequestId]).catch(() => {});
          reject(makeDomException('The operation was aborted.', 'AbortError'));
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const cleanup = () => {
          if (signal) {
            try {
              signal.removeEventListener('abort', onAbort);
            } catch {}
          }
        };

        sendRpc('startHybridCeremony', [payload]).then(
          (res) => {
            cleanup();
            if (done) return;
            done = true;
            if (!res || typeof res !== 'object') {
              reject(makeDomException('Hybrid passkey ceremony returned no result.', 'NotAllowedError'));
              return;
            }
            if (res.ok === true && res.delegateToNativeTouchId === true) {
              resolve({ delegateToNativeTouchId: true });
              return;
            }
            if (res.ok === true && res.credential) {
              try {
                resolve({
                  delegateToNativeTouchId: false,
                  credential: buildPublicKeyCredential(operation, res.credential),
                });
              } catch (buildErr) {
                reject(
                  makeDomException(
                    buildErr && buildErr.message
                      ? buildErr.message
                      : 'Failed to construct PublicKeyCredential.',
                    'OperationError',
                  ),
                );
              }
              return;
            }
            reject(
              makeDomException(
                typeof res.errorMessage === 'string' && res.errorMessage
                  ? res.errorMessage
                  : 'The passkey request was not allowed.',
                typeof res.errorName === 'string' && res.errorName
                  ? res.errorName
                  : 'NotAllowedError',
              ),
            );
          },
          (err) => {
            cleanup();
            if (done) return;
            done = true;
            reject(
              makeDomException(
                err && err.message ? err.message : 'Hybrid passkey bridge error.',
                'NotAllowedError',
              ),
            );
          },
        );
      });
    };

    const runNativePlatformCeremony = (operation, options) => {
      const signal = options.signal;
      if (signal && signal.aborted) {
        return Promise.reject(makeDomException('The operation was aborted.', 'AbortError'));
      }

      let publicKey;
      try {
        publicKey =
          operation === 'create'
            ? serializeCreateOptions(options.publicKey)
            : serializeGetOptions(options.publicKey);
      } catch (err) {
        return Promise.reject(err);
      }

      const clientRequestId = 'wa-native-' + Date.now() + '-' + (clientReqSeq++);
      const crossOrigin = window !== window.top;
      let topOrigin;
      if (crossOrigin) {
        try {
          if (window.top && window.top.location && window.top.location.origin) {
            topOrigin = window.top.location.origin;
          }
        } catch {
          // Cross-origin top frame: leave topOrigin undefined.
        }
      }

      const payload = {
        clientRequestId,
        origin: window.location.origin,
        crossOrigin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(typeof options.mediation === 'string' ? { mediation: options.mediation } : {}),
        publicKey,
      };

      const rpcMethod =
        operation === 'create' ? 'performNativePlatformCreate' : 'performNativePlatformGet';

      return new Promise((resolve, reject) => {
        let done = false;
        const onAbort = () => {
          if (done) return;
          done = true;
          sendRpc('cancelNativePlatformCeremony', [clientRequestId]).catch(() => {});
          reject(makeDomException('The operation was aborted.', 'AbortError'));
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const cleanup = () => {
          if (signal) {
            try {
              signal.removeEventListener('abort', onAbort);
            } catch {}
          }
        };

        sendRpc(rpcMethod, [payload]).then(
          (res) => {
            cleanup();
            if (done) return;
            done = true;
            if (!res || typeof res !== 'object') {
              resolve({
                ok: false,
                code: 'failed',
                errorName: 'NotAllowedError',
                errorMessage: 'Native macOS passkey ceremony returned no result.',
              });
              return;
            }
            if (res.ok === true && res.credential) {
              try {
                resolve({
                  ok: true,
                  credential: buildPublicKeyCredential(operation, res.credential),
                });
              } catch (buildErr) {
                reject(
                  makeDomException(
                    buildErr && buildErr.message
                      ? buildErr.message
                      : 'Failed to construct PublicKeyCredential.',
                    'OperationError',
                  ),
                );
              }
              return;
            }
            resolve(res);
          },
          (err) => {
            cleanup();
            if (done) return;
            done = true;
            reject(
              makeDomException(
                err && err.message ? err.message : 'Native macOS passkey bridge error.',
                'NotAllowedError',
              ),
            );
          },
        );
      });
    };

    const fetchCapability = () =>
      sendRpc('getCapability', []).catch(() => ({
        touchIdConfigured: false,
        hybridSupported: true,
        reason: 'not-packaged',
        accountPromptCancelledSeq: 0,
        nativeAddonLoaded: false,
        icloudKeychainEntitled: false,
        icloudKeychainAuthorizationState: 'unsupported',
      }));

    if (typeof PublicKeyCredential === 'function') {
      if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
        const origIsUvpaa =
          PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable.bind(PublicKeyCredential);
        PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable =
          function isUserVerifyingPlatformAuthenticatorAvailable() {
            return fetchCapability().then((cap) =>
              cap && cap.icloudKeychainEntitled === true ? true : origIsUvpaa(),
            );
          };
      }
      if (typeof PublicKeyCredential.isConditionalMediationAvailable === 'function') {
        const origIsConditional =
          PublicKeyCredential.isConditionalMediationAvailable.bind(PublicKeyCredential);
        PublicKeyCredential.isConditionalMediationAvailable = function isConditionalMediationAvailable() {
          return fetchCapability().then((cap) => {
            if (cap && cap.icloudKeychainEntitled === true) return true;
            return cap && cap.touchIdConfigured ? origIsConditional() : false;
          });
        };
      }
      if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
        const origGetCaps =
          PublicKeyCredential.getClientCapabilities.bind(PublicKeyCredential);
        PublicKeyCredential.getClientCapabilities = function getClientCapabilities() {
          return Promise.all([origGetCaps(), fetchCapability()]).then(([caps, cap]) => {
            if (!caps || typeof caps !== 'object') return caps;
            if (cap && cap.icloudKeychainEntitled === true) {
              return Object.assign({}, caps, {
                conditionalCreate: true,
                conditionalGet: true,
                passkeyPlatformAuthenticator: true,
                userVerifyingPlatformAuthenticator: true,
                hybridTransport: true,
              });
            }
            if (cap && cap.touchIdConfigured) {
              return Object.assign({}, caps, { hybridTransport: true });
            }
            return Object.assign({}, caps, {
              conditionalCreate: false,
              conditionalGet: false,
              passkeyPlatformAuthenticator: false,
              userVerifyingPlatformAuthenticator: false,
              hybridTransport: true,
            });
          });
        };
      }
    }

    proto.get = function get(options) {
      if (!options || typeof options !== 'object' || !options.publicKey) {
        return origGet.call(this, options);
      }
      const self = this;
      if (options.signal && options.signal.aborted) {
        return Promise.reject(makeDomException('The operation was aborted.', 'AbortError'));
      }

      return (async () => {
        const cap = await fetchCapability();
        if (options.signal && options.signal.aborted) {
          throw makeDomException('The operation was aborted.', 'AbortError');
        }

        const icloudKeychainEntitled = Boolean(cap && cap.icloudKeychainEntitled === true);

        if (options.mediation === 'conditional') {
          if (icloudKeychainEntitled) {
            const nativeRes = await runNativePlatformCeremony('get', options);
            if (nativeRes && nativeRes.ok === true && nativeRes.credential) {
              return nativeRes.credential;
            }
            throw makeDomException(
              nativeRes && typeof nativeRes.errorMessage === 'string' && nativeRes.errorMessage
                ? nativeRes.errorMessage
                : 'Conditional passkey sign-in failed.',
              nativeRes && typeof nativeRes.errorName === 'string' && nativeRes.errorName
                ? nativeRes.errorName
                : 'NotAllowedError',
            );
          }
          if (cap && cap.touchIdConfigured) {
            return await origGet.call(self, options);
          }
          throw makeDomException(
            'Conditional passkey sign-in is unavailable because Touch ID is not configured in this build.',
            'NotAllowedError',
          );
        }

        const attachment = resolveGetAttachment(options.publicKey);
        const touchIdConfigured = Boolean(cap && cap.touchIdConfigured);

        if (icloudKeychainEntitled && attachment !== 'cross-platform') {
          const nativeRes = await runNativePlatformCeremony('get', options);
          if (nativeRes && nativeRes.ok === true && nativeRes.credential) {
            return nativeRes.credential;
          }
          if (options.signal && options.signal.aborted) {
            throw makeDomException('The operation was aborted.', 'AbortError');
          }
          if (nativeRes && nativeRes.code === 'cancelled') {
            throw makeDomException(
              typeof nativeRes.errorMessage === 'string' && nativeRes.errorMessage
                ? nativeRes.errorMessage
                : 'The passkey request was cancelled.',
              typeof nativeRes.errorName === 'string' && nativeRes.errorName
                ? nativeRes.errorName
                : 'NotAllowedError',
            );
          }
          const shouldFallbackToHybrid =
            attachment !== 'platform' &&
            nativeRes &&
            (nativeRes.code === 'no-credentials' ||
              (nativeRes.code === 'denied' && nativeRes.fallbackToHybrid === true));
          if (shouldFallbackToHybrid) {
            const hybridOutcome = await runHybridCeremony('get', options, false, attachment, false);
            return hybridOutcome.credential;
          }
          throw makeDomException(
            nativeRes && typeof nativeRes.errorMessage === 'string' && nativeRes.errorMessage
              ? nativeRes.errorMessage
              : 'The passkey request was not allowed.',
            nativeRes && typeof nativeRes.errorName === 'string' && nativeRes.errorName
              ? nativeRes.errorName
              : 'NotAllowedError',
          );
        }

        if (touchIdConfigured && attachment !== 'cross-platform') {
          try {
            return await origGet.call(self, options);
          } catch (nativeErr) {
            if (options.signal && options.signal.aborted) {
              throw nativeErr;
            }
            const isNotAllowed =
              nativeErr && typeof nativeErr === 'object' && nativeErr.name === 'NotAllowedError';
            if (!isNotAllowed || attachment === 'platform') {
              throw nativeErr;
            }
            const capAfter = await fetchCapability();
            const cancelledBefore = Number(cap && cap.accountPromptCancelledSeq) || 0;
            const cancelledAfter = Number(capAfter && capAfter.accountPromptCancelledSeq) || 0;
            if (cancelledAfter > cancelledBefore) {
              throw nativeErr;
            }
            // Native Touch ID was already attempted and found zero matching local
            // credentials for this RP; do not offer a dead-end "Use Touch ID Instead"
            // retry button on the QR fallback sheet.
            const hybridOutcome = await runHybridCeremony('get', options, false, attachment, false);
            return hybridOutcome.credential;
          }
        }

        if (attachment === 'platform' && !touchIdConfigured) {
          throw makeDomException(
            'Platform Touch ID authenticator is not available in this build.',
            'NotAllowedError',
          );
        }

        const hybridOutcome = await runHybridCeremony('get', options, false, attachment, false);
        return hybridOutcome.credential;
      })();
    };

    proto.create = function create(options) {
      if (!options || typeof options !== 'object' || !options.publicKey) {
        return origCreate.call(this, options);
      }
      const self = this;
      if (options.signal && options.signal.aborted) {
        return Promise.reject(makeDomException('The operation was aborted.', 'AbortError'));
      }

      return (async () => {
        const cap = await fetchCapability();
        if (options.signal && options.signal.aborted) {
          throw makeDomException('The operation was aborted.', 'AbortError');
        }
        const icloudKeychainEntitled = Boolean(cap && cap.icloudKeychainEntitled === true);
        const touchIdConfigured = Boolean(cap && cap.touchIdConfigured);
        const sel = options.publicKey.authenticatorSelection;
        const attachment =
          sel &&
          (sel.authenticatorAttachment === 'platform' ||
            sel.authenticatorAttachment === 'cross-platform')
            ? sel.authenticatorAttachment
            : undefined;

        if (icloudKeychainEntitled && attachment !== 'cross-platform') {
          const nativeRes = await runNativePlatformCeremony('create', options);
          if (nativeRes && nativeRes.ok === true && nativeRes.credential) {
            return nativeRes.credential;
          }
          if (options.signal && options.signal.aborted) {
            throw makeDomException('The operation was aborted.', 'AbortError');
          }
          if (
            attachment !== 'platform' &&
            nativeRes &&
            nativeRes.code === 'denied' &&
            nativeRes.fallbackToHybrid === true
          ) {
            const hybridOutcome = await runHybridCeremony('create', options, false, undefined, false);
            return hybridOutcome.credential;
          }
          throw makeDomException(
            nativeRes && typeof nativeRes.errorMessage === 'string' && nativeRes.errorMessage
              ? nativeRes.errorMessage
              : 'The passkey creation was not allowed.',
            nativeRes && typeof nativeRes.errorName === 'string' && nativeRes.errorName
              ? nativeRes.errorName
              : 'NotAllowedError',
          );
        }

        if (attachment === 'platform') {
          if (touchIdConfigured) {
            return await origCreate.call(self, options);
          }
          throw makeDomException(
            'Platform Touch ID authenticator is not available in this build.',
            'NotAllowedError',
          );
        }

        if (attachment === 'cross-platform') {
          const hybridOutcome = await runHybridCeremony(
            'create',
            options,
            false,
            'cross-platform',
          );
          return hybridOutcome.credential;
        }

        const allowMethodChoice = touchIdConfigured;
        const hybridOutcome = await runHybridCeremony(
          'create',
          options,
          allowMethodChoice,
          undefined,
        );
        if (hybridOutcome.delegateToNativeTouchId) {
          return await origCreate.call(self, options);
        }
        return hybridOutcome.credential;
      })();
    };
  })();`;
}

let webAuthnHybridInstalled = false;

function installWebAuthnHybridBridgeIfAllowed(): void {
  if (webAuthnHybridInstalled) return;
  if (!isWebAuthnHybridAllowedHere()) return;
  webAuthnHybridInstalled = true;

  const targetOrigin = window.location.origin;
  const postMessageToSelf = window.postMessage.bind(window);
  const handshakeNonce = createWebStoreHandshakeNonce();
  const channel = new MessageChannel();
  const port = channel.port1;

  const handleRpc = async (method: string, args: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'getCapability':
        return ipcRenderer.invoke(CH_WEBAUTHN_GET_CAPABILITY);
      case 'startHybridCeremony':
        return ipcRenderer.invoke(CH_WEBAUTHN_START_HYBRID, args[0]);
      case 'cancelHybridCeremony':
        return ipcRenderer.invoke(CH_WEBAUTHN_CANCEL_HYBRID, args[0]);
      case 'performNativePlatformGet':
        return ipcRenderer.invoke(CH_WEBAUTHN_PERFORM_NATIVE_GET, args[0]);
      case 'performNativePlatformCreate':
        return ipcRenderer.invoke(CH_WEBAUTHN_PERFORM_NATIVE_CREATE, args[0]);
      case 'cancelNativePlatformCeremony':
        return ipcRenderer.invoke(CH_WEBAUTHN_CANCEL_NATIVE, args[0]);
      default:
        throw new Error(`Unsupported WebAuthn bridge method: ${method}`);
    }
  };

  port.onmessage = (event: MessageEvent) => {
    const data = event.data as
      | { type?: unknown; id?: unknown; method?: unknown; args?: unknown }
      | null;
    if (!data || data.type !== 'request' || typeof data.id !== 'number' || typeof data.method !== 'string') {
      return;
    }
    const id = data.id;
    const method = data.method;
    const args = Array.isArray(data.args) ? data.args : [];
    void handleRpc(method, args).then(
      (result) => {
        port.postMessage({ type: 'response', id, ok: true, result });
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        port.postMessage({ type: 'response', id, ok: false, error: message });
      },
    );
  };
  port.start();

  void webFrame
    .executeJavaScript(buildWebAuthnHybridMainWorldScript(handshakeNonce), false)
    .then(() => {
      if (!isWebAuthnHybridAllowedHere()) return;
      postMessageToSelf({ __tildeWaInit: handshakeNonce }, targetOrigin, [channel.port2]);
    })
    .catch(() => {
      webAuthnHybridInstalled = false;
    });
}

installWebAuthnHybridBridgeIfAllowed();

// Support SPA in-page navigations (e.g. accounts.google.com identifier -> /challenge/pk)
// without ever injecting main-world code on pre-passkey BotGuard pages.
ipcRenderer.on(CH_WEBAUTHN_RECHECK, () => {
  installWebAuthnHybridBridgeIfAllowed();
});

// ---------------------------------------------------------------------------
// Built-in Password Manager — Isolated-World Form Detector & Autofill Applier
//
// Security & Google BotGuard (rrk=46) invariants:
// - Runs 100% inside the sandboxed preload's isolated world (`contextIsolation: true`).
// - ZERO main-world `webFrame.executeJavaScript(...)` calls.
// - ZERO mutations to `window`, `navigator`, or DOM prototypes.
// - ZERO DOM nodes or attributes injected into web pages (autofill UI lives in
//   Tilde's native `#top-popover` `WebContentsView`).
// - Immediately silent when `passwordManagerEnabled === false`.
// ---------------------------------------------------------------------------

type IsolatedPasswordFieldKind = 'username' | 'current-password' | 'new-password';

interface PasswordAnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PW_NON_CREDENTIAL_INPUT_TYPES = new Set([
  'hidden',
  'checkbox',
  'radio',
  'submit',
  'button',
  'reset',
  'image',
  'file',
  'range',
  'color',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
  'number',
  'search',
  'url',
]);

const PW_EXCLUDED_NON_PASSWORD_HINT_RE =
  /\b(?:otp|totp|2fa|mfa|pin|cvv|cvc|captcha|search|query|coupon|promo|postal|zip)\b|one[-_ ]?time|verification[-_ ]?code|security[-_ ]?code|auth[-_ ]?code/i;
const PW_EXCLUDED_PASSWORD_HINT_RE =
  /\b(?:otp|totp|2fa|mfa|cvv|cvc)\b|one[-_ ]?time|verification[-_ ]?code/i;
const PW_NEW_PASSWORD_HINT_RE =
  /new[-_ ]?pass|confirm[-_ ]?pass|re[-_ ]?type|repeat[-_ ]?pass|verify[-_ ]?pass|create[-_ ]?pass|choose[-_ ]?pass|set[-_ ]?pass|pass(?:word)?[-_ ]?(?:2|confirm|again|repeat|new)/i;
const PW_CURRENT_PASSWORD_HINT_RE = /current[-_ ]?pass|old[-_ ]?pass|existing[-_ ]?pass/i;
const PW_SIGNUP_CONTEXT_RE =
  /sign[-_ ]?up|register|create[-_ ]?account|new[-_ ]?account|reset[-_ ]?pass|change[-_ ]?pass|update[-_ ]?pass|set[-_ ]?pass/i;
const PW_USERNAME_HINT_RE =
  /\b(?:username|user[-_ ]?name|user[-_ ]?id|login|login[-_ ]?id|email|e-mail|identifier|account[-_ ]?id|apple[-_ ]?id)\b/i;
const PW_AUTH_CONTEXT_RE =
  /sign[-_ ]?in|log[-_ ]?in|auth|account|session|sso|oauth|identifier|password/i;
const PW_SUBMIT_BUTTON_TEXT_RE =
  /\b(?:sign[-_ ]?in|log[-_ ]?in|continue|next|submit|create[-_ ]?account|sign[-_ ]?up|register|save[-_ ]?password|reset[-_ ]?password|update[-_ ]?password)\b/i;

const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  HTMLInputElement.prototype,
  'value',
)?.set;

function getEligiblePasswordOrigin(): string | null {
  try {
    const loc = window.location;
    if (!loc) return null;
    if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return null;
    if (!loc.hostname || !loc.origin || loc.origin === 'null') return null;
    return loc.origin;
  } catch {
    return null;
  }
}

function getAutocompleteTokens(input: HTMLInputElement): string[] {
  const raw = input.getAttribute('autocomplete');
  if (!raw) return [];
  return raw
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function getInputHintText(input: HTMLInputElement): string {
  const parts = [
    input.getAttribute('name'),
    input.getAttribute('id'),
    input.getAttribute('placeholder'),
    input.getAttribute('aria-label'),
    input.getAttribute('data-testid'),
  ];
  return parts
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
    .slice(0, 320);
}

function isInputVisible(input: HTMLInputElement): boolean {
  if (input.hidden || input.type === 'hidden') return false;
  try {
    const rect = input.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(input);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return true;
  } catch {
    return false;
  }
}

function getViewportRelativeAnchorRect(input: HTMLInputElement): PasswordAnchorRect | null {
  try {
    const rect = input.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
    if (rect.width <= 0 || rect.height <= 0) return null;
    let x = rect.left;
    let y = rect.top;
    let curWin: Window = window;
    let depth = 0;
    while (curWin !== curWin.top && depth < 8) {
      const frameEl = curWin.frameElement;
      if (!frameEl) break;
      const frameRect = frameEl.getBoundingClientRect();
      x += frameRect.left;
      y += frameRect.top;
      if (!curWin.parent || curWin.parent === curWin) break;
      curWin = curWin.parent;
      depth += 1;
    }
    return {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: Math.round(rect.width * 100) / 100,
      height: Math.round(rect.height * 100) / 100,
    };
  } catch {
    return null;
  }
}

function extractInputFromEvent(event: Event): HTMLInputElement | null {
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath();
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i];
      if (node instanceof HTMLInputElement) {
        return node;
      }
    }
  }
  return event.target instanceof HTMLInputElement ? event.target : null;
}

function findCredentialScopeRoot(el: Element): ParentNode {
  if (el instanceof HTMLInputElement && el.form) {
    return el.form;
  }
  const closestForm = el.closest('form, [role="form"], dialog');
  if (closestForm) return closestForm;
  const root = el.getRootNode();
  if (root instanceof ShadowRoot || root instanceof Document) {
    return root;
  }
  return document;
}

function collectInputsInScope(root: ParentNode, maxDepth = 4): HTMLInputElement[] {
  const results: HTMLInputElement[] = [];
  const seen = new Set<HTMLInputElement>();

  const visit = (node: ParentNode, depth: number): void => {
    if (results.length >= 200) return;
    if (node instanceof HTMLFormElement) {
      const elements = node.elements;
      for (let i = 0; i < elements.length && results.length < 200; i += 1) {
        const item = elements[i];
        if (item instanceof HTMLInputElement && !seen.has(item)) {
          seen.add(item);
          results.push(item);
        }
      }
    }
    const directInputs = node.querySelectorAll('input');
    for (let i = 0; i < directInputs.length && results.length < 200; i += 1) {
      const item = directInputs[i];
      if (item instanceof HTMLInputElement && !seen.has(item)) {
        seen.add(item);
        results.push(item);
      }
    }
    if (depth >= maxDepth) return;
    const allElements = node.querySelectorAll('*');
    const limit = Math.min(allElements.length, 400);
    for (let i = 0; i < limit && results.length < 200; i += 1) {
      const child = allElements[i];
      if (child && child.shadowRoot) {
        visit(child.shadowRoot, depth + 1);
      }
    }
  };

  visit(root, 0);
  return results;
}

function getScopeContextText(scope: ParentNode): string {
  const chunks: string[] = [];
  try {
    chunks.push(window.location.pathname || '');
  } catch {
    // ignore
  }
  if (scope instanceof HTMLFormElement) {
    chunks.push(scope.getAttribute('action') || '');
    chunks.push(scope.getAttribute('name') || '');
    chunks.push(scope.getAttribute('id') || '');
  } else if (scope instanceof Element) {
    chunks.push(scope.getAttribute('id') || '');
    chunks.push(scope.getAttribute('aria-label') || '');
  }
  try {
    const buttons = scope.querySelectorAll('button, input[type="submit"], [role="button"]');
    const limit = Math.min(buttons.length, 8);
    for (let i = 0; i < limit; i += 1) {
      const btn = buttons[i];
      if (!btn) continue;
      if (btn instanceof HTMLInputElement) {
        chunks.push(btn.value || '');
      } else {
        chunks.push(btn.textContent || '');
      }
    }
  } catch {
    // ignore
  }
  return chunks.join(' ').replace(/\s+/g, ' ').slice(0, 600);
}

function classifyPasswordField(
  input: HTMLInputElement,
  scope: ParentNode,
  scopeInputs: HTMLInputElement[],
  allowDisabledOrReadOnly = false,
): IsolatedPasswordFieldKind | null {
  if (!allowDisabledOrReadOnly && (input.disabled || input.readOnly)) {
    return null;
  }

  const inputType = (input.type || 'text').toLowerCase();
  if (PW_NON_CREDENTIAL_INPUT_TYPES.has(inputType)) {
    return null;
  }

  const acTokens = getAutocompleteTokens(input);
  if (
    acTokens.includes('one-time-code') ||
    acTokens.some((token) => token.startsWith('cc-'))
  ) {
    return null;
  }

  const hint = getInputHintText(input);

  if (inputType === 'password') {
    if (PW_EXCLUDED_PASSWORD_HINT_RE.test(hint)) {
      return null;
    }
    if (acTokens.includes('new-password')) {
      return 'new-password';
    }
    if (acTokens.includes('current-password')) {
      return 'current-password';
    }
    if (PW_NEW_PASSWORD_HINT_RE.test(hint)) {
      return 'new-password';
    }
    if (PW_CURRENT_PASSWORD_HINT_RE.test(hint)) {
      return 'current-password';
    }

    const visiblePasswordInputs = scopeInputs.filter(
      (candidate) =>
        (candidate.type || '').toLowerCase() === 'password' &&
        !candidate.disabled &&
        isInputVisible(candidate),
    );
    const pwIndex = visiblePasswordInputs.indexOf(input);
    if (visiblePasswordInputs.length >= 3) {
      return pwIndex === 0 ? 'current-password' : 'new-password';
    }
    if (visiblePasswordInputs.length === 2) {
      const firstHint = getInputHintText(visiblePasswordInputs[0]!);
      if (PW_CURRENT_PASSWORD_HINT_RE.test(firstHint)) {
        return pwIndex === 0 ? 'current-password' : 'new-password';
      }
      return 'new-password';
    }

    const scopeContext = getScopeContextText(scope);
    if (PW_SIGNUP_CONTEXT_RE.test(scopeContext)) {
      return 'new-password';
    }

    return 'current-password';
  }

  if (inputType !== 'email' && inputType !== 'text' && inputType !== 'tel') {
    return null;
  }
  if (PW_EXCLUDED_NON_PASSWORD_HINT_RE.test(hint)) {
    return null;
  }

  if (acTokens.includes('username')) {
    return 'username';
  }
  if (acTokens.includes('email') && inputType !== 'tel') {
    return 'username';
  }

  const visiblePasswordInputs = scopeInputs.filter(
    (candidate) =>
      (candidate.type || '').toLowerCase() === 'password' &&
      !candidate.disabled &&
      isInputVisible(candidate),
  );

  if (visiblePasswordInputs.length > 0) {
    const firstPasswordIdx = scopeInputs.indexOf(visiblePasswordInputs[0]!);
    let nearestPrecedingUsername: HTMLInputElement | null = null;
    for (let i = firstPasswordIdx - 1; i >= 0; i -= 1) {
      const candidate = scopeInputs[i]!;
      const candType = (candidate.type || 'text').toLowerCase();
      if (candType !== 'email' && candType !== 'text' && candType !== 'tel') continue;
      if (candidate.disabled || !isInputVisible(candidate)) continue;
      const candAc = getAutocompleteTokens(candidate);
      if (
        candAc.includes('one-time-code') ||
        candAc.some((token) => token.startsWith('cc-'))
      ) {
        continue;
      }
      if (PW_EXCLUDED_NON_PASSWORD_HINT_RE.test(getInputHintText(candidate))) continue;
      nearestPrecedingUsername = candidate;
      break;
    }
    if (
      input === nearestPrecedingUsername ||
      inputType === 'email' ||
      PW_USERNAME_HINT_RE.test(hint)
    ) {
      return 'username';
    }
    return null;
  }

  // Two-step login heuristic (no visible password input yet on step 1).
  if (inputType === 'tel') {
    return null;
  }
  if (inputType === 'email' || PW_USERNAME_HINT_RE.test(hint)) {
    const scopeContext = getScopeContextText(scope);
    if (
      input.name === 'identifier' ||
      input.id === 'identifierId' ||
      PW_AUTH_CONTEXT_RE.test(scopeContext)
    ) {
      return 'username';
    }
  }

  return null;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  if (nativeInputValueSetter) {
    nativeInputValueSetter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

function installIsolatedPasswordDetector(): void {
  let passwordManagerEnabled = true;
  let fieldTokenSeq = 1;
  const inputToToken = new WeakMap<HTMLInputElement, string>();
  const tokenToInput = new Map<string, HTMLInputElement>();

  let focusedInput: HTMLInputElement | null = null;
  let focusedToken: string | null = null;
  let focusedKind: IsolatedPasswordFieldKind | null = null;
  let lastFocusedInput: HTMLInputElement | null = null;
  let lastAnchorRect: PasswordAnchorRect | null = null;
  let anchorRafId: number | null = null;
  let anchorListenersAttached = false;

  let lastObservedOrigin = '';
  let lastObservedUsername = '';
  let lastObservedPassword = '';
  let lastSubmittedSig = '';
  let lastSubmittedAt = 0;

  const getOrAssignFieldToken = (input: HTMLInputElement): string => {
    const existing = inputToToken.get(input);
    if (existing) {
      tokenToInput.set(existing, input);
      return existing;
    }
    const token = `pwf-${fieldTokenSeq++}`;
    inputToToken.set(input, token);
    if (tokenToInput.size > 64) {
      for (const [k, el] of tokenToInput.entries()) {
        if (!el.isConnected) {
          tokenToInput.delete(k);
        }
      }
    }
    tokenToInput.set(token, input);
    return token;
  };

  const stopAnchorTracking = (): void => {
    if (anchorRafId !== null) {
      window.cancelAnimationFrame(anchorRafId);
      anchorRafId = null;
    }
    if (anchorListenersAttached) {
      window.removeEventListener('scroll', scheduleAnchorUpdate, true);
      window.removeEventListener('resize', scheduleAnchorUpdate, false);
      window.visualViewport?.removeEventListener('scroll', scheduleAnchorUpdate);
      window.visualViewport?.removeEventListener('resize', scheduleAnchorUpdate);
      anchorListenersAttached = false;
    }
  };

  const scheduleAnchorUpdate = (): void => {
    if (!passwordManagerEnabled || !focusedInput || !focusedToken) return;
    if (anchorRafId !== null) return;
    anchorRafId = window.requestAnimationFrame(() => {
      anchorRafId = null;
      if (!passwordManagerEnabled || !focusedInput || !focusedToken) {
        stopAnchorTracking();
        return;
      }
      if (!focusedInput.isConnected) {
        stopAnchorTracking();
        return;
      }
      const origin = getEligiblePasswordOrigin();
      if (!origin) return;
      const nextRect = getViewportRelativeAnchorRect(focusedInput);
      if (!nextRect) return;
      if (
        lastAnchorRect &&
        Math.abs(nextRect.x - lastAnchorRect.x) < 0.5 &&
        Math.abs(nextRect.y - lastAnchorRect.y) < 0.5 &&
        Math.abs(nextRect.width - lastAnchorRect.width) < 0.5 &&
        Math.abs(nextRect.height - lastAnchorRect.height) < 0.5
      ) {
        return;
      }
      lastAnchorRect = nextRect;
      ipcRenderer.send(CH_PASSWORD_FIELD_ANCHOR_UPDATE, {
        origin,
        anchorRect: nextRect,
        fieldToken: focusedToken,
      });
    });
  };

  const startAnchorTracking = (): void => {
    if (anchorListenersAttached) return;
    anchorListenersAttached = true;
    window.addEventListener('scroll', scheduleAnchorUpdate, { capture: true, passive: true });
    window.addEventListener('resize', scheduleAnchorUpdate, { passive: true });
    window.visualViewport?.addEventListener('scroll', scheduleAnchorUpdate, { passive: true });
    window.visualViewport?.addEventListener('resize', scheduleAnchorUpdate, { passive: true });
  };

  const emitFieldFocus = (input: HTMLInputElement): void => {
    if (!passwordManagerEnabled) return;
    const origin = getEligiblePasswordOrigin();
    if (!origin) return;

    const scope = findCredentialScopeRoot(input);
    const scopeInputs = collectInputsInScope(scope);
    const fieldKind = classifyPasswordField(input, scope, scopeInputs);
    if (!fieldKind) return;

    const anchorRect = getViewportRelativeAnchorRect(input);
    if (!anchorRect) return;

    const fieldToken = getOrAssignFieldToken(input);
    focusedInput = input;
    focusedToken = fieldToken;
    focusedKind = fieldKind;
    lastFocusedInput = input;
    lastAnchorRect = anchorRect;
    startAnchorTracking();

    ipcRenderer.send(CH_PASSWORD_FIELD_FOCUS, {
      origin,
      url: window.location.href,
      fieldKind,
      anchorRect,
      canGeneratePassword: fieldKind === 'new-password',
      fieldToken,
      isTopFrame: window === window.top,
    });
  };

  const extractCredentialsFromScope = (
    scope: ParentNode,
    fallbackInput?: HTMLInputElement | null,
  ): { username: string; password: string } => {
    const scopeInputs = collectInputsInScope(scope);
    let username = '';
    let password = '';

    for (let i = 0; i < scopeInputs.length; i += 1) {
      const candidate = scopeInputs[i]!;
      const kind = classifyPasswordField(candidate, scope, scopeInputs, true);
      if (!kind) continue;
      if (kind === 'username') {
        const trimmed = candidate.value.trim();
        if (trimmed && !username) {
          username = trimmed;
        }
      } else if (kind === 'current-password' || kind === 'new-password') {
        if (candidate.value.length > 0 && !password) {
          password = candidate.value;
        }
      }
    }

    if (fallbackInput && !password && (fallbackInput.type || '').toLowerCase() === 'password') {
      password = fallbackInput.value;
    }
    if (fallbackInput && !username && (fallbackInput.type || '').toLowerCase() !== 'password') {
      const kind = classifyPasswordField(fallbackInput, scope, scopeInputs, true);
      if (kind === 'username') {
        username = fallbackInput.value.trim();
      }
    }

    const origin = getEligiblePasswordOrigin() ?? '';
    if (origin && origin === lastObservedOrigin) {
      if (!username && lastObservedUsername) {
        username = lastObservedUsername;
      }
      if (!password && lastObservedPassword) {
        password = lastObservedPassword;
      }
    }

    return { username, password };
  };

  const reportFormSubmission = (scope: ParentNode, fallbackInput?: HTMLInputElement | null): void => {
    if (!passwordManagerEnabled) return;
    const origin = getEligiblePasswordOrigin();
    if (!origin) return;

    const { username, password } = extractCredentialsFromScope(scope, fallbackInput);
    if (!username && !password) return;

    const sig = `${origin}\u0000${username}\u0000${password.length}`;
    const now = performance.now();
    if (sig === lastSubmittedSig && now - lastSubmittedAt < 400) {
      return;
    }
    lastSubmittedSig = sig;
    lastSubmittedAt = now;

    ipcRenderer.send(CH_PASSWORD_FORM_SUBMITTED, {
      origin,
      url: window.location.href,
      title: document.title || '',
      username,
      password,
      usernameOnly: password.length === 0 && username.length > 0,
    });
  };

  const resetStateOnDisable = (): void => {
    stopAnchorTracking();
    focusedInput = null;
    focusedToken = null;
    focusedKind = null;
    lastFocusedInput = null;
    lastAnchorRect = null;
    lastObservedOrigin = '';
    lastObservedUsername = '';
    lastObservedPassword = '';
    tokenToInput.clear();
  };

  ipcRenderer.on(CH_PASSWORD_SET_ENABLED, (_event, raw: unknown) => {
    let nextEnabled: boolean | null = null;
    if (typeof raw === 'boolean') {
      nextEnabled = raw;
    } else if (raw && typeof raw === 'object' && typeof (raw as { enabled?: unknown }).enabled === 'boolean') {
      nextEnabled = (raw as { enabled: boolean }).enabled;
    }
    if (nextEnabled === null) return;
    passwordManagerEnabled = nextEnabled;
    if (!passwordManagerEnabled) {
      resetStateOnDisable();
    }
  });

  ipcRenderer.on(CH_PASSWORD_APPLY_FILL, (_event, raw: unknown) => {
    if (!passwordManagerEnabled) return;
    if (!raw || typeof raw !== 'object') return;
    const payload = raw as {
      origin?: unknown;
      username?: unknown;
      password?: unknown;
      fieldToken?: unknown;
      generated?: unknown;
    };

    const currentOrigin = getEligiblePasswordOrigin();
    if (!currentOrigin || typeof payload.origin !== 'string' || payload.origin !== currentOrigin) {
      return;
    }

    const fillPassword = typeof payload.password === 'string' ? payload.password : '';
    const fillUsername = typeof payload.username === 'string' ? payload.username : '';
    const isGenerated = payload.generated === true;
    if (!fillPassword && !fillUsername) return;

    let targetInput: HTMLInputElement | null = null;
    if (typeof payload.fieldToken === 'string' && payload.fieldToken) {
      const byToken = tokenToInput.get(payload.fieldToken);
      if (byToken && byToken.isConnected) {
        targetInput = byToken;
      }
    }
    if (!targetInput && focusedInput && focusedInput.isConnected) {
      targetInput = focusedInput;
    }
    if (!targetInput && lastFocusedInput && lastFocusedInput.isConnected) {
      targetInput = lastFocusedInput;
    }
    if (!targetInput && document.activeElement instanceof HTMLInputElement) {
      targetInput = document.activeElement;
    }
    if (!targetInput || targetInput.disabled || targetInput.readOnly) return;

    const scope = findCredentialScopeRoot(targetInput);
    const scopeInputs = collectInputsInScope(scope);
    const targetKind = classifyPasswordField(targetInput, scope, scopeInputs);

    if (isGenerated) {
      if ((targetInput.type || '').toLowerCase() === 'password') {
        setNativeInputValue(targetInput, fillPassword);
      }
      for (let i = 0; i < scopeInputs.length; i += 1) {
        const candidate = scopeInputs[i]!;
        if (candidate === targetInput || candidate.disabled || candidate.readOnly) continue;
        if ((candidate.type || '').toLowerCase() !== 'password') continue;
        if (!isInputVisible(candidate)) continue;
        const candKind = classifyPasswordField(candidate, scope, scopeInputs);
        if (candKind === 'new-password' && candidate.value.length === 0) {
          setNativeInputValue(candidate, fillPassword);
        }
      }
      return;
    }

    if (targetKind === 'username') {
      if (fillUsername) {
        setNativeInputValue(targetInput, fillUsername);
      }
      if (fillPassword) {
        const pwField = scopeInputs.find(
          (candidate) =>
            candidate !== targetInput &&
            (candidate.type || '').toLowerCase() === 'password' &&
            !candidate.disabled &&
            !candidate.readOnly &&
            isInputVisible(candidate),
        );
        if (pwField) {
          setNativeInputValue(pwField, fillPassword);
        }
      }
      return;
    }

    if (fillPassword) {
      setNativeInputValue(targetInput, fillPassword);
    }
    if (fillUsername) {
      const userField = scopeInputs.find(
        (candidate) =>
          candidate !== targetInput &&
          !candidate.disabled &&
          !candidate.readOnly &&
          isInputVisible(candidate) &&
          classifyPasswordField(candidate, scope, scopeInputs) === 'username',
      );
      if (userField && (userField.value.trim().length === 0 || userField.value.trim() === fillUsername)) {
        setNativeInputValue(userField, fillUsername);
      }
    }
  });

  window.addEventListener(
    'focusin',
    (event: Event) => {
      if (!passwordManagerEnabled) return;
      const input = extractInputFromEvent(event);
      if (!input) return;
      emitFieldFocus(input);
    },
    true,
  );

  window.addEventListener(
    'click',
    (event: Event) => {
      if (!passwordManagerEnabled) return;
      const input = extractInputFromEvent(event);
      if (input) {
        if (input === focusedInput || document.activeElement === input) {
          emitFieldFocus(input);
        }
        return;
      }

      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      let buttonEl: Element | null = null;
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i];
        if (!(node instanceof Element)) continue;
        if (
          node instanceof HTMLButtonElement ||
          (node instanceof HTMLInputElement && (node.type === 'submit' || node.type === 'button')) ||
          node.getAttribute('role') === 'button'
        ) {
          buttonEl = node;
          break;
        }
      }
      if (!buttonEl) return;
      const btnText = (
        buttonEl instanceof HTMLInputElement ? buttonEl.value : buttonEl.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      const isSubmitType =
        (buttonEl instanceof HTMLButtonElement && (buttonEl.type === 'submit' || !buttonEl.hasAttribute('type'))) ||
        (buttonEl instanceof HTMLInputElement && buttonEl.type === 'submit');
      if (!isSubmitType && !PW_SUBMIT_BUTTON_TEXT_RE.test(btnText)) return;

      const scope = findCredentialScopeRoot(buttonEl);
      const { username, password } = extractCredentialsFromScope(scope);
      if (password.length > 0 || (username.length > 0 && PW_AUTH_CONTEXT_RE.test(getScopeContextText(scope)))) {
        reportFormSubmission(scope);
      }
    },
    true,
  );

  window.addEventListener(
    'input',
    (event: Event) => {
      if (!passwordManagerEnabled) return;
      const input = extractInputFromEvent(event);
      if (!input) return;
      const origin = getEligiblePasswordOrigin();
      if (!origin) return;

      const scope = findCredentialScopeRoot(input);
      const scopeInputs = collectInputsInScope(scope);
      const kind = classifyPasswordField(input, scope, scopeInputs);
      if (!kind) return;

      if (lastObservedOrigin !== origin) {
        lastObservedOrigin = origin;
        lastObservedUsername = '';
        lastObservedPassword = '';
      }
      if (kind === 'username') {
        const trimmed = input.value.trim();
        if (trimmed) lastObservedUsername = trimmed;
      } else {
        if (input.value.length > 0) lastObservedPassword = input.value;
      }
    },
    true,
  );

  window.addEventListener(
    'focusout',
    (event: Event) => {
      if (!passwordManagerEnabled) return;
      const input = extractInputFromEvent(event);
      if (!input || input !== focusedInput) return;

      const origin = getEligiblePasswordOrigin();
      const token = focusedToken;
      const kind = focusedKind;
      const usernameCandidate = kind === 'username' ? input.value.trim() : '';

      stopAnchorTracking();
      focusedInput = null;
      focusedToken = null;
      focusedKind = null;
      lastAnchorRect = null;

      if (origin) {
        ipcRenderer.send(CH_PASSWORD_FIELD_BLUR, {
          origin,
          ...(token ? { fieldToken: token } : {}),
          ...(usernameCandidate ? { usernameCandidate } : {}),
        });
      }
    },
    true,
  );

  window.addEventListener(
    'submit',
    (event: Event) => {
      if (!passwordManagerEnabled) return;
      const target = event.target;
      const scope: ParentNode =
        target instanceof HTMLFormElement
          ? target
          : target instanceof Element
            ? findCredentialScopeRoot(target)
            : document;
      reportFormSubmission(scope, focusedInput);
    },
    true,
  );

  window.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if (!passwordManagerEnabled) return;
      if (event.key !== 'Enter' || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      const input = extractInputFromEvent(event);
      if (!input) return;
      const scope = findCredentialScopeRoot(input);
      const scopeInputs = collectInputsInScope(scope);
      const kind = classifyPasswordField(input, scope, scopeInputs);
      if (!kind) return;
      if (kind === 'username' && input.value.trim().length === 0) return;
      if (kind !== 'username' && input.value.length === 0) return;
      reportFormSubmission(scope, input);
    },
    true,
  );

  window.addEventListener('pagehide', () => {
    stopAnchorTracking();
  });
}

installIsolatedPasswordDetector();

// Keep Tilde's link-drag and option-click listeners strictly scoped to the
// top-level frame so iframe coordinates never collide.
let overlayActive = false;
let lastPointerDownSentAt = 0;

// Main notifies mounted panes when Tilde's docking overlay is awake so that if
// macOS AppKit keeps routing a mid-drag NSDraggingSession to a pane view instead
// of the newly shown overlay window, the pane can still accept and commit the drop.
// At rest (overlayActive === false), in-page drag-and-drop is completely untouched.
ipcRenderer.on(CH_LINK_DRAG_OVERLAY_ACTIVE, (_event, active: unknown) => {
  overlayActive = active === true;
});

// 0. Capture-phase pointer/mouse down notification so clicking anywhere inside
// a web pane (including subframes when preload is injected) reliably notifies
// main even when Electron's `wc.on('focus')` does not re-fire.
const notifyPanePointerDown = (event: Event): void => {
  if (overlayActive) return;
  const now = performance.now();
  if (now - lastPointerDownSentAt < 25) return;
  lastPointerDownSentAt = now;
  const button =
    'button' in event && typeof (event as MouseEvent).button === 'number'
      ? (event as MouseEvent).button
      : 0;
  ipcRenderer.send(CH_PANE_POINTER_DOWN, { button });
};
window.addEventListener('pointerdown', notifyPanePointerDown, true);
window.addEventListener('mousedown', notifyPanePointerDown, true);

if (window === window.top) {
  const applyTopFrameVisualZoomLimits = (): void => {
    try {
      webFrame.setVisualZoomLevelLimits(VISUAL_ZOOM_MIN, VISUAL_ZOOM_MAX);
    } catch {
      // ignore
    }
  };
  applyTopFrameVisualZoomLimits();
  window.addEventListener('DOMContentLoaded', applyTopFrameVisualZoomLimits, { once: true });

  let activeLocalLinkDrag = false;
  let canceledByEscape = false;
  let lastMoveSentAt = 0;
  let lastExternalSentAt = 0;

// 1. ⌥-click (new vertical split) and ⌥⇧-click (new floating peek pane) on links.
// Preserves normal click, ⌘-click, middle-click, right-click, and target="_blank".
window.addEventListener(
  'click',
  (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (!event.altKey || event.metaKey || event.ctrlKey) return;

    const anchor = findAnchor(event.target);
    if (!anchor) return;
    const url = sanitizeHttpHref(anchor.href);
    if (!url) return;

    event.preventDefault();
    event.stopPropagation();
    ipcRenderer.send(CH_LINK_CLICK, {
      url,
      title: extractAnchorTitle(anchor),
      mode: event.shiftKey ? 'floating' : 'split',
    });
  },
  true,
);

// 2. Progressive in-app link drag detection (bubble phase so web apps that
// preventDefault on dragstart remain respected).
window.addEventListener(
  'dragstart',
  (event: DragEvent) => {
    if (event.defaultPrevented) return;
    const anchor = findAnchor(event.target);
    if (!anchor) return;
    if (isRangeSelectionOutsideAnchor(anchor)) return;

    const url = sanitizeHttpHref(anchor.href);
    if (!url) return;

    activeLocalLinkDrag = true;
    canceledByEscape = false;
    lastMoveSentAt = 0;
    ipcRenderer.send(CH_LINK_DRAG_START, {
      url,
      title: extractAnchorTitle(anchor),
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
    });
  },
  false,
);

window.addEventListener(
  'drag',
  (event: DragEvent) => {
    if (!activeLocalLinkDrag) return;
    // Chromium emits a synthetic (0, 0) drag frame immediately before dragend.
    if (event.clientX === 0 && event.clientY === 0 && event.screenX === 0 && event.screenY === 0) {
      return;
    }
    const now = performance.now();
    if (now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
    lastMoveSentAt = now;
    ipcRenderer.send(CH_LINK_DRAG_MOVE, {
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
      source: 'drag',
    });
  },
  true,
);

window.addEventListener(
  'keydown',
  (event: KeyboardEvent) => {
    if (!activeLocalLinkDrag) return;
    if (event.key === 'Escape') {
      canceledByEscape = true;
      ipcRenderer.send(CH_LINK_DRAG_END, { canceled: true });
    }
  },
  true,
);

window.addEventListener(
  'dragend',
  (event: DragEvent) => {
    if (!activeLocalLinkDrag) return;
    const wasCanceled = canceledByEscape;
    activeLocalLinkDrag = false;
    canceledByEscape = false;
    ipcRenderer.send(CH_LINK_DRAG_END, {
      dropEffect: event.dataTransfer?.dropEffect ?? 'none',
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
      canceled: wasCanceled,
    });
  },
  true,
);

// Capture-phase fallback drop target ONLY while Tilde's link-drag overlay is awake.
// When the overlay is inactive, this handler returns immediately so web apps'
// in-page drag-and-drop remains completely untouched.
const handleActiveOverlayPaneDrag = (event: DragEvent): void => {
  if (!overlayActive) return;
  if (!activeLocalLinkDrag && !hasUriTransferType(event.dataTransfer)) return;
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
  }
  const now = performance.now();
  if (now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
  lastMoveSentAt = now;
  ipcRenderer.send(CH_LINK_DRAG_MOVE, {
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
    source: 'dragover',
  });
};

const handleActiveOverlayPaneDrop = (event: DragEvent): void => {
  if (!overlayActive) return;
  if (!activeLocalLinkDrag && !hasUriTransferType(event.dataTransfer)) return;
  event.preventDefault();
  event.stopPropagation();
  activeLocalLinkDrag = false;
  canceledByEscape = false;
  const uriList = event.dataTransfer?.getData('text/uri-list') || '';
  const plainText = event.dataTransfer?.getData('text/plain') || '';
  ipcRenderer.send(CH_LINK_DRAG_DROP, {
    uriList,
    plainText,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
  });
};

window.addEventListener('dragenter', handleActiveOverlayPaneDrag, true);
window.addEventListener('dragover', handleActiveOverlayPaneDrag, true);
window.addEventListener('drop', handleActiveOverlayPaneDrop, true);

// 3. External URL drags entering the pane's outer edge margin (or with ⌥ held).
const handleExternalDrag = (event: DragEvent): void => {
  if (activeLocalLinkDrag) return;
  if (!hasUriTransferType(event.dataTransfer)) return;
  if (!event.altKey && !isInEdgeMargin(event.clientX, event.clientY)) return;

  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
  }
  const now = performance.now();
  if (now - lastExternalSentAt < EXTERNAL_THROTTLE_MS) return;
  lastExternalSentAt = now;
  ipcRenderer.send(CH_EXTERNAL_DRAG_ENTER, {
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
  });
};

window.addEventListener('dragenter', handleExternalDrag, false);
window.addEventListener('dragover', handleExternalDrag, false);

// 4. Two-finger trackpad back/forward overscroll gesture detection (passive wheel).
let navCanGoBack = false;
let navCanGoForward = false;
let swipeDirection: 'back' | 'forward' | null = null;
let swipeAccumulatedPx = 0;
let swipeActive = false;
let swipeReady = false;
let swipeCooldownUntil = 0;
let swipeTouchActive = false;
let swipeSuppressUntilNextTouch = false;
let swipeLastEmitAt = 0;
let swipeIdleTimer: number | null = null;

const clearSwipeIdleTimer = (): void => {
  if (swipeIdleTimer !== null) {
    window.clearTimeout(swipeIdleTimer);
    swipeIdleTimer = null;
  }
};

const cancelSwipe = (): void => {
  clearSwipeIdleTimer();
  const prevDir = swipeDirection;
  const wasActive = swipeActive;
  swipeDirection = null;
  swipeAccumulatedPx = 0;
  swipeActive = false;
  swipeReady = false;
  if (wasActive && prevDir) {
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'cancel',
      direction: prevDir,
      progress: 0,
      ready: false,
    });
  }
};

const finishSwipe = (): void => {
  clearSwipeIdleTimer();
  const dir = swipeDirection;
  const wasActive = swipeActive;
  const wasReady = swipeReady;
  swipeDirection = null;
  swipeAccumulatedPx = 0;
  swipeActive = false;
  swipeReady = false;
  if (!wasActive || !dir) return;
  if (wasReady) {
    swipeCooldownUntil = performance.now() + SWIPE_COOLDOWN_MS;
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'commit',
      direction: dir,
      progress: 1,
      ready: true,
    });
  } else {
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'cancel',
      direction: dir,
      progress: 0,
      ready: false,
    });
  }
};

ipcRenderer.on(CH_NAV_STATE, (_event, raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as { canGoBack?: unknown; canGoForward?: unknown };
  navCanGoBack = record.canGoBack === true;
  navCanGoForward = record.canGoForward === true;
});

ipcRenderer.on(CH_SCROLL_TOUCH_PHASE, (_event, phase: unknown) => {
  if (phase === 'begin') {
    swipeTouchActive = true;
    swipeSuppressUntilNextTouch = false;
  } else if (phase === 'end') {
    swipeTouchActive = false;
    swipeSuppressUntilNextTouch = true;
    finishSwipe();
  }
});

window.addEventListener(
  'wheel',
  (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey || isVisualViewportZoomed()) {
      cancelSwipe();
      return;
    }
    const now = performance.now();
    if (now < swipeCooldownUntil) return;
    if (swipeSuppressUntilNextTouch && !swipeTouchActive) return;

    const dx = event.deltaX;
    const dy = event.deltaY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    if (absX < 0.5) return;

    if (!swipeActive && absX <= absY * SWIPE_HORIZONTAL_DOMINANCE_RATIO) {
      if (absY > 4) cancelSwipe();
      return;
    }

    if (!swipeDirection) {
      const candidate: 'back' | 'forward' = dx < 0 ? 'back' : 'forward';
      if (candidate === 'back') {
        if (!navCanGoBack || canAncestorsScrollHorizontally(event.target, 'left')) return;
      } else {
        if (!navCanGoForward || canAncestorsScrollHorizontally(event.target, 'right')) return;
      }
      swipeDirection = candidate;
      swipeAccumulatedPx = 0;
    } else {
      if (swipeDirection === 'back' && canAncestorsScrollHorizontally(event.target, 'left')) {
        cancelSwipe();
        return;
      }
      if (swipeDirection === 'forward' && canAncestorsScrollHorizontally(event.target, 'right')) {
        cancelSwipe();
        return;
      }
    }

    const signedDelta = swipeDirection === 'back' ? -dx : dx;
    swipeAccumulatedPx += signedDelta;
    if (swipeAccumulatedPx <= 0) {
      cancelSwipe();
      return;
    }

    clearSwipeIdleTimer();
    swipeIdleTimer = window.setTimeout(() => {
      swipeIdleTimer = null;
      finishSwipe();
    }, SWIPE_IDLE_TIMEOUT_MS);

    if (swipeAccumulatedPx < SWIPE_DEADZONE_PX) return;

    swipeActive = true;
    const span = Math.max(1, SWIPE_COMMIT_THRESHOLD_PX - SWIPE_DEADZONE_PX);
    const progress = Math.min(SWIPE_MAX_PROGRESS, (swipeAccumulatedPx - SWIPE_DEADZONE_PX) / span);
    const prevReady = swipeReady;
    swipeReady = progress >= 1;
    if (swipeReady !== prevReady || now - swipeLastEmitAt >= MOVE_THROTTLE_MS) {
      swipeLastEmitAt = now;
      ipcRenderer.send(CH_SWIPE_GESTURE, {
        phase: 'update',
        direction: swipeDirection,
        progress,
        ready: swipeReady,
      });
    }
  },
  { passive: true, capture: true },
);

window.addEventListener('pointerdown', () => {
  if (swipeActive || swipeDirection) cancelSwipe();
}, true);

window.addEventListener('keydown', () => {
  if (swipeActive || swipeDirection) cancelSwipe();
}, true);
}
