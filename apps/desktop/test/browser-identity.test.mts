import test from 'node:test';
import assert from 'node:assert/strict';
import * as vm from 'node:vm';
import { createRequire } from 'node:module';
import type * as BrowserIdentityModule from '../src/main/browser-identity';

const require = createRequire(import.meta.url);
const identity = require('../dist/main/browser-identity.js') as typeof BrowserIdentityModule;

test('parseChromeVersion and buildReducedChromeUserAgent emit reduced Chrome UA with no Electron/app tokens', () => {
  assert.deepEqual(identity.parseChromeVersion('156.0.8078.109'), {
    full: '156.0.8078.109',
    major: '156',
    majorNumber: 156,
    reduced: '156.0.0.0',
  });
  assert.deepEqual(identity.parseChromeVersion('145.2'), {
    full: '145.2.0.0',
    major: '145',
    majorNumber: 145,
    reduced: '145.0.0.0',
  });
  assert.equal(identity.parseChromeVersion('').major, '138');
  assert.equal(identity.parseChromeVersion(undefined).reduced, '138.0.0.0');

  const macUa = identity.buildReducedChromeUserAgent({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
  });
  assert.equal(
    macUa,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  );
  assert.ok(!macUa.includes('Electron'));
  assert.ok(!macUa.includes('Tilde'));
  assert.ok(!macUa.includes('8078'));

  const winUa = identity.buildReducedChromeUserAgent({
    chromeVersion: '145.0.7000.12',
    platform: 'win32',
  });
  assert.ok(winUa.includes('Windows NT 10.0; Win64; x64'));
  assert.ok(winUa.includes('Chrome/145.0.0.0'));

  const linuxUa = identity.buildReducedChromeUserAgent({
    chromeVersion: '145.0.7000.12',
    platform: 'linux',
  });
  assert.ok(linuxUa.includes('X11; Linux x86_64'));
  assert.ok(linuxUa.includes('Chrome/145.0.0.0'));

  assert.equal(
    identity.stripElectronAndAppTokens(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Tilde/0.1.0 Chrome/156.0.0.0 Electron/45.5.0 Safari/537.36',
    ),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  );
});

test('buildBrowserIdentityProfile generates consistent GREASE, Chromium, and Google Chrome Client Hints', () => {
  const armProfile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  assert.equal(armProfile.chromeMajor, '156');
  assert.equal(armProfile.chromeVersion, '156.0.8078.109');
  assert.equal(armProfile.platform, 'macOS');
  assert.equal(armProfile.secChUaPlatform, '"macOS"');
  assert.equal(armProfile.secChUaMobile, '?0');
  assert.equal(armProfile.architecture, 'arm');
  assert.equal(armProfile.secChUaArch, '"arm"');
  assert.equal(armProfile.bitness, '64');
  assert.equal(armProfile.secChUaBitness, '"64"');
  assert.equal(armProfile.secChUaPlatformVersion, '"15.3.1"');
  assert.equal(armProfile.secChUaFullVersion, '"156.0.8078.109"');

  // Chromium 156 GREASE seed produces Not:A-Brand v=8 in order [GREASE, Chromium, Google Chrome].
  assert.equal(
    armProfile.secChUa,
    '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"',
  );
  assert.equal(
    armProfile.secChUaFullVersionList,
    '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.109", "Google Chrome";v="156.0.8078.109"',
  );
  assert.deepEqual(
    armProfile.brands.map((b) => b.brand),
    ['Not:A-Brand', 'Chromium', 'Google Chrome'],
  );

  const intelProfile = identity.buildBrowserIdentityProfile({
    chromeVersion: '145.0.7000.12',
    platform: 'darwin',
    arch: 'x64',
    osVersion: '14.6',
  });
  assert.equal(intelProfile.architecture, 'x86');
  assert.equal(intelProfile.secChUaArch, '"x86"');
  assert.equal(intelProfile.secChUaPlatformVersion, '"14.6.0"');
  assert.ok(intelProfile.secChUa.includes('"Google Chrome";v="145"'));
  assert.ok(intelProfile.secChUa.includes('"Chromium";v="145"'));
  assert.ok(intelProfile.secChUaFullVersionList.includes('"Google Chrome";v="145.0.7000.12"'));
});

test('normalizeRequestHeaders rewrites case-insensitively without duplicates and respects URL & high-entropy rules', () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  // 1. Existing lowercase sec-ch-ua headers are replaced in-place with zero duplicate keys.
  const subresource = identity.normalizeRequestHeaders(
    {
      url: 'https://accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute',
      method: 'POST',
      requestHeaders: {
        'user-agent': 'Mozilla/5.0 Electron/45.5.0',
        'User-Agent': 'Mozilla/5.0 Duplicate',
        'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156"',
        'Sec-CH-UA': '"Chromium";v="156"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"macOS"',
        'sec-ch-ua-full-version-list': '"Chromium";v="156.0.8078.109"',
      },
    },
    profile,
  );
  assert.equal(subresource.modified, true);
  assert.equal(
    Object.keys(subresource.headers).filter((k) => k.toLowerCase() === 'user-agent').length,
    1,
  );
  assert.equal(
    Object.keys(subresource.headers).filter((k) => k.toLowerCase() === 'sec-ch-ua').length,
    1,
  );
  assert.equal(subresource.headers['user-agent'], profile.userAgent);
  assert.equal(subresource.headers['sec-ch-ua'], profile.secChUa);
  assert.equal(subresource.headers['sec-ch-ua-full-version-list'], profile.secChUaFullVersionList);
  // High-entropy headers not present and not opted-in are NOT spontaneously injected.
  assert.equal(subresource.headers['Sec-CH-UA-Arch'], undefined);
  assert.equal(subresource.headers['Sec-CH-UA-Platform-Version'], undefined);

  // 2. HTTPS mainFrame navigation missing Sec-CH-UA gets low-entropy headers injected,
  //    plus opted-in Accept-CH high-entropy headers when requested.
  const requestedHints = identity.parseAcceptChHeader([
    'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version',
  ]);
  const mainNav = identity.normalizeRequestHeaders(
    {
      url: 'https://accounts.google.com/ServiceLogin',
      method: 'GET',
      requestHeaders: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/156.0.8078.109',
        Accept: 'text/html',
      },
    },
    profile,
    { requestedHints },
  );
  assert.equal(mainNav.headers['User-Agent'], profile.userAgent);
  assert.equal(mainNav.headers['Sec-CH-UA'], profile.secChUa);
  assert.equal(mainNav.headers['Sec-CH-UA-Mobile'], '?0');
  assert.equal(mainNav.headers['Sec-CH-UA-Platform'], '"macOS"');
  assert.equal(mainNav.headers['Sec-CH-UA-Full-Version-List'], profile.secChUaFullVersionList);
  assert.equal(mainNav.headers['Sec-CH-UA-Arch'], '"arm"');
  assert.equal(mainNav.headers['Sec-CH-UA-Bitness'], '"64"');
  assert.equal(mainNav.headers['Sec-CH-UA-Platform-Version'], '"15.3.1"');
  assert.equal(mainNav.headers['Sec-CH-UA-Model'], undefined);

  // 3. Insecure non-loopback http:// normalizes UA but does NOT inject new Sec-CH-UA headers.
  const insecureHttp = identity.normalizeRequestHeaders(
    {
      url: 'http://example.com/page',
      method: 'GET',
      requestHeaders: {
        'User-Agent': 'Electron/45.5.0',
      },
    },
    profile,
    { requestedHints },
  );
  assert.equal(insecureHttp.headers['User-Agent'], profile.userAgent);
  assert.equal(insecureHttp.headers['Sec-CH-UA'], undefined);
  assert.equal(insecureHttp.headers['Sec-CH-UA-Arch'], undefined);

  // 4. Loopback http://127.0.0.1 IS potentially trustworthy and receives low-entropy hints.
  const loopbackHttp = identity.normalizeRequestHeaders(
    {
      url: 'http://127.0.0.1:41234/identity-check',
      method: 'GET',
      requestHeaders: {
        'User-Agent': profile.userAgent,
      },
    },
    profile,
  );
  assert.equal(loopbackHttp.headers['Sec-CH-UA'], profile.secChUa);
  assert.equal(loopbackHttp.headers['Sec-CH-UA-Platform'], '"macOS"');

  // 5. OPTIONS CORS preflight does not gain newly injected Sec-CH-UA headers.
  const preflight = identity.normalizeRequestHeaders(
    {
      url: 'https://api.example.com/data',
      method: 'OPTIONS',
      requestHeaders: {
        'User-Agent': profile.userAgent,
      },
    },
    profile,
    { requestedHints },
  );
  assert.equal(preflight.headers['Sec-CH-UA'], undefined);
  assert.equal(preflight.headers['Sec-CH-UA-Arch'], undefined);

  // 6. Non-HTTP(S) URLs (chrome-extension://, file://, devtools://) are untouched.
  for (const nonWebUrl of [
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html',
    'file:///Users/test/index.html',
    'devtools://devtools/bundled/inspector.html',
  ]) {
    const original = { 'User-Agent': 'Original-UA' };
    const result = identity.normalizeRequestHeaders(
      { url: nonWebUrl, requestHeaders: original },
      profile,
      { requestedHints },
    );
    assert.equal(result.modified, false);
    assert.deepEqual(result.headers, original);
  }
});

test('configureBrowserIdentitySession tracks Accept-CH per origin, registers preload once, and is idempotent', () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  const setUaCalls: string[] = [];
  const registeredPreloads: Array<{ type: string; filePath: string }> = [];
  let headersReceivedCb:
    | ((
        details: { url: string; responseHeaders?: Record<string, string[]> },
        callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
      ) => void)
    | null = null;
  let beforeSendCb:
    | ((
        details: { url: string; method?: string; requestHeaders: Record<string, string> },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void)
    | null = null;
  let beforeSendRegistrations = 0;

  const mockSession: BrowserIdentityModule.BrowserIdentitySessionLike = {
    setUserAgent(ua: string) {
      setUaCalls.push(ua);
    },
    registerPreloadScript(script) {
      registeredPreloads.push({ type: script.type, filePath: script.filePath });
      return 'preload-1';
    },
    webRequest: {
      onHeadersReceived(listener) {
        headersReceivedCb = listener;
      },
      onBeforeSendHeaders(listener) {
        beforeSendRegistrations += 1;
        beforeSendCb = listener;
      },
    },
  };

  identity.configureBrowserIdentitySession(mockSession, {
    profile,
    preloadPath: '/tmp/browser-identity-preload.js',
  });
  // Second call on the same session must not re-register webRequest or preloads.
  identity.configureBrowserIdentitySession(mockSession, {
    profile,
    preloadPath: '/tmp/browser-identity-preload.js',
  });

  assert.equal(beforeSendRegistrations, 1);
  assert.equal(registeredPreloads.length, 1);
  assert.deepEqual(registeredPreloads[0], {
    type: 'frame',
    filePath: '/tmp/browser-identity-preload.js',
  });
  assert.equal(setUaCalls[0], profile.userAgent);
  assert.ok(headersReceivedCb && beforeSendCb);

  // Simulate Accept-CH response from accounts.google.com.
  headersReceivedCb!(
    {
      url: 'https://accounts.google.com/ServiceLogin',
      responseHeaders: {
        'Accept-CH': ['Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version'],
      },
    },
    () => undefined,
  );

  // Subsequent request to accounts.google.com should include the opted-in hints.
  let outHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/v3/signin/identifier',
      method: 'GET',
      requestHeaders: { 'User-Agent': 'Electron/45.5.0' },
    },
    (res) => {
      outHeaders = res.requestHeaders;
    },
  );
  assert.ok(outHeaders);
  assert.equal(outHeaders['User-Agent'], profile.userAgent);
  assert.equal(outHeaders['Sec-CH-UA'], profile.secChUa);
  assert.equal(outHeaders['Sec-CH-UA-Full-Version-List'], profile.secChUaFullVersionList);
  assert.equal(outHeaders['Sec-CH-UA-Platform-Version'], profile.secChUaPlatformVersion);

  // Unrelated origin must not inherit accounts.google.com's Accept-CH opt-in.
  let otherHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://example.org/docs',
      method: 'GET',
      requestHeaders: { 'User-Agent': 'Electron/45.5.0' },
    },
    (res) => {
      otherHeaders = res.requestHeaders;
    },
  );
  assert.ok(otherHeaders);
  assert.equal(otherHeaders['Sec-CH-UA'], profile.secChUa);
  assert.equal(otherHeaders['Sec-CH-UA-Full-Version-List'], undefined);
});

test('buildNavigatorUserAgentDataPatchScript aligns brands and high-entropy values while masking native toString', async () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });
  const script = identity.buildNavigatorUserAgentDataPatchScript(profile);

  class FakeNavigatorUAData {
    get brands() {
      return [
        { brand: 'Not:A-Brand', version: '8' },
        { brand: 'Chromium', version: '156' },
      ];
    }
    get mobile() {
      return false;
    }
    get platform() {
      return 'macOS';
    }
    async getHighEntropyValues(hints: string[]) {
      const out: Record<string, unknown> = {
        brands: this.brands,
        mobile: false,
        platform: 'macOS',
      };
      if (hints.includes('fullVersionList')) {
        out.fullVersionList = [
          { brand: 'Not:A-Brand', version: '8.0.0.0' },
          { brand: 'Chromium', version: '156.0.8078.109' },
        ];
      }
      if (hints.includes('platformVersion')) out.platformVersion = '15.3.1';
      return out;
    }
    toJSON() {
      return { brands: this.brands, mobile: false, platform: 'macOS' };
    }
  }

  const uad = new FakeNavigatorUAData();
  const sandbox = {
    navigator: { userAgentData: uad },
    NavigatorUAData: FakeNavigatorUAData,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(script, context);
  // Second run must be idempotent.
  vm.runInContext(script, context);

  assert.equal(uad instanceof FakeNavigatorUAData, true);
  assert.deepEqual(JSON.parse(JSON.stringify(uad.brands)), JSON.parse(JSON.stringify(profile.brands)));
  assert.deepEqual(JSON.parse(JSON.stringify(uad.toJSON())), {
    brands: JSON.parse(JSON.stringify(profile.brands)),
    mobile: false,
    platform: 'macOS',
  });

  const highEntropy = (await uad.getHighEntropyValues([
    'brands',
    'fullVersionList',
    'platformVersion',
    'uaFullVersion',
  ])) as {
    brands: unknown;
    fullVersionList: unknown;
    platformVersion: string;
    uaFullVersion: string;
  };
  assert.deepEqual(
    JSON.parse(JSON.stringify(highEntropy.brands)),
    JSON.parse(JSON.stringify(profile.brands)),
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(highEntropy.fullVersionList)),
    JSON.parse(JSON.stringify(profile.fullVersionList)),
  );
  assert.equal(highEntropy.platformVersion, '15.3.1');
  assert.equal(highEntropy.uaFullVersion, '156.0.8078.109');

  const toStringInRealm = vm.runInContext(
    'Function.prototype.toString.call(navigator.userAgentData.getHighEntropyValues)',
    context,
  );
  assert.equal(toStringInRealm, 'function getHighEntropyValues() { [native code] }');
});
