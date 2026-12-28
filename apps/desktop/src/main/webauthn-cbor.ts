/**
 * Strict canonical CTAP2 CBOR (RFC 8949 / CTAP 2.2 §6) encoder & decoder.
 *
 * Pure Node.js / TypeScript implementation with ZERO external dependencies and
 * ZERO Electron imports.
 *
 * Supported CBOR major types:
 * - 0: Unsigned integers (0 .. 2^64 - 1)
 * - 1: Negative integers (-1 .. -2^64)
 * - 2: Byte strings (Buffer / Uint8Array)
 * - 3: UTF-8 text strings (string)
 * - 4: Arrays (readonly CborValue[])
 * - 5: Maps (Map<number | string, CborValue> or plain object with string keys)
 *      with CTAP2 §6 canonical key ordering:
 *        1. Lower major type first (unsigned int 0 < negative int 1 < text string 3)
 *        2. Shorter encoded byte length first
 *        3. Lexicographically smaller encoded bytes first
 * - 7: Booleans (false/true), null, undefined (plus IEEE 754 float decode)
 */

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const DEFAULT_CBOR_MAX_DEPTH = 64;
export const DEFAULT_CBOR_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CBOR_MAX_COLLECTION_LENGTH = 65_536;

export type CborMapKey = number | string;

export type CborMap = Map<CborMapKey, CborValue>;

export interface CborPlainObject {
  readonly [key: string]: CborValue;
}

export type CborValue =
  | number
  | bigint
  | boolean
  | null
  | undefined
  | string
  | Uint8Array
  | Buffer
  | readonly CborValue[]
  | CborMap
  | CborPlainObject;

export interface CborEncodeOptions {
  readonly maxDepth?: number;
}

export interface CborDecodeOptions {
  readonly maxDepth?: number;
  readonly maxBytes?: number;
  readonly maxCollectionLength?: number;
}

export interface CborDecodeResult {
  readonly value: CborValue;
  readonly bytesRead: number;
}

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborError';
  }
}

const MAX_UINT64 = (1n << 64n) - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Compares two canonically-encoded CBOR map keys according to CTAP 2.2 §6:
 * 1. Major type ascending (unsigned int 0 < negative int 1 < bstr 2 < tstr 3)
 * 2. Encoded byte length ascending (for ints: 1-byte before 2-byte; for strings: shorter UTF-8 byte length first)
 * 3. Byte-wise lexicographical order
 */
export function compareCborKeyBytes(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 || b.length === 0) {
    return a.length - b.length;
  }
  const majorA = a[0]! >> 5;
  const majorB = b[0]! >> 5;
  if (majorA !== majorB) {
    return majorA - majorB;
  }
  if (a.length !== b.length) {
    return a.length - b.length;
  }
  return Buffer.compare(
    Buffer.isBuffer(a) ? a : Buffer.from(a.buffer, a.byteOffset, a.byteLength),
    Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );
}

function encodeTypeAndArg(majorType: number, arg: number | bigint): Buffer {
  const mt = (majorType & 0x07) << 5;
  if (typeof arg === 'number') {
    if (!Number.isInteger(arg) || arg < 0) {
      throw new CborError(`CBOR argument must be a non-negative integer, got ${arg}`);
    }
    if (arg < 24) {
      return Buffer.from([mt | arg]);
    }
    if (arg <= 0xff) {
      return Buffer.from([mt | 24, arg]);
    }
    if (arg <= 0xffff) {
      const buf = Buffer.allocUnsafe(3);
      buf[0] = mt | 25;
      buf.writeUInt16BE(arg, 1);
      return buf;
    }
    if (arg <= 0xffffffff) {
      const buf = Buffer.allocUnsafe(5);
      buf[0] = mt | 26;
      buf.writeUInt32BE(arg, 1);
      return buf;
    }
    const big = BigInt(arg);
    const buf = Buffer.allocUnsafe(9);
    buf[0] = mt | 27;
    buf.writeBigUInt64BE(big, 1);
    return buf;
  }

  if (arg < 0n || arg > MAX_UINT64) {
    throw new CborError(`CBOR uint64 argument out of range: ${arg.toString()}`);
  }
  if (arg < 24n) {
    return Buffer.from([mt | Number(arg)]);
  }
  if (arg <= 0xffn) {
    return Buffer.from([mt | 24, Number(arg)]);
  }
  if (arg <= 0xffffn) {
    const buf = Buffer.allocUnsafe(3);
    buf[0] = mt | 25;
    buf.writeUInt16BE(Number(arg), 1);
    return buf;
  }
  if (arg <= 0xffffffffn) {
    const buf = Buffer.allocUnsafe(5);
    buf[0] = mt | 26;
    buf.writeUInt32BE(Number(arg), 1);
    return buf;
  }
  const buf = Buffer.allocUnsafe(9);
  buf[0] = mt | 27;
  buf.writeBigUInt64BE(arg, 1);
  return buf;
}

function encodeInteger(value: number | bigint): Buffer {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new CborError(`CTAP2 canonical CBOR only encodes finite integers, got ${value}`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new CborError(
        `Unsafe JS number ${value} cannot be encoded losslessly; pass a bigint instead`,
      );
    }
    if (value >= 0) {
      return encodeTypeAndArg(0, value);
    }
    return encodeTypeAndArg(1, -1 - value);
  }

  if (value >= 0n) {
    return encodeTypeAndArg(0, value);
  }
  const negArg = -1n - value;
  if (negArg > MAX_UINT64) {
    throw new CborError(`CBOR negative integer out of range: ${value.toString()}`);
  }
  return encodeTypeAndArg(1, negArg);
}

function encodeMapKey(key: unknown): Buffer {
  if (typeof key === 'number' || typeof key === 'bigint') {
    return encodeInteger(key);
  }
  if (typeof key === 'string') {
    const utf8 = Buffer.from(key, 'utf8');
    return Buffer.concat([encodeTypeAndArg(3, utf8.length), utf8]);
  }
  throw new CborError(`Unsupported CBOR map key type: ${typeof key}`);
}

function encodeValueInto(
  value: CborValue,
  chunks: Buffer[],
  depth: number,
  maxDepth: number,
): void {
  if (depth > maxDepth) {
    throw new CborError(`CBOR encode exceeded max recursion depth (${maxDepth})`);
  }

  if (value === false) {
    chunks.push(Buffer.from([0xf4]));
    return;
  }
  if (value === true) {
    chunks.push(Buffer.from([0xf5]));
    return;
  }
  if (value === null) {
    chunks.push(Buffer.from([0xf6]));
    return;
  }
  if (value === undefined) {
    chunks.push(Buffer.from([0xf7]));
    return;
  }

  if (typeof value === 'number' || typeof value === 'bigint') {
    chunks.push(encodeInteger(value));
    return;
  }

  if (typeof value === 'string') {
    const utf8 = Buffer.from(value, 'utf8');
    chunks.push(encodeTypeAndArg(3, utf8.length));
    if (utf8.length > 0) {
      chunks.push(utf8);
    }
    return;
  }

  if (value instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(value)
      ? value
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    chunks.push(encodeTypeAndArg(2, bytes.length));
    if (bytes.length > 0) {
      chunks.push(bytes);
    }
    return;
  }

  if (Array.isArray(value)) {
    chunks.push(encodeTypeAndArg(4, value.length));
    for (let i = 0; i < value.length; i++) {
      encodeValueInto(value[i], chunks, depth + 1, maxDepth);
    }
    return;
  }

  if (value instanceof Map) {
    const encodedEntries: Array<{ keyBytes: Buffer; val: CborValue }> = [];
    for (const [k, v] of value.entries()) {
      encodedEntries.push({ keyBytes: encodeMapKey(k), val: v });
    }
    encodedEntries.sort((a, b) => compareCborKeyBytes(a.keyBytes, b.keyBytes));
    for (let i = 1; i < encodedEntries.length; i++) {
      if (Buffer.compare(encodedEntries[i - 1]!.keyBytes, encodedEntries[i]!.keyBytes) === 0) {
        throw new CborError('Duplicate key in CBOR map');
      }
    }
    chunks.push(encodeTypeAndArg(5, encodedEntries.length));
    for (const entry of encodedEntries) {
      chunks.push(entry.keyBytes);
      encodeValueInto(entry.val, chunks, depth + 1, maxDepth);
    }
    return;
  }

  if (typeof value === 'object') {
    const plain = value as Record<string, CborValue>;
    const encodedEntries: Array<{ keyBytes: Buffer; val: CborValue }> = [];
    for (const key of Object.keys(plain)) {
      const val = plain[key];
      if (val === undefined) continue;
      encodedEntries.push({ keyBytes: encodeMapKey(key), val });
    }
    encodedEntries.sort((a, b) => compareCborKeyBytes(a.keyBytes, b.keyBytes));
    chunks.push(encodeTypeAndArg(5, encodedEntries.length));
    for (const entry of encodedEntries) {
      chunks.push(entry.keyBytes);
      encodeValueInto(entry.val, chunks, depth + 1, maxDepth);
    }
    return;
  }

  throw new CborError(`Unsupported CBOR value type: ${typeof value}`);
}

/**
 * Encodes a JS value into canonical CTAP2 CBOR bytes.
 */
export function cborEncode(value: CborValue, options: CborEncodeOptions = {}): Buffer {
  const maxDepth = options.maxDepth ?? DEFAULT_CBOR_MAX_DEPTH;
  const chunks: Buffer[] = [];
  encodeValueInto(value, chunks, 0, maxDepth);
  return Buffer.concat(chunks);
}

function decodeFloat16(half: number): number {
  const sign = (half & 0x8000) !== 0 ? -1 : 1;
  const exp = (half >> 10) & 0x1f;
  const frac = half & 0x03ff;
  if (exp === 0) {
    return sign * 2 ** -14 * (frac / 1024);
  }
  if (exp === 31) {
    return frac === 0 ? sign * Infinity : NaN;
  }
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

class CborDecoderState {
  private readonly buf: Buffer;
  private offset: number;
  private readonly maxDepth: number;
  private readonly maxCollectionLength: number;

  constructor(buf: Buffer, offset: number, maxDepth: number, maxCollectionLength: number) {
    this.buf = buf;
    this.offset = offset;
    this.maxDepth = maxDepth;
    this.maxCollectionLength = maxCollectionLength;
  }

  get currentOffset(): number {
    return this.offset;
  }

  private ensureAvailable(count: number): void {
    if (count < 0 || this.offset + count > this.buf.length) {
      throw new CborError(
        `Unexpected end of CBOR input at offset ${this.offset} (needed ${count} bytes, remaining ${this.buf.length - this.offset})`,
      );
    }
  }

  private readArgBigInt(additionalInfo: number): bigint {
    if (additionalInfo < 24) {
      return BigInt(additionalInfo);
    }
    if (additionalInfo === 24) {
      this.ensureAvailable(1);
      const val = this.buf[this.offset]!;
      this.offset += 1;
      return BigInt(val);
    }
    if (additionalInfo === 25) {
      this.ensureAvailable(2);
      const val = this.buf.readUInt16BE(this.offset);
      this.offset += 2;
      return BigInt(val);
    }
    if (additionalInfo === 26) {
      this.ensureAvailable(4);
      const val = this.buf.readUInt32BE(this.offset);
      this.offset += 4;
      return BigInt(val);
    }
    if (additionalInfo === 27) {
      this.ensureAvailable(8);
      const val = this.buf.readBigUInt64BE(this.offset);
      this.offset += 8;
      return val;
    }
    if (additionalInfo === 31) {
      throw new CborError(`Indefinite-length CBOR items are not permitted at offset ${this.offset - 1}`);
    }
    throw new CborError(`Invalid CBOR additional info ${additionalInfo} at offset ${this.offset - 1}`);
  }

  private readLength(additionalInfo: number, maxLimit: number): number {
    const bigLen = this.readArgBigInt(additionalInfo);
    if (bigLen > BigInt(maxLimit)) {
      throw new CborError(`CBOR length ${bigLen.toString()} exceeds safety limit (${maxLimit})`);
    }
    return Number(bigLen);
  }

  decodeItem(depth: number): CborValue {
    if (depth > this.maxDepth) {
      throw new CborError(`CBOR decode exceeded max recursion depth (${this.maxDepth})`);
    }
    this.ensureAvailable(1);
    const initialByte = this.buf[this.offset]!;
    this.offset += 1;

    const majorType = initialByte >> 5;
    const additionalInfo = initialByte & 0x1f;

    switch (majorType) {
      case 0: {
        const arg = this.readArgBigInt(additionalInfo);
        if (arg <= MAX_SAFE_BIGINT) {
          return Number(arg);
        }
        return arg;
      }

      case 1: {
        const arg = this.readArgBigInt(additionalInfo);
        const value = -1n - arg;
        if (value >= MIN_SAFE_BIGINT) {
          return Number(value);
        }
        return value;
      }

      case 2: {
        const remaining = this.buf.length - this.offset;
        const len = this.readLength(additionalInfo, remaining);
        this.ensureAvailable(len);
        const bytes = Buffer.from(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        return bytes;
      }

      case 3: {
        const remaining = this.buf.length - this.offset;
        const len = this.readLength(additionalInfo, remaining);
        this.ensureAvailable(len);
        const slice = this.buf.subarray(this.offset, this.offset + len);
        this.offset += len;
        try {
          return UTF8_DECODER.decode(slice);
        } catch {
          throw new CborError(`Invalid UTF-8 in CBOR text string at offset ${this.offset - len}`);
        }
      }

      case 4: {
        const remaining = this.buf.length - this.offset;
        const len = this.readLength(
          additionalInfo,
          Math.min(this.maxCollectionLength, remaining),
        );
        const arr: CborValue[] = new Array(len);
        for (let i = 0; i < len; i++) {
          arr[i] = this.decodeItem(depth + 1);
        }
        return arr;
      }

      case 5: {
        const remaining = this.buf.length - this.offset;
        const len = this.readLength(
          additionalInfo,
          Math.min(this.maxCollectionLength, Math.floor(remaining / 2)),
        );
        const map: CborMap = new Map();
        for (let i = 0; i < len; i++) {
          const rawKey = this.decodeItem(depth + 1);
          if (typeof rawKey !== 'number' && typeof rawKey !== 'string') {
            throw new CborError(
              `CTAP2 CBOR map key must be integer or text string, got ${typeof rawKey}`,
            );
          }
          if (map.has(rawKey)) {
            throw new CborError(`Duplicate CBOR map key: ${String(rawKey)}`);
          }
          const val = this.decodeItem(depth + 1);
          map.set(rawKey, val);
        }
        return map;
      }

      case 6: {
        // Semantic tag — reject in strict CTAP2 unless needed, or decode tagged item?
        // CTAP2 canonical CBOR does not use tags.
        throw new CborError(`CBOR semantic tags (major type 6) are not supported in CTAP2 at offset ${this.offset - 1}`);
      }

      case 7: {
        if (additionalInfo === 20) return false;
        if (additionalInfo === 21) return true;
        if (additionalInfo === 22) return null;
        if (additionalInfo === 23) return undefined;
        if (additionalInfo === 25) {
          this.ensureAvailable(2);
          const bits = this.buf.readUInt16BE(this.offset);
          this.offset += 2;
          return decodeFloat16(bits);
        }
        if (additionalInfo === 26) {
          this.ensureAvailable(4);
          const val = this.buf.readFloatBE(this.offset);
          this.offset += 4;
          return val;
        }
        if (additionalInfo === 27) {
          this.ensureAvailable(8);
          const val = this.buf.readDoubleBE(this.offset);
          this.offset += 8;
          return val;
        }
        throw new CborError(
          `Unsupported CBOR simple/float additional info ${additionalInfo} at offset ${this.offset - 1}`,
        );
      }

      default:
        throw new CborError(`Unknown CBOR major type ${majorType}`);
    }
  }
}

/**
 * Decodes a single CBOR data item starting at `offset` and returns both the
 * decoded value and the exact number of bytes consumed. Useful when parsing
 * embedded CBOR items inside binary structures like WebAuthn `authData`.
 */
export function cborDecodeFirst(
  input: Uint8Array,
  offset = 0,
  options: CborDecodeOptions = {},
): CborDecodeResult {
  const maxBytes = options.maxBytes ?? DEFAULT_CBOR_MAX_BYTES;
  if (input.byteLength > maxBytes) {
    throw new CborError(`CBOR input (${input.byteLength} bytes) exceeds maxBytes (${maxBytes})`);
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= input.byteLength) {
    throw new CborError(`CBOR decode offset ${offset} out of range (length ${input.byteLength})`);
  }
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const decoder = new CborDecoderState(
    buf,
    offset,
    options.maxDepth ?? DEFAULT_CBOR_MAX_DEPTH,
    options.maxCollectionLength ?? DEFAULT_CBOR_MAX_COLLECTION_LENGTH,
  );
  const value = decoder.decodeItem(0);
  return {
    value,
    bytesRead: decoder.currentOffset - offset,
  };
}

/**
 * Decodes a complete CBOR buffer and rejects any trailing bytes.
 */
export function cborDecode(input: Uint8Array, options: CborDecodeOptions = {}): CborValue {
  const { value, bytesRead } = cborDecodeFirst(input, 0, options);
  if (bytesRead !== input.byteLength) {
    throw new CborError(
      `Trailing bytes after CBOR item: consumed ${bytesRead} of ${input.byteLength} bytes`,
    );
  }
  return value;
}
