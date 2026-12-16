import type { MediaImageMimeType } from '../contracts.js';

export const DEFAULT_MAX_IMAGE_WIDTH = 16_384;
export const DEFAULT_MAX_IMAGE_HEIGHT = 16_384;
export const DEFAULT_MAX_IMAGE_PIXELS = 67_108_864; // 64 MP

export interface ImageInspectionOptions {
  maxWidth?: number;
  maxHeight?: number;
  maxPixels?: number;
}

export interface InspectedImageMetadata {
  mimeType: MediaImageMimeType;
  width: number;
  height: number;
  hasAlpha: boolean;
  animated: boolean;
  bytes: number;
}

export type ImageInspectionResult =
  | { ok: true; metadata: InspectedImageMetadata }
  | { ok: false; reason: string };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function readUInt16BE(buf: Uint8Array, off: number): number {
  return (buf[off]! << 8) | buf[off + 1]!;
}

function readUInt16LE(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}

function readUInt32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! << 24) >>> 0) +
    ((buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!)
  );
}

function readUInt32LE(buf: Uint8Array, off: number): number {
  return (
    buf[off]! |
    (buf[off + 1]! << 8) |
    (buf[off + 2]! << 16) |
    ((buf[off + 3]! << 24) >>> 0)
  );
}

function readAscii4(buf: Uint8Array, off: number): string {
  return String.fromCharCode(
    buf[off]!,
    buf[off + 1]!,
    buf[off + 2]!,
    buf[off + 3]!,
  );
}

function checkBounds(
  width: number,
  height: number,
  opts?: ImageInspectionOptions,
): string | null {
  const maxW = opts?.maxWidth ?? DEFAULT_MAX_IMAGE_WIDTH;
  const maxH = opts?.maxHeight ?? DEFAULT_MAX_IMAGE_HEIGHT;
  const maxPx = opts?.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return 'Image dimensions must be positive integers.';
  }
  if (width > maxW || height > maxH) {
    return `Image dimensions (${width}x${height}) exceed limit (${maxW}x${maxH}).`;
  }
  if (width * height > maxPx) {
    return `Image pixel count (${width * height}) exceeds limit (${maxPx}).`;
  }
  return null;
}

function inspectPng(
  buf: Uint8Array,
  opts?: ImageInspectionOptions,
): ImageInspectionResult {
  if (buf.byteLength < 33) {
    return { ok: false, reason: 'PNG payload is truncated.' };
  }
  const ihdrLen = readUInt32BE(buf, 8);
  const ihdrType = readAscii4(buf, 12);
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') {
    return { ok: false, reason: 'PNG missing valid IHDR chunk.' };
  }
  const width = readUInt32BE(buf, 16);
  const height = readUInt32BE(buf, 20);
  const colorType = buf[25]!;
  if (
    colorType !== 0 &&
    colorType !== 2 &&
    colorType !== 3 &&
    colorType !== 4 &&
    colorType !== 6
  ) {
    return { ok: false, reason: `PNG has invalid colorType (${colorType}).` };
  }

  let hasAlpha = colorType === 4 || colorType === 6;
  let animated = false;
  let sawIend = false;
  let offset = 8;
  let chunkCount = 0;

  while (offset + 12 <= buf.byteLength && chunkCount < 4096) {
    chunkCount += 1;
    const len = readUInt32BE(buf, offset);
    const type = readAscii4(buf, offset + 4);
    const nextOffset = offset + 12 + len;
    if (nextOffset > buf.byteLength || nextOffset <= offset) {
      return { ok: false, reason: `PNG chunk "${type}" length exceeds buffer.` };
    }
    if (type === 'tRNS') {
      hasAlpha = true;
    } else if (type === 'acTL') {
      animated = true;
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = nextOffset;
  }

  if (!sawIend) {
    return { ok: false, reason: 'PNG missing IEND terminator (truncated file).' };
  }

  const boundErr = checkBounds(width, height, opts);
  if (boundErr) return { ok: false, reason: boundErr };

  return {
    ok: true,
    metadata: {
      mimeType: 'image/png',
      width,
      height,
      hasAlpha,
      animated,
      bytes: buf.byteLength,
    },
  };
}

function inspectJpeg(
  buf: Uint8Array,
  opts?: ImageInspectionOptions,
): ImageInspectionResult {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { ok: false, reason: 'Invalid JPEG SOI header.' };
  }

  let offset = 2;
  let width = 0;
  let height = 0;
  let segments = 0;

  while (offset < buf.byteLength && segments < 4096) {
    segments += 1;
    // Scan for 0xFF marker prefix
    if (buf[offset] !== 0xff) {
      return { ok: false, reason: 'Corrupted JPEG marker structure.' };
    }
    while (offset < buf.byteLength && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.byteLength) break;
    const marker = buf[offset]!;
    offset += 1;

    // Standalone markers without length
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      if (marker === 0xd9) break;
      continue;
    }
    // Start of Scan: SOF must already have been seen
    if (marker === 0xda) {
      break;
    }
    if (offset + 2 > buf.byteLength) {
      return { ok: false, reason: 'Truncated JPEG segment length.' };
    }
    const segLen = readUInt16BE(buf, offset);
    if (segLen < 2 || offset + segLen > buf.byteLength) {
      return { ok: false, reason: 'Invalid JPEG segment length.' };
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 7) {
        return { ok: false, reason: 'Truncated JPEG SOF frame.' };
      }
      height = readUInt16BE(buf, offset + 3);
      width = readUInt16BE(buf, offset + 5);
      break;
    }
    offset += segLen;
  }

  if (width <= 0 || height <= 0) {
    return { ok: false, reason: 'JPEG missing valid SOF dimension frame.' };
  }

  const boundErr = checkBounds(width, height, opts);
  if (boundErr) return { ok: false, reason: boundErr };

  return {
    ok: true,
    metadata: {
      mimeType: 'image/jpeg',
      width,
      height,
      hasAlpha: false,
      animated: false,
      bytes: buf.byteLength,
    },
  };
}

function inspectWebp(
  buf: Uint8Array,
  opts?: ImageInspectionOptions,
): ImageInspectionResult {
  if (buf.byteLength < 20) {
    return { ok: false, reason: 'WebP payload is truncated.' };
  }
  const riffSize = readUInt32LE(buf, 4);
  if (riffSize < 12 || 8 + riffSize > buf.byteLength + 1) {
    return { ok: false, reason: 'WebP RIFF container size mismatch (truncated).' };
  }
  const firstFourCC = readAscii4(buf, 12);
  const firstChunkSize = readUInt32LE(buf, 16);
  const dataOff = 20;
  if (dataOff + firstChunkSize > buf.byteLength) {
    return { ok: false, reason: 'WebP primary chunk exceeds buffer.' };
  }

  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let animated = false;

  if (firstFourCC === 'VP8 ') {
    if (firstChunkSize < 10) {
      return { ok: false, reason: 'Truncated VP8 frame header.' };
    }
    const isKeyframe = (buf[dataOff]! & 1) === 0;
    if (
      !isKeyframe ||
      buf[dataOff + 3] !== 0x9d ||
      buf[dataOff + 4] !== 0x01 ||
      buf[dataOff + 5] !== 0x2a
    ) {
      return { ok: false, reason: 'Invalid VP8 keyframe start code.' };
    }
    width = readUInt16LE(buf, dataOff + 6) & 0x3fff;
    height = readUInt16LE(buf, dataOff + 8) & 0x3fff;
  } else if (firstFourCC === 'VP8L') {
    if (firstChunkSize < 5 || buf[dataOff] !== 0x2f) {
      return { ok: false, reason: 'Invalid VP8L lossless header.' };
    }
    const bits = readUInt32LE(buf, dataOff + 1);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
    hasAlpha = Boolean((bits >> 28) & 1);
  } else if (firstFourCC === 'VP8X') {
    if (firstChunkSize < 10) {
      return { ok: false, reason: 'Truncated VP8X header.' };
    }
    const flags = buf[dataOff]!;
    hasAlpha = Boolean(flags & 0x10);
    animated = Boolean(flags & 0x02);
    width =
      1 +
      (buf[dataOff + 4]! | (buf[dataOff + 5]! << 8) | (buf[dataOff + 6]! << 16));
    height =
      1 +
      (buf[dataOff + 7]! | (buf[dataOff + 8]! << 8) | (buf[dataOff + 9]! << 16));

    // Scan subsequent chunks to catch ANIM/ALPH even if flags were sloppy
    let offset = dataOff + firstChunkSize + (firstChunkSize % 2);
    let chunks = 0;
    while (offset + 8 <= buf.byteLength && chunks < 256) {
      chunks += 1;
      const fourCC = readAscii4(buf, offset);
      const sz = readUInt32LE(buf, offset + 4);
      if (fourCC === 'ANIM') animated = true;
      if (fourCC === 'ALPH') hasAlpha = true;
      const next = offset + 8 + sz + (sz % 2);
      if (next <= offset || next > buf.byteLength + 1) break;
      offset = next;
    }
  } else {
    return {
      ok: false,
      reason: `Unsupported WebP chunk header "${firstFourCC}".`,
    };
  }

  const boundErr = checkBounds(width, height, opts);
  if (boundErr) return { ok: false, reason: boundErr };

  return {
    ok: true,
    metadata: {
      mimeType: 'image/webp',
      width,
      height,
      hasAlpha,
      animated,
      bytes: buf.byteLength,
    },
  };
}

/**
 * Zero-native-dependency pure-JS image structure validator.
 * Accepts ONLY valid PNG, JPEG, or WebP payloads and extracts true dimensions,
 * alpha channel presence, and animation flag without trusting file extensions.
 */
export function inspectImageBuffer(
  buf: Uint8Array,
  opts?: ImageInspectionOptions,
): ImageInspectionResult {
  if (!buf || buf.byteLength < 12) {
    return { ok: false, reason: 'Image buffer is empty or too short.' };
  }

  // PNG magic
  let isPng = true;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (buf[i] !== PNG_MAGIC[i]) {
      isPng = false;
      break;
    }
  }
  if (isPng) return inspectPng(buf, opts);

  // JPEG magic
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return inspectJpeg(buf, opts);
  }

  // WebP magic: RIFF....WEBP
  if (readAscii4(buf, 0) === 'RIFF' && readAscii4(buf, 8) === 'WEBP') {
    return inspectWebp(buf, opts);
  }

  return {
    ok: false,
    reason: 'Unsupported or corrupted image signature (only PNG, JPEG, WebP accepted).',
  };
}
