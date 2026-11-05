import { withSafeFetch } from '../security/ssrf-guard';

/** Default cap on a server-side media download: 50 MiB (overridable via MEDIA_DOWNLOAD_MAX_BYTES). */
const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024;
/** Default timeout for a server-side media download: 30s (overridable via MEDIA_DOWNLOAD_TIMEOUT_MS). */
const DEFAULT_MEDIA_TIMEOUT_MS = 30_000;

/**
 * Turn the common Google Drive sharing-page URL into the file-content endpoint. A sharing URL
 * returns an HTML viewer with HTTP 200, which is not sendable media. This is deliberately limited
 * to Google's exact host and `/file/d/<id>` shape; it is not a general redirect bypass.
 */
export function normalizeRemoteMediaUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  if (parsed.hostname.toLowerCase() !== 'drive.google.com') return rawUrl;
  const match = parsed.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]+)(?:\/|$)/);
  if (!match) return rawUrl;

  const direct = new URL('https://drive.usercontent.google.com/download');
  direct.searchParams.set('id', match[1]);
  direct.searchParams.set('export', 'download');
  return direct.toString();
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Fetch remote media as a Buffer for sending, with an SSRF host guard, a byte cap, and a timeout.
 * The guard runs BEFORE any network call, so an internal/reserved URL throws `SsrfBlockedError`
 * and no outbound socket is opened. It goes through `withSafeFetch`, which pins the connection to
 * the vetted IP and refuses redirects (the guard only validated the original host — a followed 3xx
 * could reach an internal target). The cap is enforced while streaming (Content-Length may be absent
 * or wrong) to bound memory use.
 *
 * Engine-neutral: returns raw bytes + the response content-type, so any engine adapter can use it.
 */
export async function loadRemoteMediaBuffer(url: string): Promise<{ data: Buffer; mimetype: string }> {
  const maxBytes = positiveIntFromEnv('MEDIA_DOWNLOAD_MAX_BYTES', DEFAULT_MEDIA_MAX_BYTES);
  const timeoutMs = positiveIntFromEnv('MEDIA_DOWNLOAD_TIMEOUT_MS', DEFAULT_MEDIA_TIMEOUT_MS);

  // Always guarded (media SSRF is independent of the webhook opt-out); withSafeFetch validates the
  // host, pins the connection to the vetted IP, and refuses redirects. The streaming cap runs inside
  // the callback so the connection stays open for the body read and is torn down right after.
  const mediaUrl = normalizeRemoteMediaUrl(url);
  return withSafeFetch(mediaUrl, { signal: AbortSignal.timeout(timeoutMs) }, async response => {
    if (!response.ok) {
      throw new Error(`Media fetch failed with status ${response.status}`);
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error(`Media exceeds the ${maxBytes}-byte limit`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('Media response has no body');
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = (await reader.read()) as { done: boolean; value: Uint8Array };
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Media exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(Buffer.from(value));
    }

    const mimetype = (response.headers.get('content-type') ?? '').split(';')[0].trim();
    return { data: Buffer.concat(chunks), mimetype };
  });
}

export type RemoteVisualMediaKind = 'image' | 'video';

/**
 * Inspect enough of a remote file to decide whether WhatsApp should receive it as an image or a
 * video. The response body is not retained: `withSafeFetch` cancels the unread remainder after this
 * callback, and the actual sender downloads the URL through the same guarded path. MIME is the
 * primary signal; a small signature fallback covers Drive/CDN downloads served as octet-stream.
 */
export async function probeRemoteVisualMediaKind(url: string): Promise<RemoteVisualMediaKind> {
  const timeoutMs = positiveIntFromEnv('MEDIA_DOWNLOAD_TIMEOUT_MS', DEFAULT_MEDIA_TIMEOUT_MS);
  const mediaUrl = normalizeRemoteMediaUrl(url);

  return withSafeFetch(mediaUrl, { signal: AbortSignal.timeout(timeoutMs) }, async response => {
    if (!response.ok) {
      throw new Error(`Media fetch failed with status ${response.status}`);
    }

    const mimetype = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (mimetype.startsWith('image/')) return 'image';
    if (mimetype.startsWith('video/')) return 'video';

    const reader = response.body?.getReader();
    if (!reader) throw new Error('Media response has no body');
    const { value } = (await reader.read()) as { value?: Uint8Array };
    const bytes = value ? Buffer.from(value.subarray(0, 32)) : Buffer.alloc(0);

    const isImage =
      (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a' ||
      (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') ||
      bytes.subarray(0, 2).toString('ascii') === 'BM';
    if (isImage) return 'image';

    const isVideo =
      bytes.subarray(4, 8).toString('ascii') === 'ftyp' ||
      bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    if (isVideo) return 'video';

    throw new Error(`Unsupported media type '${mimetype || 'unknown'}'. Only image and video URLs are supported.`);
  });
}
