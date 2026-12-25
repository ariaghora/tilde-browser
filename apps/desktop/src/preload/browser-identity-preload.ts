/**
 * Sandboxed session-level frame preload for consistent Chrome JS identity.
 *
 * Security invariants:
 * - Runs with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
 * - Registered ONLY on browsing sessions (never on `SHELL_SESSION_PARTITION`).
 * - Exposes ZERO globals, Node APIs, or Tilde bridges to web pages.
 * - Executes only on `http:`, `https:`, and `about:` frames (skips extensions,
 *   DevTools, and local file views).
 *
 * Aligns `navigator.userAgentData` (`brands`, `getHighEntropyValues`, `toJSON`)
 * in the page main world before any inline `<script>` executes, matching the
 * HTTP `Sec-CH-UA*` headers emitted by `apps/desktop/src/main/browser-identity.ts`.
 */

import { webFrame } from 'electron';

const GREASY_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'] as const;
const GREASED_VERSIONS = ['8', '99', '24'] as const;
const BRAND_ORDERS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

function shouldPatchCurrentFrame(): boolean {
  try {
    const protocol = typeof location === 'object' ? location.protocol : '';
    return protocol === 'http:' || protocol === 'https:' || protocol === 'about:';
  } catch {
    return false;
  }
}

function buildBrandPayload(): {
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  chromeVersion: string;
} {
  const raw = typeof process === 'object' && process.versions ? process.versions.chrome || '' : '';
  const match = raw.trim().match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  const majorNum = match ? Math.max(1, Number.parseInt(match[1]!, 10) || 138) : 138;
  const major = String(majorNum);
  const full = match
    ? `${major}.${match[2] ?? '0'}.${match[3] ?? '0'}.${match[4] ?? '0'}`
    : '138.0.0.0';

  const c1 = GREASY_CHARS[majorNum % GREASY_CHARS.length]!;
  const c2 = GREASY_CHARS[(majorNum + 1) % GREASY_CHARS.length]!;
  const greaseBrand = `Not${c1}A${c2}Brand`;
  const greaseMajor = GREASED_VERSIONS[majorNum % GREASED_VERSIONS.length]!;
  const greaseFull = `${greaseMajor}.0.0.0`;

  const baseBrands = [
    { brand: greaseBrand, version: greaseMajor },
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
  ];
  const baseFull = [
    { brand: greaseBrand, version: greaseFull },
    { brand: 'Chromium', version: full },
    { brand: 'Google Chrome', version: full },
  ];
  const order = BRAND_ORDERS[majorNum % BRAND_ORDERS.length]!;

  return {
    brands: order.map((idx) => baseBrands[idx]!),
    fullVersionList: order.map((idx) => baseFull[idx]!),
    chromeVersion: full,
  };
}

if (shouldPatchCurrentFrame() && webFrame && typeof webFrame.executeJavaScript === 'function') {
  const payload = JSON.stringify(buildBrandPayload());
  const patchScript = `(() => {
  try {
    const uad = navigator.userAgentData;
    if (!uad) return;
    const uaProto = Object.getPrototypeOf(uad);
    if (!uaProto) return;

    const existingBrands = Array.isArray(uad.brands) ? uad.brands : [];
    if (existingBrands.some((entry) => entry && entry.brand === 'Google Chrome')) return;

    const cfg = ${payload};
    const cloneList = (items) => items.map((entry) => ({ brand: entry.brand, version: entry.version }));

    const origToString = Function.prototype.toString;
    const maskedFns = new WeakMap();
    const maskAsNative = (fn, label) => {
      maskedFns.set(fn, 'function ' + label + '() { [native code] }');
      return fn;
    };
    const patchedToString = function toString() {
      if (maskedFns.has(this)) return maskedFns.get(this);
      return origToString.call(this);
    };
    maskedFns.set(patchedToString, 'function toString() { [native code] }');
    Object.defineProperty(Function.prototype, 'toString', {
      value: patchedToString,
      writable: true,
      configurable: true,
    });

    const brandsGetter = maskAsNative(function brands() {
      return cloneList(cfg.brands);
    }, 'get brands');
    Object.defineProperty(uaProto, 'brands', {
      get: brandsGetter,
      configurable: true,
      enumerable: true,
    });

    const origGetHigh = uaProto.getHighEntropyValues;
    if (typeof origGetHigh === 'function') {
      const wrappedGetHigh = maskAsNative(function getHighEntropyValues(hints) {
        return origGetHigh.call(this, hints).then((res) => {
          const out = Object.assign({}, res, { brands: cloneList(cfg.brands) });
          if (Array.isArray(hints) && hints.includes('fullVersionList')) {
            out.fullVersionList = cloneList(cfg.fullVersionList);
          }
          if (Array.isArray(hints) && hints.includes('uaFullVersion')) {
            out.uaFullVersion = cfg.chromeVersion;
          }
          return out;
        });
      }, 'getHighEntropyValues');
      Object.defineProperty(uaProto, 'getHighEntropyValues', {
        value: wrappedGetHigh,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }

    const origToJSON = uaProto.toJSON;
    if (typeof origToJSON === 'function') {
      const wrappedToJSON = maskAsNative(function toJSON() {
        return {
          brands: cloneList(cfg.brands),
          mobile: this.mobile,
          platform: this.platform,
        };
      }, 'toJSON');
      Object.defineProperty(uaProto, 'toJSON', {
        value: wrappedToJSON,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
  } catch {
    // Ignore frames whose prototypes are frozen or unavailable.
  }
})();`;

  try {
    void webFrame.executeJavaScript(patchScript);
  } catch {
    // ignore
  }
}
