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

test('cross-boundary UA handoff ignores subframe Google auth redirects and performs one-shot deferred GET handoff with fragment preservation only on main-frame boundary crossings', async () => {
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
          uploadData?: ReadonlyArray<unknown>;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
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
  let subframeCancel: boolean | undefined;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/o/oauth2/iframerpc',
      method: 'GET',
      resourceType: 'subFrame',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': profile.userAgent },
    },
    (res) => {
      subframeCancel = res.cancel;
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(subframePrevented, false);
  assert.equal(subframeCancel, undefined);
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

  // By contrast, a main-frame GET redirect to accounts.google.com never calls preventDefault()
  // in will-redirect (which lacks HTTP method metadata); instead onBeforeSendHeaders defers
  // setUserAgent(Safari) + loadURL(target) + callback({ cancel: true }) onto setImmediate.
  let authRedirectPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { preventDefault: () => { authRedirectPrevented = true; } },
      'https://accounts.google.com/v3/signin/identifier',
      false,
      true,
    );
  }
  assert.equal(authRedirectPrevented, false);
  let authHandoffResp: { cancel?: boolean; requestHeaders?: Record<string, string> } | undefined;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/v3/signin/identifier',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': profile.userAgent },
    },
    (res) => {
      authHandoffResp = res;
    },
  );
  assert.equal(identity.hasRecentUserAgentHandoff(fakeWc as never), true);
  // Must NOT call setUserAgent or cancel synchronously inside onBeforeSendHeaders.
  assert.equal(setUserAgentCalls.length, 0);
  assert.equal(authHandoffResp, undefined);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(setUserAgentCalls, [identity.GOOGLE_AUTH_SAFARI_USER_AGENT]);
  assert.deepEqual(loadUrlCalls, ['https://accounts.google.com/v3/signin/identifier']);
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.deepEqual(authHandoffResp, { cancel: true });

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
  let intraAuthResp: { cancel?: boolean; requestHeaders?: Record<string, string> } | undefined;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/v3/signin/challenge/pwd',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': identity.GOOGLE_AUTH_SAFARI_USER_AGENT },
    },
    (res) => {
      intraAuthResp = res;
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(intraAuthPrevented, false);
  assert.equal(intraAuthResp?.cancel, undefined);
  assert.equal(setUserAgentCalls.length, 1);
  assert.equal(loadUrlCalls.length, 1);

  // Crossing back to netflix.com performs one-shot GET handoff restoring Chrome UA and preserving #fragment.
  let exitRedirectPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn({ preventDefault: () => { exitRedirectPrevented = true; } }, 'https://www.netflix.com/browse#profile=1', false, true);
  }
  assert.equal(exitRedirectPrevented, false);
  let exitHandoffResp: { cancel?: boolean } | undefined;
  beforeSendCb!(
    {
      url: 'https://www.netflix.com/browse',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 77,
      requestHeaders: { 'User-Agent': identity.GOOGLE_AUTH_SAFARI_USER_AGENT },
    },
    (res) => {
      exitHandoffResp = res;
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  assert.equal(setUserAgentCalls.length, 2);
  assert.equal(loadUrlCalls[1], 'https://www.netflix.com/browse#profile=1');
  assert.deepEqual(exitHandoffResp, { cancel: true });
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
          uploadData?: ReadonlyArray<unknown>;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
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
    method?: string;
    resourceType: string;
    referrer?: string;
    uploadData?: ReadonlyArray<unknown>;
    requestHeaders?: Record<string, string>;
  }): { headers: Record<string, string>; cancelled: boolean; callbackInvoked: boolean } => {
    let out = details.requestHeaders ?? {
      'User-Agent': profile.userAgent,
      'Sec-CH-UA': profile.secChUa,
      'Sec-CH-UA-Platform': profile.secChUaPlatform,
    };
    let cancelled = false;
    let callbackInvoked = false;
    beforeSendCb!(
      {
        url: details.url,
        method: details.method ?? 'GET',
        resourceType: details.resourceType,
        referrer: details.referrer,
        uploadData: details.uploadData,
        webContentsId: 101,
        requestHeaders: out,
      },
      (res) => {
        callbackInvoked = true;
        if (res.cancel) cancelled = true;
        if (res.requestHeaders) out = res.requestHeaders;
      },
    );
    return { headers: out, cancelled, callbackInvoked };
  };

  // 1. Navigate to meet.google.com/new -> already Chrome UA, zero setUserAgent calls
  assert.equal(identity.prepareWebContentsForUrl(fakeWc as never, 'https://meet.google.com/new'), null);
  for (const fn of listeners.get('did-start-navigation') ?? []) {
    fn({ isMainFrame: true, isSameDocument: false }, 'https://meet.google.com/new', false, true);
  }
  const meetReq = send({ url: 'https://meet.google.com/new', resourceType: 'mainFrame' }).headers;
  assert.equal(meetReq['User-Agent'], profile.userAgent);
  assert.equal(meetReq['Sec-CH-UA'], profile.secChUa);

  // 2. 302 redirect to accounts.google.com/ServiceLogin -> one-shot deferred GET handoff + zero Sec-CH-UA*
  let preventedToAuth = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { preventedToAuth = true; } },
      'https://accounts.google.com/ServiceLogin?ltmpl=meet',
      false,
      true,
    );
  }
  assert.equal(preventedToAuth, false);
  let toAuthCancel = false;
  beforeSendCb!(
    {
      url: 'https://accounts.google.com/ServiceLogin?ltmpl=meet',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 101,
      requestHeaders: { 'User-Agent': profile.userAgent },
    },
    (res) => {
      toAuthCancel = Boolean(res.cancel);
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(toAuthCancel, true);
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(loadUrlCalls[0], 'https://accounts.google.com/ServiceLogin?ltmpl=meet');

  const serviceLoginReq = send({
    url: 'https://accounts.google.com/ServiceLogin?ltmpl=meet',
    resourceType: 'mainFrame',
  }).headers;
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
  const repeatRes = send({
    url: 'https://accounts.google.com/v3/signin/identifier?ltmpl=meet',
    resourceType: 'mainFrame',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(repeatPrevented, false);
  assert.equal(repeatRes.cancelled, false);
  assert.equal(loadUrlCalls.length, 1);

  // Subresource while on accounts.google.com keeps Safari UA and stripped Sec-CH-UA*
  const authJsReq = send({
    url: 'https://www.gstatic.com/_/mss/boq-identity/signin.js',
    resourceType: 'script',
  }).headers;
  assert.equal(authJsReq['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(authJsReq['Sec-CH-UA'], undefined);

  // 3. Post-login 302 redirect back to meet.google.com -> one-shot deferred GET handoff restores Chrome UA + Sec-CH-UA*
  let preventedBackToMeet = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { preventedBackToMeet = true; } },
      'https://meet.google.com/abc-defg-hij',
      false,
      true,
    );
  }
  assert.equal(preventedBackToMeet, false);
  let backToMeetCancel = false;
  beforeSendCb!(
    {
      url: 'https://meet.google.com/abc-defg-hij',
      method: 'GET',
      resourceType: 'mainFrame',
      webContentsId: 101,
      requestHeaders: { 'User-Agent': identity.GOOGLE_AUTH_SAFARI_USER_AGENT },
    },
    (res) => {
      backToMeetCancel = Boolean(res.cancel);
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(backToMeetCancel, true);
  assert.equal(currentUa, profile.userAgent);
  assert.equal(loadUrlCalls[1], 'https://meet.google.com/abc-defg-hij');
  const postLoginMeetReq = send({
    url: 'https://meet.google.com/abc-defg-hij',
    resourceType: 'mainFrame',
    referrer: 'https://accounts.google.com/',
  }).headers;
  assert.equal(postLoginMeetReq['User-Agent'], profile.userAgent);
  assert.equal(postLoginMeetReq['Sec-CH-UA'], profile.secChUa);

  const meetApiReq = send({
    url: 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/ResolveMeetingSpace',
    resourceType: 'xhr',
  }).headers;
  assert.equal(meetApiReq['User-Agent'], profile.userAgent);
  assert.equal(meetApiReq['Sec-CH-UA'], profile.secChUa);

  // 4. SAML ACS POST via will-navigate + onBeforeSendHeaders must NOT cancel or call loadURL (preserves POST body).
  let samlPrevented = false;
  for (const fn of listeners.get('will-navigate') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { samlPrevented = true; } },
      'https://accounts.google.com/a/corp.example.com/acs',
      false,
      true,
    );
  }
  const samlPostRes = send({
    url: 'https://accounts.google.com/a/corp.example.com/acs',
    method: 'POST',
    resourceType: 'mainFrame',
    uploadData: [{ bytes: Buffer.from('SAMLResponse=abc') }],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(samlPrevented, false);
  assert.equal(samlPostRes.callbackInvoked, true);
  assert.equal(samlPostRes.cancelled, false);
  assert.equal(samlPostRes.headers['User-Agent'], identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(samlPostRes.headers['Sec-CH-UA'], undefined);
  assert.equal(loadUrlCalls.length, 2);

  // 5. Direct programmatic navigation to accounts.google.com syncs Safari UA before loadURL,
  //    and back/forward bfcache did-navigate to docs.google.com restores Chrome UA asynchronously.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/v3/signin/identifier');
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  assert.equal(
    send({ url: 'https://play.google.com/log', resourceType: 'xhr' }).headers['User-Agent'],
    identity.GOOGLE_AUTH_SAFARI_USER_AGENT,
  );
  for (const fn of listeners.get('did-navigate') ?? []) {
    fn({}, 'https://docs.google.com/document/u/0/');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  const docsApiReq = send({ url: 'https://docs.google.com/document/u/0/bind', resourceType: 'xhr' }).headers;
  assert.equal(docsApiReq['User-Agent'], profile.userAgent);
  assert.equal(docsApiReq['Sec-CH-UA'], profile.secChUa);

  // 6. Direct programmatic navigation off auth restores Chrome cleanly when needed.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/ServiceLogin');
  assert.equal(currentUa, identity.GOOGLE_AUTH_SAFARI_USER_AGENT);
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://www.youtube.com/watch?v=123');
  assert.equal(currentUa, profile.userAgent);
});

test('cross-boundary POST form submissions (Google Docs SetOSID, SetSID, CheckCookie, OIDC form_post, 307/308 redirects, arbitrary POST) are never converted to GET', async () => {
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
          uploadData?: ReadonlyArray<unknown>;
          requestHeaders: Record<string, string>;
        },
        callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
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
  const loadUrlCalls: string[] = [];
  const fakeWc = {
    id: 202,
    session: mockSession,
    isDestroyed: () => false,
    getUserAgent: () => currentUa,
    setUserAgent: (ua: string) => {
      currentUa = ua;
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

  const fireBeforeSend = (details: {
    url: string;
    method?: string;
    resourceType?: string;
    referrer?: string;
    uploadData?: ReadonlyArray<unknown>;
    requestHeaders?: Record<string, string>;
  }): { response: { cancel?: boolean; requestHeaders?: Record<string, string> } | undefined } => {
    const state: { response: { cancel?: boolean; requestHeaders?: Record<string, string> } | undefined } = {
      response: undefined,
    };
    beforeSendCb!(
      {
        url: details.url,
        method: details.method,
        resourceType: details.resourceType ?? 'mainFrame',
        referrer: details.referrer,
        uploadData: details.uploadData,
        webContentsId: 202,
        requestHeaders: details.requestHeaders ?? {
          'User-Agent': currentUa,
          'Sec-CH-UA': profile.secChUa,
        },
      },
      (res) => {
        state.response = res;
      },
    );
    return state;
  };

  // 1. Enter Google Auth via docs.google.com -> accounts.google.com/ServiceLogin?service=wise&osid=1
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/ServiceLogin?service=wise&osid=1');
  assert.equal(currentUa, identity.GOOGLE_AUTH_USER_AGENT);

  // 2. accounts.google.com auto-submits POST form to https://docs.google.com/accounts/SetOSID
  let setOsidPrevented = false;
  for (const fn of listeners.get('will-navigate') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { setOsidPrevented = true; } },
      'https://docs.google.com/accounts/SetOSID',
      false,
      true,
    );
  }
  assert.equal(setOsidPrevented, false);
  const setOsidRes = fireBeforeSend({
    url: 'https://docs.google.com/accounts/SetOSID',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('osidt=secret&continue=https%3A%2F%2Fdocs.google.com%2Fdocument%2Fu%2F0%2F') }],
  });
  assert.ok(setOsidRes.response);
  assert.equal(setOsidRes.response.cancel, undefined);
  assert.equal(setOsidRes.response.requestHeaders?.['User-Agent'], profile.userAgent);
  assert.equal(setOsidRes.response.requestHeaders?.['Sec-CH-UA'], profile.secChUa);
  assert.equal(loadUrlCalls.length, 0);

  // 3. SetOSID responds 302 -> GET https://docs.google.com/document/u/0/#heading=h.1
  let redirectPrevented = false;
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn(
      { isMainFrame: true, isSameDocument: false, preventDefault: () => { redirectPrevented = true; } },
      'https://docs.google.com/document/u/0/#heading=h.1',
      false,
      true,
    );
  }
  assert.equal(redirectPrevented, false);
  const docsRedirectRes = fireBeforeSend({
    url: 'https://docs.google.com/document/u/0/',
    method: 'GET',
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(docsRedirectRes.response, { cancel: true });
  assert.equal(currentUa, profile.userAgent);
  assert.deepEqual(loadUrlCalls, ['https://docs.google.com/document/u/0/#heading=h.1']);

  // 4. Direct POST -> 200 OK (OIDC response_mode=form_post on arbitrary path) preserves POST and
  //    restores Chrome UA via did-navigate without calling loadURL.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(currentUa, identity.GOOGLE_AUTH_USER_AGENT);
  for (const fn of listeners.get('will-navigate') ?? []) {
    fn({ isMainFrame: true, isSameDocument: false, preventDefault: () => { assert.fail('must not prevent POST'); } }, 'https://rp.example.com/oidc/callback', false, true);
  }
  const oidcPost = fireBeforeSend({
    url: 'https://rp.example.com/oidc/callback',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('code=xyz&state=123') }],
  });
  assert.equal(oidcPost.response?.cancel, undefined);
  assert.equal(oidcPost.response?.requestHeaders?.['User-Agent'], profile.userAgent);
  assert.equal(loadUrlCalls.length, 1);
  for (const fn of listeners.get('did-navigate') ?? []) {
    fn({}, 'https://rp.example.com/oidc/callback');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  assert.equal(loadUrlCalls.length, 1);

  // Repeating a second POST -> 200 OK to the exact same URL after re-entering Google Auth
  // must STILL restore Chrome UA via did-navigate.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(currentUa, identity.GOOGLE_AUTH_USER_AGENT);
  const oidcPost2 = fireBeforeSend({
    url: 'https://rp.example.com/oidc/callback',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('code=second') }],
  });
  assert.equal(oidcPost2.response?.cancel, undefined);
  for (const fn of listeners.get('did-navigate') ?? []) {
    fn({}, 'https://rp.example.com/oidc/callback');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);
  assert.equal(loadUrlCalls.length, 1);

  // 5. 307/308 POST redirect across boundary preserves POST on both hops without cancelling.
  identity.prepareWebContentsForUrl(fakeWc as never, 'https://accounts.google.com/ServiceLogin');
  assert.equal(currentUa, identity.GOOGLE_AUTH_USER_AGENT);
  const hop1 = fireBeforeSend({
    url: 'https://drive.google.com/accounts/SetSID',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('sid=1') }],
  });
  assert.equal(hop1.response?.cancel, undefined);
  assert.equal(hop1.response?.requestHeaders?.['User-Agent'], profile.userAgent);
  for (const fn of listeners.get('will-redirect') ?? []) {
    fn({ isMainFrame: true, isSameDocument: false, preventDefault: () => { assert.fail('must not prevent 307 POST'); } }, 'https://drive.google.com/accounts/CheckCookie', false, true);
  }
  const hop2 = fireBeforeSend({
    url: 'https://drive.google.com/accounts/CheckCookie',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('sid=1') }],
  });
  assert.equal(hop2.response?.cancel, undefined);
  assert.equal(hop2.response?.requestHeaders?.['User-Agent'], profile.userAgent);
  assert.equal(loadUrlCalls.length, 1);
  for (const fn of listeners.get('did-navigate') ?? []) {
    fn({}, 'https://drive.google.com/accounts/CheckCookie');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(currentUa, profile.userAgent);

  // 6. Arbitrary POST entering Google Auth (not matching /acs or /saml) is never cancelled
  //    and carries Google Auth HTTP headers with zero Sec-CH-UA*.
  const enterPost = fireBeforeSend({
    url: 'https://accounts.google.com/signin/v2/custom-post-endpoint',
    method: 'POST',
    uploadData: [{ bytes: Buffer.from('assertion=ok') }],
  });
  assert.equal(enterPost.response?.cancel, undefined);
  assert.equal(enterPost.response?.requestHeaders?.['User-Agent'], identity.GOOGLE_AUTH_USER_AGENT);
  assert.equal(enterPost.response?.requestHeaders?.['Sec-CH-UA'], undefined);
  assert.equal(loadUrlCalls.length, 1);

  // 7. Non-GET methods (HEAD/PUT) or GET with uploadData are never cancelled.
  for (const method of ['HEAD', 'PUT', 'PATCH', 'DELETE']) {
    const nonGet = fireBeforeSend({
      url: 'https://accounts.google.com/signin/non-get',
      method,
    });
    assert.equal(nonGet.response?.cancel, undefined);
  }
  const getWithBody = fireBeforeSend({
    url: 'https://accounts.google.com/signin/get-with-body',
    method: 'GET',
    uploadData: [{ bytes: Buffer.from('unexpected') }],
  });
  assert.equal(getWithBody.response?.cancel, undefined);
  assert.equal(loadUrlCalls.length, 1);
});
