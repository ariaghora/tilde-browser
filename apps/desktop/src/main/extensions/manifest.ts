/**
 * Chrome extension `manifest.json` parser, `_locales` message resolver,
 * icon-to-data-URL loader, and Chromium extension ID derivation.
 *
 * Supports Manifest V2 (`browser_action` / `page_action`, `options_page`) and
 * Manifest V3 (`action`, `options_ui.page`), with zero external dependencies.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const PREFERRED_ICON_SIZES = ['48', '32', '64', '128', '24', '16'];
const MSG_TOKEN_RE = /__MSG_([A-Za-z0-9_@]+)__/g;

export interface ParsedExtensionManifest {
  /** Deterministic fallback Chromium ID (from manifest `key` or directory path). */
  derivedId: string;
  manifestVersion: number;
  name: string;
  version: string;
  description: string;
  iconDataUrl?: string;
  defaultPopup?: string;
  actionTitle?: string;
  optionsPage?: string;
  raw: Record<string, unknown>;
}

/**
 * Encodes the first 16 bytes (128 bits) of a digest into Chromium's 32-char
 * `a`-`p` extension identifier alphabet.
 */
export function encodeChromiumExtensionId(digest16: Buffer): string {
  let out = '';
  const limit = Math.min(16, digest16.length);
  for (let i = 0; i < limit; i += 1) {
    const byte = digest16[i];
    out += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    out += String.fromCharCode(97 + (byte & 0x0f));
  }
  return out;
}

/** Derives a Chromium 32-char `a`-`p` extension ID from arbitrary key/path bytes. */
export function deriveExtensionIdFromBytes(bytes: Buffer | string): string {
  const hash = crypto.createHash('sha256').update(bytes).digest();
  return encodeChromiumExtensionId(hash.subarray(0, 16));
}

/**
 * Derives a deterministic Chromium-compatible extension ID from either the
 * manifest's base64 DER `key` field or the canonical directory path.
 */
export function deriveExtensionId(dirPath: string, manifestKey?: string): string {
  if (manifestKey && manifestKey.trim()) {
    try {
      const der = Buffer.from(manifestKey.trim(), 'base64');
      if (der.length > 0) {
        return deriveExtensionIdFromBytes(der);
      }
    } catch {
      // Fall back to path-derived ID.
    }
  }
  let canonical = path.resolve(dirPath);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {
    // Keep path.resolve fallback if path is not yet on disk.
  }
  return deriveExtensionIdFromBytes(canonical);
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolves a relative path inside `extensionDir` while rejecting any `..`
 * traversal or symlink escape outside the extension root.
 */
export function resolvePathInsideExtension(extensionDir: string, relativePath: string): string | null {
  const trimmed = relativePath.trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0')) return null;

  let rootReal: string;
  try {
    rootReal = fs.realpathSync(path.resolve(extensionDir));
  } catch {
    rootReal = path.resolve(extensionDir);
  }

  const candidate = path.resolve(rootReal, trimmed);
  const rel = path.relative(rootReal, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }

  try {
    const candidateReal = fs.realpathSync(candidate);
    const realRel = path.relative(rootReal, candidateReal);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

/** Normalizes a manifest-relative HTML/asset path (e.g. `/popup.html` -> `popup.html`). */
function normalizeManifestRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  // Strip any leading slash; keep optional query/hash for popup/options pages.
  const withoutLeadingSlash = trimmed.replace(/^\/+/, '');
  if (!withoutLeadingSlash) return undefined;
  const pathPart = withoutLeadingSlash.split(/[?#]/, 1)[0];
  const normalized = path.posix.normalize(pathPart.replace(/\\/g, '/'));
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) {
    return undefined;
  }
  const suffix = withoutLeadingSlash.slice(pathPart.length);
  return `${normalized}${suffix}`;
}

function loadLocaleMessages(extensionDir: string, defaultLocale?: string): Map<string, string> {
  const messages = new Map<string, string>();
  const localesDir = path.join(extensionDir, '_locales');
  if (!fs.existsSync(localesDir)) return messages;

  const candidates: string[] = [];
  if (defaultLocale && defaultLocale.trim()) {
    candidates.push(defaultLocale.trim());
    candidates.push(defaultLocale.trim().replace(/-/g, '_'));
  }
  candidates.push('en', 'en_US');

  let localeDirs: string[] = [];
  try {
    localeDirs = fs.readdirSync(localesDir);
  } catch {
    return messages;
  }

  let matchedDir: string | null = null;
  for (const candidate of candidates) {
    const exact = localeDirs.find((d) => d.toLowerCase() === candidate.toLowerCase());
    if (exact) {
      matchedDir = exact;
      break;
    }
  }
  if (!matchedDir && localeDirs.length > 0) {
    matchedDir = localeDirs[0];
  }
  if (!matchedDir) return messages;

  const msgFile = resolvePathInsideExtension(
    extensionDir,
    path.posix.join('_locales', matchedDir, 'messages.json'),
  );
  if (!msgFile) return messages;

  try {
    const raw = stripUtf8Bom(fs.readFileSync(msgFile, 'utf8'));
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return messages;
    for (const [key, entry] of Object.entries(parsed)) {
      if (isPlainRecord(entry) && typeof entry.message === 'string') {
        messages.set(key.toLowerCase(), entry.message);
      }
    }
  } catch {
    // Best-effort locale resolution; never fail manifest parsing on bad locale JSON.
  }

  return messages;
}

function resolveLocalizedString(
  value: unknown,
  messages: Map<string, string>,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (messages.size === 0 || !trimmed.includes('__MSG_')) return trimmed;
  return trimmed.replace(MSG_TOKEN_RE, (full, key: string) => {
    const resolved = messages.get(key.toLowerCase());
    return resolved !== undefined ? resolved : full;
  });
}

function collectIconCandidates(iconSpec: unknown): string[] {
  if (typeof iconSpec === 'string') {
    const normalized = normalizeManifestRelativePath(iconSpec);
    return normalized ? [normalized] : [];
  }
  if (!isPlainRecord(iconSpec)) return [];

  const entries: Array<[string, string]> = [];
  for (const [size, rel] of Object.entries(iconSpec)) {
    const normalized = normalizeManifestRelativePath(rel);
    if (normalized) entries.push([size, normalized]);
  }
  if (entries.length === 0) return [];

  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (rel: string): void => {
    if (!seen.has(rel)) {
      seen.add(rel);
      ordered.push(rel);
    }
  };

  for (const preferred of PREFERRED_ICON_SIZES) {
    const found = entries.find(([size]) => size === preferred);
    if (found) push(found[1]);
  }

  // Remaining numeric sizes descending, then any non-numeric keys.
  const remaining = entries
    .filter(([, rel]) => !seen.has(rel))
    .sort((a, b) => {
      const na = Number(a[0]);
      const nb = Number(b[0]);
      const aNum = Number.isFinite(na);
      const bNum = Number.isFinite(nb);
      if (aNum && bNum) return nb - na;
      if (aNum) return -1;
      if (bNum) return 1;
      return a[0].localeCompare(b[0]);
    });
  for (const [, rel] of remaining) push(rel);

  return ordered;
}

function detectImageMimeType(filePath: string, bytes: Buffer): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.ico') return 'image/x-icon';

  // Magic-byte fallback
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const head = bytes.subarray(0, 256).toString('utf8').trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }
  return 'image/png';
}

function resolveIconDataUrl(extensionDir: string, manifest: Record<string, unknown>): string | undefined {
  const actionObj = isPlainRecord(manifest.action)
    ? manifest.action
    : isPlainRecord(manifest.browser_action)
      ? manifest.browser_action
      : isPlainRecord(manifest.page_action)
        ? manifest.page_action
        : null;

  const candidates = [
    ...collectIconCandidates(manifest.icons),
    ...(actionObj ? collectIconCandidates(actionObj.default_icon) : []),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const fullPath = resolvePathInsideExtension(extensionDir, candidate);
    if (!fullPath) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ICON_BYTES) continue;
      const bytes = fs.readFileSync(fullPath);
      const mime = detectImageMimeType(fullPath, bytes);
      return `data:${mime};base64,${bytes.toString('base64')}`;
    } catch {
      // Try next icon size.
    }
  }

  return undefined;
}

/**
 * Parses and validates `<extensionDir>/manifest.json` (MV2 & MV3).
 * Throws a descriptive Error if the directory or manifest is missing/invalid.
 */
export function parseExtensionManifest(extensionDir: string): ParsedExtensionManifest {
  const resolvedDir = path.resolve(extensionDir);
  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Extension directory does not exist: ${resolvedDir}`);
  }
  const dirStat = fs.statSync(resolvedDir);
  if (!dirStat.isDirectory()) {
    throw new Error(`Extension path is not a directory: ${resolvedDir}`);
  }

  const manifestPath = path.join(resolvedDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in extension directory: ${resolvedDir}`);
  }

  let parsed: unknown;
  try {
    const rawText = stripUtf8Bom(fs.readFileSync(manifestPath, 'utf8'));
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Failed to parse manifest.json in ${resolvedDir}: ${String(error)}`);
  }

  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid manifest.json in ${resolvedDir}: expected a JSON object`);
  }

  const manifestVersion = parsed.manifest_version;
  if (typeof manifestVersion !== 'number' || !Number.isInteger(manifestVersion) || manifestVersion < 2) {
    throw new Error(
      `Unsupported or missing manifest_version in ${resolvedDir}: ${String(manifestVersion)}`,
    );
  }

  const defaultLocale = typeof parsed.default_locale === 'string' ? parsed.default_locale : undefined;
  const messages = loadLocaleMessages(resolvedDir, defaultLocale);

  const name = resolveLocalizedString(parsed.name, messages);
  if (!name) {
    throw new Error(`Missing required "name" field in ${manifestPath}`);
  }

  const version = typeof parsed.version === 'string' && parsed.version.trim()
    ? parsed.version.trim()
    : '';
  if (!version) {
    throw new Error(`Missing required "version" field in ${manifestPath}`);
  }

  const description = resolveLocalizedString(parsed.description, messages) ?? '';

  // MV3 uses `action`; MV2 uses `browser_action` (or `page_action`).
  const actionObj = isPlainRecord(parsed.action)
    ? parsed.action
    : isPlainRecord(parsed.browser_action)
      ? parsed.browser_action
      : isPlainRecord(parsed.page_action)
        ? parsed.page_action
        : null;

  const defaultPopup = actionObj ? normalizeManifestRelativePath(actionObj.default_popup) : undefined;
  const actionTitle = actionObj ? resolveLocalizedString(actionObj.default_title, messages) : undefined;

  const optionsUi = isPlainRecord(parsed.options_ui) ? parsed.options_ui : null;
  const optionsPage =
    normalizeManifestRelativePath(optionsUi?.page) ??
    normalizeManifestRelativePath(parsed.options_page);

  const iconDataUrl = resolveIconDataUrl(resolvedDir, parsed);
  const manifestKey = typeof parsed.key === 'string' ? parsed.key : undefined;
  const derivedId = deriveExtensionId(resolvedDir, manifestKey);

  return {
    derivedId,
    manifestVersion,
    name,
    version,
    description,
    iconDataUrl,
    defaultPopup,
    actionTitle,
    optionsPage,
    raw: parsed,
  };
}
