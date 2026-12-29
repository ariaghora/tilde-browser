import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

const desktopDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const scriptsDir = path.join(desktopDir, 'scripts');
const buildDir = path.join(desktopDir, 'build');

test('Hardened Runtime entitlements plists are valid XML and include Chromium/Widevine keys', () => {
  const requiredKeys = [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.network.client',
  ];

  for (const fileName of ['entitlements.mac.plist', 'entitlements.mac.inherit.plist']) {
    const plistPath = path.join(buildDir, fileName);
    assert.equal(existsSync(plistPath), true, `${fileName} must exist`);
    const content = readFileSync(plistPath, 'utf8');
    for (const key of requiredKeys) {
      assert.ok(content.includes(`<key>${key}</key>`), `${fileName} must declare ${key}`);
    }
    if (process.platform === 'darwin') {
      execFileSync('plutil', ['-lint', plistPath], { stdio: 'pipe' });
    }
  }
});

test('macOS packaging, EVS signing, release, and DRM verification scripts pass bash syntax checks', () => {
  const scripts = [
    'build-ble-scanner.sh',
    'build-passkey-addon.sh',
    'build-translate-helper.sh',
    'package-mac.sh',
    'install-mac.sh',
    'evs-sign.sh',
    'release-mac.sh',
    'verify-drm.sh',
  ];
  for (const script of scripts) {
    const fullPath = path.join(scriptsDir, script);
    assert.equal(existsSync(fullPath), true, `${script} must exist`);
    execFileSync('bash', ['-n', fullPath], { stdio: 'pipe' });
  }
  const releaseTagScript = path.join(repoRoot, 'scripts', 'release-tag.sh');
  assert.equal(existsSync(releaseTagScript), true, 'scripts/release-tag.sh must exist');
  execFileSync('bash', ['-n', releaseTagScript], { stdio: 'pipe' });
});

test('package-mac.sh enables ATS NSAllowsLocalNetworking for loopback update handoff without relaxing external HTTPS', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'package-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('NSAppTransportSecurity:NSAllowsLocalNetworking'),
    'package-mac.sh must configure NSAppTransportSecurity:NSAllowsLocalNetworking',
  );
  assert.ok(
    scriptContent.includes('"NSAppTransportSecurity:NSAllowsLocalNetworking" "bool" "true"'),
    'package-mac.sh must set NSAllowsLocalNetworking to true',
  );
  assert.equal(
    /NSAllowsArbitraryLoads["']?\s+["']?bool["']?\s+["']?true/.test(scriptContent),
    false,
    'package-mac.sh must never set NSAllowsArbitraryLoads to true',
  );
});

test('package-mac.sh declares http/https URL schemes plus public.html and public.xhtml document types for macOS Default web browser registration', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'package-mac.sh'), 'utf8');
  const requiredEntries = [
    'Add :CFBundleURLTypes:0:CFBundleTypeRole string Viewer',
    'Add :CFBundleURLTypes:0:LSHandlerRank string Default',
    'Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string http',
    'Add :CFBundleURLTypes:0:CFBundleURLSchemes:1 string https',
    'Add :CFBundleDocumentTypes:0:CFBundleTypeName string HTML Document',
    'Add :CFBundleDocumentTypes:0:CFBundleTypeRole string Viewer',
    'Add :CFBundleDocumentTypes:0:LSHandlerRank string Default',
    'Add :CFBundleDocumentTypes:0:LSItemContentTypes:0 string public.html',
    'Add :CFBundleDocumentTypes:1:CFBundleTypeName string XHTML Document',
    'Add :CFBundleDocumentTypes:1:CFBundleTypeRole string Viewer',
    'Add :CFBundleDocumentTypes:1:LSHandlerRank string Default',
    'Add :CFBundleDocumentTypes:1:LSItemContentTypes:0 string public.xhtml',
  ];
  for (const entry of requiredEntries) {
    assert.ok(
      scriptContent.includes(entry),
      `package-mac.sh must include "${entry}" so macOS System Settings lists Tilde as a Default web browser`,
    );
  }
  assert.equal(
    scriptContent.includes('Add :CFBundleDocumentTypes:0:LSHandlerRank string Alternate'),
    false,
    'package-mac.sh must register HTML Document with LSHandlerRank Default rather than Alternate',
  );
});

test('release-mac.sh --dry-run sequences EVS VMP strictly before Apple codesign and notarization', () => {
  if (process.platform !== 'darwin') return;

  const output = execFileSync(
    'bash',
    [path.join(scriptsDir, 'release-mac.sh'), '--dry-run'],
    { encoding: 'utf8', env: { ...process.env } },
  );

  const stage1Idx = output.indexOf('Stage 1/7: Assemble Tilde.app');
  const evsIdx = output.indexOf('castlabs_evs.vmp sign-pkg');
  const codesignMainIdx = output.indexOf('entitlements.mac.plist');
  const codesignVerifyIdx = output.indexOf('codesign --verify --deep --strict');
  const dmgIdx = output.indexOf('--dmg-only');
  const notaryIdx = output.indexOf('xcrun notarytool submit');
  const stapleIdx = output.indexOf('xcrun stapler staple');
  const updateStageIdx = output.indexOf('Stage 6/7: Package Squirrel.Mac Update Assets');
  const updateZipIdx = output.indexOf('ditto -c -k --keepParent', updateStageIdx);
  const updateFeedIdx = output.indexOf('write & validate Squirrel.Mac JSON feed', updateStageIdx);
  const verifyDrmIdx = output.indexOf('verify-drm.sh');

  assert.ok(stage1Idx !== -1, 'expected Stage 1 assembly step');
  assert.ok(evsIdx > stage1Idx, 'EVS VMP signing must run after Stage 1 assembly');
  assert.ok(codesignMainIdx > evsIdx, 'Apple codesign must run AFTER EVS VMP signing');
  assert.ok(codesignVerifyIdx > codesignMainIdx, 'codesign verify must run after signing');
  assert.ok(dmgIdx > codesignVerifyIdx, 'DMG packaging must wrap the signed app bundle');
  assert.ok(notaryIdx > dmgIdx, 'notarytool submit must run after DMG packaging');
  assert.ok(stapleIdx > notaryIdx, 'stapler staple must run after notarytool submit');
  assert.ok(updateStageIdx > stapleIdx, 'Squirrel.Mac update assets stage must run AFTER Stage 5 stapling');
  assert.ok(updateZipIdx > updateStageIdx, 'Squirrel.Mac ditto .zip must run inside Stage 6');
  assert.ok(updateFeedIdx > updateZipIdx, 'Squirrel.Mac JSON feed generation must run after ditto .zip');
  assert.ok(verifyDrmIdx > updateFeedIdx, 'DRM verification must run after update asset packaging');
  assert.ok(output.includes('--no-adhoc'), 'signed release assembly must pass --no-adhoc');
  assert.ok(output.includes('--options runtime'), 'Apple codesign must enable Hardened Runtime');
});

test('package.json scripts expose packaging, release, and DRM verification commands', () => {
  const desktopPkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };

  for (const key of [
    'evs:sign',
    'package:mac',
    'package:mac:universal',
    'install:mac',
    'release:mac',
    'release:mac:unsigned',
    'release:mac:dry-run',
    'verify:drm',
    'verify:drm:dev',
  ]) {
    assert.ok(desktopPkg.scripts[key], `apps/desktop/package.json missing script "${key}"`);
  }

  for (const key of [
    'package:mac',
    'install:mac',
    'release:mac',
    'release:mac:unsigned',
    'release:tag',
    'verify:drm',
  ]) {
    assert.ok(rootPkg.scripts[key], `root package.json missing script "${key}"`);
  }

  assert.equal(existsSync(path.join(repoRoot, 'assets/icons/Tilde.icns')), true, 'Tilde.icns asset must exist');
  assert.equal(existsSync(path.join(repoRoot, 'docs/RELEASE-MACOS.md')), true, 'RELEASE-MACOS.md doc must exist');
  assert.ok(
    desktopPkg.scripts.start?.includes('tsc -p tsconfig.json') &&
      desktopPkg.scripts.start?.includes('electron'),
    'apps/desktop start script must compile TypeScript before launching Electron so stale dist/ JS is never run',
  );
  assert.ok(
    desktopPkg.scripts.smoke?.includes('tsc -p tsconfig.json') &&
      desktopPkg.scripts.smoke?.includes('--smoke-check'),
    'apps/desktop smoke script must compile TypeScript before launching Electron so stale dist/ JS is never run',
  );
});

test('install-mac.sh handles --help, --dry-run, and rejects invalid arguments with exit code 2', () => {
  const installScript = path.join(scriptsDir, 'install-mac.sh');

  const helpOutput = execFileSync('bash', [installScript, '--help'], { encoding: 'utf8' });
  assert.ok(helpOutput.includes('--dest'), 'help should document --dest');
  assert.ok(helpOutput.includes('--arch'), 'help should document --arch');
  assert.ok(helpOutput.includes('--signed'), 'help should document --signed');
  assert.ok(helpOutput.includes('--unsigned'), 'help should document --unsigned');
  assert.ok(helpOutput.includes('--credentials'), 'help should document --credentials');
  assert.ok(helpOutput.includes('--keychain-profile'), 'help should document --keychain-profile');
  assert.ok(helpOutput.includes('--app'), 'help should document --app');
  assert.ok(helpOutput.includes('--open'), 'help should document --open');
  assert.ok(helpOutput.includes('--no-quit'), 'help should document --no-quit');
  assert.ok(helpOutput.includes('--dry-run'), 'help should document --dry-run');

  assert.throws(
    () => execFileSync('bash', [installScript, '--not-a-real-flag'], { stdio: 'pipe' }),
    (err: unknown) => {
      const e = err as { status?: number; stderr?: Buffer };
      assert.equal(e.status, 2, 'unknown option must exit with status 2');
      assert.ok(
        String(e.stderr ?? '').includes('unknown option'),
        'stderr should mention unknown option',
      );
      return true;
    },
  );

  const conflictingFlagCases: Array<{ args: string[]; label: string }> = [
    { args: ['--unsigned', '--signed'], label: '--unsigned with --signed' },
    { args: ['--signed', '--unsigned'], label: '--signed with --unsigned' },
    { args: ['--unsigned', '--notarize'], label: '--unsigned with --notarize' },
    {
      args: ['--unsigned', '--credentials', '/tmp/fake-creds'],
      label: '--unsigned with --credentials',
    },
    {
      args: ['--unsigned', '--keychain-profile', 'fake-profile'],
      label: '--unsigned with --keychain-profile',
    },
  ];
  for (const { args, label } of conflictingFlagCases) {
    assert.throws(
      () => execFileSync('bash', [installScript, ...args], { stdio: 'pipe' }),
      (err: unknown) => {
        const e = err as { status?: number };
        assert.equal(e.status, 2, `${label} must exit with status 2`);
        return true;
      },
    );
  }

  if (process.platform !== 'darwin') return;

  const dryRunDefault = execFileSync('bash', [installScript, '--dry-run'], { encoding: 'utf8' });
  assert.ok(
    dryRunDefault.includes('release-mac.sh'),
    'default dry-run should invoke release-mac.sh (signed by default)',
  );
  assert.ok(dryRunDefault.includes('--no-dmg'), 'default dry-run should pass --no-dmg');
  assert.ok(
    dryRunDefault.includes('--skip-notarize'),
    'default dry-run should pass --skip-notarize unless --notarize is given',
  );
  assert.equal(dryRunDefault.includes('package-mac.sh'), false, 'default dry-run must not invoke package-mac.sh');
  assert.ok(dryRunDefault.includes('ditto'), 'dry-run should show ditto staging step');
  assert.ok(dryRunDefault.includes('com.apple.quarantine'), 'dry-run should show quarantine cleanup');
  assert.ok(dryRunDefault.includes('Dry-run complete'), 'dry-run should complete cleanly');
  assert.match(
    dryRunDefault,
    /^\s*Mode:\s+dry-run \(signed local release build\)$/m,
    'install-mac.sh Mode banner must never print literal -n',
  );

  const dryRunSigned = execFileSync('bash', [installScript, '--dry-run', '--signed'], {
    encoding: 'utf8',
  });
  assert.ok(dryRunSigned.includes('release-mac.sh'), '--signed dry-run should invoke release-mac.sh');
  assert.ok(
    dryRunSigned.includes('--skip-notarize'),
    '--signed dry-run should default to --skip-notarize',
  );

  const dryRunUnsigned = execFileSync('bash', [installScript, '--dry-run', '--unsigned'], {
    encoding: 'utf8',
  });
  assert.ok(dryRunUnsigned.includes('package-mac.sh'), '--unsigned dry-run should invoke package-mac.sh');
  assert.ok(dryRunUnsigned.includes('--no-dmg'), '--unsigned dry-run should pass --no-dmg');
  assert.equal(
    dryRunUnsigned.includes('release-mac.sh'),
    false,
    '--unsigned dry-run must not invoke release-mac.sh',
  );
  assert.ok(
    dryRunUnsigned.includes('Widevine') && dryRunUnsigned.includes('EVS VMP'),
    '--unsigned dry-run should warn about Widevine/EVS VMP signing',
  );

  const dryRunNotarized = execFileSync(
    'bash',
    [installScript, '--dry-run', '--notarize'],
    { encoding: 'utf8' },
  );
  assert.ok(
    dryRunNotarized.includes('release-mac.sh'),
    '--notarize dry-run should invoke release-mac.sh',
  );
  assert.equal(
    dryRunNotarized.includes('--skip-notarize'),
    false,
    '--notarize should not pass --skip-notarize',
  );

  const dryRunCreds = execFileSync(
    'bash',
    [installScript, '--dry-run', '--notarize', '--credentials', '/tmp/fake-creds'],
    { encoding: 'utf8' },
  );
  assert.ok(
    dryRunCreds.includes('--credentials /tmp/fake-creds'),
    '--credentials dry-run should forward --credentials to release-mac.sh',
  );
});

function createMockTildeApp(
  appDir: string,
  options: { version: string; markerText: string; extraFile?: string },
): void {
  const macosDir = path.join(appDir, 'Contents', 'MacOS');
  const resourcesDir = path.join(appDir, 'Contents', 'Resources');
  const fwVersionA = path.join(appDir, 'Contents', 'Frameworks', 'Mock.framework', 'Versions', 'A');
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });
  mkdirSync(fwVersionA, { recursive: true });

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Tilde</string>
  <key>CFBundleShortVersionString</key><string>${options.version}</string>
  <key>CFBundleVersion</key><string>${options.version}</string>
</dict>
</plist>
`;
  writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), plist, 'utf8');
  writeFileSync(path.join(macosDir, 'Tilde'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(resourcesDir, 'marker.txt'), options.markerText, 'utf8');
  if (options.extraFile) {
    writeFileSync(path.join(resourcesDir, options.extraFile), 'stale\n', 'utf8');
  }

  writeFileSync(path.join(fwVersionA, 'Mock'), 'mock-framework-binary\n', 'utf8');
  const fwRoot = path.join(appDir, 'Contents', 'Frameworks', 'Mock.framework');
  symlinkSync('A', path.join(fwRoot, 'Versions', 'Current'));
  symlinkSync('Versions/Current/Mock', path.join(fwRoot, 'Mock'));
}

test('install-mac.sh installs and atomically replaces mock Tilde.app while preserving symlinks', () => {
  if (process.platform !== 'darwin') return;

  const installScript = path.join(scriptsDir, 'install-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-install-test-'));
  const readonlyDest = path.join(tempRoot, 'readonly-dest');

  try {
    const sourceV1 = path.join(tempRoot, 'src-v1', 'Tilde.app');
    const sourceV2 = path.join(tempRoot, 'src-v2', 'Tilde.app');
    const destDir = path.join(tempRoot, 'Applications');
    mkdirSync(destDir, { recursive: true });

    createMockTildeApp(sourceV1, { version: '1.0.0', markerText: 'v1\n', extraFile: 'only-v1.txt' });
    createMockTildeApp(sourceV2, { version: '2.0.0', markerText: 'v2\n' });

    // 1. Fresh install into isolated temp destination
    const firstOut = execFileSync(
      'bash',
      [installScript, '--app', sourceV1, '--dest', destDir, '--no-quit'],
      { encoding: 'utf8' },
    );
    assert.ok(firstOut.includes('Installed Tilde.app'), 'should print install summary');
    assert.ok(firstOut.includes('1.0.0'), 'summary should include installed version');

    const installedApp = path.join(destDir, 'Tilde.app');
    assert.equal(readFileSync(path.join(installedApp, 'Contents/Resources/marker.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(path.join(installedApp, 'Contents/Resources/only-v1.txt')), true);

    const currentLink = path.join(installedApp, 'Contents/Frameworks/Mock.framework/Versions/Current');
    const topLink = path.join(installedApp, 'Contents/Frameworks/Mock.framework/Mock');
    assert.equal(lstatSync(currentLink).isSymbolicLink(), true, 'framework Versions/Current symlink must be preserved');
    assert.equal(readlinkSync(currentLink), 'A');
    assert.equal(lstatSync(topLink).isSymbolicLink(), true, 'framework top-level symlink must be preserved');
    assert.equal(readlinkSync(topLink), 'Versions/Current/Mock');

    assert.deepEqual(readdirSync(destDir), ['Tilde.app'], 'fresh install must leave no staging or backup leftovers');

    // 2. Atomic replacement over existing installed bundle
    const secondOut = execFileSync(
      'bash',
      [installScript, '--app', sourceV2, '--dest', destDir, '--no-quit'],
      { encoding: 'utf8' },
    );
    assert.ok(secondOut.includes('2.0.0'), 'summary should include updated version');
    assert.equal(readFileSync(path.join(installedApp, 'Contents/Resources/marker.txt'), 'utf8'), 'v2\n');
    assert.equal(
      existsSync(path.join(installedApp, 'Contents/Resources/only-v1.txt')),
      false,
      'files removed in new version must not remain after replacement',
    );
    assert.equal(lstatSync(currentLink).isSymbolicLink(), true, 'symlinks must stay preserved after replacement');
    assert.equal(readlinkSync(currentLink), 'A');
    assert.deepEqual(readdirSync(destDir), ['Tilde.app'], 'replacement must leave zero staging/backup leftovers');

    // 3. Non-writable destination fails cleanly with actionable hint (skip if running as root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      mkdirSync(readonlyDest, { recursive: true });
      chmodSync(readonlyDest, 0o555);
      assert.throws(
        () =>
          execFileSync(
            'bash',
            [installScript, '--app', sourceV2, '--dest', readonlyDest, '--no-quit'],
            { stdio: 'pipe' },
          ),
        (err: unknown) => {
          const e = err as { status?: number; stderr?: Buffer };
          assert.notEqual(e.status, 0);
          const stderr = String(e.stderr ?? '');
          assert.ok(stderr.includes('--dest ~/Applications'), 'error should suggest --dest ~/Applications');
          assert.ok(stderr.includes('sudo'), 'error should mention sudo');
          return true;
        },
      );
    }
  } finally {
    if (existsSync(readonlyDest)) {
      chmodSync(readonlyDest, 0o755);
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('evs-sign.sh resolves CASTLABS_EVS_PYTHON, python3, and uv fallback cleanly', () => {
  const evsScript = path.join(scriptsDir, 'evs-sign.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-evs-fallback-test-'));
  const binDir = path.join(tempRoot, 'bin');
  const targetApp = path.join(tempRoot, 'Tilde.app');
  const logFile = path.join(tempRoot, 'invocations.log');

  try {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(targetApp, { recursive: true });

    // Stub python3 without castlabs_evs
    const stubPython = path.join(binDir, 'python3');
    writeFileSync(stubPython, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    // Stub uv that succeeds for `uv run --with castlabs-evs python ...` and logs calls
    const stubUv = path.join(binDir, 'uv');
    writeFileSync(
      stubUv,
      `#!/bin/sh
echo "uv:$*" >> ${JSON.stringify(logFile)}
exit 0
`,
      { mode: 0o755 },
    );

    // Stub explicit CASTLABS_EVS_PYTHON that succeeds and logs calls
    const customPy = path.join(binDir, 'custom-python');
    writeFileSync(
      customPy,
      `#!/bin/sh
echo "custom:$*" >> ${JSON.stringify(logFile)}
exit 0
`,
      { mode: 0o755 },
    );

    const baseEnv = { ...process.env, PATH: `${binDir}:/usr/bin:/bin` };
    delete baseEnv.CASTLABS_EVS_PYTHON;

    // 1. Dry-run falls back to uv when python3 lacks castlabs_evs
    const dryOut = execFileSync('bash', [evsScript, '--dry-run', targetApp], {
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.ok(
      dryOut.includes('uv run --with castlabs-evs python -m castlabs_evs.vmp sign-pkg'),
      `expected uv fallback in dry-run output, got: ${dryOut}`,
    );

    // 2. Real sign + verify invokes uv fallback
    execFileSync('bash', [evsScript, targetApp], {
      encoding: 'utf8',
      env: baseEnv,
    });
    const uvLog = readFileSync(logFile, 'utf8');
    assert.ok(
      uvLog.includes(`uv:run --with castlabs-evs python -m castlabs_evs.vmp sign-pkg -H Tilde ${tempRoot}`),
      `expected uv sign-pkg call, got: ${uvLog}`,
    );
    assert.ok(
      uvLog.includes(`uv:run --with castlabs-evs python -m castlabs_evs.vmp verify-pkg -H Tilde ${tempRoot}`),
      `expected uv verify-pkg call, got: ${uvLog}`,
    );

    // 3. Explicit CASTLABS_EVS_PYTHON takes precedence over uv
    execFileSync('bash', [evsScript, '--verify-only', targetApp], {
      encoding: 'utf8',
      env: { ...baseEnv, CASTLABS_EVS_PYTHON: customPy },
    });
    const combinedLog = readFileSync(logFile, 'utf8');
    assert.ok(
      combinedLog.includes(`custom:-m castlabs_evs.vmp verify-pkg -H Tilde ${tempRoot}`),
      `expected explicit CASTLABS_EVS_PYTHON to override uv, got: ${combinedLog}`,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('release-mac.sh --credentials enforces 0600 permissions, supports shared credentials files and APPLE_PASSWORD alias, and keeps dry-run secret-safe', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-creds-test-'));

  const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempRoot, XDG_CONFIG_HOME: path.join(tempRoot, '.config') };
    for (const k of [
      'APPLE_SIGNING_IDENTITY',
      'CODESIGN_IDENTITY',
      'APPLE_TEAM_ID',
      'APPLE_ID',
      'APPLE_APP_PASSWORD',
      'APPLE_PASSWORD',
      'APPLE_NOTARY_PROFILE',
      'NOTARY_KEYCHAIN_PROFILE',
      'APPLE_API_KEY_ID',
      'APPLE_API_ISSUER',
      'APPLE_API_KEY_PATH',
      'APP_STORE_CONNECT_API_KEY_ID',
      'APP_STORE_CONNECT_API_ISSUER_ID',
      'APP_STORE_CONNECT_API_KEY_PATH',
      'TILDE_APPLE_CREDENTIALS',
    ]) {
      delete env[k];
    }
    return { ...env, ...extra };
  };

  try {
    const fakeKeyId = 'FAKEKEY9876';
    const fakeIssuer = '11111111-2222-3333-4444-555555555555';
    const fakeTeam = 'TESTTEAM99';
    const fakeName = 'Secret Example Person';
    const fakeProfile = 'secret-notary-profile';
    const fakeAppleId = 'secret-dev@example.invalid';
    const fakePassword = 'xxxx-yyyy-zzzz-wwww';

    const p8Dir = path.join(tempRoot, '.appstoreconnect', 'private_keys');
    mkdirSync(p8Dir, { recursive: true });
    const defaultP8 = path.join(p8Dir, `AuthKey_${fakeKeyId}.p8`);
    writeFileSync(defaultP8, '-----BEGIN PRIVATE KEY-----\nDUMMY\n-----END PRIVATE KEY-----\n', {
      mode: 0o600,
    });

    // 1. Insecure credentials file (0644) must be rejected
    const insecureCreds = path.join(tempRoot, 'insecure-creds');
    writeFileSync(
      insecureCreds,
      `APPLE_SIGNING_IDENTITY="Developer ID Application: ${fakeName} (${fakeTeam})"\nAPPLE_TEAM_ID=${fakeTeam}\n`,
      { mode: 0o644 },
    );
    assert.throws(
      () =>
        execFileSync('bash', [releaseScript, '--dry-run', '--credentials', insecureCreds], {
          stdio: 'pipe',
          env: cleanEnv(),
        }),
      (err: unknown) => {
        const e = err as { status?: number; stderr?: Buffer };
        assert.notEqual(e.status, 0);
        assert.ok(String(e.stderr ?? '').includes('insecure permissions'));
        return true;
      },
    );

    // 2. Valid 0600 external credentials file using default AuthKey_<KEY_ID>.p8 path
    const externalCreds = path.join(tempRoot, 'external-credentials');
    writeFileSync(
      externalCreds,
      [
        '# comment line',
        `export APPLE_SIGNING_IDENTITY="Developer ID Application: ${fakeName} (${fakeTeam})"`,
        `APPLE_TEAM_ID=${fakeTeam}`,
        `APP_STORE_CONNECT_API_KEY_ID=${fakeKeyId}`,
        `APP_STORE_CONNECT_API_ISSUER_ID=${fakeIssuer}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const externalDryOut = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--credentials', externalCreds],
      { encoding: 'utf8', env: cleanEnv() },
    );
    assert.match(
      externalDryOut,
      /^\s*Mode:\s+(dry-run|unsigned|signed-release|signed-local)$/m,
      'release-mac.sh Mode banner must match expected labels without literal -n',
    );
    assert.match(externalDryOut, /--key \\?<APPLE_API_KEY_PATH\\?>/);
    assert.match(externalDryOut, /--key-id \\?<APPLE_API_KEY_ID\\?>/);
    assert.match(externalDryOut, /--issuer \\?<APPLE_API_ISSUER\\?>/);
    assert.ok(externalDryOut.includes('spctl --assess --type execute'));
    for (const secret of [fakeKeyId, fakeIssuer, fakeTeam, fakeName]) {
      assert.equal(
        externalDryOut.includes(secret),
        false,
        `dry-run output must never leak credential value "${secret}"`,
      );
    }

    // 3. Insecure .p8 key (0644) must be rejected
    chmodSync(defaultP8, 0o644);
    assert.throws(
      () =>
        execFileSync('bash', [releaseScript, '--dry-run', '--credentials', externalCreds], {
          stdio: 'pipe',
          env: cleanEnv(),
        }),
      (err: unknown) => {
        const e = err as { status?: number; stderr?: Buffer };
        assert.notEqual(e.status, 0);
        assert.ok(String(e.stderr ?? '').includes('insecure permissions'));
        return true;
      },
    );
    chmodSync(defaultP8, 0o600);

    // 4. APPLE_PASSWORD alias works in credentials file and env vars without leaking values
    const passwordCreds = path.join(tempRoot, 'password-alias-creds');
    writeFileSync(
      passwordCreds,
      [
        `APPLE_SIGNING_IDENTITY="Developer ID Application: ${fakeName} (${fakeTeam})"`,
        `APPLE_TEAM_ID=${fakeTeam}`,
        `APPLE_ID=${fakeAppleId}`,
        `APPLE_PASSWORD=${fakePassword}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const passwordFileOut = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--credentials', passwordCreds],
      { encoding: 'utf8', env: cleanEnv() },
    );
    assert.equal(
      passwordFileOut.includes('Apple notarization credentials not set'),
      false,
      'APPLE_PASSWORD in credentials file should satisfy apple-id notarization auth',
    );
    assert.match(passwordFileOut, /--apple-id \\?<APPLE_ID\\?>/);
    assert.match(passwordFileOut, /--team-id \\?<APPLE_TEAM_ID\\?>/);
    assert.match(passwordFileOut, /--password \\?<APPLE_APP_PASSWORD\\?>/);
    for (const secret of [fakeAppleId, fakePassword, fakeTeam, fakeName]) {
      assert.equal(passwordFileOut.includes(secret), false, `must not leak "${secret}"`);
    }

    const passwordEnvOut = execFileSync('bash', [releaseScript, '--dry-run'], {
      encoding: 'utf8',
      env: cleanEnv({
        APPLE_SIGNING_IDENTITY: `Developer ID Application: ${fakeName} (${fakeTeam})`,
        APPLE_TEAM_ID: fakeTeam,
        APPLE_ID: fakeAppleId,
        APPLE_PASSWORD: fakePassword,
      }),
    });
    assert.equal(
      passwordEnvOut.includes('Apple notarization credentials not set'),
      false,
      'APPLE_PASSWORD in env should satisfy apple-id notarization auth',
    );
    assert.match(passwordEnvOut, /--apple-id \\?<APPLE_ID\\?>/);
    assert.match(passwordEnvOut, /--password \\?<APPLE_APP_PASSWORD\\?>/);
    for (const secret of [fakeAppleId, fakePassword, fakeTeam, fakeName]) {
      assert.equal(passwordEnvOut.includes(secret), false, `must not leak "${secret}"`);
    }

    // 5. Generic ${XDG_CONFIG_HOME}/apple-credentials fallback when tilde/apple-credentials is absent
    const xdgConfigDir = path.join(tempRoot, '.config');
    mkdirSync(xdgConfigDir, { recursive: true });
    const sharedFallbackCreds = path.join(xdgConfigDir, 'apple-credentials');
    writeFileSync(
      sharedFallbackCreds,
      [
        `APPLE_SIGNING_IDENTITY="Developer ID Application: ${fakeName} (${fakeTeam})"`,
        `APPLE_TEAM_ID=${fakeTeam}`,
        `APPLE_ID=${fakeAppleId}`,
        `APPLE_PASSWORD=${fakePassword}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const fallbackDryOut = execFileSync('bash', [releaseScript, '--dry-run'], {
      encoding: 'utf8',
      env: cleanEnv(),
    });
    assert.ok(
      fallbackDryOut.includes(`Loaded Apple credentials from ${sharedFallbackCreds}`),
      'should fall back to ${XDG_CONFIG_HOME}/apple-credentials when tilde/apple-credentials is absent',
    );
    assert.equal(fallbackDryOut.includes('Apple notarization credentials not set'), false);
    for (const secret of [fakeAppleId, fakePassword, fakeTeam, fakeName]) {
      assert.equal(fallbackDryOut.includes(secret), false, `must not leak "${secret}"`);
    }

    // 6. Auto-loaded ${XDG_CONFIG_HOME}/tilde/apple-credentials takes precedence over shared fallback
    const tildeConfigDir = path.join(tempRoot, '.config', 'tilde');
    mkdirSync(tildeConfigDir, { recursive: true });
    const autoCreds = path.join(tildeConfigDir, 'apple-credentials');
    writeFileSync(
      autoCreds,
      [
        `APPLE_SIGNING_IDENTITY="Developer ID Application: ${fakeName} (${fakeTeam})"`,
        `APPLE_TEAM_ID=${fakeTeam}`,
        `NOTARY_KEYCHAIN_PROFILE=${fakeProfile}`,
      ].join('\n') + '\n',
      { mode: 0o400 },
    );
    const autoDryOut = execFileSync('bash', [releaseScript, '--dry-run'], {
      encoding: 'utf8',
      env: cleanEnv(),
    });
    assert.ok(
      autoDryOut.includes(`Loaded Apple credentials from ${autoCreds}`),
      'tilde/apple-credentials must take precedence over shared apple-credentials',
    );
    assert.match(autoDryOut, /--keychain-profile \\?<NOTARY_KEYCHAIN_PROFILE\\?>/);
    assert.equal(autoDryOut.includes(fakeProfile), false, 'dry-run must not leak profile name');
    assert.equal(autoDryOut.includes(fakeName), false, 'dry-run must not leak signing identity');

    // 7. Non-dry-run Mode banner renders clean signed-release / signed-local labels (never -n)
    rmSync(autoCreds);
    rmSync(sharedFallbackCreds);
    for (const { args, expectedMode } of [
      { args: [], expectedMode: 'signed-release' },
      { args: ['--skip-notarize'], expectedMode: 'signed-local' },
    ]) {
      assert.throws(
        () =>
          execFileSync('bash', [releaseScript, ...args], {
            encoding: 'utf8',
            stdio: 'pipe',
            env: cleanEnv({
              APPLE_SIGNING_IDENTITY: `Developer ID Application: ${fakeName} (${fakeTeam})`,
              APPLE_TEAM_ID: fakeTeam,
            }),
          }),
        (err: unknown) => {
          const e = err as { status?: number; stdout?: string | Buffer };
          assert.notEqual(e.status, 0);
          const stdout = String(e.stdout ?? '');
          assert.match(
            stdout,
            new RegExp(`^\\s*Mode:\\s+${expectedMode}$`, 'm'),
            `expected clean Mode: ${expectedMode} without -n, got:\n${stdout}`,
          );
          assert.equal(stdout.includes('Mode:         -n'), false);
          return true;
        },
      );
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MIT LICENSE and workspace package.json license metadata are declared consistently', () => {
  const licensePath = path.join(repoRoot, 'LICENSE');
  assert.equal(existsSync(licensePath), true, 'root LICENSE file must exist');
  const licenseText = readFileSync(licensePath, 'utf8');
  assert.ok(licenseText.includes('MIT License'), 'LICENSE must be the MIT License');
  assert.ok(
    licenseText.includes('Copyright (c) 2026 Aria Ghora Prabono'),
    'LICENSE must include the copyright holder notice',
  );
  assert.ok(
    licenseText.includes('Permission is hereby granted, free of charge'),
    'LICENSE must include standard MIT license text',
  );

  const packageJsonPaths = [
    'package.json',
    'apps/desktop/package.json',
    'packages/tiling-core/package.json',
    'packages/ui/package.json',
  ];
  for (const relPath of packageJsonPaths) {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, relPath), 'utf8')) as {
      license?: string;
    };
    assert.equal(pkg.license, 'MIT', `${relPath} must declare "license": "MIT"`);
  }

  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.ok(readme.includes('[MIT License](LICENSE)'), 'README.md must link to the MIT LICENSE');
});

test('GitHub Actions macOS release workflow triggers, cleans up, and uses only documented secrets', () => {
  const workflowPath = path.join(repoRoot, '.github/workflows/release-mac.yml');
  assert.equal(existsSync(workflowPath), true, '.github/workflows/release-mac.yml must exist');
  const workflow = readFileSync(workflowPath, 'utf8');

  assert.match(workflow, /tags:\s*\n\s*-\s*['"]?v\*['"]?/, 'workflow must trigger on v* tag pushes');
  assert.ok(workflow.includes('workflow_dispatch:'), 'workflow must support manual workflow_dispatch');
  assert.match(workflow, /default:\s*['"]?arm64['"]?/, 'workflow_dispatch arch default must be arm64');
  assert.ok(workflow.includes('- arm64') && workflow.includes('- x64') && workflow.includes('- universal'), 'workflow must expose arm64, x64, and universal arch options');
  assert.ok(workflow.includes('runs-on: macos-15'), 'workflow must run on macos-15');
  assert.ok(workflow.includes('contents: write'), 'workflow must request contents: write permission');
  assert.ok(
    workflow.includes('bash apps/desktop/scripts/release-mac.sh') && workflow.includes('--no-sandbox'),
    'workflow must run release-mac.sh with --no-sandbox',
  );
  assert.ok(
    workflow.includes('--update-repo "${{ github.repository }}"'),
    'workflow must pass --update-repo "${{ github.repository }}" to release-mac.sh',
  );
  assert.ok(
    workflow.includes('SHA256SUMS-${ARCH}.txt') && workflow.includes('shasum -a 256 "${DMG_NAME}" "${ZIP_NAME}"'),
    'workflow must include both DMG and ZIP in SHA256SUMS-<arch>.txt',
  );
  assert.ok(workflow.includes('SHA256SUMS.txt'), 'workflow must generate SHA256SUMS.txt');
  assert.ok(
    workflow.includes('apps/desktop/release/${{ steps.meta.outputs.zip_name }}') &&
      workflow.includes('apps/desktop/release/releases-*.json'),
    'workflow must upload Squirrel.Mac .zip and releases-*.json artifacts',
  );
  assert.ok(
    workflow.includes('FEED_FILES=(apps/desktop/release/releases-*.json)') &&
      workflow.includes('gh release upload "${TAG}" "${UPLOAD_FILES[@]}" --clobber') &&
      workflow.includes('gh release create "${TAG}" "${UPLOAD_FILES[@]}"'),
    'workflow must attach .zip and releases-*.json to GitHub Releases',
  );
  assert.ok(
    workflow.includes('if: always()') && workflow.includes('security delete-keychain'),
    'workflow must clean up temporary keychain and secret files with if: always()',
  );

  const allowedSecrets = new Set([
    'GITHUB_TOKEN',
    'APPLE_CERTIFICATE_P12_B64',
    'APPLE_CERTIFICATE_PASSWORD',
    'APPLE_SIGNING_IDENTITY',
    'APPLE_TEAM_ID',
    'APP_STORE_CONNECT_API_KEY_ID',
    'APP_STORE_CONNECT_API_ISSUER_ID',
    'APP_STORE_CONNECT_API_KEY_P8_B64',
    'APPLE_PROVISIONING_PROFILE_BASE64',
    'EVS_CONFIG_B64',
    'EVS_ACCOUNT_NAME',
    'EVS_PASSWD',
  ]);

  const referencedSecrets = new Set<string>();
  for (const match of workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)) {
    referencedSecrets.add(match[1]);
  }

  assert.ok(referencedSecrets.size > 0, 'workflow must reference release secrets');
  for (const secretName of referencedSecrets) {
    assert.ok(
      allowedSecrets.has(secretName),
      `workflow references undocumented secret "${secretName}"`,
    );
  }

  const releaseDoc = readFileSync(path.join(repoRoot, 'docs/RELEASE-MACOS.md'), 'utf8');
  for (const secretName of referencedSecrets) {
    if (secretName === 'GITHUB_TOKEN') continue;
    assert.ok(
      releaseDoc.includes(`\`${secretName}\``),
      `docs/RELEASE-MACOS.md must document secret "${secretName}"`,
    );
  }
});

test('release-mac.sh --dry-run supports --keychain without leaking the keychain path', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const fakeKeychain = '/tmp/secret-ci-runner/tilde-signing.keychain-db';
  const output = execFileSync(
    'bash',
    [releaseScript, '--dry-run', '--keychain', fakeKeychain],
    { encoding: 'utf8', env: { ...process.env } },
  );

  assert.ok(
    output.includes('codesign --keychain "<APPLE_KEYCHAIN_PATH>" --force --timestamp --options runtime'),
    'dry-run should show redacted --keychain flag on codesign commands',
  );
  assert.equal(output.includes(fakeKeychain), false, 'dry-run must not echo raw keychain path');
});

test('scripts/release-tag.sh enforces strict incremental semver, syncs manifests, and pushes atomically in an isolated git repo', () => {
  const releaseTagScript = path.join(repoRoot, 'scripts', 'release-tag.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-release-tag-test-'));
  const bareRemote = path.join(tempRoot, 'origin.git');
  const workRepo = path.join(tempRoot, 'work');

  const manifestPaths = [
    'package.json',
    'apps/desktop/package.json',
    'packages/tiling-core/package.json',
    'packages/ui/package.json',
  ];

  const git = (cwd: string, args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  const runReleaseTag = (args: string[], cwd = workRepo): string =>
    execFileSync('bash', [releaseTagScript, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });

  const expectReleaseTagFail = (
    args: string[],
    expectedStderr: RegExp,
    expectedStatus?: number,
    cwd = workRepo,
  ): void => {
    assert.throws(
      () =>
        execFileSync('bash', [releaseTagScript, ...args], {
          cwd,
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      (err: unknown) => {
        const e = err as { status?: number; stderr?: string | Buffer };
        assert.notEqual(e.status, 0, `expected non-zero exit for args: ${args.join(' ')}`);
        if (expectedStatus !== undefined) {
          assert.equal(
            e.status,
            expectedStatus,
            `expected exit ${expectedStatus} for args: ${args.join(' ')}, got ${e.status}; stderr=${String(e.stderr ?? '')}`,
          );
        }
        const stderr = String(e.stderr ?? '');
        assert.match(
          stderr,
          expectedStderr,
          `stderr did not match ${expectedStderr} for args [${args.join(' ')}]:\n${stderr}`,
        );
        return true;
      },
    );
  };

  const readAllManifestVersions = (): Record<string, string> => {
    const versions: Record<string, string> = {};
    for (const rel of manifestPaths) {
      const parsed = JSON.parse(readFileSync(path.join(workRepo, rel), 'utf8')) as {
        version: string;
      };
      versions[rel] = parsed.version;
    }
    return versions;
  };

  const assertAllManifestVersions = (expected: string): void => {
    const versions = readAllManifestVersions();
    for (const rel of manifestPaths) {
      assert.equal(versions[rel], expected, `${rel} must have version ${expected}`);
    }
  };

  const remoteTagNames = (): string[] => {
    const out = git(bareRemote, ['tag', '-l']);
    return out ? out.split('\n').sort() : [];
  };

  const localTagNames = (): string[] => {
    const out = git(workRepo, ['tag', '-l']);
    return out ? out.split('\n').sort() : [];
  };

  try {
    // 1. --help exits 0 and documents usage
    const helpOut = runReleaseTag(['--help'], tempRoot);
    assert.ok(helpOut.includes('--current'), 'help must document --current');
    assert.ok(helpOut.includes('--pre'), 'help must document --pre');
    assert.ok(helpOut.includes('--remote'), 'help must document --remote');
    assert.ok(helpOut.includes('--dry-run'), 'help must document --dry-run');
    assert.ok(helpOut.includes('--no-push'), 'help must document --no-push');
    assert.ok(helpOut.includes('--no-fetch'), 'help must document --no-fetch');
    assert.ok(helpOut.includes('--yes'), 'help must document --yes');
    assert.ok(helpOut.includes('--message'), 'help must document --message');

    // Set up isolated bare remote + working repository with all 4 manifests
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(workRepo, { recursive: true });
    git(bareRemote, ['init', '--bare']);
    git(workRepo, ['init']);
    git(workRepo, ['checkout', '-b', 'main']);
    git(workRepo, ['config', 'user.name', 'Tilde Release Test']);
    git(workRepo, ['config', 'user.email', 'release-test@example.invalid']);
    git(workRepo, ['config', 'commit.gpgsign', 'false']);
    git(workRepo, ['config', 'tag.gpgsign', 'false']);
    git(workRepo, ['remote', 'add', 'origin', bareRemote]);

    for (const rel of manifestPaths) {
      const fullPath = path.join(workRepo, rel);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      const pkgName = rel === 'package.json' ? 'tilde' : rel.replace('/package.json', '');
      writeFileSync(
        fullPath,
        `${JSON.stringify({ name: pkgName, version: '0.1.0', private: true }, null, 2)}\n`,
        'utf8',
      );
    }
    git(workRepo, ['add', '.']);
    git(workRepo, ['commit', '-m', 'chore: initial workspace']);
    git(workRepo, ['push', '-u', 'origin', 'main']);

    const initialHead = git(workRepo, ['rev-parse', 'HEAD']);
    const initialCommitCount = Number(git(workRepo, ['rev-list', '--count', 'HEAD']));

    // 2. --dry-run makes zero edits, zero commits, zero local tags, zero remote pushes
    const dryOut = runReleaseTag(['--dry-run', 'patch']);
    assert.ok(dryOut.includes('Mode:             dry-run'), 'dry-run must report dry-run mode');
    assert.ok(dryOut.includes('Target version:   0.1.1 (stable)'), 'dry-run must print target version');
    assert.ok(dryOut.includes('Target tag:       v0.1.1'), 'dry-run must print target tag');
    assert.ok(dryOut.includes('chore(release): v0.1.1'), 'dry-run must print planned commit message');
    assert.ok(
      dryOut.includes('git push --atomic origin refs/heads/main refs/tags/v0.1.1'),
      'dry-run must print exact atomic push command',
    );
    assertAllManifestVersions('0.1.0');
    assert.equal(git(workRepo, ['rev-parse', 'HEAD']), initialHead, 'dry-run must not commit');
    assert.deepEqual(localTagNames(), [], 'dry-run must not create local tags');
    assert.deepEqual(remoteTagNames(), [], 'dry-run must not push remote tags');
    assert.equal(git(workRepo, ['status', '--porcelain']), '', 'dry-run must leave working tree clean');

    // Non-TTY without --yes or --dry-run must fail cleanly
    expectReleaseTagFail(['--current'], /interactive confirmation requires a TTY/i, 2);

    // 3. Initial release --current --yes tags v0.1.0 without an unnecessary bump commit and pushes to origin
    const initialOut = runReleaseTag(['--current', '--yes']);
    assert.ok(initialOut.includes('Release v0.1.0 complete.'), 'initial --current should succeed');
    assert.equal(
      Number(git(workRepo, ['rev-list', '--count', 'HEAD'])),
      initialCommitCount,
      '--current must not create an unnecessary commit when manifests already match',
    );
    assert.equal(git(workRepo, ['rev-parse', 'HEAD']), initialHead);
    assert.equal(git(workRepo, ['cat-file', '-t', 'v0.1.0']), 'tag', 'v0.1.0 must be an annotated tag');
    assert.equal(
      git(workRepo, ['for-each-ref', '--format=%(contents:subject)', 'refs/tags/v0.1.0']),
      'Release v0.1.0',
    );
    assert.deepEqual(localTagNames(), ['v0.1.0']);
    assert.deepEqual(remoteTagNames(), ['v0.1.0']);
    assert.equal(git(bareRemote, ['rev-parse', 'refs/heads/main']), initialHead);

    // 4. Relative increments: patch, minor, major, prerelease, prerelease switch, explicit promote
    // patch: 0.1.0 -> 0.1.1
    runReleaseTag(['patch', '--yes']);
    assertAllManifestVersions('0.1.1');
    assert.equal(git(workRepo, ['log', '-1', '--pretty=%s']), 'chore(release): v0.1.1');
    assert.equal(git(bareRemote, ['rev-parse', 'refs/heads/main']), git(workRepo, ['rev-parse', 'HEAD']));
    assert.ok(remoteTagNames().includes('v0.1.1'));

    // minor: 0.1.1 -> 0.2.0
    runReleaseTag(['minor', '--yes']);
    assertAllManifestVersions('0.2.0');
    assert.equal(git(workRepo, ['log', '-1', '--pretty=%s']), 'chore(release): v0.2.0');
    assert.ok(remoteTagNames().includes('v0.2.0'));

    // major: 0.2.0 -> 1.0.0 (also verify custom --message)
    runReleaseTag(['major', '--yes', '--message', 'First major release']);
    assertAllManifestVersions('1.0.0');
    assert.equal(
      git(workRepo, ['for-each-ref', '--format=%(contents:subject)', 'refs/tags/v1.0.0']),
      'First major release',
    );
    assert.ok(remoteTagNames().includes('v1.0.0'));

    // patch --pre beta: 1.0.0 -> 1.0.1-beta.1
    const beta1Out = runReleaseTag(['patch', '--pre', 'beta', '--yes']);
    assert.ok(beta1Out.includes('Target version:   1.0.1-beta.1 (prerelease)'));
    assertAllManifestVersions('1.0.1-beta.1');
    assert.ok(remoteTagNames().includes('v1.0.1-beta.1'));

    // prerelease: 1.0.1-beta.1 -> 1.0.1-beta.2
    runReleaseTag(['prerelease', '--yes']);
    assertAllManifestVersions('1.0.1-beta.2');
    assert.ok(remoteTagNames().includes('v1.0.1-beta.2'));

    // prerelease --pre rc: 1.0.1-beta.2 -> 1.0.1-rc.1
    runReleaseTag(['prerelease', '--pre', 'rc', '--yes']);
    assertAllManifestVersions('1.0.1-rc.1');
    assert.ok(remoteTagNames().includes('v1.0.1-rc.1'));

    // explicit 1.0.1 promotes cleanly from 1.0.1-rc.1
    runReleaseTag(['1.0.1', '--yes']);
    assertAllManifestVersions('1.0.1');
    assert.equal(git(workRepo, ['log', '-1', '--pretty=%s']), 'chore(release): v1.0.1');
    assert.ok(remoteTagNames().includes('v1.0.1'));

    // Verify trailing newline preserved on all 4 manifests
    for (const rel of manifestPaths) {
      const raw = readFileSync(path.join(workRepo, rel), 'utf8');
      assert.equal(raw.endsWith('\n'), true, `${rel} must preserve trailing newline`);
    }

    // Snapshot repo & remote state before rejection suite
    const headBeforeRejections = git(workRepo, ['rev-parse', 'HEAD']);
    const remoteHeadBeforeRejections = git(bareRemote, ['rev-parse', 'refs/heads/main']);
    const localTagsBeforeRejections = localTagNames();
    const remoteTagsBeforeRejections = remoteTagNames();

    const assertStateUntouched = (label: string): void => {
      assertAllManifestVersions('1.0.1');
      assert.equal(git(workRepo, ['rev-parse', 'HEAD']), headBeforeRejections, `${label}: local HEAD mutated`);
      assert.equal(
        git(bareRemote, ['rev-parse', 'refs/heads/main']),
        remoteHeadBeforeRejections,
        `${label}: remote HEAD mutated`,
      );
      assert.deepEqual(localTagNames(), localTagsBeforeRejections, `${label}: local tags mutated`);
      assert.deepEqual(remoteTagNames(), remoteTagsBeforeRejections, `${label}: remote tags mutated`);
    };

    // 5. Strict incremental rejections
    // Same version as latest tag (1.0.1) and --current
    expectReleaseTagFail(['1.0.1', '--yes'], /already exists/, 2);
    assertStateUntouched('same version 1.0.1');

    expectReleaseTagFail(['v1.0.1', '--yes'], /already exists/, 2);
    assertStateUntouched('same version v1.0.1');

    expectReleaseTagFail(['--current', '--yes'], /already exists/, 2);
    assertStateUntouched('--current after tagged');

    // Lower version / downgrade
    expectReleaseTagFail(['1.0.0', '--yes'], /already exists|lower than/, 2);
    assertStateUntouched('downgrade 1.0.0');

    expectReleaseTagFail(['0.9.9', '--yes'], /lower than highest existing tag 'v1\.0\.1'/, 2);
    assertStateUntouched('downgrade 0.9.9');

    // Prerelease of already-released version (1.0.1-rc.2 after v1.0.1)
    expectReleaseTagFail(['1.0.1-rc.1', '--yes'], /already exists|lower than/, 2);
    assertStateUntouched('prerelease 1.0.1-rc.1 after v1.0.1');

    expectReleaseTagFail(
      ['1.0.1-rc.2', '--yes'],
      /lower than highest existing tag 'v1\.0\.1'/,
      2,
    );
    assertStateUntouched('prerelease 1.0.1-rc.2 after v1.0.1');

    // Invalid semver targets
    for (const invalidTarget of ['foo', '1.2', '01.2.3', '1.0.2+build.1', '1.0.2-']) {
      expectReleaseTagFail([invalidTarget, '--yes'], /invalid SemVer 2\.0\.0 target/, 2);
      assertStateUntouched(`invalid target ${invalidTarget}`);
    }

    // Dirty working tree (untracked file & modified tracked file)
    const dirtyFile = path.join(workRepo, 'untracked-dirty.tmp');
    writeFileSync(dirtyFile, 'dirty\n', 'utf8');
    expectReleaseTagFail(['patch', '--yes'], /working tree or index is dirty/);
    rmSync(dirtyFile);
    assertStateUntouched('dirty working tree');

    // Detached HEAD
    git(workRepo, ['checkout', '--detach', 'HEAD']);
    expectReleaseTagFail(['patch', '--yes'], /detached HEAD is not allowed/);
    git(workRepo, ['checkout', 'main']);
    assertStateUntouched('detached HEAD');

    // Tag already exists on remote (origin) even if missing locally
    git(bareRemote, ['tag', 'v1.0.2', remoteHeadBeforeRejections]);
    assert.equal(localTagNames().includes('v1.0.2'), false, 'v1.0.2 should only exist on remote');
    assert.equal(remoteTagNames().includes('v1.0.2'), true, 'v1.0.2 should exist on bare remote');

    expectReleaseTagFail(
      ['1.0.2', '--yes'],
      /tag 'v1\.0\.2' already exists on remote 'origin'/,
      2,
    );
    assert.equal(git(workRepo, ['rev-parse', 'HEAD']), headBeforeRejections);
    assert.deepEqual(localTagNames(), localTagsBeforeRejections);

    // Relative bump when remote tag v1.0.2 is ahead of local package.json (1.0.1) moves strictly forward to 1.0.3
    const aheadDryOut = runReleaseTag(['--dry-run', 'patch']);
    assert.ok(
      aheadDryOut.includes("Highest v* tag:   v1.0.2 (remote 'origin')"),
      `expected remote tag v1.0.2 to be detected, got:\n${aheadDryOut}`,
    );
    assert.ok(
      aheadDryOut.includes('Target version:   1.0.3 (stable)'),
      `expected patch bump to advance past remote tag v1.0.2 to 1.0.3, got:\n${aheadDryOut}`,
    );

    // --no-push creates local commit + annotated tag without pushing to remote
    const remoteHeadBeforeNoPush = git(bareRemote, ['rev-parse', 'refs/heads/main']);
    runReleaseTag(['patch', '--no-push', '--yes']);
    assertAllManifestVersions('1.0.3');
    assert.ok(localTagNames().includes('v1.0.3'), '--no-push must create local tag v1.0.3');
    assert.equal(remoteTagNames().includes('v1.0.3'), false, '--no-push must not push tag to remote');
    assert.equal(
      git(bareRemote, ['rev-parse', 'refs/heads/main']),
      remoteHeadBeforeNoPush,
      '--no-push must not push branch to remote',
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('release-mac.sh --dry-run plans Squirrel.Mac update assets across arm64, x64, universal, --no-dmg, --no-update-assets, and --update-repo', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-update-dryrun-test-'));
  const outDir = path.join(tempRoot, 'out');

  try {
    // 1. arm64 default repo
    const arm64Out = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--arch', 'arm64', '--version', '1.4.0', '--out-dir', outDir],
      { encoding: 'utf8', env: { ...process.env, TILDE_GITHUB_REPO: '' } },
    );
    assert.ok(arm64Out.includes('Tilde-1.4.0-arm64.zip'), 'arm64 dry-run should plan arm64 update zip');
    assert.ok(arm64Out.includes('releases-arm64.json'), 'arm64 dry-run should plan releases-arm64.json');
    assert.equal(arm64Out.includes('releases-x64.json'), false, 'arm64 dry-run must not emit releases-x64.json');
    assert.equal(
      arm64Out.includes('releases-universal.json'),
      false,
      'arm64 dry-run must not emit releases-universal.json',
    );
    assert.ok(
      arm64Out.includes('https://github.com/ariaghora/tilde-browser/releases/download/v1.4.0/Tilde-1.4.0-arm64.zip'),
      'arm64 dry-run should use default ariaghora/tilde-browser update URL',
    );

    // 2. x64 with custom --update-repo
    const x64Out = execFileSync(
      'bash',
      [
        releaseScript,
        '--dry-run',
        '--arch',
        'x64',
        '--version',
        '1.4.0',
        '--update-repo',
        'acme-org/tilde-fork',
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8', env: { ...process.env } },
    );
    assert.ok(x64Out.includes('Tilde-1.4.0-x64.zip'), 'x64 dry-run should plan x64 update zip');
    assert.ok(x64Out.includes('releases-x64.json'), 'x64 dry-run should plan releases-x64.json');
    assert.equal(x64Out.includes('releases-arm64.json'), false, 'x64 dry-run must not emit releases-arm64.json');
    assert.ok(
      x64Out.includes('https://github.com/acme-org/tilde-fork/releases/download/v1.4.0/Tilde-1.4.0-x64.zip'),
      'x64 dry-run should use custom --update-repo URL',
    );

    // 3. universal emits universal, arm64, and x64 feeds all pointing to universal zip
    const universalOut = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--arch', 'universal', '--version', '2.0.0', '--out-dir', outDir],
      { encoding: 'utf8', env: { ...process.env, TILDE_GITHUB_REPO: '' } },
    );
    assert.ok(universalOut.includes('Tilde-2.0.0-universal.zip'), 'universal dry-run should plan universal zip');
    for (const feedName of ['releases-universal.json', 'releases-arm64.json', 'releases-x64.json']) {
      assert.ok(
        universalOut.includes(feedName),
        `universal dry-run must plan ${feedName}`,
      );
    }
    assert.ok(
      universalOut.includes(
        'https://github.com/ariaghora/tilde-browser/releases/download/v2.0.0/Tilde-2.0.0-universal.zip',
      ),
      'universal feeds must point to universal zip URL',
    );

    // 4. --no-dmg skips update assets by default (keeps install-mac.sh fast)
    const noDmgOut = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--arch', 'arm64', '--version', '1.4.0', '--no-dmg', '--out-dir', outDir],
      { encoding: 'utf8', env: { ...process.env } },
    );
    assert.ok(
      noDmgOut.includes('Stage 6/7: Package Squirrel.Mac Update Assets (skipped via --no-dmg'),
      '--no-dmg must skip update assets by default',
    );
    assert.equal(noDmgOut.includes('releases-arm64.json'), false, '--no-dmg must not plan feed JSON by default');
    assert.equal(noDmgOut.includes('Tilde-1.4.0-arm64.zip'), false, '--no-dmg must not plan update zip by default');

    // 5. --no-dmg --update-assets explicitly builds update assets without DMG
    const noDmgWithUpdateOut = execFileSync(
      'bash',
      [
        releaseScript,
        '--dry-run',
        '--arch',
        'arm64',
        '--version',
        '1.4.0',
        '--no-dmg',
        '--update-assets',
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8', env: { ...process.env } },
    );
    assert.ok(
      noDmgWithUpdateOut.includes('Stage 4/7: Package DMG (skipped via --no-dmg)'),
      'DMG should remain skipped with --no-dmg --update-assets',
    );
    assert.ok(
      noDmgWithUpdateOut.includes('Stage 6/7: Package Squirrel.Mac Update Assets (Tilde-1.4.0-arm64.zip)'),
      '--update-assets must enable update assets even with --no-dmg',
    );
    assert.ok(noDmgWithUpdateOut.includes('releases-arm64.json'));

    // 6. --no-update-assets opts out while keeping DMG enabled
    const noUpdateAssetsOut = execFileSync(
      'bash',
      [
        releaseScript,
        '--dry-run',
        '--arch',
        'arm64',
        '--version',
        '1.4.0',
        '--no-update-assets',
        '--out-dir',
        outDir,
      ],
      { encoding: 'utf8', env: { ...process.env } },
    );
    assert.ok(
      noUpdateAssetsOut.includes('Stage 4/7: Package DMG ('),
      '--no-update-assets must keep DMG creation enabled',
    );
    assert.ok(
      noUpdateAssetsOut.includes('Stage 6/7: Package Squirrel.Mac Update Assets (skipped via --no-update-assets)'),
      '--no-update-assets must skip Stage 6 update assets',
    );
    assert.equal(noUpdateAssetsOut.includes('releases-arm64.json'), false);

    // 7. Dry-run writes zero files
    assert.equal(existsSync(outDir), false, '--dry-run must not create outDir or write feed/zip files');

    // 8. Invalid flags fail with exit status 2
    for (const badArgs of [
      ['--dry-run', '--update-repo', 'invalid-repo-format'],
      ['--dry-run', '--update-assets', '--no-update-assets'],
      ['--dry-run', '--update-assets-only', '--no-update-assets'],
      ['--dry-run', '--release-notes', 'inline', '--release-notes-file', '/tmp/notes.txt'],
    ]) {
      assert.throws(
        () => execFileSync('bash', [releaseScript, ...badArgs], { stdio: 'pipe' }),
        (err: unknown) => {
          const e = err as { status?: number };
          assert.equal(e.status, 2, `args [${badArgs.join(' ')}] must exit with status 2`);
          return true;
        },
      );
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('release-mac.sh generates valid Squirrel.Mac ditto .zip archives and static JSON feeds for arm64 and universal', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-update-assets-test-'));

  interface SquirrelFeed {
    currentRelease: string;
    releases: Array<{
      version: string;
      updateTo: {
        version: string;
        pub_date: string;
        notes: string;
        name: string;
        url: string;
      };
    }>;
  }

  try {
    const mockApp = path.join(tempRoot, 'src', 'Tilde.app');
    createMockTildeApp(mockApp, { version: '1.2.3', markerText: 'release-marker\n' });

    // 1. arm64 with inline --release-notes and custom --update-repo
    const arm64OutDir = path.join(tempRoot, 'out-arm64');
    const arm64Stdout = execFileSync(
      'bash',
      [
        releaseScript,
        '--update-assets-only',
        '--app',
        mockApp,
        '--out-dir',
        arm64OutDir,
        '--arch',
        'arm64',
        '--version',
        '1.2.3',
        '--update-repo',
        'acme/tilde-browser',
        '--release-notes',
        'Added Squirrel.Mac auto-updates',
      ],
      { encoding: 'utf8' },
    );

    const arm64Zip = path.join(arm64OutDir, 'Tilde-1.2.3-arm64.zip');
    const arm64FeedPath = path.join(arm64OutDir, 'releases-arm64.json');
    assert.equal(existsSync(arm64Zip), true, 'arm64 update zip must exist');
    assert.equal(existsSync(arm64FeedPath), true, 'releases-arm64.json must exist');
    assert.equal(existsSync(path.join(arm64OutDir, 'releases-x64.json')), false);
    assert.ok(arm64Stdout.includes(`ZIP: ${arm64Zip}`), 'summary must print generated ZIP path');
    assert.ok(arm64Stdout.includes(`Feed: ${arm64FeedPath}`), 'summary must print generated Feed path');

    const arm64Feed = JSON.parse(readFileSync(arm64FeedPath, 'utf8')) as SquirrelFeed;
    assert.equal(arm64Feed.currentRelease, '1.2.3');
    assert.equal(arm64Feed.releases.length, 1);
    assert.equal(arm64Feed.releases[0].version, '1.2.3');
    assert.equal(arm64Feed.releases[0].updateTo.version, '1.2.3');
    assert.match(arm64Feed.releases[0].updateTo.pub_date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(arm64Feed.releases[0].updateTo.notes, 'Added Squirrel.Mac auto-updates');
    assert.equal(arm64Feed.releases[0].updateTo.name, 'Tilde 1.2.3');
    assert.equal(
      arm64Feed.releases[0].updateTo.url,
      'https://github.com/acme/tilde-browser/releases/download/v1.2.3/Tilde-1.2.3-arm64.zip',
    );

    // Extract zip with ditto and verify bundle structure + symlinks survived intact
    const extractedDir = path.join(tempRoot, 'extracted');
    mkdirSync(extractedDir, { recursive: true });
    execFileSync('ditto', ['-x', '-k', arm64Zip, extractedDir], { stdio: 'pipe' });
    const extractedApp = path.join(extractedDir, 'Tilde.app');
    assert.equal(readFileSync(path.join(extractedApp, 'Contents/Resources/marker.txt'), 'utf8'), 'release-marker\n');
    const extractedCurrentLink = path.join(extractedApp, 'Contents/Frameworks/Mock.framework/Versions/Current');
    const extractedTopLink = path.join(extractedApp, 'Contents/Frameworks/Mock.framework/Mock');
    assert.equal(lstatSync(extractedCurrentLink).isSymbolicLink(), true, 'ditto zip must preserve framework Current symlink');
    assert.equal(readlinkSync(extractedCurrentLink), 'A');
    assert.equal(lstatSync(extractedTopLink).isSymbolicLink(), true, 'ditto zip must preserve framework top symlink');
    assert.equal(readlinkSync(extractedTopLink), 'Versions/Current/Mock');

    // 2. universal with --release-notes-file emits universal, arm64, and x64 feeds all pointing to universal zip
    const notesFile = path.join(tempRoot, 'notes.md');
    writeFileSync(notesFile, '## Highlights\n- Universal macOS auto-updates\n', 'utf8');
    const univOutDir = path.join(tempRoot, 'out-universal');
    execFileSync(
      'bash',
      [
        releaseScript,
        '--update-assets-only',
        '--app',
        mockApp,
        '--out-dir',
        univOutDir,
        '--arch',
        'universal',
        '--version',
        '2.0.0',
        '--release-notes-file',
        notesFile,
      ],
      { encoding: 'utf8', env: { ...process.env, TILDE_GITHUB_REPO: '' } },
    );

    const expectedUnivUrl =
      'https://github.com/ariaghora/tilde-browser/releases/download/v2.0.0/Tilde-2.0.0-universal.zip';
    assert.equal(existsSync(path.join(univOutDir, 'Tilde-2.0.0-universal.zip')), true);
    for (const feedFile of ['releases-universal.json', 'releases-arm64.json', 'releases-x64.json']) {
      const fullFeedPath = path.join(univOutDir, feedFile);
      assert.equal(existsSync(fullFeedPath), true, `universal build must emit ${feedFile}`);
      const feed = JSON.parse(readFileSync(fullFeedPath, 'utf8')) as SquirrelFeed;
      assert.equal(feed.currentRelease, '2.0.0');
      assert.equal(feed.releases.length, 1);
      assert.equal(feed.releases[0].updateTo.url, expectedUnivUrl);
      assert.equal(feed.releases[0].updateTo.name, 'Tilde 2.0.0');
      assert.equal(feed.releases[0].updateTo.notes, '## Highlights\n- Universal macOS auto-updates');
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function createSignedTestProvisioningProfile(
  dir: string,
  fileName: string,
  options: {
    teamId: string;
    applicationIdentifier: string;
    keychainAccessGroups: string[];
    webBrowserPublicKeyCredential?: boolean;
  },
): string {
  const keyPath = path.join(dir, `${fileName}.key.pem`);
  const certPath = path.join(dir, `${fileName}.cert.pem`);
  const plistPath = path.join(dir, `${fileName}.plist`);
  const outPath = path.join(dir, fileName);

  const kagEntries = options.keychainAccessGroups
    .map((group) => `      <string>${group}</string>`)
    .join('\n');
  const webBrowserPasskeyXml =
    options.webBrowserPublicKeyCredential === undefined
      ? ''
      : `\n    <key>com.apple.developer.web-browser.public-key-credential</key>\n    <${options.webBrowserPublicKeyCredential ? 'true' : 'false'}/>`;

  writeFileSync(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>TeamIdentifier</key>
  <array><string>${options.teamId}</string></array>
  <key>Entitlements</key>
  <dict>
    <key>com.apple.application-identifier</key>
    <string>${options.applicationIdentifier}</string>
    <key>keychain-access-groups</key>
    <array>
${kagEntries}
    </array>${webBrowserPasskeyXml}
  </dict>
</dict>
</plist>
`,
    'utf8',
  );

  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-subj',
      '/CN=Tilde Test Provisioning Profile',
      '-days',
      '1',
    ],
    { stdio: 'pipe' },
  );

  execFileSync(
    'openssl',
    [
      'cms',
      '-sign',
      '-in',
      plistPath,
      '-signer',
      certPath,
      '-inkey',
      keyPath,
      '-nodetach',
      '-outform',
      'DER',
      '-out',
      outPath,
    ],
    { stdio: 'pipe' },
  );

  return outPath;
}

test('base entitlements.mac.plist and entitlements.mac.inherit.plist NEVER declare keychain-access-groups unconditionally', () => {
  for (const fileName of ['entitlements.mac.plist', 'entitlements.mac.inherit.plist']) {
    const content = readFileSync(path.join(buildDir, fileName), 'utf8');
    assert.equal(
      content.includes('keychain-access-groups'),
      false,
      `${fileName} must NEVER unconditionally declare keychain-access-groups (AMFI SIGKILL without embedded.provisionprofile)`,
    );
    assert.equal(
      content.includes('com.apple.application-identifier'),
      false,
      `${fileName} must NEVER unconditionally declare com.apple.application-identifier`,
    );
    assert.equal(
      content.includes('com.apple.developer.web-browser.public-key-credential'),
      false,
      `${fileName} must NEVER unconditionally declare com.apple.developer.web-browser.public-key-credential (AMFI SIGKILL without Apple-approved provisioning profile)`,
    );
  }
});

test('release-mac.sh --provisioning-profile validates CMS profile, injects conditional WebAuthn entitlements, and keeps unprovisioned builds safe', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-provisioning-profile-test-'));
  const cleanEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tempRoot, 'empty-xdg'),
    TILDE_PROVISIONING_PROFILE: '',
    APPLE_TEAM_ID: '',
  };

  try {
    // 1. Unprovisioned dry-run must NOT inject keychain-access-groups or embed a profile
    const unprovisionedOut = execFileSync('bash', [releaseScript, '--dry-run'], {
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.ok(
      unprovisionedOut.includes('Touch ID Passkeys: disabled (no provisioning profile'),
      'unprovisioned dry-run should clearly state Touch ID passkeys are disabled',
    );
    assert.equal(
      unprovisionedOut.includes('Contents/embedded.provisionprofile'),
      false,
      'unprovisioned dry-run must not embed a provisioning profile',
    );
    assert.ok(
      unprovisionedOut.includes(`--entitlements "${path.join(buildDir, 'entitlements.mac.plist')}"`),
      'unprovisioned dry-run must sign main app with base entitlements.mac.plist',
    );

    // 2. Valid CMS provisioning profile -> enables Touch ID WebAuthn, embeds profile, merges entitlements
    const validProfile = createSignedTestProvisioningProfile(tempRoot, 'valid.provisionprofile', {
      teamId: 'ABCDE12345',
      applicationIdentifier: 'ABCDE12345.com.tilde.browser',
      keychainAccessGroups: ['ABCDE12345.*'],
    });
    const provisionedOut = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--provisioning-profile', validProfile],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.ok(
      provisionedOut.includes('Touch ID Passkeys: enabled (ABCDE12345.com.tilde.browser.webauthn'),
      'provisioned dry-run must report enabled Touch ID WebAuthn keychain group',
    );
    const embedIdx = provisionedOut.indexOf('Contents/embedded.provisionprofile');
    const mergedSignIdx = provisionedOut.indexOf('--entitlements "<temp-merged-entitlements.plist>"');
    const helperSignIdx = provisionedOut.indexOf('entitlements.mac.inherit.plist');
    assert.ok(embedIdx !== -1, 'provisioned dry-run must copy embedded.provisionprofile');
    assert.ok(mergedSignIdx > embedIdx, 'embedded.provisionprofile must be copied BEFORE main codesign');
    assert.ok(helperSignIdx !== -1, 'helper bundles must continue using entitlements.mac.inherit.plist');
    assert.ok(
      provisionedOut.includes('com.apple.application-identifier=ABCDE12345.com.tilde.browser'),
      'merged entitlements plan must include com.apple.application-identifier',
    );
    assert.ok(
      provisionedOut.includes('keychain-access-groups=[ABCDE12345.com.tilde.browser.webauthn]'),
      'merged entitlements plan must include derived keychain-access-groups',
    );

    // 3. Auto-discovery from ${XDG_CONFIG_HOME}/tilde/embedded.provisionprofile
    const xdgDir = path.join(tempRoot, 'auto-xdg');
    mkdirSync(path.join(xdgDir, 'tilde'), { recursive: true });
    writeFileSync(
      path.join(xdgDir, 'tilde', 'embedded.provisionprofile'),
      readFileSync(validProfile),
    );
    const autoOut = execFileSync('bash', [releaseScript, '--dry-run'], {
      encoding: 'utf8',
      env: { ...cleanEnv, XDG_CONFIG_HOME: xdgDir },
    });
    assert.ok(
      autoOut.includes('profile auto-discovered:'),
      'release-mac.sh must auto-discover ~/.config/tilde/embedded.provisionprofile',
    );

    // 4. Mismatched bundle ID fails loudly
    const wrongBundleProfile = createSignedTestProvisioningProfile(
      tempRoot,
      'wrong-bundle.provisionprofile',
      {
        teamId: 'ABCDE12345',
        applicationIdentifier: 'ABCDE12345.com.other.app',
        keychainAccessGroups: ['ABCDE12345.*'],
      },
    );
    assert.throws(
      () =>
        execFileSync('bash', [releaseScript, '--dry-run', '--provisioning-profile', wrongBundleProfile], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: cleanEnv,
        }),
      (err: unknown) => {
        const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
        return stderr.includes('does not match bundle ID');
      },
    );

    // 5. Missing keychain-access-groups authorization fails loudly
    const noKagProfile = createSignedTestProvisioningProfile(
      tempRoot,
      'no-kag.provisionprofile',
      {
        teamId: 'ABCDE12345',
        applicationIdentifier: 'ABCDE12345.com.tilde.browser',
        keychainAccessGroups: ['OTHER99999.*'],
      },
    );
    assert.throws(
      () =>
        execFileSync('bash', [releaseScript, '--dry-run', '--provisioning-profile', noKagProfile], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: cleanEnv,
        }),
      (err: unknown) => {
        const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
        return stderr.includes('does not authorize ABCDE12345.com.tilde.browser.webauthn');
      },
    );

    // 6. --provisioning-profile combined with --unsigned fails with exit code 2
    assert.throws(
      () =>
        execFileSync('bash', [releaseScript, '--unsigned', '--dry-run', '--provisioning-profile', validProfile], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: cleanEnv,
        }),
      (err: unknown) => (err as { status?: number }).status === 2,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('install-mac.sh forwards --provisioning-profile in signed mode and rejects it with --unsigned', () => {
  if (process.platform !== 'darwin') return;

  const installScript = path.join(scriptsDir, 'install-mac.sh');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-install-profile-test-'));

  try {
    const destDir = path.join(tempRoot, 'Applications');
    mkdirSync(destDir, { recursive: true });
    const profilePath = path.join(tempRoot, 'test.provisionprofile');
    writeFileSync(profilePath, 'stub', 'utf8');

    const helpOutput = execFileSync('bash', [installScript, '--help'], { encoding: 'utf8' });
    assert.ok(helpOutput.includes('--provisioning-profile'), 'install-mac.sh --help must document --provisioning-profile');

    const dryRunOut = execFileSync(
      'bash',
      [
        installScript,
        '--signed',
        '--dry-run',
        '--dest',
        destDir,
        '--provisioning-profile',
        profilePath,
      ],
      { encoding: 'utf8' },
    );
    assert.ok(
      dryRunOut.includes(`--provisioning-profile ${profilePath}`),
      'install-mac.sh --signed must forward --provisioning-profile to release-mac.sh',
    );

    assert.throws(
      () =>
        execFileSync(
          'bash',
          [installScript, '--unsigned', '--dry-run', '--dest', destDir, '--provisioning-profile', profilePath],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err: unknown) => (err as { status?: number }).status === 2,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('.github/workflows/release-mac.yml supports optional APPLE_PROVISIONING_PROFILE_BASE64 secret cleanly', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release-mac.yml');
  const content = readFileSync(workflowPath, 'utf8');
  assert.ok(
    content.includes('APPLE_PROVISIONING_PROFILE_BASE64'),
    'release-mac.yml must wire optional APPLE_PROVISIONING_PROFILE_BASE64 secret',
  );
  assert.ok(
    content.includes('TILDE_PROVISIONING_PROFILE'),
    'release-mac.yml must export decoded profile path to TILDE_PROVISIONING_PROFILE',
  );
  assert.ok(
    content.includes('--provisioning-profile "${TILDE_PROVISIONING_PROFILE}"'),
    'release-mac.yml must conditionally pass --provisioning-profile to release-mac.sh',
  );
  assert.ok(
    content.includes('"${RUNNER_TEMP}/embedded.provisionprofile"'),
    'release-mac.yml cleanup step must remove temporary embedded.provisionprofile',
  );
});

test('build-ble-scanner.sh compiles tilde-ble-scanner cleanly and --self-test exits 0 with valid JSON', () => {
  if (process.platform !== 'darwin') return;

  const buildScript = path.join(scriptsDir, 'build-ble-scanner.sh');
  const swiftSource = path.join(desktopDir, 'native', 'tilde-ble-scanner.swift');
  assert.equal(existsSync(buildScript), true, 'build-ble-scanner.sh must exist');
  assert.equal(existsSync(swiftSource), true, 'tilde-ble-scanner.swift must exist');

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-ble-scanner-test-'));
  try {
    const outBin = path.join(tempRoot, 'tilde-ble-scanner');
    execFileSync('bash', [buildScript, '--out', outBin, '--force'], {
      encoding: 'utf8',
      stdio: 'pipe',
    });

    assert.equal(existsSync(outBin), true, 'compiled tilde-ble-scanner binary must exist');

    const expectedArch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const actualArchs = execFileSync('lipo', ['-archs', outBin], { encoding: 'utf8' }).trim();
    assert.equal(actualArchs, expectedArch, 'default build must match host architecture');

    // Re-running without --force should skip recompilation cleanly
    const mtimeBefore = lstatSync(outBin).mtimeMs;
    execFileSync('bash', [buildScript, '--out', outBin], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    const mtimeAfter = lstatSync(outBin).mtimeMs;
    assert.equal(mtimeAfter, mtimeBefore, 'up-to-date binary should skip recompilation without --force');

    // --self-test must exit 0 immediately with ready JSON without starting CoreBluetooth
    const stdout = execFileSync(outBin, ['--self-test'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();
    const parsed = JSON.parse(stdout) as { type?: unknown; selfTest?: unknown };
    assert.deepEqual(parsed, { type: 'ready', selfTest: true });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('apps/desktop/package.json wires build-ble-scanner.sh into its build script', () => {
  const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.ok(
    pkg.scripts?.build?.includes('build-ble-scanner.sh'),
    'apps/desktop/package.json build script must invoke scripts/build-ble-scanner.sh',
  );
});

test('package-mac.sh bundles tilde-ble-scanner and configures Bluetooth passkey Info.plist descriptions', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'package-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('build-ble-scanner.sh" --arch "${ARCH}"'),
    'package-mac.sh must build tilde-ble-scanner for the target --arch',
  );
  assert.ok(
    scriptContent.includes('dist/native/tilde-ble-scanner'),
    'package-mac.sh must verify and bundle dist/native/tilde-ble-scanner into Contents/Resources/app/dist/native/tilde-ble-scanner',
  );
  assert.ok(
    scriptContent.includes('chmod 0755 "${APP_RES_DIR}/dist/native/tilde-ble-scanner"'),
    'package-mac.sh must ensure tilde-ble-scanner is executable (0755)',
  );
  const expectedUsage =
    'Tilde uses Bluetooth to connect to your phone when signing in with a passkey QR code.';
  assert.ok(
    scriptContent.includes(`"NSBluetoothAlwaysUsageDescription" "string" "${expectedUsage}"`),
    'package-mac.sh must set NSBluetoothAlwaysUsageDescription for passkey QR code Bluetooth usage',
  );
  assert.ok(
    scriptContent.includes(`"NSBluetoothPeripheralUsageDescription" "string" "${expectedUsage}"`),
    'package-mac.sh must set NSBluetoothPeripheralUsageDescription for compatibility',
  );
});

test('release-mac.sh explicitly signs tilde-ble-scanner with hardened runtime before signing Tilde.app', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'release-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('${app}/Contents/Resources/app/dist/native/tilde-ble-scanner'),
    'release-mac.sh must include Contents/Resources/app/dist/native/tilde-ble-scanner in nested binary signing',
  );

  if (process.platform !== 'darwin') return;

  const dryRunOut = execFileSync('bash', [path.join(scriptsDir, 'release-mac.sh'), '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  const bleSignIdx = dryRunOut.indexOf(
    'Contents/Resources/app/dist/native/tilde-ble-scanner',
  );
  const mainSignIdx = dryRunOut.indexOf('--entitlements "');
  const verifyIdx = dryRunOut.indexOf('codesign --verify --deep --strict');

  assert.ok(bleSignIdx >= 0, 'release-mac.sh --dry-run must show codesign for tilde-ble-scanner');
  const bleSignLine = dryRunOut
    .split('\n')
    .find((line) => line.includes('Contents/Resources/app/dist/native/tilde-ble-scanner'));
  assert.ok(bleSignLine?.includes('--options runtime'), 'tilde-ble-scanner codesign must enable hardened runtime');
  assert.ok(bleSignLine?.includes('--timestamp'), 'tilde-ble-scanner codesign must include --timestamp');
  assert.ok(bleSignIdx < mainSignIdx, 'tilde-ble-scanner must be signed before Tilde.app');
  assert.ok(mainSignIdx < verifyIdx, 'Tilde.app must be signed before deep verification');
});

test('apps/desktop/package.json wires build-passkey-addon.sh into build, start, and smoke scripts', () => {
  const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  for (const scriptName of ['build', 'start', 'smoke']) {
    const cmd = pkg.scripts?.[scriptName] ?? '';
    assert.ok(
      cmd.includes('bash scripts/build-passkey-addon.sh'),
      `apps/desktop/package.json "${scriptName}" script must run bash scripts/build-passkey-addon.sh`,
    );
    assert.ok(
      cmd.includes('bash scripts/build-ble-scanner.sh'),
      `apps/desktop/package.json "${scriptName}" script must keep bash scripts/build-ble-scanner.sh alongside build-passkey-addon.sh`,
    );
  }
});

test('package-mac.sh builds, verifies, bundles, and ad-hoc signs tilde-passkey-macos.node', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'package-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('build-passkey-addon.sh" --arch "${ARCH}"'),
    'package-mac.sh must build tilde-passkey-macos.node for the target --arch',
  );
  assert.ok(
    scriptContent.includes('"${DESKTOP_DIR}/dist/native/tilde-passkey-macos.node"'),
    'package-mac.sh must verify dist/native/tilde-passkey-macos.node exists before bundling',
  );
  assert.ok(
    scriptContent.includes('cp -f "${DESKTOP_DIR}/dist/native/tilde-passkey-macos.node" "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node"'),
    'package-mac.sh must copy tilde-passkey-macos.node into Contents/Resources/app/dist/native/tilde-passkey-macos.node',
  );
  assert.ok(
    scriptContent.includes('chmod 0755 "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node"'),
    'package-mac.sh must set executable permissions (0755) on bundled tilde-passkey-macos.node',
  );
  assert.ok(
    scriptContent.includes('codesign --force --sign - "${APP_RES_DIR}/dist/native/tilde-passkey-macos.node"'),
    'package-mac.sh must ad-hoc sign tilde-passkey-macos.node in unsigned mode',
  );
});

test('release-mac.sh explicitly signs tilde-passkey-macos.node with hardened runtime before signing Tilde.app', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'release-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('${app}/Contents/Resources/app/dist/native/tilde-passkey-macos.node'),
    'release-mac.sh must include Contents/Resources/app/dist/native/tilde-passkey-macos.node in nested binary signing',
  );

  if (process.platform !== 'darwin') return;

  const dryRunOut = execFileSync('bash', [path.join(scriptsDir, 'release-mac.sh'), '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  const passkeySignIdx = dryRunOut.indexOf(
    'Contents/Resources/app/dist/native/tilde-passkey-macos.node',
  );
  const mainSignIdx = dryRunOut.indexOf('--entitlements "');
  const verifyIdx = dryRunOut.indexOf('codesign --verify --deep --strict');

  assert.ok(
    passkeySignIdx >= 0,
    'release-mac.sh --dry-run must show codesign for tilde-passkey-macos.node',
  );
  const passkeySignLine = dryRunOut
    .split('\n')
    .find((line) => line.includes('Contents/Resources/app/dist/native/tilde-passkey-macos.node'));
  assert.ok(
    passkeySignLine?.includes('--options runtime'),
    'tilde-passkey-macos.node codesign must enable hardened runtime',
  );
  assert.ok(
    passkeySignLine?.includes('--timestamp'),
    'tilde-passkey-macos.node codesign must include --timestamp',
  );
  assert.ok(
    passkeySignIdx < mainSignIdx,
    'tilde-passkey-macos.node must be signed before Tilde.app',
  );
  assert.ok(mainSignIdx < verifyIdx, 'Tilde.app must be signed before deep verification');
});

test('release-mac.sh auto-detects com.apple.developer.web-browser.public-key-credential ONLY when true in provisioning profile', () => {
  if (process.platform !== 'darwin') return;

  const releaseScript = path.join(scriptsDir, 'release-mac.sh');
  const baseEntitlements = path.join(buildDir, 'entitlements.mac.plist');
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tilde-web-browser-passkey-entitlement-test-'));
  const cleanEnv = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(tempRoot, 'empty-xdg'),
    TILDE_PROVISIONING_PROFILE: '',
    APPLE_TEAM_ID: '',
  };

  try {
    const profileWithout = createSignedTestProvisioningProfile(tempRoot, 'without-passkey.provisionprofile', {
      teamId: 'ABCDE12345',
      applicationIdentifier: 'ABCDE12345.com.tilde.browser',
      keychainAccessGroups: ['ABCDE12345.*'],
    });
    const profileWithFalse = createSignedTestProvisioningProfile(tempRoot, 'false-passkey.provisionprofile', {
      teamId: 'ABCDE12345',
      applicationIdentifier: 'ABCDE12345.com.tilde.browser',
      keychainAccessGroups: ['ABCDE12345.*'],
      webBrowserPublicKeyCredential: false,
    });
    const profileWithTrue = createSignedTestProvisioningProfile(tempRoot, 'with-passkey.provisionprofile', {
      teamId: 'ABCDE12345',
      applicationIdentifier: 'ABCDE12345.com.tilde.browser',
      keychainAccessGroups: ['ABCDE12345.*'],
      webBrowserPublicKeyCredential: true,
    });

    // 1. Dry-run with profile lacking the managed entitlement -> strictly omitted, local Touch ID + Hybrid QR active
    const outWithout = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--provisioning-profile', profileWithout],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.ok(
      outWithout.includes('local Touch ID + Hybrid QR mode active'),
      'dry-run without managed passkey entitlement must log local Touch ID + Hybrid QR mode active',
    );
    assert.equal(
      outWithout.includes('ENABLED from provisioning profile'),
      false,
      'dry-run without managed passkey entitlement must not report it as enabled',
    );
    assert.equal(
      outWithout.includes('com.apple.developer.web-browser.public-key-credential=true'),
      false,
      'dry-run without managed passkey entitlement must not plan to inject it',
    );

    // 2. Dry-run with profile setting <false/> -> strictly omitted
    const outWithFalse = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--provisioning-profile', profileWithFalse],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.ok(
      outWithFalse.includes('local Touch ID + Hybrid QR mode active'),
      'dry-run with <false/> managed passkey entitlement must fall back to local Touch ID + Hybrid QR mode',
    );
    assert.equal(
      outWithFalse.includes('ENABLED from provisioning profile'),
      false,
      'dry-run with <false/> managed passkey entitlement must not enable it',
    );
    assert.equal(
      outWithFalse.includes('com.apple.developer.web-browser.public-key-credential=true'),
      false,
      'dry-run with <false/> managed passkey entitlement must not plan to inject it',
    );

    // 3. Dry-run with profile setting <true/> -> enabled and merged
    const outWithTrue = execFileSync(
      'bash',
      [releaseScript, '--dry-run', '--provisioning-profile', profileWithTrue],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.ok(
      outWithTrue.includes('Web Browser Passkey entitlement (iCloud Keychain Touch ID): ENABLED from provisioning profile'),
      'dry-run with <true/> managed passkey entitlement must log ENABLED from provisioning profile',
    );
    assert.ok(
      outWithTrue.includes('com.apple.developer.web-browser.public-key-credential=true'),
      'dry-run with <true/> managed passkey entitlement must include it in merged entitlements plan',
    );

    // 4. Directly exercise validate_provisioning_profile + generate_merged_webauthn_entitlements from release-mac.sh
    //    to verify the actual generated signing entitlements XML plists.
    const releaseScriptSource = readFileSync(releaseScript, 'utf8');
    const extractBashFn = (name: string): string => {
      const start = releaseScriptSource.indexOf(`${name}() {`);
      assert.ok(start !== -1, `release-mac.sh must define ${name}()`);
      const end = releaseScriptSource.indexOf('\n}\n', start);
      assert.ok(end !== -1, `release-mac.sh must close ${name}()`);
      return releaseScriptSource.slice(start, end + 2);
    };

    const harnessScript = path.join(tempRoot, 'entitlements-harness.sh');
    writeFileSync(
      harnessScript,
      `#!/usr/bin/env bash
set -euo pipefail
WEBAUTHN_TOUCH_ID_ENABLED=0
PROFILE_TEAM_ID=""
PROFILE_APP_ID=""
WEBAUTHN_KEYCHAIN_GROUP=""
WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED=0
${extractBashFn('validate_provisioning_profile')}
${extractBashFn('generate_merged_webauthn_entitlements')}
validate_provisioning_profile "$1" "com.tilde.browser" ""
generate_merged_webauthn_entitlements "$2" "$3" "\${PROFILE_APP_ID}" "\${WEBAUTHN_KEYCHAIN_GROUP}" "\${WEB_BROWSER_PASSKEY_ENTITLEMENT_ENABLED}"
`,
      'utf8',
    );

    const mergedWithout = path.join(tempRoot, 'merged-without.plist');
    execFileSync('bash', [harnessScript, profileWithout, baseEntitlements, mergedWithout], {
      stdio: 'pipe',
    });
    const xmlWithout = readFileSync(mergedWithout, 'utf8');
    assert.ok(xmlWithout.includes('<key>com.apple.application-identifier</key>'));
    assert.ok(xmlWithout.includes('<string>ABCDE12345.com.tilde.browser</string>'));
    assert.ok(xmlWithout.includes('<key>keychain-access-groups</key>'));
    assert.ok(xmlWithout.includes('<string>ABCDE12345.com.tilde.browser.webauthn</string>'));
    assert.equal(
      xmlWithout.includes('com.apple.developer.web-browser.public-key-credential'),
      false,
      'merged entitlements plist must strictly OMIT com.apple.developer.web-browser.public-key-credential when absent from profile',
    );

    const mergedFalse = path.join(tempRoot, 'merged-false.plist');
    execFileSync('bash', [harnessScript, profileWithFalse, baseEntitlements, mergedFalse], {
      stdio: 'pipe',
    });
    const xmlFalse = readFileSync(mergedFalse, 'utf8');
    assert.equal(
      xmlFalse.includes('com.apple.developer.web-browser.public-key-credential'),
      false,
      'merged entitlements plist must strictly OMIT com.apple.developer.web-browser.public-key-credential when profile sets <false/>',
    );

    const mergedTrue = path.join(tempRoot, 'merged-true.plist');
    execFileSync('bash', [harnessScript, profileWithTrue, baseEntitlements, mergedTrue], {
      stdio: 'pipe',
    });
    const xmlTrue = readFileSync(mergedTrue, 'utf8');
    assert.ok(xmlTrue.includes('<key>com.apple.application-identifier</key>'));
    assert.ok(xmlTrue.includes('<key>keychain-access-groups</key>'));
    assert.match(
      xmlTrue,
      /<key>com\.apple\.developer\.web-browser\.public-key-credential<\/key>\s*<true\/>/,
      'merged entitlements plist must include com.apple.developer.web-browser.public-key-credential = <true/> when profile sets <true/>',
    );
    execFileSync('plutil', ['-lint', mergedTrue], { stdio: 'pipe' });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('apps/desktop/package.json wires build-translate-helper.sh into build, start, and smoke scripts', () => {
  const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  for (const scriptName of ['build', 'start', 'smoke']) {
    const cmd = pkg.scripts?.[scriptName] ?? '';
    assert.ok(
      cmd.includes('bash scripts/build-translate-helper.sh'),
      `apps/desktop/package.json "${scriptName}" script must run bash scripts/build-translate-helper.sh`,
    );
    assert.ok(
      cmd.includes('bash scripts/build-ble-scanner.sh'),
      `apps/desktop/package.json "${scriptName}" script must keep bash scripts/build-ble-scanner.sh alongside build-translate-helper.sh`,
    );
    assert.ok(
      cmd.includes('bash scripts/build-passkey-addon.sh'),
      `apps/desktop/package.json "${scriptName}" script must keep bash scripts/build-passkey-addon.sh alongside build-translate-helper.sh`,
    );
  }
});

test('package-mac.sh builds, verifies, bundles, and ad-hoc signs tilde-translate-helper', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'package-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('build-translate-helper.sh" --arch "${ARCH}"'),
    'package-mac.sh must build tilde-translate-helper for the target --arch',
  );
  assert.ok(
    scriptContent.includes('"${DESKTOP_DIR}/dist/native/tilde-translate-helper"'),
    'package-mac.sh must verify dist/native/tilde-translate-helper exists before bundling',
  );
  assert.ok(
    scriptContent.includes(
      'cp -f "${DESKTOP_DIR}/dist/native/tilde-translate-helper" "${APP_RES_DIR}/dist/native/tilde-translate-helper"',
    ),
    'package-mac.sh must copy tilde-translate-helper into Contents/Resources/app/dist/native/tilde-translate-helper',
  );
  assert.ok(
    scriptContent.includes('chmod 0755 "${APP_RES_DIR}/dist/native/tilde-translate-helper"'),
    'package-mac.sh must set executable permissions (0755) on bundled tilde-translate-helper',
  );
  assert.ok(
    scriptContent.includes('codesign --force --sign - "${APP_RES_DIR}/dist/native/tilde-translate-helper"'),
    'package-mac.sh must ad-hoc sign tilde-translate-helper in unsigned mode',
  );
});

test('release-mac.sh explicitly signs tilde-translate-helper with hardened runtime before signing Tilde.app', () => {
  const scriptContent = readFileSync(path.join(scriptsDir, 'release-mac.sh'), 'utf8');
  assert.ok(
    scriptContent.includes('${app}/Contents/Resources/app/dist/native/tilde-translate-helper'),
    'release-mac.sh must include Contents/Resources/app/dist/native/tilde-translate-helper in nested binary signing',
  );

  // Ensure both the dry-run output and live helper_bin signing loop include tilde-translate-helper.
  const liveLoopMatch = /for helper_bin in[\s\S]*?done/.exec(scriptContent);
  assert.ok(liveLoopMatch, 'release-mac.sh must define the nested helper_bin signing loop');
  assert.ok(
    liveLoopMatch[0].includes('"${app}/Contents/Resources/app/dist/native/tilde-translate-helper"'),
    'release-mac.sh live helper_bin signing loop must sign tilde-translate-helper',
  );
  assert.ok(
    liveLoopMatch[0].includes('--force --timestamp --options runtime'),
    'release-mac.sh live helper_bin signing loop must pass --force --timestamp --options runtime',
  );

  if (process.platform !== 'darwin') return;

  const dryRunOut = execFileSync('bash', [path.join(scriptsDir, 'release-mac.sh'), '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  const translateSignIdx = dryRunOut.indexOf(
    'Contents/Resources/app/dist/native/tilde-translate-helper',
  );
  const mainSignIdx = dryRunOut.indexOf('--entitlements "');
  const verifyIdx = dryRunOut.indexOf('codesign --verify --deep --strict');

  assert.ok(
    translateSignIdx >= 0,
    'release-mac.sh --dry-run must show codesign for tilde-translate-helper',
  );
  const translateSignLine = dryRunOut
    .split('\n')
    .find(
      (line) =>
        line.includes('codesign ') &&
        line.includes('Contents/Resources/app/dist/native/tilde-translate-helper'),
    );
  assert.ok(
    translateSignLine?.includes('--force'),
    'tilde-translate-helper codesign must pass --force',
  );
  assert.ok(
    translateSignLine?.includes('--options runtime'),
    'tilde-translate-helper codesign must enable hardened runtime',
  );
  assert.ok(
    translateSignLine?.includes('--timestamp'),
    'tilde-translate-helper codesign must include --timestamp',
  );
  assert.ok(
    translateSignIdx < mainSignIdx,
    'tilde-translate-helper must be signed before Tilde.app',
  );
  assert.ok(mainSignIdx < verifyIdx, 'Tilde.app must be signed before deep verification');
});
