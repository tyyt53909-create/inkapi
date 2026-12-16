import crypto from 'node:crypto';
import {
  DEFAULT_MAX_EDIT_IMAGE_BYTES,
  DEFAULT_MAX_EDIT_INPUT_IMAGES,
  DEFAULT_MAX_EDIT_TOTAL_UPLOAD_BYTES,
  createMediaError,
  type MediaContractError,
  type MediaImageMimeType,
} from '../contracts.js';

export interface ParsedMultipartImageEdit {
  fields: Record<string, string>;
  images: Array<{ buffer: Buffer }>;
  mask: { buffer: Buffer } | null;
}

export interface ParseMultipartEditOptions {
  maxImageBytes?: number;
  maxTotalBytes?: number;
  maxInputImages?: number;
}

/**
 * Safely reads and parses an incoming `multipart/form-data` image edit request
 * with strict total-body, per-image, and image-count ceilings.
 *
 * Original client filenames are deliberately discarded so untrusted filenames
 * can NEVER leak into upstream headers, logs, or error messages.
 */
export async function parseBoundedImageEditMultipart(
  req: Request,
  options?: ParseMultipartEditOptions,
): Promise<
  { ok: true; data: ParsedMultipartImageEdit } | { ok: false; error: MediaContractError }
> {
  const maxImageBytes = options?.maxImageBytes ?? DEFAULT_MAX_EDIT_IMAGE_BYTES;
  const maxTotalBytes =
    options?.maxTotalBytes ?? DEFAULT_MAX_EDIT_TOTAL_UPLOAD_BYTES;
  const maxInputImages =
    options?.maxInputImages ?? DEFAULT_MAX_EDIT_INPUT_IMAGES;

  const contentType = req.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        'Image edit endpoint requires Content-Type: multipart/form-data.',
      ),
    };
  }

  const declaredLen = Number(req.headers.get('content-length') ?? '');
  // Allow modest multipart header/text overhead (+256 KiB) over image binary cap
  const rawBodyCap = maxTotalBytes + 256 * 1024;
  if (Number.isFinite(declaredLen) && declaredLen > rawBodyCap) {
    return {
      ok: false,
      error: createMediaError(
        'payload_too_large',
        `Multipart upload exceeds maximum size (${Math.round(maxTotalBytes / 1024 / 1024)} MiB).`,
      ),
    };
  }

  // Stream-read raw body up to rawBodyCap so chunked uploads cannot OOM the process
  const chunks: Uint8Array[] = [];
  let totalRead = 0;
  if (req.body) {
    const reader = req.body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalRead += value.byteLength;
        if (totalRead > rawBodyCap) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            error: createMediaError(
              'payload_too_large',
              `Multipart upload exceeds maximum size (${Math.round(maxTotalBytes / 1024 / 1024)} MiB).`,
            ),
          };
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  } else {
    const ab = await req.arrayBuffer().catch(() => null);
    if (!ab) {
      return {
        ok: false,
        error: createMediaError(
          'invalid_media_request',
          'Unable to read multipart request body.',
        ),
      };
    }
    if (ab.byteLength > rawBodyCap) {
      return {
        ok: false,
        error: createMediaError(
          'payload_too_large',
          `Multipart upload exceeds maximum size (${Math.round(maxTotalBytes / 1024 / 1024)} MiB).`,
        ),
      };
    }
    chunks.push(new Uint8Array(ab));
  }

  const rawBuf = Buffer.concat(chunks);
  let form: FormData;
  try {
    const synthetic = new Response(rawBuf, {
      headers: { 'content-type': contentType },
    });
    form = await synthetic.formData();
  } catch {
    return {
      ok: false,
      error: createMediaError(
        'invalid_media_request',
        'Malformed multipart/form-data payload.',
      ),
    };
  }

  const fields: Record<string, string> = {};
  const images: Array<{ buffer: Buffer }> = [];
  let mask: { buffer: Buffer } | null = null;
  let totalBinaryBytes = 0;

  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      if (value.length > 64_000) {
        return {
          ok: false,
          error: createMediaError(
            'invalid_media_request',
            `Form field "${key}" exceeds maximum length.`,
          ),
        };
      }
      fields[key] = value;
      continue;
    }

    // Binary File/Blob part — discard client-provided filename immediately
    const lowerKey = key.trim().toLowerCase();
    const isImageField = lowerKey === 'image' || lowerKey === 'image[]';
    const isMaskField = lowerKey === 'mask';
    if (!isImageField && !isMaskField) {
      continue;
    }

    const ab = await value.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength === 0) {
      return {
        ok: false,
        error: createMediaError(
          isMaskField ? 'invalid_mask_asset' : 'invalid_media_request',
          `Uploaded ${isMaskField ? 'mask' : 'image'} file is empty.`,
        ),
      };
    }
    if (buf.byteLength > maxImageBytes) {
      return {
        ok: false,
        error: createMediaError(
          'payload_too_large',
          `Uploaded ${isMaskField ? 'mask' : 'image'} exceeds per-image limit (${Math.round(maxImageBytes / 1024 / 1024)} MiB).`,
        ),
      };
    }
    totalBinaryBytes += buf.byteLength;
    if (totalBinaryBytes > maxTotalBytes) {
      return {
        ok: false,
        error: createMediaError(
          'payload_too_large',
          `Total uploaded image bytes exceed limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB).`,
        ),
      };
    }

    if (isMaskField) {
      if (mask !== null) {
        return {
          ok: false,
          error: createMediaError(
            'invalid_mask_asset',
            'Only a single mask file is allowed.',
          ),
        };
      }
      mask = { buffer: buf };
    } else {
      if (images.length >= maxInputImages) {
        return {
          ok: false,
          error: createMediaError(
            'invalid_media_request',
            `At most ${maxInputImages} input images are allowed.`,
          ),
        };
      }
      images.push({ buffer: buf });
    }
  }

  return {
    ok: true,
    data: {
      fields,
      images,
      mask,
    },
  };
}

function extensionForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    default:
      return 'png';
  }
}

export interface UpstreamEditMultipartInput {
  model: string;
  prompt: string;
  images: ReadonlyArray<{ buffer: Buffer; mimeType: MediaImageMimeType | string }>;
  mask?: { buffer: Buffer; mimeType: MediaImageMimeType | string } | null;
  n?: number;
  size?: string | null;
  quality?: string | null;
  background?: string | null;
  outputFormat?: string | null;
  responseFormat?: 'url' | 'b64_json' | null;
}

/**
 * Reconstructs a clean upstream `multipart/form-data` payload with a freshly
 * generated random boundary and synthetic safe filenames (`image_0.png`,
 * `mask.png`) — NEVER forwarding original client upload filenames or raw headers.
 */
export function buildUpstreamImageEditMultipart(
  input: UpstreamEditMultipartInput,
): { body: Buffer; contentType: string } {
  const boundary = `----FlashMediaEdit${crypto.randomBytes(12).toString('hex')}`;
  const parts: Buffer[] = [];

  const pushText = (name: string, value: string) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  };

  const pushFile = (
    fieldName: string,
    safeFilename: string,
    mimeType: string,
    buf: Buffer,
  ) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${safeFilename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8',
      ),
    );
    parts.push(buf);
    parts.push(Buffer.from('\r\n', 'utf8'));
  };

  pushText('model', input.model);
  pushText('prompt', input.prompt);
  if (input.n !== undefined && input.n > 0) {
    pushText('n', String(Math.trunc(input.n)));
  }
  if (input.size) pushText('size', input.size);
  if (input.quality) pushText('quality', input.quality);
  if (input.background) pushText('background', input.background);
  if (input.outputFormat) pushText('output_format', input.outputFormat);
  if (input.responseFormat) pushText('response_format', input.responseFormat);

  const imageFieldName = input.images.length > 1 ? 'image[]' : 'image';
  for (let i = 0; i < input.images.length; i += 1) {
    const img = input.images[i]!;
    const ext = extensionForMime(img.mimeType);
    pushFile(imageFieldName, `image_${i}.${ext}`, img.mimeType, img.buffer);
  }

  if (input.mask) {
    const ext = extensionForMime(input.mask.mimeType);
    pushFile('mask', `mask.${ext}`, input.mask.mimeType, input.mask.buffer);
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
