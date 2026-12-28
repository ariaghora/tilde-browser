import test from 'node:test';
import assert from 'node:assert/strict';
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
      url: 'https://app.example.com/api/v1/session',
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
      url: 'https://app.example.com/dashboard',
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

test('isGoogleAuthHost and normalizeRequestHeaders scope Safari UA and strip all Sec-CH-UA* on Google auth flows', () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  // Positive Google auth hosts
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(identity.isGoogleAuthHost('https://sub.accounts.google.com/ServiceLogin'), true);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.co.jp/ServiceLogin'), true);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.co.uk/v3/signin/identifier'), true);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.de/ServiceLogin'), true);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.com.au/ServiceLogin'), true);
  assert.equal(identity.isGoogleAuthHost('https://sub.accounts.google.co.jp/ServiceLogin'), true);
  assert.equal(identity.isGoogleAuthHost('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(identity.isGoogleAuthHost('https://sub.accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(identity.isGoogleAuthHost('https://myaccount.google.com/security'), true);

  // Non-auth hosts (normal browsing, DRM, lookalike hosts, non-HTTP schemes)
  assert.equal(identity.isGoogleAuthHost('https://www.google.com/search?q=tilde'), false);
  assert.equal(identity.isGoogleAuthHost('https://www.google.co.jp/search?q=tilde'), false);
  assert.equal(identity.isGoogleAuthHost('https://mail.google.com/mail/u/0/'), false);
  assert.equal(identity.isGoogleAuthHost('https://meet.google.com/new'), false);
  assert.equal(identity.isGoogleAuthHost('https://www.youtube.com/watch?v=123'), false);
  assert.equal(identity.isGoogleAuthHost('https://www.netflix.com/watch/123'), false);
  assert.equal(identity.isGoogleAuthHost('https://evil-accounts.google.com/'), false);
  assert.equal(identity.isGoogleAuthHost('https://evil-accounts.google.co.jp/'), false);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.com.evil.com/'), false);
  assert.equal(identity.isGoogleAuthHost('https://accounts.google.co.evil.com/'), false);
  assert.equal(identity.isGoogleAuthHost('chrome-extension://abcdefghijklmnop/popup.html'), false);

  // Scoped Google Auth UA uses Blink's AppleWebKit/537.36 + Safari/537.36 without Chrome/ or Version/ tokens
  assert.equal(identity.GOOGLE_AUTH_USER_AGENT, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.match(identity.GOOGLE_AUTH_USER_AGENT, /AppleWebKit\/537\.36 \(KHTML, like Gecko\) Safari\/537\.36$/);
  assert.equal(/Chrome\//i.test(identity.GOOGLE_AUTH_USER_AGENT), false);
  assert.equal(/Version\//i.test(identity.GOOGLE_AUTH_USER_AGENT), false);
  assert.equal(/Electron\//i.test(identity.GOOGLE_AUTH_USER_AGENT), false);

  assert.equal(
    identity.resolveUserAgentForUrl('https://accounts.google.com/ServiceLogin', profile),
    identity.GOOGLE_AUTH_SAFARI_USER_AGENT,
  );
  assert.equal(
    identity.resolveUserAgentForUrl('https://www.netflix.com/', profile),
    profile.userAgent,
  );

  // Direct Google auth request strips all Sec-CH-UA* (regardless of casing) and applies Safari UA
  const authReq = identity.normalizeRequestHeaders(
    {
      url: 'https://accounts.google.com/v3/signin/identifier',
      method: 'GET',
      requestHeaders: {
        'user-agent': profile.userAgent,
        'Sec-CH-UA': profile.secChUa,
        'sec-ch-ua-mobile': '?0',
        'Sec-CH-UA-Platform': '"macOS"',
        'sec-ch-ua-full-version-list': profile.secChUaFullVersionList,
        Accept: 'text/html',
      },
    },
    profile,
    { requestedHints: new Set(['sec-ch-ua-arch', 'sec-ch-ua-platform-version']) },
  );
  assert.equal(authReq.modified, true);
  assert.equal(authReq.headers['user-agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authReq.headers.Accept, 'text/html');
  assert.equal(
    Object.keys(authReq.headers).some((k) => k.toLowerCase().startsWith('sec-ch-ua')),
    false,
  );

  // Subresources initiated by a Google auth page (e.g. gstatic/play.google.com) via referrer or flag
  const authSubresource = identity.normalizeRequestHeaders(
    {
      url: 'https://www.gstatic.com/_/mss/boq-identity/_/js/k=boq.js',
      referrer: 'https://accounts.google.com/v3/signin/identifier',
      method: 'GET',
      requestHeaders: {
        'User-Agent': profile.userAgent,
        'Sec-CH-UA': profile.secChUa,
      },
    },
    profile,
  );
  assert.equal(authSubresource.headers['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(
    Object.keys(authSubresource.headers).some((k) => k.toLowerCase().startsWith('sec-ch-ua')),
    false,
  );
});

test('configureBrowserIdentitySession tracks Accept-CH, scopes Safari per auth WebContents, registers zero JS preloads, and restores Chrome on exit', () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  const setUaCalls: Array<{ ua: string; acceptLanguages?: string }> = [];
  const registeredPreloads: Array<{ type: string; filePath: string }> = [];
  let headersReceivedCb:
    | ((
        details: { url: string; responseHeaders?: Record<string, string[]> },
        callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
      ) => void)
    | null = null;
  let beforeSendCb:
    | ((
        details: {
          url: string;
          method?: string;
          referrer?: string;
          resourceType?: string;
          webContentsId?: number;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void)
    | null = null;
  let beforeSendRegistrations = 0;

  const mockSession: BrowserIdentityModule.BrowserIdentitySessionLike = {
    setUserAgent(ua: string, acceptLanguages?: string) {
      setUaCalls.push({ ua, acceptLanguages });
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
    acceptLanguages: 'en-US,en',
  });
  // Second call on the same session must not re-register webRequest listeners.
  identity.configureBrowserIdentitySession(mockSession, {
    profile,
    acceptLanguages: 'en-US,en',
  });

  assert.equal(beforeSendRegistrations, 1);
  // Zero JS prototype-patching preload scripts registered.
  assert.equal(registeredPreloads.length, 0);
  assert.equal(setUaCalls[0]?.ua, profile.userAgent);
  assert.equal(setUaCalls[0]?.acceptLanguages, 'en-US,en');
  assert.ok(headersReceivedCb && beforeSendCb);

  // 1. Simulate Accept-CH response from a normal HTTPS origin (app.example.com).
  let headersReceivedResp: { responseHeaders?: Record<string, string[]> } | null = null;
  headersReceivedCb!(
    {
      url: 'https://app.example.com/login',
      responseHeaders: {
        'Accept-CH': ['Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version'],
        'Set-Cookie': ['session=abc; Path=/; HttpOnly'],
      },
    },
    (resp) => {
      headersReceivedResp = resp;
    },
  );
  // Zero-modification passthrough must not rewrite or re-serialize Set-Cookie/responseHeaders.
  assert.deepEqual(headersReceivedResp, {});

  let outHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://app.example.com/api',
      method: 'GET',
      resourceType: 'xhr',
      webContentsId: 10,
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

  // Unrelated origin must not inherit app.example.com's Accept-CH opt-in.
  let otherHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://example.org/docs',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 10,
      requestHeaders: { 'User-Agent': 'Electron/45.5.0' },
    },
    (res) => {
      otherHeaders = res.requestHeaders;
    },
  );
  assert.ok(otherHeaders);
  assert.equal(otherHeaders['Sec-CH-UA'], profile.secChUa);
  assert.equal(otherHeaders['Sec-CH-UA-Full-Version-List'], undefined);

  // 2. Pane webContentsId=42 navigates to accounts.google.com -> enters Safari mode.
  let authDocHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/v3/signin/identifier',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 42,
      requestHeaders: {
        'User-Agent': profile.userAgent,
        'Sec-CH-UA': profile.secChUa,
      },
    },
    (res) => {
      authDocHeaders = res.requestHeaders;
    },
  );
  assert.ok(authDocHeaders);
  assert.equal(authDocHeaders['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authDocHeaders['Sec-CH-UA'], undefined);

  // Subresource from webContentsId=42 (e.g. play.google.com / gstatic.com without referrer) stays Safari!
  let authSubHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://play.google.com/log?format=json',
      method: 'POST',
      resourceType: 'xhr',
      webContentsId: 42,
      requestHeaders: {
        'User-Agent': profile.userAgent,
        'Sec-CH-UA': profile.secChUa,
      },
    },
    (res) => {
      authSubHeaders = res.requestHeaders;
    },
  );
  assert.ok(authSubHeaders);
  assert.equal(authSubHeaders['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authSubHeaders['Sec-CH-UA'], undefined);

  // Concurrent pane webContentsId=99 browsing Netflix/YouTube keeps full Chrome identity unaffected!
  let netflixHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://www.netflix.com/browse',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 99,
      requestHeaders: { 'User-Agent': profile.userAgent },
    },
    (res) => {
      netflixHeaders = res.requestHeaders;
    },
  );
  assert.ok(netflixHeaders);
  assert.equal(netflixHeaders['User-Agent'], profile.userAgent);
  assert.equal(netflixHeaders['Sec-CH-UA'], profile.secChUa);

  // 3. Pane webContentsId=42 finishes Google login and redirects to mail.google.com -> restores Chrome!
  let postLoginHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://mail.google.com/mail/u/0/',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 42,
      requestHeaders: { 'User-Agent': identity.GOOGLE_AUTH_SAFARI_USER_AGENT },
    },
    (res) => {
      postLoginHeaders = res.requestHeaders;
    },
  );
  assert.ok(postLoginHeaders);
  assert.equal(postLoginHeaders['User-Agent'], profile.userAgent);
  assert.equal(postLoginHeaders['Sec-CH-UA'], profile.secChUa);

  // 4. notifyGoogleAuthPopupOpening returns true only for Google auth URLs on configured sessions.
  assert.equal(
    identity.notifyGoogleAuthPopupOpening(mockSession, 'https://accounts.google.com/o/oauth2/v2/auth'),
    true,
  );
  assert.equal(
    identity.notifyGoogleAuthPopupOpening(mockSession, 'https://github.com/login/oauth/authorize'),
    false,
  );

  // 5. Non-HTTP(S) request returns zero-modification passthrough `{}` in onBeforeSendHeaders.
  let extResponse: { requestHeaders?: Record<string, string> } | null = null;
  beforeSendCb!(
    {
      url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 99,
      requestHeaders: { 'User-Agent': 'Original-UA' },
    },
    (res) => {
      extResponse = res;
    },
  );
  assert.deepEqual(extResponse, {});
});

test('will-redirect ignores subframe Google auth redirects and performs one-shot deferred UA handoff only on main-frame boundary crossings', async () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  let beforeSendCb:
    | ((
        details: {
          url: string;
          method?: string;
          referrer?: string;
          resourceType?: string;
          webContentsId?: number;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void)
    | null = null;

  const mockSession: BrowserIdentityModule.BrowserIdentitySessionLike = {
    setUserAgent() {},
    webRequest: {
      onHeadersReceived() {},
      onBeforeSendHeaders(listener) {
        beforeSendCb = listener;
      },
    },
  };

  identity.configureBrowserIdentitySession(mockSession, { profile });

  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let currentUa = profile.userAgent;
  const setUserAgentCalls: string[] = [];
  const loadUrlCalls: string[] = [];
  const fakeWc = {
    id: 77,
    session: mockSession,
    isDestroyed: () => false,
    getUserAgent: () => currentUa,
    setUserAgent: (ua: string) => {
      currentUa = ua;
      setUserAgentCalls.push(ua);
    },
    loadURL: (url: string) => {
      loadUrlCalls.push(url);
      return Promise.resolve();
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
  };

  // Prepare pane for Netflix — already Chrome UA, so zero setUserAgent calls.
  assert.equal(
    identity.prepareWebContentsForUrl(fakeWc as never, 'https://www.netflix.com/watch/81234567'),
    null,
  );
  assert.equal(setUserAgentCalls.length, 0);

  // A subframe redirect to accounts.google.com must NOT flip the Netflix pane into Safari mode.
  let subframePrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn({ preventDefault: () => { subframePrevented = true; } }, 'https://accounts.google.com/o/oauth2/iframerpc', false, false);
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(subframePrevented, false);
  assert.equal(setUserAgentCalls.length, 0);
  assert.equal(loadUrlCalls.length, 0);

  let mslHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://www.netflix.com/nq/msl_v1/cadmium/pbo_manifests/%5E1.0.0/router',
      method: 'POST',
      resourceType: 'xhr',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': 'Electron/45.5.0' },
    },
    (res) => {
      mslHeaders = res.requestHeaders;
    },
  );
  assert.ok(mslHeaders);
  assert.equal(mslHeaders['User-Agent'], profile.userAgent);
  assert.equal(mslHeaders['Sec-CH-UA'], profile.secChUa);

  // By contrast, a main-frame redirect to accounts.google.com cancels the in-flight redirect
  // synchronously and defers setUserAgent(Safari) + loadURL(target) onto setImmediate so
  // HTTP headers and renderer navigator.userAgent both become Safari without redirect loops.
  let authRedirectPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { preventDefault: () => { authRedirectPrevented = true; } },
      'https://accounts.google.com/v3/signin/identifier',
      false,
      true,
    );
  }
  assert.equal(authRedirectPrevented, true);
  assert.equal(identity.hasRecentUserAgentHandoff(fakeWc as never), true);
  // Must NOT call setUserAgent synchronously inside will-redirect.
  assert.equal(setUserAgentCalls.length, 0);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(setUserAgentCalls, [identity.GOOGLE_AUTH_SAFARI_USER_AGENT]);
  assert.deepEqual(loadUrlCalls, ['https://accounts.google.com/v3/signin/identifier']);
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);

  let authSubHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://www.gstatic.com/_/mss/boq-identity/app.js',
      method: 'GET',
      resourceType: 'script',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': profile.userAgent, 'Sec-CH-UA': profile.secChUa },
    },
    (res) => {
      authSubHeaders = res.requestHeaders;
    },
  );
  assert.ok(authSubHeaders);
  assert.equal(authSubHeaders['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authSubHeaders['Sec-CH-UA'], undefined);

  // A subsequent intra-auth redirect stays on Safari without re-triggering handoff.
  let intraAuthPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn({ preventDefault: () => { intraAuthPrevented = true; } }, 'https://accounts.google.com/v3/signin/challenge/pwd', false, true);
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(intraAuthPrevented, false);
  assert.equal(setUserAgentCalls.length, 1);
  assert.equal(loadUrlCalls.length, 1);

  // Crossing back to netflix.com performs one-shot handoff restoring Chrome UA.
  let exitRedirectPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn({ preventDefault: () => { exitRedirectPrevented = true; } }, 'https://www.netflix.com/browse', false, true);
  }
  assert.equal(exitRedirectPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  assert.equal(setUserAgentCalls.length, 2);
  assert.equal(loadUrlCalls[1], 'https://www.netflix.com/browse');
  let restoredHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://www.netflix.com/api/browse',
      method: 'GET',
      resourceType: 'xhr',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': 'Electron/45.5.0' },
    },
    (res) => {
      restoredHeaders = res.requestHeaders;
    },
  );
  assert.ok(restoredHeaders);
  assert.equal(restoredHeaders['User-Agent'], profile.userAgent);
  assert.equal(restoredHeaders['Sec-CH-UA'], profile.secChUa);
});

test('will-navigate ignores subframe Google auth iframes (e.g. YouTube passive login) and mainFrame leaves Safari despite Google auth referrer', () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  let beforeSendCb:
    | ((
        details: {
          url: string;
          method?: string;
          referrer?: string;
          resourceType?: string;
          webContentsId?: number;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void)
    | null = null;

  const mockSession: BrowserIdentityModule.BrowserIdentitySessionLike = {
    setUserAgent() {},
    webRequest: {
      onHeadersReceived() {},
      onBeforeSendHeaders(listener) {
        beforeSendCb = listener;
      },
    },
  };

  identity.configureBrowserIdentitySession(mockSession, { profile });

  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let setUserAgentCalls = 0;
  const fakeWc = {
    id: 88,
    session: mockSession,
    isDestroyed: () => false,
    getUserAgent: () => profile.userAgent,
    setUserAgent: () => {
      setUserAgentCalls += 1;
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
  };

  assert.equal(
    identity.prepareWebContentsForUrl(fakeWc as never, 'https://www.youtube.com/'),
    null,
  );

  // Subframe will-navigate to accounts.google.com (positional and Electron 45 event-object styles)
  // must NOT flip the YouTube pane into Safari mode.
  for (const fn of listeners.get('will-navigate') ?? []) {
    fn({}, 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true', false, false);
    fn({ isMainFrame: false, isSameDocument: false }, 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true');
  }
  assert.equal(setUserAgentCalls, 0);

  // Subsequent mainFrame landing on YouTube with accounts.google.com referrer must restore Chrome UA immediately.
  let youtubeLandingHeaders: Record<string, string> | undefined;
  beforeSendCb!(
    {
      url: 'https://www.youtube.com/',
      referrer: 'https://accounts.google.com/',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 88,
      requestHeaders: { 'User-Agent': identity.GOOGLE_AUTH_SAFARI_USER_AGENT },
    },
    (res) => {
      youtubeLandingHeaders = res.requestHeaders;
    },
  );
  assert.ok(youtubeLandingHeaders);
  assert.equal(youtubeLandingHeaders['User-Agent'], profile.userAgent);
  assert.equal(youtubeLandingHeaders['Sec-CH-UA'], profile.secChUa);
});

test('Google Workspace apps (Meet/Gmail/Docs/Drive/Calendar) redirect cycle, direct auth prepare, SAML POST safety, and bfcache did-navigate stay consistent with zero loops', async () => {
  const profile = identity.buildBrowserIdentityProfile({
    chromeVersion: '156.0.8078.109',
    platform: 'darwin',
    arch: 'arm64',
    osVersion: '15.3.1',
  });

  let beforeSendCb:
    | ((
        details: {
          url: string;
          method?: string;
          referrer?: string;
          resourceType?: string;
          webContentsId?: number;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { requestHeaders?: Record<string, string> }) => void,
      ) => void)
    | null = null;

  const mockSession: BrowserIdentityModule.BrowserIdentitySessionLike = {
    setUserAgent() {},
    webRequest: {
      onHeadersReceived() {},
      onBeforeSendHeaders(listener) {
        beforeSendCb = listener;
      },
    },
  };

  identity.configureBrowserIdentitySession(mockSession, { profile });

  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let currentUa = profile.userAgent;
  const setUserAgentCalls: string[] = [];
  const loadUrlCalls: string[] = [];
  const fakeWc = {
    id: 101,
    session: mockSession,
    isDestroyed: () => false,
    getUserAgent: () => currentUa,
    setUserAgent: (ua: string) => {
      currentUa = ua;
      setUserAgentCalls.push(ua);
    },
    loadURL: (url: string) => {
      loadUrlCalls.push(url);
      return Promise.resolve();
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
  };

  const send = (details: {
    url: string;
    resourceType: string;
    referrer?: string;
    requestHeaders?: Record<string, string>;
  }): Record<string, string> => {
    let out = details.requestHeaders ?? {
      'User-Agent': profile.userAgent,
      'Sec-CH-UA': profile.secChUa,
      'Sec-CH-UA-Platform': profile.secChUaPlatform,
    };
    beforeSendCb!(
      {
        url: details.url,
        method: 'GET',
        resourceType: details.resourceType,
        referrer: details.referrer,
        webContentsId: 101,
        requestHeaders: out,
      },
      (res) => {
        if (res.requestHeaders) out = res.requestHeaders;
      },
    );
    return out;
  };

  // 1. Navigate to meet.google.com/new -> already Chrome UA, zero setUserAgent calls
  assert.equal(identity.prepareWebContentsForUrl(fakeWc as never, 'https://meet.google.com/new'), null);
  for (const fn of listeners.get('did-start-navigation') ?? []) {
    fn({ isMainFrame: true, isSameDocument: false }, 'https://meet.google.com/new', false, true);
  }
  const meetReq = send({ url: 'https://meet.google.com/new', resourceType: 'mainFrame' });
  assert.equal(meetReq['User-Agent'], profile.userAgent);
  assert.equal(meetReq['Sec-CH-UA'], profile.secChUa);

  // 2. 302 redirect to accounts.google.com/ServiceLogin -> one-shot deferred Safari handoff + zero Sec-CH-UA*
  let preventedToAuth = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { preventedToAuth = true; } },
      'https://accounts.google.com/ServiceLogin?ltmpl=meet',
      false,
      true,
    );
  }
  assert.equal(preventedToAuth, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(loadUrlCalls[0], 'https://accounts.google.com/ServiceLogin?ltmpl=meet');

  const serviceLoginReq = send({
    url: 'https://accounts.google.com/ServiceLogin?ltmpl=meet',
    resourceType: 'mainFrame',
  });
  assert.equal(serviceLoginReq['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(serviceLoginReq['Sec-CH-UA'], undefined);

  // Repeating the same redirect while Safari is already active must NOT re-trigger handoff.
  let repeatPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { repeatPrevented = true; } },
      'https://accounts.google.com/v3/signin/identifier?ltmpl=meet',
      false,
      true,
    );
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(repeatPrevented, false);
  assert.equal(loadUrlCalls.length, 1);

  // Subresource while on accounts.google.com keeps Safari UA and stripped Sec-CH-UA*
  const authJsReq = send({
    url: 'https://www.gstatic.com/_/mss/boq-identity/signin.js',
    resourceType: 'script',
  });
  assert.equal(authJsReq['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authJsReq['Sec-CH-UA'], undefined);

  // 3. Post-login 302 redirect back to meet.google.com -> one-shot deferred handoff restores Chrome UA + Sec-CH-UA*
  let preventedBackToMeet = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { preventedBackToMeet = true; } },
      'https://meet.google.com/abc-defg-hij',
      false,
      true,
    );
  }
  assert.equal(preventedBackToMeet, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  assert.equal(loadUrlCalls[1], 'https://meet.google.com/abc-defg-hij');
  const postLoginMeetReq = send({
    url: 'https://meet.google.com/abc-defg-hij',
    resourceType: 'mainFrame',
    referrer: 'https://accounts.google.com/',
  });
  assert.equal(postLoginMeetReq['User-Agent'], profile.userAgent);
  assert.equal(postLoginMeetReq['Sec-CH-UA'], profile.secChUa);

  const meetApiReq = send({
    url: 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/ResolveMeetingSpace',
    resourceType: 'xhr',
  });
  assert.equal(meetApiReq['User-Agent'], profile.userAgent);
  assert.equal(meetApiReq['Sec-CH-UA'], profile.secChUa);

  // 4. SAML ACS POST via will-navigate must NOT call preventDefault() or loadURL (preserves POST body).
  let samlPrevented = false;
  for (const fn of listeners.get('will-navigate') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { samlPrevented = true; } },
      'https://accounts.google.com/a/corp.example.com/acs',
      false,
      true,
    );
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(samlPrevented, false);
  assert.equal(loadUrlCalls.length, 2);

  // 5. Direct programmatic navigation to accounts.google.com syncs Safari UA before loadURL,
  //    and back/forward bfcache did-navigate to docs.google.com restores Chrome UA asynchronously.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/v3/signin/identifier');
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(
    send({ url: 'https://play.google.com/log', resourceType: 'xhr' })['User-Agent'],
    identity.GOOGLE_AUTH_SAFARI_USER_AGENT,
  );
  for (const fn of listeners.get('did-navigate') ?? []) {
    fn({}, 'https://docs.google.com/document/u/0/');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  const docsApiReq = send({ url: 'https://docs.google.com/document/u/0/bind', resourceType: 'xhr' });
  assert.equal(docsApiReq['User-Agent'], profile.userAgent);
  assert.equal(docsApiReq['Sec-CH-UA'], profile.secChUa);

  // 6. Direct programmatic navigation off auth restores Chrome cleanly when needed.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/ServiceLogin');
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://www.youtube.com/watch?v=123');
  assert.equal(currentUa, profile.userAgent);
});
