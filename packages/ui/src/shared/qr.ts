/**
 * Pure, zero-dependency ISO/IEC 18004 QR Code encoder.
 *
 * Supports Alphanumeric mode (optimal for CTAP 2.2 `FIDO:/...` hybrid passkey
 * URIs) and UTF-8 Byte mode, Error Correction Levels L and M, Versions 1–10.
 */

export type QrErrorCorrectionLevel = 'L' | 'M';

export interface QrMatrix {
  /** Width and height of the QR code matrix in modules (excluding quiet zone). */
  size: number;
  /** Row-major boolean matrix of length `size * size` (`true` = dark module). */
  modules: boolean[];
}

export const QR_QUIET_ZONE = 4;

const MAX_VERSION = 10;

const ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/** Total codewords (data + EC) per version (1-indexed, Versions 1–10). */
const TOTAL_CODEWORDS: readonly number[] = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346,
];

/** Error correction codewords per Reed-Solomon block (ISO/IEC 18004 Table 9). */
const EC_CODEWORDS_PER_BLOCK: Readonly<Record<QrErrorCorrectionLevel, readonly number[]>> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
};

/** Number of Reed-Solomon blocks per version (ISO/IEC 18004 Table 9). */
const NUM_EC_BLOCKS: Readonly<Record<QrErrorCorrectionLevel, readonly number[]>> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
};

/** Alignment pattern center coordinates per version (ISO/IEC 18004 Annex E). */
const ALIGNMENT_POSITIONS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

type QrMode = 'alphanumeric' | 'byte';

class BitBuffer {
  readonly bits: number[] = [];

  append(value: number, bitLength: number): void {
    for (let i = bitLength - 1; i >= 0; i -= 1) {
      this.bits.push((value >>> i) & 1);
    }
  }
}

function isAlphanumericText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (ALPHANUMERIC_CHARSET.indexOf(text[i]) === -1) {
      return false;
    }
  }
  return true;
}

function getDataCodewordCapacity(version: number, ecLevel: QrErrorCorrectionLevel): number {
  return (
    TOTAL_CODEWORDS[version] -
    EC_CODEWORDS_PER_BLOCK[ecLevel][version] * NUM_EC_BLOCKS[ecLevel][version]
  );
}

function getCharCountBitLength(version: number, mode: QrMode): number {
  if (mode === 'alphanumeric') {
    return version <= 9 ? 9 : 11;
  }
  return version <= 9 ? 8 : 16;
}

function getRequiredDataBits(version: number, mode: QrMode, payloadBits: number): number {
  return 4 + getCharCountBitLength(version, mode) + payloadBits;
}

function selectVersionAndLevel(
  mode: QrMode,
  payloadBits: number,
  preferredLevel: QrErrorCorrectionLevel,
): { version: number; ecLevel: QrErrorCorrectionLevel } {
  const levelsToTry: QrErrorCorrectionLevel[] =
    preferredLevel === 'M' ? ['M', 'L'] : ['L'];

  for (const ecLevel of levelsToTry) {
    for (let version = 1; version <= MAX_VERSION; version += 1) {
      const capacityBits = getDataCodewordCapacity(version, ecLevel) * 8;
      if (getRequiredDataBits(version, mode, payloadBits) <= capacityBits) {
        return { version, ecLevel };
      }
    }
  }

  throw new Error(`QR payload exceeds Version ${MAX_VERSION} capacity (${payloadBits} bits)`);
}

function encodeDataCodewords(
  text: string,
  utf8Bytes: Uint8Array | null,
  mode: QrMode,
  version: number,
  ecLevel: QrErrorCorrectionLevel,
): Uint8Array {
  const capacityCodewords = getDataCodewordCapacity(version, ecLevel);
  const capacityBits = capacityCodewords * 8;
  const buffer = new BitBuffer();

  if (mode === 'alphanumeric') {
    buffer.append(0b0010, 4);
    buffer.append(text.length, getCharCountBitLength(version, mode));
    let i = 0;
    while (i + 1 < text.length) {
      const first = ALPHANUMERIC_CHARSET.indexOf(text[i]);
      const second = ALPHANUMERIC_CHARSET.indexOf(text[i + 1]);
      buffer.append(first * 45 + second, 11);
      i += 2;
    }
    if (i < text.length) {
      buffer.append(ALPHANUMERIC_CHARSET.indexOf(text[i]), 6);
    }
  } else {
    const bytes = utf8Bytes ?? new TextEncoder().encode(text);
    buffer.append(0b0100, 4);
    buffer.append(bytes.length, getCharCountBitLength(version, mode));
    for (const byte of bytes) {
      buffer.append(byte, 8);
    }
  }

  // Terminator (up to 4 zero bits) and byte alignment padding.
  const terminatorBits = Math.min(4, capacityBits - buffer.bits.length);
  buffer.append(0, terminatorBits);
  const padZeroBits = (8 - (buffer.bits.length % 8)) % 8;
  buffer.append(0, padZeroBits);

  // Alternate pad codewords 0xEC and 0x11 to fill capacity.
  let padByte = 0xec;
  while (buffer.bits.length < capacityBits) {
    buffer.append(padByte, 8);
    padByte = padByte === 0xec ? 0x11 : 0xec;
  }

  const codewords = new Uint8Array(capacityCodewords);
  for (let i = 0; i < capacityCodewords; i += 1) {
    let value = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value << 1) | buffer.bits[i * 8 + bit];
    }
    codewords[i] = value;
  }
  return codewords;
}

/** Multiplies two GF(256) elements modulo primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D). */
function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** Computes Reed-Solomon generator polynomial coefficients (excluding leading 1). */
function rsComputeDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < degree) {
        result[j] ^= result[j + 1];
      }
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

/** Computes Reed-Solomon remainder for `data` divided by `divisor`. */
function rsComputeRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let j = 0; j < divisor.length; j += 1) {
      result[j] ^= gfMultiply(divisor[j], factor);
    }
  }
  return result;
}

function addErrorCorrectionAndInterleave(
  dataCodewords: Uint8Array,
  version: number,
  ecLevel: QrErrorCorrectionLevel,
): Uint8Array {
  const totalCodewords = TOTAL_CODEWORDS[version];
  const numBlocks = NUM_EC_BLOCKS[ecLevel][version];
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[ecLevel][version];
  const numShortBlocks = numBlocks - (totalCodewords % numBlocks);
  const shortBlockTotal = Math.floor(totalCodewords / numBlocks);
  const shortBlockData = shortBlockTotal - ecPerBlock;
  const divisor = rsComputeDivisor(ecPerBlock);

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < numBlocks; b += 1) {
    const blockDataLen = shortBlockData + (b < numShortBlocks ? 0 : 1);
    const dataBlock = dataCodewords.subarray(offset, offset + blockDataLen);
    offset += blockDataLen;
    dataBlocks.push(dataBlock);
    ecBlocks.push(rsComputeRemainder(dataBlock, divisor));
  }

  const interleaved = new Uint8Array(totalCodewords);
  let out = 0;

  // Interleave data codewords across blocks.
  const maxDataLen = shortBlockData + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      if (i < dataBlocks[b].length) {
        interleaved[out] = dataBlocks[b][i];
        out += 1;
      }
    }
  }

  // Interleave error correction codewords across blocks.
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      interleaved[out] = ecBlocks[b][i];
      out += 1;
    }
  }

  return interleaved;
}

function drawFunctionPatterns(
  size: number,
  version: number,
  modules: boolean[],
  isFunction: boolean[],
): void {
  const setFunction = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) {
      return;
    }
    const idx = r * size + c;
    modules[idx] = dark;
    isFunction[idx] = true;
  };

  // Timing patterns (row 6 and col 6).
  for (let i = 0; i < size; i += 1) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // Three 7x7 finder patterns with 1-module light separators.
  const finderCenters: Array<[number, number]> = [
    [3, 3],
    [3, size - 4],
    [size - 4, 3],
  ];
  for (const [cy, cx] of finderCenters) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = dist !== 2 && dist !== 4;
        setFunction(cy + dy, cx + dx, dark);
      }
    }
  }

  // Alignment patterns (Versions >= 2).
  const alignCoords = ALIGNMENT_POSITIONS[version];
  const lastIdx = alignCoords.length - 1;
  for (let i = 0; i < alignCoords.length; i += 1) {
    for (let j = 0; j < alignCoords.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === lastIdx) ||
        (i === lastIdx && j === 0)
      ) {
        continue;
      }
      const cy = alignCoords[i];
      const cx = alignCoords[j];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(cy + dy, cx + dx, dist !== 1);
        }
      }
    }
  }

  // Reserve format info regions + always-dark module at (size - 8, 8).
  for (let i = 0; i <= 5; i += 1) {
    setFunction(8, i, false);
    setFunction(i, 8, false);
  }
  setFunction(8, 7, false);
  setFunction(8, 8, false);
  setFunction(7, 8, false);
  for (let i = 0; i < 8; i += 1) {
    setFunction(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunction(size - 1 - i, 8, false);
  }
  setFunction(size - 8, 8, true);

  // Version information (Versions >= 7): 6-bit version + 12-bit BCH(18, 6).
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const versionBits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((versionBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, bit);
      setFunction(b, a, bit);
    }
  }
}

function drawFormatBits(
  size: number,
  ecLevel: QrErrorCorrectionLevel,
  mask: number,
  modules: boolean[],
): void {
  const ecFormatBits = ecLevel === 'L' ? 0b01 : 0b00;
  const data = (ecFormatBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  // Copy 1: around top-left finder (bits 14..0).
  const copy1Coords: Array<[number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];

  // Copy 2: bottom-left vertical + top-right horizontal (bits 14..0).
  const copy2Coords: Array<[number, number]> = [
    [size - 1, 8],
    [size - 2, 8],
    [size - 3, 8],
    [size - 4, 8],
    [size - 5, 8],
    [size - 6, 8],
    [size - 7, 8],
    [8, size - 8],
    [8, size - 7],
    [8, size - 6],
    [8, size - 5],
    [8, size - 4],
    [8, size - 3],
    [8, size - 2],
    [8, size - 1],
  ];

  for (let i = 0; i < 15; i += 1) {
    const bit = ((bits >>> (14 - i)) & 1) !== 0;
    const [r1, c1] = copy1Coords[i];
    const [r2, c2] = copy2Coords[i];
    modules[r1 * size + c1] = bit;
    modules[r2 * size + c2] = bit;
  }
}

function drawCodewords(
  size: number,
  codewords: Uint8Array,
  modules: boolean[],
  isFunction: boolean[],
): void {
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        const idx = r * size + c;
        if (isFunction[idx]) {
          continue;
        }
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
          bitIdx += 1;
        }
        modules[idx] = dark;
      }
    }
    upward = !upward;
  }
}

function shouldInvertForMask(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(
  size: number,
  mask: number,
  baseModules: boolean[],
  isFunction: boolean[],
  outModules: boolean[],
): void {
  for (let r = 0; r < size; r += 1) {
    const rowOffset = r * size;
    for (let c = 0; c < size; c += 1) {
      const idx = rowOffset + c;
      outModules[idx] =
        !isFunction[idx] && shouldInvertForMask(mask, r, c)
          ? !baseModules[idx]
          : baseModules[idx];
    }
  }
}

function computePenaltyScore(size: number, modules: boolean[]): number {
  let score = 0;

  // Rule 1: adjacent modules in row/column with same color (>= 5 -> 3 + (len - 5)).
  // Rule 3: finder-like 1:1:3:1:1 ratio preceded or followed by 4 light modules (+40).
  for (let r = 0; r < size; r += 1) {
    const rowOffset = r * size;
    let runColor = modules[rowOffset];
    let runLen = 1;
    let pattern = runColor ? 1 : 0;

    for (let c = 1; c < size; c += 1) {
      const dark = modules[rowOffset + c];
      if (dark === runColor) {
        runLen += 1;
        if (runLen === 5) {
          score += 3;
        } else if (runLen > 5) {
          score += 1;
        }
      } else {
        runColor = dark;
        runLen = 1;
      }

      pattern = ((pattern << 1) | (dark ? 1 : 0)) & 0x7ff;
      if (c >= 10 && (pattern === 0b10111010000 || pattern === 0b00001011101)) {
        score += 40;
      }
    }
  }

  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c];
    let runLen = 1;
    let pattern = runColor ? 1 : 0;

    for (let r = 1; r < size; r += 1) {
      const dark = modules[r * size + c];
      if (dark === runColor) {
        runLen += 1;
        if (runLen === 5) {
          score += 3;
        } else if (runLen > 5) {
          score += 1;
        }
      } else {
        runColor = dark;
        runLen = 1;
      }

      pattern = ((pattern << 1) | (dark ? 1 : 0)) & 0x7ff;
      if (r >= 10 && (pattern === 0b10111010000 || pattern === 0b00001011101)) {
        score += 40;
      }
    }
  }

  // Rule 2: 2x2 blocks of same-colored modules (+3 each).
  for (let r = 0; r < size - 1; r += 1) {
    const rowA = r * size;
    const rowB = (r + 1) * size;
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[rowA + c];
      if (
        color === modules[rowA + c + 1] &&
        color === modules[rowB + c] &&
        color === modules[rowB + c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Rule 4: balance of dark vs light modules.
  let darkCount = 0;
  const totalModules = size * size;
  for (let i = 0; i < totalModules; i += 1) {
    if (modules[i]) {
      darkCount += 1;
    }
  }
  const k = Math.floor(Math.abs(darkCount * 20 - totalModules * 10) / totalModules);
  score += k * 10;

  return score;
}

/**
 * Encodes a string into an ISO/IEC 18004 QR Code matrix.
 * Automatically selects Alphanumeric mode when possible (e.g. `FIDO:/...`
 * passkey URIs) and falls back to UTF-8 Byte mode otherwise.
 */
export function encodeQrMatrix(
  text: string,
  preferredEcLevel: QrErrorCorrectionLevel = 'M',
): QrMatrix {
  const useAlpha = isAlphanumericText(text);
  const mode: QrMode = useAlpha ? 'alphanumeric' : 'byte';
  const utf8Bytes = useAlpha ? null : new TextEncoder().encode(text);
  const payloadBits = useAlpha
    ? Math.floor(text.length / 2) * 11 + (text.length % 2) * 6
    : (utf8Bytes?.length ?? 0) * 8;

  const { version, ecLevel } = selectVersionAndLevel(mode, payloadBits, preferredEcLevel);
  const size = 17 + 4 * version;
  const dataCodewords = encodeDataCodewords(text, utf8Bytes, mode, version, ecLevel);
  const finalCodewords = addErrorCorrectionAndInterleave(dataCodewords, version, ecLevel);

  const baseModules = new Array<boolean>(size * size).fill(false);
  const isFunction = new Array<boolean>(size * size).fill(false);
  drawFunctionPatterns(size, version, baseModules, isFunction);
  drawCodewords(size, finalCodewords, baseModules, isFunction);

  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = new Array<boolean>(size * size).fill(false);
  const candidate = new Array<boolean>(size * size).fill(false);

  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(size, mask, baseModules, isFunction, candidate);
    drawFormatBits(size, ecLevel, mask, candidate);
    const penalty = computePenaltyScore(size, candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate.slice();
    }
  }

  return { size, modules: bestModules };
}

/**
 * Converts a QR matrix into a single compact SVG `<path>` `d` attribute string,
 * offset by a `quietZone`-module white margin (default 4 modules per ISO/IEC 18004).
 * Adjacent dark modules on the same row are merged into single horizontal rectangles
 * to prevent sub-pixel seam artifacts.
 */
export function qrMatrixToSvgPath(
  matrix: QrMatrix,
  quietZone: number = QR_QUIET_ZONE,
): string {
  const { size, modules } = matrix;
  const segments: string[] = [];

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * size;
    let x = 0;
    while (x < size) {
      if (!modules[rowOffset + x]) {
        x += 1;
        continue;
      }
      const startX = x;
      while (x < size && modules[rowOffset + x]) {
        x += 1;
      }
      const runWidth = x - startX;
      segments.push(`M${startX + quietZone} ${y + quietZone}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return segments.join('');
}
