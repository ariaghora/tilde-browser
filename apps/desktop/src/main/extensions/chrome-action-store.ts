/**
 * Per-profile dynamic `chrome.action` (MV3) / `chrome.browserAction` (MV2)
 * state store for Tilde.
 *
 * Tracks per-extension global defaults AND per-tab (`tabId`) overrides for
 * badge text, badge background/text colors, tooltip title, popup page, action
 * icon data URL, and enabled state.
 *
 * - Zero top-level `electron` imports (100% pure-Node testable).
 * - Strict per-profile isolation; rejects `SHELL_SESSION_PARTITION`.
 * - Path-traversal-safe icon file resolution inside extension directories,
 *   plus pure-Node RGBA `ImageData` -> PNG data-URL encoding.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ExtensionActionBadge } from '../../shared/contract';
import { SHELL_SESSION_PARTITION } from './extension-manager';
import { resolvePathInsideExtension } from './manifest';

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const PREFERRED_ICON_SIZES = ['48', '32', '64', '128', '24', '16'];
const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';

export type ChromeActionColorTuple = readonly [number, number, number, number];
export type ChromeActionColorInput = string | ChromeActionColorTuple | readonly number[];

export interface ChromeActionImageDataLike {
  width: number;
  height: number;
  data?: Uint8ClampedArray | Uint8Array | readonly number[] | Record<string, number>;
  dataBase64?: string;
}

export interface ChromeActionBadgeTextDetails {
  text?: string | null;
  tabId?: number;
}

export interface ChromeActionBadgeColorDetails {
  color: ChromeActionColorInput;
  tabId?: number;
}

export interface ChromeActionTitleDetails {
  title: string;
  tabId?: number;
}

export interface ChromeActionPopupDetails {
  popup: string;
  tabId?: number;
}

export interface ChromeActionIconDetails {
  path?: string | Record<string, string>;
  imageData?:
    | string
    | ChromeActionImageDataLike
    | Record<string, string | ChromeActionImageDataLike>;
  tabId?: number;
}

export interface ChromeActionTabDetails {
  tabId?: number;
}

export interface ChromeActionManifestDefaults {
  extensionDir?: string;
  actionTitle?: string;
  defaultPopup?: string;
  iconDataUrl?: string;
}

export interface ChromeActionEffectiveState {
  extensionId: string;
  tabId?: number;
  badgeText: string;
  badgeBackgroundColor: string;
  badgeTextColor: string;
  /** Canonical toolbar badge for `WorkspaceSnapshot.extensions`, omitted when badgeText is empty. */
  badge?: ExtensionActionBadge;
  actionTitle: string;
  defaultPopup: string;
  iconDataUrl: string;
  actionEnabled: boolean;
}

export type ChromeActionChangeReason =
  | 'badgeText'
  | 'badgeBackgroundColor'
  | 'badgeTextColor'
  | 'title'
  | 'popup'
  | 'icon'
  | 'enabled'
  | 'clearTab'
  | 'clearExtension';

export interface ChromeActionStateChangeEvent {
  reason: ChromeActionChangeReason;
  extensionId?: string;
  tabId?: number;
  state?: ChromeActionEffectiveState;
}

export interface ChromeActionStateStoreOptions {
  /** Owning profile identifier; `'tilde-shell'` is strictly rejected. */
  profileId?: string;
  /** Optional resolver returning an extension's on-disk root directory for `setIcon({ path })`. */
  resolveExtensionDir?: (extensionId: string) => string | null | undefined;
  /** Optional resolver returning manifest defaults for an extension. */
  getExtensionDefaults?: (
    extensionId: string,
  ) => Partial<ChromeActionManifestDefaults> | null | undefined;
}

export interface SetIconOptions {
  /** Optional override for the extension root directory (takes precedence over registered resolver). */
  extensionDir?: string;
}

interface ActionFieldOverrides {
  badgeText?: string;
  badgeBackgroundColor?: string;
  badgeTextColor?: string;
  title?: string;
  popup?: string;
  iconDataUrl?: string;
  enabled?: boolean;
}

interface ExtensionActionRecord {
  global: ActionFieldOverrides;
  tabs: Map<number, ActionFieldOverrides>;
  defaults?: ChromeActionManifestDefaults;
}

const NAMED_CSS_COLORS: Readonly<Record<string, string>> = Object.freeze({
  transparent: 'rgba(0, 0, 0, 0)',
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  lime: '#00ff00',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  cyan: '#00ffff',
  aqua: '#00ffff',
  magenta: '#ff00ff',
  fuchsia: '#ff00ff',
  silver: '#c0c0c0',
  gray: '#808080',
  grey: '#808080',
  maroon: '#800000',
  olive: '#808000',
  purple: '#800080',
  teal: '#008080',
  navy: '#000080',
  orange: '#ffa500',
  crimson: '#dc143c',
  coral: '#ff7f50',
  gold: '#ffd700',
  indigo: '#4b0082',
  pink: '#ffc0cb',
  tomato: '#ff6347',
  turquoise: '#40e0d0',
  violet: '#ee82ee',
});

// ---------------------------------------------------------------------------
// Pure color normalization helpers
// ---------------------------------------------------------------------------

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function byteToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0');
}

function formatAlpha(alpha01: number): string {
  const clamped = Math.max(0, Math.min(1, alpha01));
  if (clamped === 0) return '0';
  if (clamped === 1) return '1';
  const rounded = Math.round(clamped * 1000) / 1000;
  return String(rounded);
}

function formatRgbaBytes(r: number, g: number, b: number, aByte: number): string {
  const rr = clampByte(r);
  const gg = clampByte(g);
  const bb = clampByte(b);
  const aa = clampByte(aByte);
  if (aa >= 255) {
    return `#${byteToHex(rr)}${byteToHex(gg)}${byteToHex(bb)}`;
  }
  return `rgba(${rr}, ${gg}, ${bb}, ${formatAlpha(aa / 255)})`;
}

/**
 * Normalizes a Chrome `action` badge color (CSS color string or `[r, g, b, a]`
 * 4-element byte array) into canonical `#rrggbb` (when opaque) or
 * `rgba(r, g, b, a)` (when translucent). Returns `''` for empty/invalid values.
 */
export function normalizeChromeActionColor(color: ChromeActionColorInput | null | undefined): string {
  if (color === null || color === undefined) return '';

  if (Array.isArray(color)) {
    if (color.length < 4) {
      throw new Error('Chrome badge color array must contain 4 numbers: [r, g, b, a].');
    }
    const [r, g, b, a] = color;
    if (
      typeof r !== 'number' ||
      typeof g !== 'number' ||
      typeof b !== 'number' ||
      typeof a !== 'number'
    ) {
      throw new Error('Chrome badge color array entries must be numbers.');
    }
    return formatRgbaBytes(r, g, b, a);
  }

  if (typeof color !== 'string') return '';
  const trimmed = color.trim();
  if (!trimmed) return '';

  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_CSS_COLORS, lower)) {
    return NAMED_CSS_COLORS[lower];
  }

  // Hex formats: #rgb, #rgba, #rrggbb, #rrggbbaa
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1].toLowerCase();
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return formatRgbaBytes(r, g, b, 255);
    }
    if (hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = parseInt(hex[3] + hex[3], 16);
      return formatRgbaBytes(r, g, b, a);
    }
    if (hex.length === 6) {
      return `#${hex}`;
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = parseInt(hex.slice(6, 8), 16);
    return formatRgbaBytes(r, g, b, a);
  }

  // rgb(r, g, b) / rgba(r, g, b, a)
  const rgbMatch =
    /^rgba?\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d*(?:\.\d+)?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const aRaw = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    const aByte = aRaw <= 1 ? Math.round(Math.max(0, Math.min(1, aRaw)) * 255) : clampByte(aRaw);
    return formatRgbaBytes(r, g, b, aByte);
  }

  // Pass through any other valid-looking CSS color keyword/expression trimmed.
  if (/^[a-z][a-z0-9-]*$/i.test(lower)) {
    return lower;
  }

  throw new Error(`Invalid Chrome action color value: "${trimmed}"`);
}

/**
 * Converts a normalized CSS color string (`#rrggbb` or `rgba(r, g, b, a)`) back
 * to Chrome's 4-element `[r, g, b, a]` byte array (`0..255`).
 */
export function colorStringToChromeRgba(color: string): [number, number, number, number] {
  if (!color) return [0, 0, 0, 0];
  let normalized: string;
  try {
    normalized = normalizeChromeActionColor(color);
  } catch {
    return [0, 0, 0, 0];
  }
  if (!normalized) return [0, 0, 0, 0];

  const hex6 = /^#([0-9a-f]{6})$/i.exec(normalized);
  if (hex6) {
    const h = hex6[1];
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      255,
    ];
  }

  const rgba =
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d*(?:\.\d+)?)\s*\)$/i.exec(normalized);
  if (rgba) {
    return [
      clampByte(Number(rgba[1])),
      clampByte(Number(rgba[2])),
      clampByte(Number(rgba[3])),
      clampByte(Number(rgba[4]) * 255),
    ];
  }

  return [0, 0, 0, 0];
}

// ---------------------------------------------------------------------------
// Popup & icon helpers
// ---------------------------------------------------------------------------

function normalizeExtensionId(extensionId: string): string {
  const id = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
  if (!id) {
    throw new Error('extensionId is required');
  }
  return id;
}

function normalizeOptionalTabId(tabId: number | undefined): number | undefined {
  if (tabId === undefined) return undefined;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
    throw new Error(`Invalid tabId: ${String(tabId)}`);
  }
  return tabId;
}

/**
 * Normalizes a popup path relative to an extension origin, or `''` for no popup.
 * Rejects external origins and `..` path traversal attempts.
 */
export function normalizeActionPopupPath(extensionId: string, rawPopup: string): string {
  if (typeof rawPopup !== 'string') return '';
  const trimmed = rawPopup.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\0')) {
    throw new Error('Invalid popup path: contains null byte');
  }

  let relative = trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid popup URL: "${trimmed}"`);
    }
    if (
      parsed.protocol !== 'chrome-extension:' ||
      parsed.hostname.toLowerCase() !== extensionId.toLowerCase()
    ) {
      throw new Error(`Popup URL must belong to extension "${extensionId}": "${trimmed}"`);
    }
    relative = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }

  const withoutLeadingSlash = relative.replace(/^\/+/, '');
  if (!withoutLeadingSlash) return '';
  const pathPart = withoutLeadingSlash.split(/[?#]/, 1)[0];
  const suffix = withoutLeadingSlash.slice(pathPart.length);
  const normalized = path.posix.normalize(pathPart.replace(/\\/g, '/'));
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`Invalid popup path traversal: "${rawPopup}"`);
  }
  return `${normalized}${suffix}`;
}

function detectImageMimeType(filePath: string, bytes: Buffer): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.ico') return 'image/x-icon';

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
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

// CRC32 table for minimal pure-Node PNG encoding of RGBA ImageData.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, crcInput, crcBuf]);
}

/** Encodes raw RGBA pixels into a valid `data:image/png;base64,...` data URL without external deps. */
export function encodeRgbaToPngDataUrl(
  width: number,
  height: number,
  rgba: Uint8Array,
): string {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 512 ||
    height > 512
  ) {
    throw new Error(`Invalid ImageData dimensions: ${width}x${height}`);
  }
  const expectedBytes = width * height * 4;
  if (rgba.byteLength < expectedBytes) {
    throw new Error(
      `ImageData buffer too small: expected at least ${expectedBytes} bytes, got ${rgba.byteLength}`,
    );
  }

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOffset = y * (stride + 1);
    rawScanlines[dstOffset] = 0; // PNG filter type 0 (None)
    const srcOffset = y * stride;
    rawScanlines.set(rgba.subarray(srcOffset, srcOffset + stride), dstOffset + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter: adaptive
  ihdr[12] = 0; // interlace: none

  const idat = zlib.deflateSync(rawScanlines);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isImageDataLike(value: unknown): value is ChromeActionImageDataLike {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.width === 'number' &&
    typeof value.height === 'number' &&
    (value.data !== undefined || typeof value.dataBase64 === 'string')
  );
}

function extractImageDataBytes(imageData: ChromeActionImageDataLike): Uint8Array {
  if (typeof imageData.dataBase64 === 'string') {
    return Buffer.from(imageData.dataBase64, 'base64');
  }
  const data = imageData.data;
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Uint8Array.from(data.map((v) => clampByte(Number(v))));
  }
  if (isPlainRecord(data)) {
    const expected = imageData.width * imageData.height * 4;
    const out = new Uint8Array(expected);
    for (let i = 0; i < expected; i += 1) {
      out[i] = clampByte(Number(data[String(i)] ?? 0));
    }
    return out;
  }
  throw new Error('Unsupported ImageData payload');
}

function selectPreferredSizedEntries<T>(record: Record<string, T>): T[] {
  const entries = Object.entries(record);
  if (entries.length === 0) return [];

  const ordered: T[] = [];
  const usedKeys = new Set<string>();

  for (const preferred of PREFERRED_ICON_SIZES) {
    const found = entries.find(([key]) => key === preferred);
    if (found) {
      usedKeys.add(found[0]);
      ordered.push(found[1]);
    }
  }

  const remaining = entries
    .filter(([key]) => !usedKeys.has(key))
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
  for (const [, val] of remaining) ordered.push(val);
  return ordered;
}

function resolveImageDataToDataUrl(
  imageDataInput:
    | string
    | ChromeActionImageDataLike
    | Record<string, string | ChromeActionImageDataLike>,
): string {
  const resolveSingle = (item: string | ChromeActionImageDataLike): string => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) {
        throw new Error('Empty icon imageData string');
      }
      if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
        return trimmed;
      }
      if (/^[a-z0-9+/=\s]+$/i.test(trimmed) && trimmed.length >= 16) {
        const bytes = Buffer.from(trimmed, 'base64');
        const mime = detectImageMimeType('icon.png', bytes);
        return `data:${mime};base64,${bytes.toString('base64')}`;
      }
      throw new Error('Invalid imageData data URL');
    }
    if (isImageDataLike(item)) {
      const bytes = extractImageDataBytes(item);
      return encodeRgbaToPngDataUrl(item.width, item.height, bytes);
    }
    throw new Error('Invalid imageData entry');
  };

  if (typeof imageDataInput === 'string' || isImageDataLike(imageDataInput)) {
    return resolveSingle(imageDataInput);
  }
  if (isPlainRecord(imageDataInput)) {
    const candidates = selectPreferredSizedEntries(imageDataInput);
    for (const candidate of candidates) {
      return resolveSingle(candidate);
    }
  }
  throw new Error('No valid imageData provided');
}

function stripExtensionOriginIfSame(extensionId: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.toLowerCase().startsWith(EXTENSION_ORIGIN_PREFIX)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid icon URL: "${rawPath}"`);
  }
  if (parsed.hostname.toLowerCase() !== extensionId.toLowerCase()) {
    throw new Error(`Icon URL must belong to extension "${extensionId}": "${rawPath}"`);
  }
  return parsed.pathname.replace(/^\/+/, '');
}

function resolveIconPathToDataUrl(
  extensionId: string,
  extensionDir: string,
  pathSpec: string | Record<string, string>,
): string {
  const candidates: string[] =
    typeof pathSpec === 'string'
      ? [pathSpec]
      : isPlainRecord(pathSpec)
        ? selectPreferredSizedEntries(pathSpec).filter((v): v is string => typeof v === 'string')
        : [];

  if (candidates.length === 0) {
    throw new Error('Icon path must be a non-empty string or size-to-path map');
  }

  let sawTraversalOrMissing = false;
  for (const rawCandidate of candidates) {
    const rel = stripExtensionOriginIfSame(extensionId, rawCandidate);
    const fullPath = resolvePathInsideExtension(extensionDir, rel);
    if (!fullPath) {
      sawTraversalOrMissing = true;
      continue;
    }
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ICON_BYTES) {
        sawTraversalOrMissing = true;
        continue;
      }
      const bytes = fs.readFileSync(fullPath);
      const mime = detectImageMimeType(fullPath, bytes);
      return `data:${mime};base64,${bytes.toString('base64')}`;
    } catch {
      sawTraversalOrMissing = true;
    }
  }

  throw new Error(
    sawTraversalOrMissing
      ? `Icon path could not be resolved safely inside extension directory for "${extensionId}"`
      : `Unable to load icon for "${extensionId}"`,
  );
}

// ---------------------------------------------------------------------------
// ChromeActionStateStore
// ---------------------------------------------------------------------------

export class ChromeActionStateStore {
  readonly profileId?: string;
  private readonly resolveExtensionDir?: (extensionId: string) => string | null | undefined;
  private readonly getExtensionDefaults?: (
    extensionId: string,
  ) => Partial<ChromeActionManifestDefaults> | null | undefined;

  private readonly records = new Map<string, ExtensionActionRecord>();
  private readonly listeners = new Set<(event: ChromeActionStateChangeEvent) => void>();
  private disposed = false;

  constructor(options: ChromeActionStateStoreOptions = {}) {
    if (options.profileId === SHELL_SESSION_PARTITION) {
      throw new Error(
        `Refusing to instantiate ChromeActionStateStore for isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    this.profileId = options.profileId;
    this.resolveExtensionDir = options.resolveExtensionDir;
    this.getExtensionDefaults = options.getExtensionDefaults;
  }

  /** Registers manifest defaults and extension root directory for an extension. */
  setExtensionDefaults(extensionId: string, defaults: ChromeActionManifestDefaults): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const record = this.getOrCreateRecord(id);
    record.defaults = {
      ...(record.defaults ?? {}),
      ...defaults,
    };
  }

  setBadgeText(extensionId: string, details: ChromeActionBadgeTextDetails): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    const text = details?.text === null || details?.text === undefined ? '' : String(details.text);
    this.setField(id, tabId, 'badgeText', text);
    this.notify('badgeText', id, tabId);
  }

  getBadgeText(extensionId: string, details?: ChromeActionTabDetails): string {
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    return this.getEffectiveState(id, tabId).badgeText;
  }

  setBadgeBackgroundColor(extensionId: string, details: ChromeActionBadgeColorDetails): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    const normalized = normalizeChromeActionColor(details?.color);
    this.setField(id, tabId, 'badgeBackgroundColor', normalized);
    this.notify('badgeBackgroundColor', id, tabId);
  }

  getBadgeBackgroundColor(extensionId: string, details?: ChromeActionTabDetails): string {
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    return this.getEffectiveState(id, tabId).badgeBackgroundColor;
  }

  setBadgeTextColor(extensionId: string, details: ChromeActionBadgeColorDetails): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    const normalized = normalizeChromeActionColor(details?.color);
    this.setField(id, tabId, 'badgeTextColor', normalized);
    this.notify('badgeTextColor', id, tabId);
  }

  getBadgeTextColor(extensionId: string, details?: ChromeActionTabDetails): string {
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    return this.getEffectiveState(id, tabId).badgeTextColor;
  }

  setTitle(extensionId: string, details: ChromeActionTitleDetails): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    const title = typeof details?.title === 'string' ? details.title : '';
    this.setField(id, tabId, 'title', title);
    this.notify('title', id, tabId);
  }

  getTitle(extensionId: string, details?: ChromeActionTabDetails): string {
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    return this.getEffectiveState(id, tabId).actionTitle;
  }

  setPopup(extensionId: string, details: ChromeActionPopupDetails): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    const normalized = normalizeActionPopupPath(id, details?.popup ?? '');
    this.setField(id, tabId, 'popup', normalized);
    this.notify('popup', id, tabId);
  }

  getPopup(extensionId: string, details?: ChromeActionTabDetails): string {
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);
    return this.getEffectiveState(id, tabId).defaultPopup;
  }

  setIcon(
    extensionId: string,
    details: ChromeActionIconDetails,
    options: SetIconOptions = {},
  ): string {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const tabId = normalizeOptionalTabId(details?.tabId);

    let dataUrl: string;
    if (details?.imageData !== undefined) {
      dataUrl = resolveImageDataToDataUrl(details.imageData);
    } else if (details?.path !== undefined) {
      const record = this.records.get(id);
      const extDir =
        options.extensionDir ??
        record?.defaults?.extensionDir ??
        this.resolveExtensionDir?.(id) ??
        this.getExtensionDefaults?.(id)?.extensionDir ??
        null;
      if (!extDir) {
        throw new Error(`Cannot resolve icon path without extension directory for "${id}"`);
      }
      dataUrl = resolveIconPathToDataUrl(id, extDir, details.path);
    } else {
      throw new Error('chrome.action.setIcon requires either "path" or "imageData"');
    }

    this.setField(id, tabId, 'iconDataUrl', dataUrl);
    this.notify('icon', id, tabId);
    return dataUrl;
  }

  enable(extensionId: string, tabId?: number): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const normalizedTabId = normalizeOptionalTabId(tabId);
    this.setField(id, normalizedTabId, 'enabled', true);
    this.notify('enabled', id, normalizedTabId);
  }

  disable(extensionId: string, tabId?: number): void {
    this.assertNotDisposed();
    const id = normalizeExtensionId(extensionId);
    const normalizedTabId = normalizeOptionalTabId(tabId);
    this.setField(id, normalizedTabId, 'enabled', false);
    this.notify('enabled', id, normalizedTabId);
  }

  isEnabled(extensionId: string, tabId?: number): boolean {
    const id = normalizeExtensionId(extensionId);
    const normalizedTabId = normalizeOptionalTabId(tabId);
    return this.getEffectiveState(id, normalizedTabId).actionEnabled;
  }

  /**
   * Computes the effective action state for `extensionId` (merging per-tab
   * override -> global override -> manifest default) and produces a canonical
   * `ExtensionActionBadge` for `WorkspaceSnapshot.extensions`.
   */
  getEffectiveState(extensionId: string, tabId?: number): ChromeActionEffectiveState {
    const id = normalizeExtensionId(extensionId);
    const normalizedTabId = normalizeOptionalTabId(tabId);
    const record = this.records.get(id);
    const tabState = normalizedTabId !== undefined ? record?.tabs.get(normalizedTabId) : undefined;
    const globalState = record?.global;
    const externalDefaults = this.getExtensionDefaults?.(id) ?? undefined;
    const defaults = record?.defaults ?? externalDefaults;

    const badgeText = tabState?.badgeText ?? globalState?.badgeText ?? '';
    const badgeBackgroundColor =
      tabState?.badgeBackgroundColor ?? globalState?.badgeBackgroundColor ?? '';
    const badgeTextColor = tabState?.badgeTextColor ?? globalState?.badgeTextColor ?? '';
    const actionTitle =
      tabState?.title ?? globalState?.title ?? defaults?.actionTitle ?? externalDefaults?.actionTitle ?? '';
    const defaultPopup =
      tabState?.popup ?? globalState?.popup ?? defaults?.defaultPopup ?? externalDefaults?.defaultPopup ?? '';
    const iconDataUrl =
      tabState?.iconDataUrl ??
      globalState?.iconDataUrl ??
      defaults?.iconDataUrl ??
      externalDefaults?.iconDataUrl ??
      '';
    const actionEnabled = tabState?.enabled ?? globalState?.enabled ?? true;

    const badge: ExtensionActionBadge | undefined =
      badgeText.length > 0
        ? {
            text: badgeText,
            ...(badgeBackgroundColor ? { backgroundColor: badgeBackgroundColor } : {}),
            ...(badgeTextColor ? { textColor: badgeTextColor } : {}),
          }
        : undefined;

    return {
      extensionId: id,
      ...(normalizedTabId !== undefined ? { tabId: normalizedTabId } : {}),
      badgeText,
      badgeBackgroundColor,
      badgeTextColor,
      ...(badge ? { badge } : {}),
      actionTitle,
      defaultPopup,
      iconDataUrl,
      actionEnabled,
    };
  }

  /** Removes all per-tab overrides across all extensions when a tab/pane closes. */
  clearTab(tabId: number): boolean {
    if (this.disposed) return false;
    const normalizedTabId = normalizeOptionalTabId(tabId);
    if (normalizedTabId === undefined) return false;
    let changed = false;
    for (const [extId, record] of this.records.entries()) {
      if (record.tabs.delete(normalizedTabId)) {
        changed = true;
        this.emit({
          reason: 'clearTab',
          extensionId: extId,
          tabId: normalizedTabId,
          state: this.getEffectiveState(extId),
        });
      }
    }
    return changed;
  }

  /** Removes all global and per-tab state for an extension when it unloads or disables. */
  clearExtension(extensionId: string): boolean {
    if (this.disposed) return false;
    const id = normalizeExtensionId(extensionId);
    const existed = this.records.delete(id);
    if (existed) {
      this.emit({
        reason: 'clearExtension',
        extensionId: id,
      });
    }
    return existed;
  }

  subscribe(listener: (event: ChromeActionStateChangeEvent) => void): () => void {
    if (this.disposed) {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.records.clear();
    this.listeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ChromeActionStateStore has been disposed.');
    }
  }

  private getOrCreateRecord(extensionId: string): ExtensionActionRecord {
    let record = this.records.get(extensionId);
    if (!record) {
      record = {
        global: {},
        tabs: new Map(),
      };
      this.records.set(extensionId, record);
    }
    return record;
  }

  private setField<K extends keyof ActionFieldOverrides>(
    extensionId: string,
    tabId: number | undefined,
    field: K,
    value: ActionFieldOverrides[K],
  ): void {
    const record = this.getOrCreateRecord(extensionId);
    if (tabId === undefined) {
      record.global[field] = value;
      return;
    }
    let tabOverrides = record.tabs.get(tabId);
    if (!tabOverrides) {
      tabOverrides = {};
      record.tabs.set(tabId, tabOverrides);
    }
    tabOverrides[field] = value;
  }

  private notify(
    reason: ChromeActionChangeReason,
    extensionId: string,
    tabId: number | undefined,
  ): void {
    this.emit({
      reason,
      extensionId,
      ...(tabId !== undefined ? { tabId } : {}),
      state: this.getEffectiveState(extensionId, tabId),
    });
  }

  private emit(event: ChromeActionStateChangeEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so state updates stay reliable.
      }
    }
  }
}
