/**
 * Zero-dependency encrypted per-profile PasswordStore for Tilde.
 *
 * Security architecture:
 * - Persists to `<profileDataDir>/passwords.json` atomically via `atomic-fs.ts`
 *   with `0o600` file permissions and corrupt-file quarantine.
 * - Generates a random 32-byte per-profile AES-256-GCM vault master key wrapped
 *   through an injectable `VaultKeyProtector` (defaulting lazily to Electron
 *   `safeStorage` -> macOS Keychain when running inside Electron).
 * - Refuses to store or unlock secrets if key protection is unavailable (never
 *   silently falls back to plaintext).
 * - Encrypts each credential's secret payload (`password` + `notes`) using
 *   AES-256-GCM with a fresh random 12-byte IV, 16-byte authentication tag, and
 *   AAD cryptographically bound to `(entryId, origin)`.
 * - Enforces strict origin canonicalization and HTTPS-only same-site subdomain
 *   matching (never leaks HTTPS credentials onto HTTP origins).
 * - Provides a CSPRNG strong password generator (`crypto.randomInt` + unbiased
 *   Fisher-Yates shuffle) and RFC 4180 CSV import/export compatible with Safari,
 *   Chrome, and 1Password.
 */

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import {
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type DataDirOptions,
} from './atomic-fs';

export const PASSWORDS_FILE_NAME = 'passwords.json';
export const PASSWORDS_SCHEMA_VERSION = 1 as const;
export const DEFAULT_GENERATED_PASSWORD_LENGTH = 20;

const MASTER_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;
const AAD_DOMAIN_PREFIX = 'tilde-password-vault-v1';

const UPPERCASE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWERCASE_CHARS = 'abcdefghijklmnopqrstuvwxyz';
const DIGIT_CHARS = '0123456789';
const SAFE_SYMBOL_CHARS = '!@#$%^&*()-_=+[]{}.,?~';
const AMBIGUOUS_CHAR_RE = /[0O1lI]/g;

const MAX_GENERATED_PASSWORD_LENGTH = 256;
const MIN_GENERATED_PASSWORD_LENGTH = 4;

/**
 * Known multi-part public suffixes and multi-tenant hosting suffixes where
 * sibling subdomains belong to independent security principals and must NOT
 * share credentials via same-site subdomain matching.
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set<string>([
  // Common country-code second-level public suffixes
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'me.uk',
  'net.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'ac.jp',
  'ed.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'co.nz',
  'org.nz',
  'net.nz',
  'govt.nz',
  'co.kr',
  'or.kr',
  'ne.kr',
  'go.kr',
  'ac.kr',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'com.tw',
  'org.tw',
  'net.tw',
  'com.hk',
  'org.hk',
  'net.hk',
  'com.sg',
  'org.sg',
  'net.sg',
  'com.mx',
  'org.mx',
  'gob.mx',
  'co.in',
  'net.in',
  'org.in',
  'gov.in',
  'co.za',
  'org.za',
  'gov.za',
  'co.il',
  'org.il',
  'gov.il',
  'com.tr',
  'org.tr',
  'gov.tr',
  'com.ar',
  'org.ar',
  'com.pl',
  'net.pl',
  'org.pl',
  'com.ua',
  'org.ua',
  'com.my',
  'org.my',
  'com.ph',
  'org.ph',
  'com.vn',
  'co.id',
  'or.id',
  'co.th',
  'in.th',
  'com.co',
  'com.pe',
  'com.ve',
  'com.es',
  'com.fr',
  'com.de',
  'com.it',
  'com.ru',
  'co.at',
  'or.at',
  // Multi-tenant hosting platforms (PSL private section)
  'github.io',
  'gitlab.io',
  'netlify.app',
  'vercel.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'herokuapp.com',
  'appspot.com',
  'cloudfront.net',
  'amazonaws.com',
  'azurewebsites.net',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'supabase.co',
  'glitch.me',
  'replit.dev',
  'deno.dev',
]);

interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Platform key-wrapping abstraction (defaults lazily to Electron `safeStorage`,
 * which uses macOS Keychain on macOS).
 */
export interface VaultKeyProtector {
  isAvailable(): boolean;
  encryptString(plaintext: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export class PasswordVaultUnavailableError extends Error {
  constructor(
    message = 'Platform key protection (Electron safeStorage / macOS Keychain) is unavailable; refusing to store or unlock credentials in plaintext.',
  ) {
    super(message);
    this.name = 'PasswordVaultUnavailableError';
  }
}

export class PasswordDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordDecryptionError';
  }
}

export interface PasswordEntrySummary {
  id: string;
  origin: string;
  url?: string;
  title: string;
  username: string;
  hasNotes: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

export type PasswordMatchType = 'exact' | 'subdomain';

export interface PasswordMatch extends PasswordEntrySummary {
  matchType: PasswordMatchType;
}

export interface PasswordSecret {
  id: string;
  origin: string;
  url?: string;
  title: string;
  username: string;
  password: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

export interface SavePasswordInput {
  origin?: string;
  url?: string;
  title?: string;
  username: string;
  password: string;
  notes?: string;
}

export interface UpdatePasswordPatch {
  origin?: string;
  url?: string | null;
  title?: string;
  username?: string;
  password?: string;
  notes?: string;
}

export interface FindMatchesOptions {
  /**
   * Include same-site subdomain matches when BOTH the saved credential and
   * target origin use `https:` with the same port (default: true).
   */
  includeSubdomains?: boolean;
}

export interface PasswordStoreSnapshot {
  entries: PasswordEntrySummary[];
  neverSaveOrigins: string[];
}

export type PasswordChangeListener = (snapshot: PasswordStoreSnapshot) => void;

export interface PasswordStoreOptions extends DataDirOptions {
  /** Override exact passwords JSON file path. */
  filePath?: string;
  /** Injectable platform key protector (defaults lazily to Electron `safeStorage`). */
  keyProtector?: VaultKeyProtector;
  /** Move corrupt JSON files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Clock function for timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

export interface GeneratePasswordOptions {
  /** Desired length (default: 20). */
  length?: number;
  /** Include uppercase ASCII letters (default: true). */
  uppercase?: boolean;
  /** Include lowercase ASCII letters (default: true). */
  lowercase?: boolean;
  /** Include ASCII digits (default: true). */
  digits?: boolean;
  /** Include safe ASCII symbols (default: true). */
  symbols?: boolean;
  /** Exclude visually ambiguous characters (`0`, `O`, `1`, `l`, `I`) (default: false). */
  excludeAmbiguous?: boolean;
}

export interface ParsedPasswordCsvRow {
  rowNumber: number;
  title: string;
  url: string;
  origin: string;
  username: string;
  password: string;
  notes: string;
}

export interface CsvParseError {
  row: number;
  reason: string;
}

export interface ParsePasswordsCsvResult {
  rows: ParsedPasswordCsvRow[];
  skipped: number;
  errors: CsvParseError[];
}

export interface ImportPasswordsCsvResult {
  imported: number;
  updated: number;
  skipped: number;
  errors: CsvParseError[];
}

export interface SerializePasswordsCsvOptions {
  /** Header style: `'safari'` (`Title,URL,Username,Password,Notes`) or `'chrome'` (`name,url,username,password,note`). Defaults to `'safari'`. */
  format?: 'safari' | 'chrome';
}

interface PersistedVaultKey {
  algorithm: 'aes-256-gcm';
  protection: 'safeStorage';
  wrappedKey: string;
}

interface PersistedEncryptedSecret {
  iv: string;
  authTag: string;
  ciphertext: string;
}

interface PersistedPasswordEntry {
  id: string;
  origin: string;
  url?: string;
  title: string;
  username: string;
  hasNotes: boolean;
  secret: PersistedEncryptedSecret;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

interface PersistedPasswordsFile {
  version: typeof PASSWORDS_SCHEMA_VERSION;
  savedAt: number;
  vaultKey: PersistedVaultKey | null;
  entries: PersistedPasswordEntry[];
  neverSaveOrigins: string[];
}

interface SecretPayload {
  password: string;
  notes: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function getElectronSafeStorage(): ElectronSafeStorageLike | null {
  if (!process.versions?.electron) {
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as
      | { safeStorage?: Partial<ElectronSafeStorageLike> }
      | string;
    if (
      electronMod &&
      typeof electronMod === 'object' &&
      electronMod.safeStorage &&
      typeof electronMod.safeStorage.isEncryptionAvailable === 'function' &&
      typeof electronMod.safeStorage.encryptString === 'function' &&
      typeof electronMod.safeStorage.decryptString === 'function'
    ) {
      return electronMod.safeStorage as ElectronSafeStorageLike;
    }
  } catch {
    // Running outside Electron runtime.
  }
  return null;
}

/**
 * Returns the default `VaultKeyProtector` backed lazily by Electron `safeStorage`
 * (macOS Keychain). Never falls back to plaintext when `safeStorage` is unavailable.
 */
export function createElectronSafeStorageProtector(): VaultKeyProtector {
  return {
    isAvailable(): boolean {
      const safeStorage = getElectronSafeStorage();
      if (!safeStorage) return false;
      try {
        return safeStorage.isEncryptionAvailable() === true;
      } catch {
        return false;
      }
    },
    encryptString(plaintext: string): Buffer {
      const safeStorage = getElectronSafeStorage();
      if (!safeStorage || safeStorage.isEncryptionAvailable() !== true) {
        throw new PasswordVaultUnavailableError();
      }
      return safeStorage.encryptString(plaintext);
    },
    decryptString(encrypted: Buffer): string {
      const safeStorage = getElectronSafeStorage();
      if (!safeStorage || safeStorage.isEncryptionAvailable() !== true) {
        throw new PasswordVaultUnavailableError();
      }
      return safeStorage.decryptString(encrypted);
    },
  };
}

/**
 * Canonicalizes a URL or origin string for credential matching and storage into
 * `protocol://host[:port]`.
 *
 * - Accepts only `http:` and `https:` URLs with a non-empty hostname.
 * - Rejects opaque, `javascript:`, `data:`, `file:`, `about:`, `blob:`, and
 *   other non-HTTP(S) schemes.
 * - Lowercases scheme and host, strips default ports (`:80`, `:443`), strips
 *   embedded credentials, paths, queries, and fragments.
 */
export function canonicalizePasswordOrigin(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname) return null;
  if (!parsed.origin || parsed.origin === 'null') return null;
  return parsed.origin;
}

/**
 * Strips any embedded `username`/`password` from a valid HTTP(S) URL so credentials
 * embedded in URLs can never be persisted in plaintext metadata.
 */
function sanitizeCredentialUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname || !parsed.origin || parsed.origin === 'null') {
    return null;
  }

  parsed.username = '';
  parsed.password = '';
  return parsed.toString();
}

function isIpLiteralHostname(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname.includes(':') || hostname.startsWith('[') || hostname.endsWith(']')) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return true;
  }
  // Numeric integer / hex / octal IPv4 shorthand hostnames (already canonicalized by URL,
  // but reject all-numeric final labels defensively).
  if (/^\d+$/.test(hostname)) {
    return true;
  }
  return false;
}

/**
 * Computes the effective registrable domain (eTLD+1) for same-site HTTPS subdomain
 * matching. Returns `null` for IP literals, `localhost`, single-label hosts, or
 * bare public suffixes.
 */
export function getRegistrableDomain(hostname: string): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized || normalized === 'localhost' || isIpLiteralHostname(normalized)) {
    return null;
  }

  const labels = normalized.split('.');
  if (labels.length < 2 || labels.some((label) => label.length === 0)) {
    return null;
  }

  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    if (labels.length < 3) {
      return null;
    }
    return labels.slice(-3).join('.');
  }

  return lastTwo;
}

/**
 * Returns `true` iff `savedOrigin` and `targetOrigin` are distinct origins that
 * both use `https:`, share the exact same port, and belong to the same
 * registrable domain (eTLD+1).
 *
 * Security invariant: NEVER returns `true` if either origin is `http:`.
 */
export function isSameSiteHttpsSubdomain(savedOrigin: string, targetOrigin: string): boolean {
  const canonicalSaved = canonicalizePasswordOrigin(savedOrigin);
  const canonicalTarget = canonicalizePasswordOrigin(targetOrigin);
  if (!canonicalSaved || !canonicalTarget || canonicalSaved === canonicalTarget) {
    return false;
  }

  const savedUrl = new URL(canonicalSaved);
  const targetUrl = new URL(canonicalTarget);

  if (savedUrl.protocol !== 'https:' || targetUrl.protocol !== 'https:') {
    return false;
  }
  if (savedUrl.port !== targetUrl.port) {
    return false;
  }

  const savedDomain = getRegistrableDomain(savedUrl.hostname);
  const targetDomain = getRegistrableDomain(targetUrl.hostname);
  if (!savedDomain || !targetDomain) {
    return false;
  }

  return savedDomain === targetDomain;
}

function buildEntryAad(entryId: string, origin: string): Buffer {
  return Buffer.from(`${AAD_DOMAIN_PREFIX}\u0000${entryId}\u0000${origin}`, 'utf8');
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PasswordDecryptionError(`Invalid encrypted payload: missing ${label}.`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new PasswordDecryptionError(`Invalid encrypted payload: malformed base64 in ${label}.`);
  }
  return Buffer.from(value, 'base64');
}

function encryptSecretPayload(
  masterKey: Buffer,
  entryId: string,
  origin: string,
  payload: SecretPayload,
): PersistedEncryptedSecret {
  const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  cipher.setAAD(buildEntryAad(entryId, origin));
  const serialized = JSON.stringify({
    password: payload.password,
    notes: payload.notes,
  });
  const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptSecretPayload(
  masterKey: Buffer,
  entryId: string,
  origin: string,
  secret: PersistedEncryptedSecret,
): SecretPayload {
  const iv = decodeStrictBase64(secret.iv, 'iv');
  if (iv.length !== AES_GCM_IV_BYTES) {
    throw new PasswordDecryptionError(
      `Invalid AES-GCM IV length (${iv.length} bytes; expected ${AES_GCM_IV_BYTES}).`,
    );
  }

  const authTag = decodeStrictBase64(secret.authTag, 'authTag');
  if (authTag.length !== AES_GCM_AUTH_TAG_BYTES) {
    throw new PasswordDecryptionError(
      `Invalid AES-GCM authTag length (${authTag.length} bytes; expected ${AES_GCM_AUTH_TAG_BYTES}).`,
    );
  }

  const ciphertext = decodeStrictBase64(secret.ciphertext, 'ciphertext');

  let plaintext: string;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv, {
      authTagLength: AES_GCM_AUTH_TAG_BYTES,
    });
    decipher.setAAD(buildEntryAad(entryId, origin));
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (error) {
    throw new PasswordDecryptionError(
      `Failed to authenticate or decrypt credential "${entryId}": ${String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch (error) {
    throw new PasswordDecryptionError(
      `Decrypted credential payload for "${entryId}" is not valid JSON: ${String(error)}`,
    );
  }

  if (!isRecord(parsed) || typeof parsed.password !== 'string') {
    throw new PasswordDecryptionError(
      `Decrypted credential payload for "${entryId}" has an invalid structure.`,
    );
  }

  return {
    password: parsed.password,
    notes: typeof parsed.notes === 'string' ? parsed.notes : '',
  };
}

function cloneSummary(entry: PersistedPasswordEntry): PasswordEntrySummary {
  const summary: PasswordEntrySummary = {
    id: entry.id,
    origin: entry.origin,
    title: entry.title,
    username: entry.username,
    hasNotes: entry.hasNotes,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastUsedAt: entry.lastUsedAt,
  };
  if (entry.url !== undefined) {
    summary.url = entry.url;
  }
  return summary;
}

function compareSummaries(a: PasswordEntrySummary, b: PasswordEntrySummary): number {
  const originDiff = a.origin.localeCompare(b.origin);
  if (originDiff !== 0) return originDiff;
  const userDiff = a.username.localeCompare(b.username);
  if (userDiff !== 0) return userDiff;
  return a.id.localeCompare(b.id);
}

function compareMatches(a: PasswordMatch, b: PasswordMatch): number {
  if (a.matchType !== b.matchType) {
    return a.matchType === 'exact' ? -1 : 1;
  }
  const aUsed = a.lastUsedAt ?? -1;
  const bUsed = b.lastUsedAt ?? -1;
  if (aUsed !== bUsed) {
    return bUsed - aUsed;
  }
  if (a.updatedAt !== b.updatedAt) {
    return b.updatedAt - a.updatedAt;
  }
  return compareSummaries(a, b);
}

function makeOriginUsernameKey(origin: string, username: string): string {
  return `${origin}\u0000${username}`;
}

function defaultTitleForOrigin(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/**
 * Generates a cryptographically strong password using Node's `crypto.randomInt`
 * (rejection-sampled CSPRNG with zero modulo bias) and an unbiased Fisher-Yates
 * shuffle.
 *
 * Defaults to length 20 with guaranteed inclusion of uppercase, lowercase,
 * digits, and safe symbols.
 */
export function generateStrongPassword(options: GeneratePasswordOptions = {}): string {
  const length = options.length ?? DEFAULT_GENERATED_PASSWORD_LENGTH;
  if (!Number.isInteger(length)) {
    throw new Error('Password length must be an integer.');
  }
  if (length < MIN_GENERATED_PASSWORD_LENGTH || length > MAX_GENERATED_PASSWORD_LENGTH) {
    throw new Error(
      `Password length must be between ${MIN_GENERATED_PASSWORD_LENGTH} and ${MAX_GENERATED_PASSWORD_LENGTH}.`,
    );
  }

  const useUpper = options.uppercase ?? true;
  const useLower = options.lowercase ?? true;
  const useDigits = options.digits ?? true;
  const useSymbols = options.symbols ?? true;
  const excludeAmbiguous = options.excludeAmbiguous ?? false;

  const filterChars = (chars: string): string =>
    excludeAmbiguous ? chars.replace(AMBIGUOUS_CHAR_RE, '') : chars;

  const enabledSets: string[] = [];
  if (useUpper) enabledSets.push(filterChars(UPPERCASE_CHARS));
  if (useLower) enabledSets.push(filterChars(LOWERCASE_CHARS));
  if (useDigits) enabledSets.push(filterChars(DIGIT_CHARS));
  if (useSymbols) enabledSets.push(filterChars(SAFE_SYMBOL_CHARS));

  if (enabledSets.length === 0) {
    throw new Error('At least one character class must be enabled.');
  }
  if (length < enabledSets.length) {
    throw new Error(
      `Password length (${length}) must be at least the number of enabled character classes (${enabledSets.length}).`,
    );
  }

  const chars: string[] = [];

  // Guarantee at least one character from each enabled character class.
  for (const set of enabledSets) {
    chars.push(set[crypto.randomInt(0, set.length)]);
  }

  const pool = enabledSets.join('');
  for (let i = chars.length; i < length; i += 1) {
    chars.push(pool[crypto.randomInt(0, pool.length)]);
  }

  // Unbiased Fisher-Yates shuffle using crypto.randomInt.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

// ---------------------------------------------------------------------------
// RFC 4180 CSV Import & Export (Safari / Chrome / 1Password compatible)
// ---------------------------------------------------------------------------

type CsvColumnRole = 'title' | 'url' | 'username' | 'password' | 'notes';

const CSV_HEADER_ALIASES: Readonly<Record<string, CsvColumnRole>> = {
  // Title / Name
  title: 'title',
  name: 'title',
  site: 'title',
  sitename: 'title',
  label: 'title',
  // URL / Website
  url: 'url',
  urls: 'url',
  website: 'url',
  websites: 'url',
  origin: 'url',
  hostname: 'url',
  host: 'url',
  address: 'url',
  uri: 'url',
  loginuri: 'url',
  // Username / Login
  username: 'username',
  user: 'username',
  login: 'username',
  loginusername: 'username',
  email: 'username',
  account: 'username',
  // Password
  password: 'password',
  pass: 'password',
  loginpassword: 'password',
  secret: 'password',
  // Notes
  notes: 'notes',
  note: 'notes',
  comment: 'notes',
  comments: 'notes',
  extra: 'notes',
};

function normalizeCsvHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

interface RawCsvRecord {
  lineNumber: number;
  fields: string[];
}

interface ParseRawCsvResult {
  records: RawCsvRecord[];
  errors: CsvParseError[];
}

/**
 * Strict RFC 4180 CSV parser supporting quoted fields, embedded commas,
 * doubled-quote escaping (`""`), embedded CRLF/LF newlines, and UTF-8 BOM.
 */
function parseRawRfc4180Csv(input: string): ParseRawCsvResult {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const records: RawCsvRecord[] = [];
  const errors: CsvParseError[] = [];

  if (text.length === 0) {
    return { records, errors };
  }

  let i = 0;
  let lineNumber = 1;
  let recordStartLine = 1;
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldJustEndedQuote = false;
  let atFieldStart = true;

  const pushField = (): void => {
    fields.push(field);
    field = '';
    inQuotes = false;
    fieldJustEndedQuote = false;
    atFieldStart = true;
  };

  const pushRecord = (): void => {
    pushField();
    // Skip trailing empty record created by final newline.
    const isCompletelyEmpty = fields.length === 1 && fields[0] === '';
    if (!isCompletelyEmpty) {
      records.push({ lineNumber: recordStartLine, fields });
    }
    fields = [];
    recordStartLine = lineNumber;
  };

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        fieldJustEndedQuote = true;
        i += 1;
        continue;
      }
      if (ch === '\r') {
        if (i + 1 < text.length && text[i + 1] === '\n') {
          field += '\r\n';
          i += 2;
        } else {
          field += '\r';
          i += 1;
        }
        lineNumber += 1;
        continue;
      }
      if (ch === '\n') {
        field += '\n';
        lineNumber += 1;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (atFieldStart && ch === '"') {
      inQuotes = true;
      atFieldStart = false;
      i += 1;
      continue;
    }

    if (ch === ',') {
      pushField();
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && i + 1 < text.length && text[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      lineNumber += 1;
      pushRecord();
      continue;
    }

    if (fieldJustEndedQuote) {
      // Tolerate trailing spaces after a closing quote, otherwise flag syntax error.
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      errors.push({
        row: recordStartLine,
        reason: `Unexpected character ${JSON.stringify(ch)} after closing quote.`,
      });
      fieldJustEndedQuote = false;
    }

    field += ch;
    atFieldStart = false;
    i += 1;
  }

  if (inQuotes) {
    errors.push({
      row: recordStartLine,
      reason: 'Unterminated quoted CSV field.',
    });
  }

  if (fields.length > 0 || field.length > 0) {
    pushRecord();
  }

  return { records, errors };
}

/**
 * Parses an RFC 4180 CSV string exported from Safari, Chrome, or 1Password into
 * validated credential rows with per-row error reporting.
 */
export function parsePasswordsCsv(csvText: string): ParsePasswordsCsvResult {
  if (typeof csvText !== 'string' || csvText.trim().length === 0) {
    return { rows: [], skipped: 0, errors: [] };
  }

  const { records, errors } = parseRawRfc4180Csv(csvText);
  if (records.length === 0) {
    return { rows: [], skipped: 0, errors };
  }

  const headerRecord = records[0];
  const columnIndices: Partial<Record<CsvColumnRole, number>> = {};

  for (let idx = 0; idx < headerRecord.fields.length; idx += 1) {
    const normalized = normalizeCsvHeader(headerRecord.fields[idx]);
    const role = CSV_HEADER_ALIASES[normalized];
    if (role && columnIndices[role] === undefined) {
      columnIndices[role] = idx;
    }
  }

  if (columnIndices.url === undefined || columnIndices.password === undefined) {
    const missing: string[] = [];
    if (columnIndices.url === undefined) missing.push('url');
    if (columnIndices.password === undefined) missing.push('password');
    errors.push({
      row: headerRecord.lineNumber,
      reason: `Missing required CSV header column(s): ${missing.join(', ')}.`,
    });
    return {
      rows: [],
      skipped: Math.max(0, records.length - 1),
      errors,
    };
  }

  const rows: ParsedPasswordCsvRow[] = [];
  let skipped = 0;

  for (let r = 1; r < records.length; r += 1) {
    const record = records[r];
    const rowNumber = record.lineNumber;
    const getField = (role: CsvColumnRole): string => {
      const col = columnIndices[role];
      if (col === undefined || col >= record.fields.length) return '';
      return record.fields[col];
    };

    const rawUrl = getField('url').trim();
    const rawUsername = getField('username').trim();
    const rawPassword = getField('password');
    const rawTitle = getField('title').trim();
    const rawNotes = getField('notes');

    // Ignore completely blank rows.
    if (!rawUrl && !rawUsername && !rawPassword && !rawTitle && !rawNotes.trim()) {
      continue;
    }

    const origin = canonicalizePasswordOrigin(rawUrl);
    if (!origin) {
      skipped += 1;
      errors.push({
        row: rowNumber,
        reason: `Invalid or unsupported URL: ${JSON.stringify(rawUrl)}`,
      });
      continue;
    }

    if (rawPassword.length === 0) {
      skipped += 1;
      errors.push({
        row: rowNumber,
        reason: `Missing password for ${origin}.`,
      });
      continue;
    }

    const sanitizedUrl = sanitizeCredentialUrl(rawUrl) ?? origin;
    rows.push({
      rowNumber,
      title: rawTitle || defaultTitleForOrigin(origin),
      url: sanitizedUrl,
      origin,
      username: rawUsername,
      password: rawPassword,
      notes: rawNotes,
    });
  }

  return { rows, skipped, errors };
}

function escapeCsvField(value: string): string {
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Serializes credentials into an RFC 4180 CSV string compatible with Safari,
 * Chrome, and 1Password.
 */
export function serializePasswordsCsv(
  entries: ReadonlyArray<{
    title: string;
    url?: string;
    origin: string;
    username: string;
    password: string;
    notes?: string;
  }>,
  options: SerializePasswordsCsvOptions = {},
): string {
  const format = options.format ?? 'safari';
  const header =
    format === 'chrome'
      ? ['name', 'url', 'username', 'password', 'note']
      : ['Title', 'URL', 'Username', 'Password', 'Notes'];

  const lines: string[] = [header.join(',')];

  for (const entry of entries) {
    const urlValue = entry.url || entry.origin;
    const rowFields = [
      escapeCsvField(entry.title),
      escapeCsvField(urlValue),
      escapeCsvField(entry.username),
      escapeCsvField(entry.password),
      escapeCsvField(entry.notes ?? ''),
    ];
    lines.push(rowFields.join(','));
  }

  return `${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// PasswordStore
// ---------------------------------------------------------------------------

export class PasswordStore {
  readonly dataDir: string;
  readonly filePath: string;

  private readonly keyProtector: VaultKeyProtector;
  private readonly quarantineCorrupt: boolean;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly entries = new Map<string, PersistedPasswordEntry>();
  private readonly neverSaveOrigins = new Set<string>();
  private readonly listeners = new Set<PasswordChangeListener>();

  private vaultKey: PersistedVaultKey | null = null;
  private masterKey: Buffer | null = null;

  constructor(options: PasswordStoreOptions = {}) {
    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.dataDir = path.dirname(this.filePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.filePath = path.join(this.dataDir, PASSWORDS_FILE_NAME);
    }

    this.keyProtector = options.keyProtector ?? createElectronSafeStorageProtector();
    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.log(`[tilde:passwords] ${message}`));

    this.loadFromDisk();
  }

  /**
   * Returns `true` if platform key protection (`safeStorage` / injected protector)
   * is available to encrypt or decrypt secrets.
   */
  isEncryptionAvailable(): boolean {
    try {
      return this.keyProtector.isAvailable() === true;
    } catch {
      return false;
    }
  }

  /**
   * Lists metadata summaries for all saved credentials (never includes plaintext
   * passwords or notes), sorted deterministically by origin, username, and ID.
   */
  listSummaries(): PasswordEntrySummary[] {
    return Array.from(this.entries.values(), cloneSummary).sort(compareSummaries);
  }

  /**
   * Returns the metadata summary for a single entry ID, or `null` if not found.
   */
  getSummaryById(id: string): PasswordEntrySummary | null {
    const entry = this.entries.get(id);
    return entry ? cloneSummary(entry) : null;
  }

  /**
   * Finds credential summaries matching `origin`.
   *
   * - Exact canonical origin matches are returned first (`matchType: 'exact'`).
   * - Same-site subdomain matches (`matchType: 'subdomain'`) are optionally
   *   included ONLY when both saved credential and target page use `https:`
   *   with the same port.
   * - NEVER leaks an `https:` credential onto an `http:` page.
   * - Rejects opaque/non-HTTP(S) origins (returns `[]`).
   */
  findMatchesForOrigin(origin: string, options: FindMatchesOptions = {}): PasswordMatch[] {
    const targetOrigin = canonicalizePasswordOrigin(origin);
    if (!targetOrigin) return [];

    const includeSubdomains = options.includeSubdomains ?? true;
    const matches: PasswordMatch[] = [];

    for (const entry of this.entries.values()) {
      if (entry.origin === targetOrigin) {
        matches.push({
          ...cloneSummary(entry),
          matchType: 'exact',
        });
      } else if (includeSubdomains && isSameSiteHttpsSubdomain(entry.origin, targetOrigin)) {
        matches.push({
          ...cloneSummary(entry),
          matchType: 'subdomain',
        });
      }
    }

    return matches.sort(compareMatches);
  }

  /**
   * Decrypts and returns the secret credential payload for `id`, or `null` if no
   * entry with `id` exists.
   *
   * Throws `PasswordVaultUnavailableError` if key protection is unavailable, or
   * `PasswordDecryptionError` if the ciphertext, IV, authTag, or bound AAD
   * (`entryId + origin`) has been tampered with or corrupted.
   */
  getSecretById(id: string): PasswordSecret | null {
    const entry = this.entries.get(id);
    if (!entry) return null;

    const masterKey = this.requireExistingMasterKey();
    const payload = decryptSecretPayload(masterKey, entry.id, entry.origin, entry.secret);

    const result: PasswordSecret = {
      id: entry.id,
      origin: entry.origin,
      title: entry.title,
      username: entry.username,
      password: payload.password,
      notes: payload.notes,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      lastUsedAt: entry.lastUsedAt,
    };
    if (entry.url !== undefined) {
      result.url = entry.url;
    }
    return result;
  }

  /**
   * Saves a new credential or updates an existing credential matching the same
   * canonical `(origin, username)`.
   *
   * Encrypts `password` and `notes` with AES-256-GCM using a fresh 12-byte IV
   * and AAD bound to `(entryId, origin)`.
   */
  saveOrUpdate(input: SavePasswordInput): PasswordEntrySummary {
    const saved = this.upsertEntryInternal(input);
    this.persistNow();
    this.emitChange();
    return cloneSummary(saved.entry);
  }

  /**
   * Updates fields on an existing credential by `id`.
   *
   * Re-encrypts with a fresh random IV whenever `password`, `notes`, or `origin`
   * changes (because AAD is bound to `entryId + origin`). Returns `null` if `id`
   * does not exist.
   */
  updateEntry(id: string, patch: UpdatePasswordPatch): PasswordEntrySummary | null {
    const existing = this.entries.get(id);
    if (!existing) return null;

    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Update patch must be an object.');
    }

    let nextOrigin = existing.origin;
    let nextUrl = existing.url;

    if (patch.origin !== undefined) {
      if (typeof patch.origin !== 'string') {
        throw new Error(`Invalid credential origin: ${JSON.stringify(patch.origin)}`);
      }
      const canonical = canonicalizePasswordOrigin(patch.origin);
      if (!canonical) {
        throw new Error(`Invalid credential origin: ${JSON.stringify(patch.origin)}`);
      }
      nextOrigin = canonical;
      if (patch.url === undefined && existing.url !== undefined) {
        const existingUrlOrigin = canonicalizePasswordOrigin(existing.url);
        if (existingUrlOrigin !== nextOrigin) {
          nextUrl = undefined;
        }
      }
    }

    if (patch.url !== undefined) {
      if (patch.url === null || patch.url === '') {
        nextUrl = undefined;
      } else {
        if (typeof patch.url !== 'string') {
          throw new Error(`Invalid credential URL: ${JSON.stringify(patch.url)}`);
        }
        const sanitized = sanitizeCredentialUrl(patch.url);
        if (!sanitized) {
          throw new Error(`Invalid credential URL: ${JSON.stringify(patch.url)}`);
        }
        const urlOrigin = canonicalizePasswordOrigin(sanitized);
        if (urlOrigin && patch.origin === undefined) {
          nextOrigin = urlOrigin;
        }
        nextUrl = sanitized;
      }
    }

    let nextUsername = existing.username;
    if (patch.username !== undefined) {
      if (typeof patch.username !== 'string') {
        throw new Error('Credential username must be a string.');
      }
      nextUsername = patch.username.trim();
    }

    // Enforce (origin, username) uniqueness across distinct entry IDs.
    const nextKey = makeOriginUsernameKey(nextOrigin, nextUsername);
    for (const candidate of this.entries.values()) {
      if (
        candidate.id !== existing.id &&
        makeOriginUsernameKey(candidate.origin, candidate.username) === nextKey
      ) {
        throw new Error(
          `A credential for (${nextOrigin}, ${JSON.stringify(nextUsername)}) already exists.`,
        );
      }
    }

    let nextTitle = existing.title;
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string') {
        throw new Error('Credential title must be a string.');
      }
      const trimmedTitle = patch.title.trim();
      nextTitle = trimmedTitle || defaultTitleForOrigin(nextOrigin);
    } else if (nextOrigin !== existing.origin && existing.title === defaultTitleForOrigin(existing.origin)) {
      nextTitle = defaultTitleForOrigin(nextOrigin);
    }

    if (patch.password !== undefined) {
      if (typeof patch.password !== 'string' || patch.password.length === 0) {
        throw new Error('Credential password must be a non-empty string.');
      }
    }
    if (patch.notes !== undefined && typeof patch.notes !== 'string') {
      throw new Error('Credential notes must be a string.');
    }

    const needsReencrypt =
      patch.password !== undefined ||
      patch.notes !== undefined ||
      nextOrigin !== existing.origin;

    let nextSecret = existing.secret;
    let nextHasNotes = existing.hasNotes;

    if (needsReencrypt) {
      const masterKey = this.requireExistingMasterKey();
      let nextPassword: string;
      let nextNotes: string;

      if (patch.password !== undefined && patch.notes !== undefined) {
        nextPassword = patch.password;
        nextNotes = patch.notes;
      } else {
        const current = decryptSecretPayload(
          masterKey,
          existing.id,
          existing.origin,
          existing.secret,
        );
        nextPassword = patch.password ?? current.password;
        nextNotes = patch.notes ?? current.notes;
      }

      nextSecret = encryptSecretPayload(masterKey, existing.id, nextOrigin, {
        password: nextPassword,
        notes: nextNotes,
      });
      nextHasNotes = nextNotes.length > 0;
    }

    const updated: PersistedPasswordEntry = {
      id: existing.id,
      origin: nextOrigin,
      ...(nextUrl !== undefined ? { url: nextUrl } : {}),
      title: nextTitle,
      username: nextUsername,
      hasNotes: nextHasNotes,
      secret: nextSecret,
      createdAt: existing.createdAt,
      updatedAt: this.now(),
      lastUsedAt: existing.lastUsedAt,
    };

    this.entries.set(updated.id, updated);
    this.persistNow();
    this.emitChange();
    return cloneSummary(updated);
  }

  /**
   * Deletes a credential by `id`. Returns `true` if removed, or `false` if not found.
   */
  deleteEntry(id: string): boolean {
    if (!this.entries.delete(id)) {
      return false;
    }
    this.persistNow();
    this.emitChange();
    return true;
  }

  /**
   * Marks a credential as recently used (`lastUsedAt = now()`).
   * Returns the updated summary, or `null` if `id` does not exist.
   */
  markUsed(id: string): PasswordEntrySummary | null {
    const existing = this.entries.get(id);
    if (!existing) return null;

    const updated: PersistedPasswordEntry = {
      ...existing,
      lastUsedAt: this.now(),
    };
    this.entries.set(id, updated);
    this.persistNow();
    this.emitChange();
    return cloneSummary(updated);
  }

  /**
   * Clears all saved credentials (and by default all `neverSaveOrigins`), rotates
   * away the vault master key, persists atomically, and emits a change notification.
   * Returns the number of deleted credential entries.
   */
  clearAll(options: { preserveNeverSave?: boolean } = {}): number {
    const removedEntries = this.entries.size;
    const hadNeverSave = !options.preserveNeverSave && this.neverSaveOrigins.size > 0;
    const hadVaultKey = this.vaultKey !== null;

    this.entries.clear();
    if (!options.preserveNeverSave) {
      this.neverSaveOrigins.clear();
    }
    this.clearMasterKeyInMemory();
    this.vaultKey = null;

    if (removedEntries > 0 || hadNeverSave || hadVaultKey) {
      this.persistNow();
      this.emitChange();
    }
    return removedEntries;
  }

  /**
   * Adds an origin to the canonical `neverSaveOrigins` blocklist.
   * Returns the canonicalized origin, or `null` if the input is not a valid HTTP(S) origin.
   */
  addNeverSaveOrigin(origin: string): string | null {
    const canonical = canonicalizePasswordOrigin(origin);
    if (!canonical) return null;

    if (!this.neverSaveOrigins.has(canonical)) {
      this.neverSaveOrigins.add(canonical);
      this.persistNow();
      this.emitChange();
    }
    return canonical;
  }

  /**
   * Removes an origin from `neverSaveOrigins`. Returns `true` if removed.
   */
  removeNeverSaveOrigin(origin: string): boolean {
    const canonical = canonicalizePasswordOrigin(origin);
    if (!canonical) return false;

    if (!this.neverSaveOrigins.delete(canonical)) {
      return false;
    }
    this.persistNow();
    this.emitChange();
    return true;
  }

  /**
   * Returns all canonical `neverSaveOrigins`, sorted lexicographically.
   */
  listNeverSaveOrigins(): string[] {
    return Array.from(this.neverSaveOrigins).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Returns `true` if `origin` (after canonicalization) is in `neverSaveOrigins`.
   */
  isNeverSaveOrigin(origin: string): boolean {
    const canonical = canonicalizePasswordOrigin(origin);
    if (!canonical) return false;
    return this.neverSaveOrigins.has(canonical);
  }

  /**
   * Imports credentials from a Safari, Chrome, or 1Password RFC 4180 CSV export.
   * Deduplicates and updates existing credentials by `(origin, username)` and
   * persists atomically in a single write.
   */
  importCsv(csvText: string): ImportPasswordsCsvResult {
    const parsed = parsePasswordsCsv(csvText);
    let imported = 0;
    let updated = 0;

    if (parsed.rows.length > 0) {
      // Ensure encryption key is available before mutating in-memory state.
      this.ensureMasterKey();

      for (const row of parsed.rows) {
        const result = this.upsertEntryInternal({
          origin: row.origin,
          url: row.url,
          title: row.title,
          username: row.username,
          password: row.password,
          notes: row.notes,
        });
        if (result.created) {
          imported += 1;
        } else {
          updated += 1;
        }
      }

      this.persistNow();
      this.emitChange();
    }

    return {
      imported,
      updated,
      skipped: parsed.skipped,
      errors: parsed.errors,
    };
  }

  /**
   * Decrypts all saved credentials and exports them as an RFC 4180 CSV string
   * compatible with Safari, Chrome, and 1Password.
   */
  exportCsv(options: SerializePasswordsCsvOptions = {}): string {
    const summaries = this.listSummaries();
    if (summaries.length === 0) {
      return serializePasswordsCsv([], options);
    }

    const masterKey = this.requireExistingMasterKey();
    const decryptedRows = summaries.map((summary) => {
      const entry = this.entries.get(summary.id)!;
      const secret = decryptSecretPayload(masterKey, entry.id, entry.origin, entry.secret);
      return {
        title: entry.title,
        url: entry.url,
        origin: entry.origin,
        username: entry.username,
        password: secret.password,
        notes: secret.notes,
      };
    });

    return serializePasswordsCsv(decryptedRows, options);
  }

  /**
   * Subscribes to vault metadata changes (never delivers plaintext passwords).
   * Returns an idempotent unsubscribe callback.
   */
  onChange(listener: PasswordChangeListener): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /**
   * Re-reads `<profileDataDir>/passwords.json` from disk, clearing the cached
   * in-memory master key so it will be cleanly re-unwrapped on next secret access.
   */
  reload(): void {
    this.entries.clear();
    this.neverSaveOrigins.clear();
    this.vaultKey = null;
    this.clearMasterKeyInMemory();
    this.loadFromDisk();
  }

  /**
   * Zeroes the cached master key in memory and removes all change listeners.
   */
  dispose(): void {
    this.clearMasterKeyInMemory();
    this.listeners.clear();
  }

  private upsertEntryInternal(input: SavePasswordInput): {
    entry: PersistedPasswordEntry;
    created: boolean;
  } {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Credential input must be an object.');
    }

    const rawOriginSource = input.origin ?? input.url ?? '';
    const canonicalOrigin = canonicalizePasswordOrigin(rawOriginSource);
    if (!canonicalOrigin) {
      throw new Error(`Invalid or unsupported credential origin: ${JSON.stringify(rawOriginSource)}`);
    }

    if (typeof input.username !== 'string') {
      throw new Error('Credential username must be a string.');
    }
    const username = input.username.trim();

    if (typeof input.password !== 'string' || input.password.length === 0) {
      throw new Error('Credential password must be a non-empty string.');
    }

    if (input.notes !== undefined && typeof input.notes !== 'string') {
      throw new Error('Credential notes must be a string.');
    }

    const rawUrlCandidate =
      input.url !== undefined
        ? input.url
        : input.origin !== undefined && input.origin.trim() !== canonicalOrigin
          ? input.origin
          : undefined;
    const sanitizedUrl =
      rawUrlCandidate !== undefined ? (sanitizeCredentialUrl(rawUrlCandidate) ?? undefined) : undefined;

    const existing = this.findEntryByOriginAndUsername(canonicalOrigin, username);
    const masterKey = this.ensureMasterKey();
    const timestamp = this.now();

    if (existing) {
      let nextNotes: string;
      if (input.notes !== undefined) {
        nextNotes = input.notes;
      } else if (existing.hasNotes) {
        nextNotes = decryptSecretPayload(
          masterKey,
          existing.id,
          existing.origin,
          existing.secret,
        ).notes;
      } else {
        nextNotes = '';
      }

      const trimmedTitle = typeof input.title === 'string' ? input.title.trim() : '';
      const nextTitle = trimmedTitle || existing.title || defaultTitleForOrigin(canonicalOrigin);
      const nextUrl = sanitizedUrl ?? existing.url;

      const nextSecret = encryptSecretPayload(masterKey, existing.id, canonicalOrigin, {
        password: input.password,
        notes: nextNotes,
      });

      const updated: PersistedPasswordEntry = {
        id: existing.id,
        origin: canonicalOrigin,
        ...(nextUrl !== undefined ? { url: nextUrl } : {}),
        title: nextTitle,
        username,
        hasNotes: nextNotes.length > 0,
        secret: nextSecret,
        createdAt: existing.createdAt,
        updatedAt: timestamp,
        lastUsedAt: existing.lastUsedAt,
      };

      this.entries.set(updated.id, updated);
      return { entry: updated, created: false };
    }

    const id = crypto.randomUUID();
    const notes = input.notes ?? '';
    const trimmedTitle = typeof input.title === 'string' ? input.title.trim() : '';
    const title = trimmedTitle || defaultTitleForOrigin(canonicalOrigin);

    const secret = encryptSecretPayload(masterKey, id, canonicalOrigin, {
      password: input.password,
      notes,
    });

    const createdEntry: PersistedPasswordEntry = {
      id,
      origin: canonicalOrigin,
      ...(sanitizedUrl !== undefined ? { url: sanitizedUrl } : {}),
      title,
      username,
      hasNotes: notes.length > 0,
      secret,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastUsedAt: null,
    };

    this.entries.set(id, createdEntry);
    return { entry: createdEntry, created: true };
  }

  private findEntryByOriginAndUsername(
    canonicalOrigin: string,
    username: string,
  ): PersistedPasswordEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.origin === canonicalOrigin && entry.username === username) {
        return entry;
      }
    }
    return null;
  }

  private ensureMasterKey(): Buffer {
    if (this.masterKey) {
      return this.masterKey;
    }
    if (this.vaultKey) {
      return this.unwrapMasterKey(this.vaultKey);
    }

    if (!this.isEncryptionAvailable()) {
      throw new PasswordVaultUnavailableError();
    }

    const freshKey = crypto.randomBytes(MASTER_KEY_BYTES);
    const wrappedBuffer = this.keyProtector.encryptString(freshKey.toString('base64'));
    if (!Buffer.isBuffer(wrappedBuffer) || wrappedBuffer.length === 0) {
      freshKey.fill(0);
      throw new PasswordVaultUnavailableError('VaultKeyProtector returned an empty wrapped key.');
    }

    this.vaultKey = {
      algorithm: 'aes-256-gcm',
      protection: 'safeStorage',
      wrappedKey: wrappedBuffer.toString('base64'),
    };
    this.masterKey = freshKey;
    return freshKey;
  }

  private requireExistingMasterKey(): Buffer {
    if (this.masterKey) {
      return this.masterKey;
    }
    if (!this.vaultKey) {
      throw new PasswordDecryptionError('Vault master key is missing; cannot decrypt credentials.');
    }
    return this.unwrapMasterKey(this.vaultKey);
  }

  private unwrapMasterKey(vaultKey: PersistedVaultKey): Buffer {
    if (!this.isEncryptionAvailable()) {
      throw new PasswordVaultUnavailableError();
    }

    const wrappedBytes = decodeStrictBase64(vaultKey.wrappedKey, 'vaultKey.wrappedKey');
    let unwrappedBase64: string;
    try {
      unwrappedBase64 = this.keyProtector.decryptString(wrappedBytes);
    } catch (error) {
      if (error instanceof PasswordVaultUnavailableError) {
        throw error;
      }
      throw new PasswordDecryptionError(
        `Failed to unwrap vault master key via key protector: ${String(error)}`,
      );
    }

    const decoded = decodeStrictBase64(unwrappedBase64, 'unwrapped master key');
    if (decoded.length !== MASTER_KEY_BYTES) {
      decoded.fill(0);
      throw new PasswordDecryptionError(
        `Unwrapped vault master key has invalid length (${decoded.length} bytes; expected ${MASTER_KEY_BYTES}).`,
      );
    }

    this.masterKey = decoded;
    return decoded;
  }

  private clearMasterKeyInMemory(): void {
    if (this.masterKey) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
  }

  private loadFromDisk(): void {
    const result = readJsonFileSync<unknown>(this.filePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!result.ok) {
      return;
    }

    const parsed = result.data;
    if (
      !isRecord(parsed) ||
      parsed.version !== PASSWORDS_SCHEMA_VERSION ||
      !Array.isArray(parsed.entries) ||
      !Array.isArray(parsed.neverSaveOrigins)
    ) {
      this.log(`invalid schema in ${this.filePath}; resetting password store`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return;
    }

    if (parsed.vaultKey !== null && parsed.vaultKey !== undefined) {
      if (
        !isRecord(parsed.vaultKey) ||
        parsed.vaultKey.algorithm !== 'aes-256-gcm' ||
        parsed.vaultKey.protection !== 'safeStorage' ||
        typeof parsed.vaultKey.wrappedKey !== 'string' ||
        parsed.vaultKey.wrappedKey.length === 0
      ) {
        this.log(`invalid vaultKey metadata in ${this.filePath}; resetting password store`);
        if (this.quarantineCorrupt) {
          quarantineCorruptFileSync(this.filePath, this.log);
        }
        return;
      }
      this.vaultKey = {
        algorithm: 'aes-256-gcm',
        protection: 'safeStorage',
        wrappedKey: parsed.vaultKey.wrappedKey,
      };
    }

    const fallbackTimestamp = isFiniteNumber(parsed.savedAt) ? parsed.savedAt : this.now();

    for (const rawEntry of parsed.entries) {
      if (!isRecord(rawEntry)) continue;
      if (typeof rawEntry.id !== 'string' || rawEntry.id.trim().length === 0) continue;
      if (typeof rawEntry.origin !== 'string') continue;
      const origin = canonicalizePasswordOrigin(rawEntry.origin);
      if (!origin) continue;
      if (typeof rawEntry.username !== 'string') continue;
      if (!isRecord(rawEntry.secret)) continue;
      if (
        typeof rawEntry.secret.iv !== 'string' ||
        typeof rawEntry.secret.authTag !== 'string' ||
        typeof rawEntry.secret.ciphertext !== 'string'
      ) {
        continue;
      }

      const sanitizedUrl =
        typeof rawEntry.url === 'string' ? (sanitizeCredentialUrl(rawEntry.url) ?? undefined) : undefined;
      const title =
        typeof rawEntry.title === 'string' && rawEntry.title.trim().length > 0
          ? rawEntry.title.trim()
          : defaultTitleForOrigin(origin);
      const createdAt = isFiniteNumber(rawEntry.createdAt) ? rawEntry.createdAt : fallbackTimestamp;
      const updatedAt = isFiniteNumber(rawEntry.updatedAt) ? rawEntry.updatedAt : createdAt;
      const lastUsedAt = isFiniteNumber(rawEntry.lastUsedAt) ? rawEntry.lastUsedAt : null;

      // Preserve the raw encrypted blob intact so any tampered IV/authTag/ciphertext/AAD
      // fails loudly during authenticated decryption rather than being silently dropped.
      this.entries.set(rawEntry.id, {
        id: rawEntry.id,
        origin,
        ...(sanitizedUrl !== undefined ? { url: sanitizedUrl } : {}),
        title,
        username: rawEntry.username.trim(),
        hasNotes: rawEntry.hasNotes === true,
        secret: {
          iv: rawEntry.secret.iv,
          authTag: rawEntry.secret.authTag,
          ciphertext: rawEntry.secret.ciphertext,
        },
        createdAt,
        updatedAt,
        lastUsedAt,
      });
    }

    for (const rawOrigin of parsed.neverSaveOrigins) {
      if (typeof rawOrigin !== 'string') continue;
      const canonical = canonicalizePasswordOrigin(rawOrigin);
      if (canonical) {
        this.neverSaveOrigins.add(canonical);
      }
    }
  }

  private persistNow(): void {
    const entries = Array.from(this.entries.values())
      .sort((a, b) => compareSummaries(cloneSummary(a), cloneSummary(b)))
      .map((entry) => ({
        id: entry.id,
        origin: entry.origin,
        ...(entry.url !== undefined ? { url: entry.url } : {}),
        title: entry.title,
        username: entry.username,
        hasNotes: entry.hasNotes,
        secret: {
          iv: entry.secret.iv,
          authTag: entry.secret.authTag,
          ciphertext: entry.secret.ciphertext,
        },
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        lastUsedAt: entry.lastUsedAt,
      }));

    const payload: PersistedPasswordsFile = {
      version: PASSWORDS_SCHEMA_VERSION,
      savedAt: this.now(),
      vaultKey: this.vaultKey ? { ...this.vaultKey } : null,
      entries,
      neverSaveOrigins: this.listNeverSaveOrigins(),
    };

    writeJsonAtomicSync(this.filePath, payload, { pretty: true });
  }

  private emitChange(): void {
    if (this.listeners.size === 0) return;
    const snapshot: PasswordStoreSnapshot = {
      entries: this.listSummaries(),
      neverSaveOrigins: this.listNeverSaveOrigins(),
    };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener({
          entries: snapshot.entries.map((entry) => ({ ...entry })),
          neverSaveOrigins: [...snapshot.neverSaveOrigins],
        });
      } catch (error) {
        this.log(`onChange listener threw: ${String(error)}`);
      }
    }
  }
}

export function createPasswordStore(options?: PasswordStoreOptions): PasswordStore {
  return new PasswordStore(options);
}
