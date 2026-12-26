import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as ProfileStoreModule from '../src/main/storage/profile-store';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const distProfilePath = path.resolve(testDir, '../dist/main/storage/profile-store.js');

let atomicFs: typeof AtomicFsModule;
let profileMod: typeof ProfileStoreModule;
let storageBarrel: Record<string, unknown>;

if (fs.existsSync(distProfilePath)) {
  atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
  profileMod = require('../dist/main/storage/profile-store.js') as typeof ProfileStoreModule;
  storageBarrel = require('../dist/main/storage/index.js') as Record<string, unknown>;
} else {
  // Support running `node --test apps/desktop/test/profile-store.test.mts` directly
  // without a prior `tsc` build by resolving extensionless relative `.ts` imports.
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith('file:')
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (fs.existsSync(tsCandidate)) {
            return {
              url: pathToFileURL(tsCandidate).href,
              shortCircuit: true,
            };
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  atomicFs = (await import('../src/main/storage/atomic-fs.ts')) as typeof AtomicFsModule;
  profileMod = (await import('../src/main/storage/profile-store.ts')) as typeof ProfileStoreModule;
  storageBarrel = (await import('../src/main/storage/index.ts')) as Record<string, unknown>;
}

const { TILDE_DATA_DIR_ENV } = atomicFs;
const {
  DEFAULT_PROFILE,
  DEFAULT_PROFILE_ID,
  PROFILES_FILE_NAME,
  ProfileStore,
  createProfileStore,
  resolveProfileDataDir,
  resolveProfilePartition,
  isSafeProfileId,
  slugifyProfileName,
} = profileMod;

function makeTempDir(prefix = 'tilde-profile-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('storage barrel re-exports ProfileStore and helpers with canonical defaults', () => {
  assert.equal(PROFILES_FILE_NAME, 'profiles.json');
  assert.equal(DEFAULT_PROFILE_ID, 'default');
  assert.deepEqual(DEFAULT_PROFILE, {
    id: 'default',
    name: 'Personal',
    icon: 'user',
    isDefault: true,
  });

  assert.equal(storageBarrel.ProfileStore, ProfileStore);
  assert.equal(storageBarrel.createProfileStore, createProfileStore);
  assert.equal(storageBarrel.DEFAULT_PROFILE, DEFAULT_PROFILE);
  assert.equal(storageBarrel.resolveProfileDataDir, resolveProfileDataDir);
  assert.equal(storageBarrel.resolveProfilePartition, resolveProfilePartition);
});

test('fresh bootstrap honors TILDE_DATA_DIR, guarantees Personal default, and returns defensive clones', () => {
  const dir = makeTempDir();
  try {
    const store = createProfileStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(store.dataDir, path.resolve(dir));
    assert.equal(store.filePath, path.join(path.resolve(dir), 'profiles.json'));
    assert.equal(fs.existsSync(store.filePath), false);

    assert.equal(store.getLastActiveProfileId(), 'default');
    const profiles = store.list();
    assert.deepEqual(profiles, [
      { id: 'default', name: 'Personal', icon: 'user', isDefault: true },
    ]);

    const personal = store.get('default');
    assert.deepEqual(personal, {
      id: 'default',
      name: 'Personal',
      icon: 'user',
      isDefault: true,
    });
    assert.equal(store.get('does-not-exist'), null);

    // Mutating returned copies must not alter store state.
    profiles[0].name = 'Tampered';
    if (personal) personal.icon = 'skull';
    assert.deepEqual(store.get('default'), {
      id: 'default',
      name: 'Personal',
      icon: 'user',
      isDefault: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('create, rename/update, setLastActiveProfileId, and delete lifecycle persists atomically', () => {
  const dir = makeTempDir();
  try {
    const store = new ProfileStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });

    const work = store.create({ name: '  Work  ', icon: ' briefcase ' });
    assert.deepEqual(work, {
      id: 'work',
      name: 'Work',
      icon: 'briefcase',
      isDefault: false,
    });

    // Atomic write leaves only profiles.json behind.
    assert.deepEqual(fs.readdirSync(dir), ['profiles.json']);

    // Collision-safe slug generation and fallback icon.
    const work2 = store.create({ name: 'Work' });
    assert.deepEqual(work2, {
      id: 'work-2',
      name: 'Work',
      icon: 'user',
      isDefault: false,
    });

    const work3 = store.create({ name: 'WORK!!!', icon: '' });
    assert.equal(work3.id, 'work-3');
    assert.equal(work3.icon, 'user');

    // Creating a profile named "Default" must never collide with 'default'.
    const defaultLike = store.create({ name: 'Default', icon: 'shield' });
    assert.equal(defaultLike.id, 'default-2');
    assert.equal(defaultLike.isDefault, false);

    // Diacritics & non-ASCII fallback slugs.
    const cafe = store.create({ name: 'Café & Dev', icon: 'coffee' });
    assert.equal(cafe.id, 'cafe-dev');
    const emoji1 = store.create({ name: '🚀🔥' });
    const emoji2 = store.create({ name: '!!!' });
    assert.equal(emoji1.id, 'profile');
    assert.equal(emoji2.id, 'profile-2');

    // Empty/whitespace names must be rejected.
    assert.throws(() => store.create({ name: '' }), /empty/i);
    assert.throws(() => store.create({ name: '   \t\n  ' }), /empty/i);

    // Update name and icon on non-default and default profiles.
    const renamedWork = store.update('work', { name: '  Acme Corp  ', icon: 'building' });
    assert.deepEqual(renamedWork, {
      id: 'work',
      name: 'Acme Corp',
      icon: 'building',
      isDefault: false,
    });

    const renamedDefault = store.update('default', { name: 'Home', icon: 'home' });
    assert.deepEqual(renamedDefault, {
      id: 'default',
      name: 'Home',
      icon: 'home',
      isDefault: true,
    });

    assert.throws(() => store.update('missing', { name: 'Nope' }), /does not exist/i);
    assert.throws(() => store.update('work', { name: '   ' }), /empty/i);
    assert.throws(() => store.update('work', { icon: '   ' }), /empty/i);

    // Last active profile switching and reload persistence.
    assert.equal(store.setLastActiveProfileId('work'), 'work');
    assert.equal(store.getLastActiveProfileId(), 'work');
    assert.throws(() => store.setLastActiveProfileId('missing'), /does not exist/i);

    const reloaded = new ProfileStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(reloaded.getLastActiveProfileId(), 'work');
    assert.deepEqual(reloaded.get('work'), {
      id: 'work',
      name: 'Acme Corp',
      icon: 'building',
      isDefault: false,
    });
    assert.deepEqual(reloaded.get('default'), {
      id: 'default',
      name: 'Home',
      icon: 'home',
      isDefault: true,
    });

    // Deleting active non-default profile resets lastActiveProfileId to 'default'.
    assert.equal(reloaded.delete('work'), true);
    assert.equal(reloaded.get('work'), null);
    assert.equal(reloaded.getLastActiveProfileId(), 'default');
    assert.equal(reloaded.delete('work'), false);

    // Persisted deletion survives another reload.
    const afterDelete = new ProfileStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(afterDelete.get('work'), null);
    assert.equal(afterDelete.getLastActiveProfileId(), 'default');
    assert.equal(afterDelete.list().some((p) => p.id === 'work-2'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('default profile cannot be deleted and is always restored if omitted from disk', () => {
  const dir = makeTempDir();
  try {
    const store = new ProfileStore({ dataDir: dir });
    assert.throws(() => store.delete('default'), /default/i);
    assert.equal(store.get('default')?.isDefault, true);

    // Manually tamper profiles.json: remove default, mark work as isDefault, inject unsafe id.
    const filePath = path.join(dir, 'profiles.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        lastActiveProfileId: 'ghost',
        profiles: [
          { id: 'work', name: 'Work', icon: 'briefcase', isDefault: true },
          { id: '../escape', name: 'Evil', icon: 'skull', isDefault: false },
        ],
      }),
      'utf8',
    );

    const recovered = new ProfileStore({ dataDir: dir });
    assert.equal(recovered.getLastActiveProfileId(), 'default');
    assert.deepEqual(recovered.list(), [
      { id: 'default', name: 'Personal', icon: 'user', isDefault: true },
      { id: 'work', name: 'Work', icon: 'briefcase', isDefault: false },
    ]);
    assert.throws(() => recovered.delete('default'), /default/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt profiles.json is quarantined and recovers cleanly to Personal default', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'profiles.json');
    fs.writeFileSync(filePath, '{ "profiles": [ truncated json', 'utf8');

    const logs: string[] = [];
    const store = new ProfileStore({ dataDir: dir, log: (msg) => logs.push(msg) });

    assert.deepEqual(store.list(), [
      { id: 'default', name: 'Personal', icon: 'user', isDefault: true },
    ]);
    assert.equal(store.getLastActiveProfileId(), 'default');
    assert.equal(fs.existsSync(filePath), false);

    const quarantined = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith('profiles.json.corrupt.'));
    assert.equal(quarantined.length, 1);
    assert.ok(logs.length > 0);

    // Subsequent saves recover cleanly.
    store.create({ name: 'Work', icon: 'briefcase' });
    assert.equal(fs.existsSync(filePath), true);

    // Non-object root payload is also quarantined.
    fs.writeFileSync(filePath, JSON.stringify(['not', 'an', 'object']), 'utf8');
    const store2 = new ProfileStore({ dataDir: dir });
    assert.deepEqual(store2.list(), [
      { id: 'default', name: 'Personal', icon: 'user', isDefault: true },
    ]);
    const quarantinedAfterArray = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith('profiles.json.corrupt.'));
    assert.equal(quarantinedAfterArray.length, 2);

    // Invalid `profiles` field type is also quarantined.
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, profiles: 'bad' }), 'utf8');
    const store3 = new ProfileStore({ dataDir: dir });
    assert.deepEqual(store3.list(), [
      { id: 'default', name: 'Personal', icon: 'user', isDefault: true },
    ]);
    const quarantinedAfterBadField = fs
      .readdirSync(dir)
      .filter((entry) => entry.startsWith('profiles.json.corrupt.'));
    assert.equal(quarantinedAfterBadField.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onChange notifies subscribers on state transitions and supports idempotent unsubscribe', () => {
  const dir = makeTempDir();
  try {
    const store = new ProfileStore({ dataDir: dir });
    const events: Array<{ nextCount: number; nextActive: string; prevActive: string }> = [];

    // Throwing listener must not prevent subsequent listeners from running.
    const unsubThrowing = store.onChange(() => {
      throw new Error('listener boom');
    });
    const unsub = store.onChange((next, previous) => {
      events.push({
        nextCount: next.profiles.length,
        nextActive: next.lastActiveProfileId,
        prevActive: previous.lastActiveProfileId,
      });
    });

    store.create({ name: 'Work', icon: 'briefcase' });
    // No-op update should not emit.
    store.update('work', { name: 'Work', icon: 'briefcase' });
    // Active profile switch emits.
    store.setLastActiveProfileId('work');
    // No-op active switch does not emit.
    store.setLastActiveProfileId('work');
    // Deleting nonexistent profile does not emit.
    store.delete('nonexistent');
    // Deleting active profile emits and falls back to default.
    store.delete('work');

    assert.deepEqual(events, [
      { nextCount: 2, nextActive: 'default', prevActive: 'default' },
      { nextCount: 2, nextActive: 'work', prevActive: 'default' },
      { nextCount: 1, nextActive: 'default', prevActive: 'work' },
    ]);

    // Idempotent unsubscribe stops notifications.
    unsub();
    unsub();
    unsubThrowing();

    store.create({ name: 'Play', icon: 'sparkles' });
    assert.equal(events.length, 3);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveProfileDataDir and resolveProfilePartition enforce exact semantics and path-traversal guards', () => {
  // Default profile returns rootDataDir verbatim and null partition (session.defaultSession).
  assert.equal(resolveProfileDataDir('/Users/tester/Library/Application Support/Tilde', 'default'), '/Users/tester/Library/Application Support/Tilde');
  assert.equal(resolveProfileDataDir('./relative/data/', 'default'), './relative/data/');
  assert.equal(resolveProfilePartition('default'), null);

  // Non-default profiles map to <rootDataDir>/profiles/<profileId> and persist:profile-<id>.
  assert.equal(
    resolveProfileDataDir('/tmp/tilde-root', 'work'),
    path.join('/tmp/tilde-root', 'profiles', 'work'),
  );
  assert.equal(
    resolveProfileDataDir('/tmp/tilde-root', 'work-2'),
    path.join('/tmp/tilde-root', 'profiles', 'work-2'),
  );
  assert.equal(resolveProfilePartition('work'), 'persist:profile-work');
  assert.equal(resolveProfilePartition('work-2'), 'persist:profile-work-2');

  // Strict path-traversal and invalid ID rejection on both resolvers.
  const invalidIds = [
    '',
    '   ',
    '.',
    '..',
    '../work',
    '..\\work',
    'a/b',
    'a\\b',
    '/etc/passwd',
    '\\windows\\system32',
    'work\0evil',
    ' work',
    'work ',
    '../',
    './work',
  ];

  for (const badId of invalidIds) {
    assert.equal(isSafeProfileId(badId), false, `expected isSafeProfileId(${JSON.stringify(badId)}) to be false`);
    assert.throws(
      () => resolveProfileDataDir('/tmp/tilde-root', badId),
      /Invalid profile id/i,
      `expected resolveProfileDataDir to reject ${JSON.stringify(badId)}`,
    );
    assert.throws(
      () => resolveProfilePartition(badId),
      /Invalid profile id/i,
      `expected resolveProfilePartition to reject ${JSON.stringify(badId)}`,
    );
  }

  // Empty rootDataDir must also be rejected.
  assert.throws(() => resolveProfileDataDir('', 'default'), /rootDataDir/i);
  assert.throws(() => resolveProfileDataDir('   ', 'work'), /rootDataDir/i);

  // Slug helper sanity checks.
  assert.equal(slugifyProfileName('Work & Finance'), 'work-finance');
  assert.equal(slugifyProfileName('***'), 'profile');
});
