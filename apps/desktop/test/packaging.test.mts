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
});

test('release-mac.sh --dry-run sequences EVS VMP strictly before Apple codesign and notarization', () => {
  if (process.platform !== 'darwin') return;

  const output = execFileSync(
    'bash',
    [path.join(scriptsDir, 'release-mac.sh'), '--dry-run'],
    { encoding: 'utf8', env: { ...process.env } },
  );

  const stage1Idx = output.indexOf('Stage 1/6: Assemble Tilde.app');
  const evsIdx = output.indexOf('castlabs_evs.vmp sign-pkg');
  const codesignMainIdx = output.indexOf('entitlements.mac.plist');
  const codesignVerifyIdx = output.indexOf('codesign --verify --deep --strict');
  const dmgIdx = output.indexOf('--dmg-only');
  const notaryIdx = output.indexOf('xcrun notarytool submit');
  const stapleIdx = output.indexOf('xcrun stapler staple');
  const verifyDrmIdx = output.indexOf('verify-drm.sh');

  assert.ok(stage1Idx !== -1, 'expected Stage 1 assembly step');
  assert.ok(evsIdx > stage1Idx, 'EVS VMP signing must run after Stage 1 assembly');
  assert.ok(codesignMainIdx > evsIdx, 'Apple codesign must run AFTER EVS VMP signing');
  assert.ok(codesignVerifyIdx > codesignMainIdx, 'codesign verify must run after signing');
  assert.ok(dmgIdx > codesignVerifyIdx, 'DMG packaging must wrap the signed app bundle');
  assert.ok(notaryIdx > dmgIdx, 'notarytool submit must run after DMG packaging');
  assert.ok(stapleIdx > notaryIdx, 'stapler staple must run after notarytool submit');
  assert.ok(verifyDrmIdx > stapleIdx, 'DRM verification must run after notarization');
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
  assert.ok(workflow.includes('SHA256SUMS.txt'), 'workflow must generate SHA256SUMS.txt');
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
