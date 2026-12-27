/**
 * Zero-dependency Chrome `.crx` (CRX2 & CRX3) parser and hardened ZIP extractor.
 *
 * Extracts `.crx` archives into `<userData>/extensions/<id>/` using Node's
 * built-in `node:zlib` (`inflateRawSync`), with zip-slip path traversal guards,
 * CRC-32 verification, size/entry-count limits, and atomic directory swap.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { deriveExtensionIdFromBytes, encodeChromiumExtensionId } from './manifest';

const CRX_MAGIC = 'Cr24';
const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const MAX_ZIP_ENTRIES = 10_000;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

export interface ParsedCrxArchive {
  formatVersion: 2 | 3;
  extensionId: string;
  zipBuffer: Buffer;
  /** DER-encoded public key matching `extensionId` when present in the CRX header. */
  publicKey?: Buffer;
}

export interface ExtractCrxBufferOptions {
  /** Optional expected 32-char Chromium extension ID; throws on mismatch before extraction. */
  expectedId?: string;
}

export interface CrxExtractResult {
  extensionId: string;
  extractedDir: string;
  formatVersion: 2 | 3;
  fileCount: number;
}

// Precomputed standard IEEE 802.3 CRC-32 lookup table.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readProtobufVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift <= 35) {
    const byte = buf[pos];
    pos += 1;
    result += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7;
  }
  return null;
}

/**
 * Extracts all length-delimited protobuf fields (wire type 2) matching `targetField`
 * from `buf`, scanning sequentially without allocating a full protobuf decoder.
 */
function readAllProtobufBytesFields(buf: Buffer, targetField: number): Buffer[] {
  const matches: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = readProtobufVarint(buf, offset);
    if (!tag) return matches;
    offset = tag.nextOffset;
    const fieldNumber = Math.floor(tag.value / 8);
    const wireType = tag.value & 0x07;

    if (wireType === 0) {
      const skipped = readProtobufVarint(buf, offset);
      if (!skipped) return matches;
      offset = skipped.nextOffset;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 2) {
      const len = readProtobufVarint(buf, offset);
      if (!len) return matches;
      offset = len.nextOffset;
      const end = offset + len.value;
      if (end > buf.length) return matches;
      if (fieldNumber === targetField) {
        matches.push(buf.subarray(offset, end));
      }
      offset = end;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      return matches;
    }
  }
  return matches;
}

function readProtobufBytesField(buf: Buffer, targetField: number): Buffer | null {
  const matches = readAllProtobufBytesFields(buf, targetField);
  return matches.length > 0 ? matches[0] : null;
}

/** Returns true when bytes look like a DER-encoded ASN.1 SubjectPublicKeyInfo sequence. */
function isLikelyDerPublicKey(bytes: Buffer | undefined): bytes is Buffer {
  return Boolean(bytes && bytes.length >= 64 && bytes[0] === 0x30);
}

function normalizeExpectedExtensionId(expectedId: string): string {
  const normalized = expectedId.trim().toLowerCase();
  if (!/^[a-p]{32}$/.test(normalized)) {
    throw new Error(`Invalid expected Chrome extension ID: "${expectedId}"`);
  }
  return normalized;
}

/** Checks whether a file buffer begins with the `Cr24` magic bytes. */
export function isCrxBuffer(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === CRX_MAGIC;
}

/**
 * Parses a CRX2 or CRX3 buffer, returning its format version, derived Chrome
 * extension ID, and the embedded ZIP payload slice.
 */
export function parseCrxBuffer(buffer: Buffer): ParsedCrxArchive {
  if (!isCrxBuffer(buffer)) {
    throw new Error('Invalid CRX archive: missing "Cr24" header magic');
  }

  const version = buffer.readUInt32LE(4);
  if (version === 2) {
    if (buffer.length < 16) {
      throw new Error('Invalid CRX2 archive: truncated header');
    }
    const pubKeyLen = buffer.readUInt32LE(8);
    const sigLen = buffer.readUInt32LE(12);
    const zipOffset = 16 + pubKeyLen + sigLen;
    if (zipOffset > buffer.length) {
      throw new Error('Invalid CRX2 archive: header extends past end of file');
    }
    const pubKey = buffer.subarray(16, 16 + pubKeyLen);
    const extensionId =
      pubKey.length > 0 ? deriveExtensionIdFromBytes(pubKey) : deriveExtensionIdFromBytes(buffer);
    return {
      formatVersion: 2,
      extensionId,
      zipBuffer: buffer.subarray(zipOffset),
      ...(pubKey.length > 0 ? { publicKey: pubKey } : {}),
    };
  }

  if (version === 3) {
    if (buffer.length < 12) {
      throw new Error('Invalid CRX3 archive: truncated header');
    }
    const headerLen = buffer.readUInt32LE(8);
    const zipOffset = 12 + headerLen;
    if (zipOffset > buffer.length) {
      throw new Error('Invalid CRX3 archive: header extends past end of file');
    }
    const headerBytes = buffer.subarray(12, zipOffset);
    // CrxFileHeader.signed_header_data is field 10000; SignedData.crx_id is field 1 (16 bytes).
    const signedData = readProtobufBytesField(headerBytes, 10_000);
    const crxIdBytes = signedData ? readProtobufBytesField(signedData, 1) : null;
    const extensionId =
      crxIdBytes && crxIdBytes.length === 16
        ? encodeChromiumExtensionId(crxIdBytes)
        : deriveExtensionIdFromBytes(headerBytes.length > 0 ? headerBytes : buffer);

    // Inspect AsymmetricKeyProof entries (field 2 = sha256_with_rsa, field 3 = sha256_with_ecdsa)
    // to locate the developer's DER public key matching `extensionId`.
    const proofMessages = [
      ...readAllProtobufBytesFields(headerBytes, 2),
      ...readAllProtobufBytesFields(headerBytes, 3),
    ];
    const proofKeys = proofMessages
      .map((proof) => readProtobufBytesField(proof, 1))
      .filter((pk): pk is Buffer => Boolean(pk && pk.length > 0));
    const matchingPublicKey = proofKeys.find((pk) => deriveExtensionIdFromBytes(pk) === extensionId);
    if (proofKeys.length > 0 && !matchingPublicKey) {
      throw new Error(
        `Invalid CRX3 archive: signed header extension ID "${extensionId}" does not match any proof public key`,
      );
    }

    return {
      formatVersion: 3,
      extensionId,
      zipBuffer: buffer.subarray(zipOffset),
      ...(matchingPublicKey ? { publicKey: matchingPublicKey } : {}),
    };
  }

  throw new Error(`Unsupported CRX format version: ${version}`);
}

function findEocdOffset(zipBuffer: Buffer): number {
  const minOffset = Math.max(0, zipBuffer.length - 22 - 0xffff);
  for (let offset = zipBuffer.length - 22; offset >= minOffset; offset -= 1) {
    if (zipBuffer.readUInt32LE(offset) === ZIP_EOCD_SIG) {
      const commentLen = zipBuffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === zipBuffer.length) {
        return offset;
      }
    }
  }
  return -1;
}

function sanitizeZipEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error(`Unsafe ZIP entry name: ${JSON.stringify(rawName)}`);
  }
  const posixName = rawName.replace(/\\/g, '/');
  if (posixName.startsWith('/') || /^[A-Za-z]:/.test(posixName)) {
    throw new Error(`Absolute ZIP entry path rejected: ${rawName}`);
  }
  const parts = posixName.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  if (parts.some((segment) => segment === '..')) {
    throw new Error(`Path traversal in ZIP entry rejected: ${rawName}`);
  }
  return parts.join('/');
}

/**
 * Extracts a ZIP buffer safely into `destDir` (must already exist or be creatable).
 * Returns the number of extracted regular files.
 */
export function extractZipBufferToDir(zipBuffer: Buffer, destDir: string): number {
  if (zipBuffer.length < 22) {
    throw new Error('Invalid ZIP payload: buffer too short');
  }
  const eocdOffset = findEocdOffset(zipBuffer);
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP payload: End of Central Directory record not found');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES})`);
  }
  if (centralDirOffset + centralDirSize > zipBuffer.length) {
    throw new Error('Invalid ZIP payload: Central Directory out of bounds');
  }

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  let offset = centralDirOffset;
  let totalUncompressed = 0;
  let fileCount = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > zipBuffer.length || zipBuffer.readUInt32LE(offset) !== ZIP_CENTRAL_DIR_SIG) {
      throw new Error(`Invalid ZIP Central Directory entry at index ${i}`);
    }

    const flags = zipBuffer.readUInt16LE(offset + 8);
    const method = zipBuffer.readUInt16LE(offset + 10);
    const expectedCrc = zipBuffer.readUInt32LE(offset + 16);
    const compressedSize = zipBuffer.readUInt32LE(offset + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(offset + 24);
    const fileNameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const externalAttrs = zipBuffer.readUInt32LE(offset + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);

    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > zipBuffer.length) {
      throw new Error('Invalid ZIP payload: filename extends past buffer');
    }

    const rawName = zipBuffer.subarray(nameStart, nameEnd).toString('utf8');
    offset = nameEnd + extraLen + commentLen;

    // Reject encrypted entries (bit 0).
    if ((flags & 0x01) !== 0) {
      throw new Error(`Encrypted ZIP entry is not supported: ${rawName}`);
    }

    // Reject Unix symlinks (S_IFLNK = 0o120000 in upper 16 bits of external attributes).
    const unixMode = (externalAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      throw new Error(`Symlink ZIP entry rejected: ${rawName}`);
    }

    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const safeRel = sanitizeZipEntryPath(rawName);
    if (!safeRel) continue;

    const targetPath = path.resolve(resolvedDest, safeRel);
    const relCheck = path.relative(resolvedDest, targetPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`ZIP entry escapes destination directory: ${rawName}`);
    }

    if (isDirectory) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP entry exceeds size limit: ${rawName}`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive exceeds maximum total uncompressed size limit');
    }

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_HEADER_SIG
    ) {
      throw new Error(`Invalid ZIP Local File Header for entry: ${rawName}`);
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`ZIP entry data truncated: ${rawName}`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = compressedSlice;
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressedSlice, {
        maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES,
      });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for entry: ${rawName}`);
    }

    if (content.length !== uncompressedSize) {
      throw new Error(`ZIP entry size mismatch for ${rawName}`);
    }
    if (crc32(content) !== expectedCrc) {
      throw new Error(`ZIP entry CRC-32 mismatch for ${rawName}`);
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    fileCount += 1;
  }

  return fileCount;
}

function ensureManifestHasPublicKey(extractedDir: string, publicKey: Buffer | undefined): void {
  if (!isLikelyDerPublicKey(publicKey)) return;
  const manifestPath = path.join(extractedDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return;
  try {
    const rawText = fs.readFileSync(manifestPath, 'utf8');
    const stripped = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const parsed = JSON.parse(stripped) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const manifestObj = parsed as Record<string, unknown>;
    if (typeof manifestObj.key === 'string' && manifestObj.key.trim().length > 0) {
      return;
    }
    manifestObj.key = publicKey.toString('base64');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');
  } catch {
    // Leave manifest untouched if unreadable; parseExtensionManifest will surface real errors.
  }
}

/**
 * Parses and extracts a `.crx` buffer directly into `destDir`.
 * Validates `options.expectedId` (when provided) BEFORE writing any files, verifies
 * root `manifest.json` presence, and injects the CRX header's DER public key into
 * `manifest.json` when missing so Chromium derives the exact Chrome Web Store ID.
 */
export function extractCrxBufferToDir(
  buffer: Buffer,
  destDir: string,
  options: ExtractCrxBufferOptions = {},
): CrxExtractResult {
  const parsed = parseCrxBuffer(buffer);
  if (options.expectedId !== undefined) {
    const expected = normalizeExpectedExtensionId(options.expectedId);
    if (parsed.extensionId !== expected) {
      throw new Error(
        `CRX extension ID mismatch: expected "${expected}", but archive is signed for "${parsed.extensionId}"`,
      );
    }
  }

  const resolvedDest = path.resolve(destDir);
  const fileCount = extractZipBufferToDir(parsed.zipBuffer, resolvedDest);
  if (!fs.existsSync(path.join(resolvedDest, 'manifest.json'))) {
    throw new Error('Extracted CRX archive does not contain a root manifest.json');
  }

  ensureManifestHasPublicKey(resolvedDest, parsed.publicKey);

  return {
    extensionId: parsed.extensionId,
    extractedDir: resolvedDest,
    formatVersion: parsed.formatVersion,
    fileCount,
  };
}

/**
 * Extracts a `.crx` buffer into `<extensionsRootDir>/<extensionId>/` atomically.
 * Validates `options.expectedId` (when provided) and verifies `manifest.json` exists
 * in the extracted root before swapping into place.
 */
export function extractCrxBuffer(
  buffer: Buffer,
  extensionsRootDir: string,
  options: ExtractCrxBufferOptions = {},
): CrxExtractResult {
  const parsed = parseCrxBuffer(buffer);
  if (options.expectedId !== undefined) {
    const expected = normalizeExpectedExtensionId(options.expectedId);
    if (parsed.extensionId !== expected) {
      throw new Error(
        `CRX extension ID mismatch: expected "${expected}", but archive is signed for "${parsed.extensionId}"`,
      );
    }
  }

  const rootDir = path.resolve(extensionsRootDir);
  fs.mkdirSync(rootDir, { recursive: true });

  const stagingDir = path.join(
    rootDir,
    `.extract-${parsed.extensionId}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  const finalDir = path.join(rootDir, parsed.extensionId);

  try {
    const fileCount = extractZipBufferToDir(parsed.zipBuffer, stagingDir);
    if (!fs.existsSync(path.join(stagingDir, 'manifest.json'))) {
      throw new Error('Extracted CRX archive does not contain a root manifest.json');
    }
    ensureManifestHasPublicKey(stagingDir, parsed.publicKey);

    // Swap staging directory into finalDir.
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, finalDir);

    return {
      extensionId: parsed.extensionId,
      extractedDir: finalDir,
      formatVersion: parsed.formatVersion,
      fileCount,
    };
  } catch (error) {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of staging directory.
    }
    throw error;
  }
}

/**
 * Extracts a `.crx` file into `<extensionsRootDir>/<extensionId>/` atomically.
 * Validates that `manifest.json` exists in the extracted root before swapping.
 */
export function extractCrxFile(crxFilePath: string, extensionsRootDir: string): CrxExtractResult {
  const resolvedCrx = path.resolve(crxFilePath);
  if (!fs.existsSync(resolvedCrx)) {
    throw new Error(`CRX file does not exist: ${resolvedCrx}`);
  }
  const stat = fs.statSync(resolvedCrx);
  if (!stat.isFile()) {
    throw new Error(`CRX path is not a file: ${resolvedCrx}`);
  }
  const raw = fs.readFileSync(resolvedCrx);
  return extractCrxBuffer(raw, extensionsRootDir);
}
