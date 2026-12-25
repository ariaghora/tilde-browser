import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
  const scripts = ['package-mac.sh', 'evs-sign.sh', 'release-mac.sh', 'verify-drm.sh'];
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
    'release:mac',
    'release:mac:unsigned',
    'release:mac:dry-run',
    'verify:drm',
    'verify:drm:dev',
  ]) {
    assert.ok(desktopPkg.scripts[key], `apps/desktop/package.json missing script "${key}"`);
  }

  for (const key of ['package:mac', 'release:mac', 'release:mac:unsigned', 'verify:drm']) {
    assert.ok(rootPkg.scripts[key], `root package.json missing script "${key}"`);
  }

  assert.equal(existsSync(path.join(repoRoot, 'assets/icons/Tilde.icns')), true, 'Tilde.icns asset must exist');
  assert.equal(existsSync(path.join(repoRoot, 'docs/RELEASE-MACOS.md')), true, 'RELEASE-MACOS.md doc must exist');
});
