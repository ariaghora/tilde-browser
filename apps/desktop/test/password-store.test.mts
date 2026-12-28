import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as PasswordStoreModule from '../src/main/storage/password-store';
import type * as ProfileStoreModule from '../src/main/storage/profile-store';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcPasswordPath = path.resolve(testDir, '../src/main/storage/password-store.ts');
const distPasswordPath = path.resolve(testDir, '../dist/main/storage/password-store.js');

const useCompiledDist =
  fs.existsSync(distPasswordPath) &&
  fs.statSync(distPasswordPath).mtimeMs >= fs.statSync(srcPasswordPath).mtimeMs;

let atomicFs: typeof AtomicFsModule;
let passwordMod: typeof PasswordStoreModule;
let profileMod: typeof ProfileStoreModule;
let storageBarrel: Record<string, unknown>;

if (useCompiledDist) {
  atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
  passwordMod = require('../dist/main/storage/password-store.js') as typeof PasswordStoreModule;
  profileMod = require('../dist/main/storage/profile-store.js') as typeof ProfileStoreModule;
  storageBarrel = require('../dist/main/storage/index.js') as Record<string, unknown>;
} else {
  // Support running `node --test apps/desktop/test/password-store.test.mts` directly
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
  passwordMod = (await import('../src/main/storage/password-store.ts')) as typeof PasswordStoreModule;
  profileMod = (await import('../src/main/storage/profile-store.ts')) as typeof ProfileStoreModule;
  storageBarrel = (await import('../src/main/storage/index.ts')) as Record<string, unknown>;
}

const { TILDE_DATA_DIR_ENV } = atomicFs;
const { resolveProfileDataDir } = profileMod;
const {
  PASSWORDS_FILE_NAME,
  PASSWORDS_SCHEMA_VERSION,
  DEFAULT_GENERATED_PASSWORD_LENGTH,
  PasswordStore,
  createPasswordStore,
  PasswordVaultUnavailableError,
  PasswordDecryptionError,
  canonicalizePasswordOrigin,
  getRegistrableDomain,
  isSameSiteHttpsSubdomain,
  generateStrongPassword,
  parsePasswordsCsv,
  serializePasswordsCsv,
} = passwordMod;

function makeTempDir(prefix = 'tilde-password-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * In-memory AES-256-GCM test key protector simulating macOS Keychain / Electron safeStorage.
 */
function createMockKeyProtector(
  secretKey: Buffer = crypto.randomBytes(32),
  available = true,
): PasswordStoreModule.VaultKeyProtector & { setAvailable(next: boolean): void } {
  let isAvail = available;
  return {
    setAvailable(next: boolean) {
      isAvail = next;
    },
    isAvailable(): boolean {
      return isAvail;
    },
    encryptString(plaintext: string): Buffer {
      if (!isAvail) {
        throw new Error('Mock keychain locked');
      }
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', secretKey, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decryptString(encrypted: Buffer): string {
      if (!isAvail) {
        throw new Error('Mock keychain locked');
      }
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const enc = encrypted.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    },
  };
}

test('storage barrel re-exports PasswordStore and helpers', () => {
  assert.equal(PASSWORDS_FILE_NAME, 'passwords.json');
  assert.equal(PASSWORDS_SCHEMA_VERSION, 1);
  assert.equal(DEFAULT_GENERATED_PASSWORD_LENGTH, 20);
  assert.equal(storageBarrel.PasswordStore, PasswordStore);
  assert.equal(storageBarrel.createPasswordStore, createPasswordStore);
  assert.equal(storageBarrel.generateStrongPassword, generateStrongPassword);
  assert.equal(storageBarrel.parsePasswordsCsv, parsePasswordsCsv);
  assert.equal(storageBarrel.serializePasswordsCsv, serializePasswordsCsv);
});

test('default safeStorage protector fails closed in pure Node and never writes plaintext', () => {
  const dir = makeTempDir();
  try {
    const store = createPasswordStore({ env: { [TILDE_DATA_DIR_ENV]: dir } });
    assert.equal(store.isEncryptionAvailable(), false);
    assert.equal(store.filePath, path.join(path.resolve(dir), 'passwords.json'));

    assert.throws(
      () =>
        store.saveOrUpdate({
          origin: 'https://github.com',
          username: 'alice',
          password: 'NeverWriteMeInPlaintext!99',
        }),
      (err: unknown) => err instanceof PasswordVaultUnavailableError,
    );

    // Must not create a vault file or leak plaintext on disk.
    assert.equal(fs.existsSync(store.filePath), false);

    // Explicitly unavailable injected protector must also fail closed.
    const lockedProtector = createMockKeyProtector(crypto.randomBytes(32), false);
    const lockedStore = createPasswordStore({ dataDir: dir, keyProtector: lockedProtector });
    assert.equal(lockedStore.isEncryptionAvailable(), false);
    assert.throws(
      () =>
        lockedStore.saveOrUpdate({
          origin: 'https://example.com',
          username: 'bob',
          password: 'SuperSecretPassword!42',
        }),
      (err: unknown) => err instanceof PasswordVaultUnavailableError,
    );
    assert.equal(fs.existsSync(lockedStore.filePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('encrypts passwords & notes at rest with AES-256-GCM, 0o600 perms, zero plaintext on disk, and round-trips across reload', () => {
  const dir = makeTempDir();
  try {
    const protector = createMockKeyProtector();
    let clock = 1_700_000_000_000;
    const store = new PasswordStore({
      dataDir: dir,
      keyProtector: protector,
      now: () => (clock += 1000),
    });

    const passwordA = 'Tr0ub4dor&3-UniqueSecret-αβγ!';
    const notesA = 'Recovery codes:\nABCD-1234\nEFGH-5678 (do not share)';
    const urlEmbeddedPass = 'UrlEmbeddedSecret987';

    const saved = store.saveOrUpdate({
      origin: `https://user:${urlEmbeddedPass}@GitHub.COM:443/login?return_to=/settings`,
      title: 'GitHub',
      username: '  octocat@example.com  ',
      password: passwordA,
      notes: notesA,
    });

    assert.equal(saved.origin, 'https://github.com');
    assert.equal(saved.url, 'https://github.com/login?return_to=/settings');
    assert.equal(saved.title, 'GitHub');
    assert.equal(saved.username, 'octocat@example.com');
    assert.equal(saved.hasNotes, true);
    assert.equal(saved.lastUsedAt, null);
    assert.equal('password' in saved, false);
    assert.equal('notes' in saved, false);

    // Atomic persistence: only passwords.json exists, with restrictive 0o600 permissions.
    assert.deepEqual(fs.readdirSync(dir), ['passwords.json']);
    const mode = fs.statSync(store.filePath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Raw file on disk must contain ZERO plaintext passwords, notes, or URL-embedded secrets.
    const rawDiskText = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawDiskText.includes(passwordA), false);
    assert.equal(rawDiskText.includes('Tr0ub4dor'), false);
    assert.equal(rawDiskText.includes('ABCD-1234'), false);
    assert.equal(rawDiskText.includes('Recovery codes'), false);
    assert.equal(rawDiskText.includes(urlEmbeddedPass), false);

    // Verify AES-256-GCM wire metadata on disk (12-byte IV, 16-byte authTag, wrapped key).
    const parsedDisk = JSON.parse(rawDiskText) as {
      version: number;
      vaultKey: { algorithm: string; protection: string; wrappedKey: string };
      entries: Array<{ secret: { iv: string; authTag: string; ciphertext: string } }>;
    };
    assert.equal(parsedDisk.version, 1);
    assert.equal(parsedDisk.vaultKey.algorithm, 'aes-256-gcm');
    assert.equal(parsedDisk.vaultKey.protection, 'safeStorage');
    assert.ok(parsedDisk.vaultKey.wrappedKey.length > 20);
    assert.equal(parsedDisk.entries.length, 1);
    const firstIv = parsedDisk.entries[0].secret.iv;
    const firstTag = parsedDisk.entries[0].secret.authTag;
    assert.equal(Buffer.from(firstIv, 'base64').length, 12);
    assert.equal(Buffer.from(firstTag, 'base64').length, 16);

    // Updating the same credential must rotate IV (never reuse AES-GCM nonce).
    const passwordB = 'RotatedPassword#2026!';
    store.saveOrUpdate({
      origin: 'https://github.com',
      username: 'octocat@example.com',
      password: passwordB,
    });
    const rawAfterUpdate = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawAfterUpdate.includes(passwordB), false);
    const parsedAfterUpdate = JSON.parse(rawAfterUpdate) as typeof parsedDisk;
    assert.notEqual(parsedAfterUpdate.entries[0].secret.iv, firstIv);

    // Notes omitted on saveOrUpdate must be preserved across password update.
    const secretBeforeReload = store.getSecretById(saved.id);
    assert.ok(secretBeforeReload);
    assert.equal(secretBeforeReload.password, passwordB);
    assert.equal(secretBeforeReload.notes, notesA);

    // Full reload in a fresh PasswordStore instance with the same key protector.
    store.dispose();
    const reloaded = new PasswordStore({
      dataDir: dir,
      keyProtector: protector,
    });
    assert.equal(reloaded.listSummaries().length, 1);
    const decrypted = reloaded.getSecretById(saved.id);
    assert.ok(decrypted);
    assert.equal(decrypted.id, saved.id);
    assert.equal(decrypted.origin, 'https://github.com');
    assert.equal(decrypted.username, 'octocat@example.com');
    assert.equal(decrypted.password, passwordB);
    assert.equal(decrypted.notes, notesA);
    assert.equal(reloaded.getSecretById('non-existent-id'), null);

    // If keychain becomes locked, decryption fails closed.
    reloaded.reload();
    protector.setAvailable(false);
    assert.throws(
      () => reloaded.getSecretById(saved.id),
      (err: unknown) => err instanceof PasswordVaultUnavailableError,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects tampered authTag, ciphertext, IV, AAD (origin/id rebinding), and wrong master key', () => {
  const dir = makeTempDir();
  try {
    const protector = createMockKeyProtector();
    const store = new PasswordStore({ dataDir: dir, keyProtector: protector });

    const entry = store.saveOrUpdate({
      origin: 'https://bank.example.com',
      username: 'customer',
      password: 'BankVaultSecret$999',
      notes: 'PIN: 9876',
    });

    const originalJson = fs.readFileSync(store.filePath, 'utf8');

    const withMutatedFile = (
      mutate: (doc: {
        vaultKey: { wrappedKey: string };
        entries: Array<{
          id: string;
          origin: string;
          secret: { iv: string; authTag: string; ciphertext: string };
        }>;
      }) => void,
    ): PasswordStoreModule.PasswordStore => {
      const doc = JSON.parse(originalJson);
      mutate(doc);
      fs.writeFileSync(store.filePath, JSON.stringify(doc, null, 2), 'utf8');
      return new PasswordStore({ dataDir: dir, keyProtector: protector });
    };

    const flipFirstBitBase64 = (b64: string): string => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] ^= 0x01;
      return buf.toString('base64');
    };

    // 1. Tampered authTag (1-bit flip)
    const badTagStore = withMutatedFile((doc) => {
      doc.entries[0].secret.authTag = flipFirstBitBase64(doc.entries[0].secret.authTag);
    });
    assert.throws(
      () => badTagStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 2. Truncated authTag
    const shortTagStore = withMutatedFile((doc) => {
      doc.entries[0].secret.authTag = Buffer.from(doc.entries[0].secret.authTag, 'base64')
        .subarray(0, 8)
        .toString('base64');
    });
    assert.throws(
      () => shortTagStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 3. Tampered ciphertext
    const badCipherStore = withMutatedFile((doc) => {
      doc.entries[0].secret.ciphertext = flipFirstBitBase64(doc.entries[0].secret.ciphertext);
    });
    assert.throws(
      () => badCipherStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 4. Tampered IV
    const badIvStore = withMutatedFile((doc) => {
      doc.entries[0].secret.iv = flipFirstBitBase64(doc.entries[0].secret.iv);
    });
    assert.throws(
      () => badIvStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 5. AAD origin-rebinding attack (attempt to move bank secret onto attacker origin)
    const swappedOriginStore = withMutatedFile((doc) => {
      doc.entries[0].origin = 'https://evil.attacker.org';
    });
    assert.throws(
      () => swappedOriginStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 6. AAD entryId-rebinding attack
    const swappedIdStore = withMutatedFile((doc) => {
      doc.entries[0].id = 'forged-entry-id';
    });
    assert.throws(
      () => swappedIdStore.getSecretById('forged-entry-id'),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );

    // 7. Wrong key protector / mismatched Keychain key
    fs.writeFileSync(store.filePath, originalJson, 'utf8');
    const wrongProtector = createMockKeyProtector();
    const wrongKeyStore = new PasswordStore({ dataDir: dir, keyProtector: wrongProtector });
    assert.throws(
      () => wrongKeyStore.getSecretById(entry.id),
      (err: unknown) => err instanceof PasswordDecryptionError,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quarantines corrupt JSON file on load and recovers cleanly', () => {
  const dir = makeTempDir();
  try {
    const filePath = path.join(dir, 'passwords.json');
    fs.writeFileSync(filePath, '{ not valid json', 'utf8');

    const logs: string[] = [];
    const protector = createMockKeyProtector();
    const store = new PasswordStore({
      dataDir: dir,
      keyProtector: protector,
      log: (msg) => logs.push(msg),
    });

    assert.deepEqual(store.listSummaries(), []);
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith('passwords.json.corrupt.')));
    assert.ok(logs.length > 0);

    // Store can save cleanly after quarantine.
    const saved = store.saveOrUpdate({
      origin: 'https://recovered.example.com',
      username: 'u',
      password: 'RecoveredPassword!1',
    });
    assert.equal(store.getSecretById(saved.id)?.password, 'RecoveredPassword!1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canonicalizes origins, rejects opaque/file/data/javascript origins, and enforces HTTPS->HTTP non-leakage & subdomain matching', () => {
  // Canonicalization & opaque rejection
  assert.equal(canonicalizePasswordOrigin('HTTPS://Example.COM:443/login?a=1#h'), 'https://example.com');
  assert.equal(canonicalizePasswordOrigin('http://Example.COM:80/signin'), 'http://example.com');
  assert.equal(canonicalizePasswordOrigin('https://example.com:8443/path'), 'https://example.com:8443');
  assert.equal(canonicalizePasswordOrigin('http://localhost:3000/app'), 'http://localhost:3000');
  assert.equal(canonicalizePasswordOrigin('https://[::1]:8443/test'), 'https://[::1]:8443');

  for (const invalid of [
    '',
    '   ',
    'null',
    'about:blank',
    'javascript:alert(1)',
    'data:text/html,<h1>login</h1>',
    'file:///Users/alice/login.html',
    'blob:https://example.com/uuid-123',
    'mailto:alice@example.com',
    'chrome-extension://abcdefghijklmnop/popup.html',
    'ftp://example.com/file',
    'not-a-url',
  ]) {
    assert.equal(canonicalizePasswordOrigin(invalid), null, `expected ${invalid} to be rejected`);
  }

  // Registrable domain / PSL isolation
  assert.equal(getRegistrableDomain('accounts.example.com'), 'example.com');
  assert.equal(getRegistrableDomain('login.acme.co.uk'), 'acme.co.uk');
  assert.equal(getRegistrableDomain('co.uk'), null);
  assert.equal(getRegistrableDomain('alice.github.io'), 'alice.github.io');
  assert.equal(getRegistrableDomain('bob.github.io'), 'bob.github.io');
  assert.equal(getRegistrableDomain('localhost'), null);
  assert.equal(getRegistrableDomain('127.0.0.1'), null);
  assert.equal(getRegistrableDomain('[::1]'), null);

  assert.equal(isSameSiteHttpsSubdomain('https://example.com', 'https://app.example.com'), true);
  assert.equal(isSameSiteHttpsSubdomain('https://auth.acme.co.uk', 'https://app.acme.co.uk'), true);
  assert.equal(isSameSiteHttpsSubdomain('https://alice.github.io', 'https://bob.github.io'), false);
  assert.equal(isSameSiteHttpsSubdomain('https://example.com', 'http://app.example.com'), false);
  assert.equal(isSameSiteHttpsSubdomain('http://example.com', 'http://app.example.com'), false);
  assert.equal(isSameSiteHttpsSubdomain('http://example.com', 'https://app.example.com'), false);
  assert.equal(isSameSiteHttpsSubdomain('https://example.com:8443', 'https://app.example.com'), false);

  const dir = makeTempDir();
  try {
    const protector = createMockKeyProtector();
    let clock = 1_700_000_000_000;
    const store = new PasswordStore({
      dataDir: dir,
      keyProtector: protector,
      now: () => (clock += 1000),
    });

    const httpsApex = store.saveOrUpdate({
      origin: 'https://example.com',
      username: 'apex-user',
      password: 'ApexPassword!1',
    });
    const httpsApp = store.saveOrUpdate({
      origin: 'https://app.example.com',
      username: 'app-user',
      password: 'AppPassword!2',
    });
    const httpsAuth = store.saveOrUpdate({
      origin: 'https://auth.example.com',
      username: 'auth-user',
      password: 'AuthPassword!3',
    });
    const httpsPort = store.saveOrUpdate({
      origin: 'https://app.example.com:8443',
      username: 'port-user',
      password: 'PortPassword!4',
    });
    const httpOnly = store.saveOrUpdate({
      origin: 'http://legacy.internal.test',
      username: 'legacy-user',
      password: 'LegacyPassword!5',
    });
    store.saveOrUpdate({
      origin: 'https://alice.github.io',
      username: 'alice',
      password: 'AlicePagesPassword!6',
    });

    // CRITICAL SECURITY INVARIANT: NEVER leak HTTPS credentials onto HTTP page!
    assert.deepEqual(store.findMatchesForOrigin('http://example.com'), []);
    assert.deepEqual(store.findMatchesForOrigin('http://app.example.com'), []);
    assert.deepEqual(store.findMatchesForOrigin('http://example.com/login'), []);

    // HTTP saved credential matches ONLY exact HTTP origin (never HTTP subdomains or HTTPS).
    const httpExact = store.findMatchesForOrigin('http://legacy.internal.test/login');
    assert.equal(httpExact.length, 1);
    assert.equal(httpExact[0].id, httpOnly.id);
    assert.equal(httpExact[0].matchType, 'exact');
    assert.deepEqual(store.findMatchesForOrigin('http://sub.legacy.internal.test'), []);
    assert.deepEqual(store.findMatchesForOrigin('https://legacy.internal.test'), []);

    // Exact origin first, same-site HTTPS subdomains second.
    store.markUsed(httpsApex.id);
    const matches = store.findMatchesForOrigin('https://app.example.com/dashboard');
    assert.equal(matches.length, 3);
    assert.equal(matches[0].id, httpsApp.id);
    assert.equal(matches[0].matchType, 'exact');
    // Among subdomains, recently used httpsApex ranks ahead of never-used httpsAuth.
    assert.equal(matches[1].id, httpsApex.id);
    assert.equal(matches[1].matchType, 'subdomain');
    assert.equal(matches[2].id, httpsAuth.id);
    assert.equal(matches[2].matchType, 'subdomain');
    // Different port (8443) must NOT be included.
    assert.equal(matches.some((m) => m.id === httpsPort.id), false);

    // Exact-only mode disables subdomain matching.
    const exactOnly = store.findMatchesForOrigin('https://app.example.com', {
      includeSubdomains: false,
    });
    assert.equal(exactOnly.length, 1);
    assert.equal(exactOnly[0].id, httpsApp.id);

    // Multi-tenant hosting isolation (alice.github.io must not leak to bob.github.io).
    assert.deepEqual(store.findMatchesForOrigin('https://bob.github.io'), []);

    // Opaque origins return empty list.
    assert.deepEqual(store.findMatchesForOrigin('javascript:alert(1)'), []);
    assert.deepEqual(store.findMatchesForOrigin('file:///tmp/index.html'), []);
    assert.deepEqual(store.findMatchesForOrigin('data:text/html,hi'), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manages neverSaveOrigins, CRUD lifecycle, AAD re-encryption on origin update, onChange, and per-profile isolation', () => {
  const rootDir = makeTempDir('tilde-profiles-root-');
  try {
    const protector = createMockKeyProtector();
    const defaultDir = resolveProfileDataDir(rootDir, 'default');
    const workDir = resolveProfileDataDir(rootDir, 'work');

    const personalStore = new PasswordStore({ dataDir: defaultDir, keyProtector: protector });
    const workStore = new PasswordStore({ dataDir: workDir, keyProtector: protector });

    const snapshots: PasswordStoreModule.PasswordStoreSnapshot[] = [];
    const unsubscribe = personalStore.onChange((snap) => snapshots.push(snap));

    // Never-save origins
    assert.equal(personalStore.addNeverSaveOrigin('https://Bank.Example.com:443/login'), 'https://bank.example.com');
    assert.equal(personalStore.addNeverSaveOrigin('javascript:alert(1)'), null);
    assert.equal(personalStore.addNeverSaveOrigin('file:///etc/passwd'), null);
    assert.equal(personalStore.isNeverSaveOrigin('https://bank.example.com/transfer'), true);
    assert.equal(personalStore.isNeverSaveOrigin('http://bank.example.com'), false);
    assert.deepEqual(personalStore.listNeverSaveOrigins(), ['https://bank.example.com']);
    assert.equal(personalStore.removeNeverSaveOrigin('https://bank.example.com'), true);
    assert.equal(personalStore.removeNeverSaveOrigin('https://bank.example.com'), false);
    assert.deepEqual(personalStore.listNeverSaveOrigins(), []);

    // Add again to test persistence across reload
    personalStore.addNeverSaveOrigin('https://private.example.org/signin');

    // Save + updateEntry including origin change (must re-encrypt with new AAD!)
    const entry1 = personalStore.saveOrUpdate({
      origin: 'https://old.service.dev',
      username: 'dev',
      password: 'InitialPassword!1',
      notes: 'Original note',
    });
    const entry2 = personalStore.saveOrUpdate({
      origin: 'https://other.service.dev',
      username: 'dev2',
      password: 'OtherPassword!2',
    });

    // Updating origin re-encrypts with new AAD so decryption succeeds cleanly.
    const moved = personalStore.updateEntry(entry1.id, {
      origin: 'https://new.service.dev',
      title: 'New Service',
    });
    assert.ok(moved);
    assert.equal(moved.origin, 'https://new.service.dev');
    assert.equal(moved.title, 'New Service');
    const decryptedMoved = personalStore.getSecretById(entry1.id);
    assert.equal(decryptedMoved?.password, 'InitialPassword!1');
    assert.equal(decryptedMoved?.notes, 'Original note');

    // Duplicate (origin, username) collision rejected on updateEntry.
    assert.throws(
      () =>
        personalStore.updateEntry(entry2.id, {
          origin: 'https://new.service.dev',
          username: 'dev',
        }),
      /already exists/i,
    );

    // Updating unknown ID returns null.
    assert.equal(personalStore.updateEntry('missing-id', { title: 'Nope' }), null);
    assert.equal(personalStore.markUsed('missing-id'), null);

    // Work profile stays completely isolated from default profile.
    workStore.saveOrUpdate({
      origin: 'https://corp.example.com',
      username: 'employee',
      password: 'CorpPassword!3',
    });
    assert.equal(workStore.listSummaries().length, 1);
    assert.equal(personalStore.listSummaries().length, 2);

    // Delete entry
    assert.equal(personalStore.deleteEntry(entry2.id), true);
    assert.equal(personalStore.deleteEntry(entry2.id), false);
    assert.equal(personalStore.listSummaries().length, 1);

    // Verify change listeners fired and never exposed plaintext passwords.
    assert.ok(snapshots.length >= 5);
    for (const snap of snapshots) {
      for (const summary of snap.entries) {
        assert.equal('password' in summary, false);
        assert.equal('notes' in summary, false);
      }
    }
    unsubscribe();
    const countAfterUnsub = snapshots.length;

    // Clear all removes entries & neverSaveOrigins and rotates away vaultKey.
    const cleared = personalStore.clearAll();
    assert.equal(cleared, 1);
    assert.deepEqual(personalStore.listSummaries(), []);
    assert.deepEqual(personalStore.listNeverSaveOrigins(), []);
    assert.equal(snapshots.length, countAfterUnsub);

    const diskAfterClear = JSON.parse(fs.readFileSync(personalStore.filePath, 'utf8'));
    assert.equal(diskAfterClear.vaultKey, null);
    assert.deepEqual(diskAfterClear.entries, []);
    assert.deepEqual(diskAfterClear.neverSaveOrigins, []);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('generateStrongPassword produces unbiased high-entropy passwords with required character classes', () => {
  const samples = new Set<string>();
  const firstCharClasses = { upper: 0, lower: 0, digit: 0, symbol: 0 };

  for (let i = 0; i < 250; i += 1) {
    const pw = generateStrongPassword();
    assert.equal(pw.length, 20);
    assert.match(pw, /[A-Z]/, 'must include uppercase');
    assert.match(pw, /[a-z]/, 'must include lowercase');
    assert.match(pw, /[0-9]/, 'must include digit');
    assert.match(pw, /[!@#$%^&*()\-_=+\[\]{}.,?~]/, 'must include safe symbol');
    samples.add(pw);

    const c0 = pw[0];
    if (/[A-Z]/.test(c0)) firstCharClasses.upper += 1;
    else if (/[a-z]/.test(c0)) firstCharClasses.lower += 1;
    else if (/[0-9]/.test(c0)) firstCharClasses.digit += 1;
    else firstCharClasses.symbol += 1;
  }

  // Zero collisions across 250 CSPRNG samples.
  assert.equal(samples.size, 250);

  // Fisher-Yates shuffle guarantees position 0 is not pinned to uppercase.
  assert.ok(firstCharClasses.lower > 0, 'shuffle must distribute lowercase to index 0');
  assert.ok(firstCharClasses.digit > 0, 'shuffle must distribute digits to index 0');
  assert.ok(firstCharClasses.symbol > 0, 'shuffle must distribute symbols to index 0');

  // Custom options & excludeAmbiguous
  const custom = generateStrongPassword({
    length: 32,
    symbols: false,
    excludeAmbiguous: true,
  });
  assert.equal(custom.length, 32);
  assert.match(custom, /^[A-Za-z0-9]+$/);
  assert.equal(/[0O1lI]/.test(custom), false);

  // Validation errors
  assert.throws(() => generateStrongPassword({ length: 3 }), /between/i);
  assert.throws(() => generateStrongPassword({ length: 300 }), /between/i);
  assert.throws(() => generateStrongPassword({ length: 12.5 }), /integer/i);
  assert.throws(
    () =>
      generateStrongPassword({
        uppercase: false,
        lowercase: false,
        digits: false,
        symbols: false,
      }),
    /character class/i,
  );
});

test('RFC 4180 CSV parser & importCsv/exportCsv support Safari, Chrome, and 1Password formats with quoting, deduplication, and validation', () => {
  // 1. Safari CSV with UTF-8 BOM, quoted commas, escaped quotes, embedded newlines, and invalid rows.
  const safariCsv = [
    '\uFEFFTitle,URL,Username,Password,Notes',
    '"Acme, Inc.",https://acme.example.com/login,alice@acme.com,"p""ass,word!","Line 1\nLine ""2"", with comma"',
    'Bad Scheme,javascript:alert(1),hacker,pass123,nope',
    'Local File,file:///etc/passwd,root,toor,nope',
    'Empty Pass,https://empty.example.com,bob,,missing password',
    'Bad URL,not-a-valid-url,carol,pass123,bad',
    '"Duplicate Acme",https://ACME.EXAMPLE.COM:443/signin,alice@acme.com,"updated""pass,2","Updated note"',
  ].join('\r\n');

  const parsedSafari = parsePasswordsCsv(safariCsv);
  assert.equal(parsedSafari.rows.length, 2);
  assert.equal(parsedSafari.skipped, 4);
  assert.equal(parsedSafari.errors.length, 4);
  assert.equal(parsedSafari.rows[0].title, 'Acme, Inc.');
  assert.equal(parsedSafari.rows[0].origin, 'https://acme.example.com');
  assert.equal(parsedSafari.rows[0].password, 'p"ass,word!');
  assert.equal(parsedSafari.rows[0].notes, 'Line 1\nLine "2", with comma');

  // 2. Chrome CSV format (`name,url,username,password,note`)
  const chromeCsv = [
    'name,url,username,password,note',
    'GitHub,https://github.com/login,octo,ChromePass#1,Personal account',
  ].join('\n');

  // 3. 1Password CSV format (`Title,Website,Username,Password,OTPAuth,Notes`)
  const onePasswordCsv = [
    'Title,Website,Username,Password,OTPAuth,Notes',
    'Linear,https://linear.app/login,dev@studio.io,=FormulaStart+Pass!,,Workspace login',
  ].join('\r\n');

  const dir1 = makeTempDir('tilde-csv-1-');
  const dir2 = makeTempDir('tilde-csv-2-');
  try {
    const protector = createMockKeyProtector();
    const store1 = new PasswordStore({ dataDir: dir1, keyProtector: protector });

    // Import Safari CSV: first Acme imports (1), duplicate Acme updates (1), 4 bad rows skipped.
    const r1 = store1.importCsv(safariCsv);
    assert.equal(r1.imported, 1);
    assert.equal(r1.updated, 1);
    assert.equal(r1.skipped, 4);
    assert.equal(r1.errors.length, 4);

    // Import Chrome & 1Password CSVs.
    const r2 = store1.importCsv(chromeCsv);
    assert.deepEqual(r2, { imported: 1, updated: 0, skipped: 0, errors: [] });
    const r3 = store1.importCsv(onePasswordCsv);
    assert.deepEqual(r3, { imported: 1, updated: 0, skipped: 0, errors: [] });

    assert.equal(store1.listSummaries().length, 3);

    // Re-importing Chrome CSV updates existing (origin, username) rather than duplicating.
    const r2Again = store1.importCsv(
      'name,url,username,password,note\nGitHub,https://github.com/login,octo,ChromePass#2,Rotated note\n',
    );
    assert.deepEqual(r2Again, { imported: 0, updated: 1, skipped: 0, errors: [] });
    assert.equal(store1.listSummaries().length, 3);

    // Export in Safari format AND Chrome format, then round-trip into a brand-new store.
    const exportedSafari = store1.exportCsv({ format: 'safari' });
    assert.ok(exportedSafari.startsWith('Title,URL,Username,Password,Notes\r\n'));

    const exportedChrome = store1.exportCsv({ format: 'chrome' });
    assert.ok(exportedChrome.startsWith('name,url,username,password,note\r\n'));

    const store2 = new PasswordStore({ dataDir: dir2, keyProtector: createMockKeyProtector() });
    const roundTripResult = store2.importCsv(exportedSafari);
    assert.deepEqual(roundTripResult, { imported: 3, updated: 0, skipped: 0, errors: [] });

    const s1List = store1.listSummaries();
    const s2List = store2.listSummaries();
    assert.equal(s2List.length, s1List.length);

    for (let i = 0; i < s1List.length; i += 1) {
      const secret1 = store1.getSecretById(s1List[i].id)!;
      const secret2 = store2.getSecretById(s2List[i].id)!;
      assert.equal(secret2.origin, secret1.origin);
      assert.equal(secret2.url, secret1.url);
      assert.equal(secret2.title, secret1.title);
      assert.equal(secret2.username, secret1.username);
      assert.equal(secret2.password, secret1.password);
      assert.equal(secret2.notes, secret1.notes);
    }

    // Verify Chrome-format export also round-trips cleanly.
    const parsedChromeExport = parsePasswordsCsv(exportedChrome);
    assert.equal(parsedChromeExport.rows.length, 3);
    assert.equal(parsedChromeExport.skipped, 0);
    assert.equal(parsedChromeExport.errors.length, 0);

    // Direct serializePasswordsCsv check with tricky quotes/newlines.
    const serialized = serializePasswordsCsv([
      {
        title: 'Quote "Site"',
        origin: 'https://quote.example.com',
        username: 'user,name',
        password: 'pw"\nnextline',
        notes: 'multi\r\nline',
      },
    ]);
    const reparsed = parsePasswordsCsv(serialized);
    assert.equal(reparsed.rows.length, 1);
    assert.equal(reparsed.rows[0].title, 'Quote "Site"');
    assert.equal(reparsed.rows[0].username, 'user,name');
    assert.equal(reparsed.rows[0].password, 'pw"\nnextline');
    assert.equal(reparsed.rows[0].notes, 'multi\r\nline');
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});
