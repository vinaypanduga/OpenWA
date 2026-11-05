import { fetch as undiciFetch } from 'undici';
import { loadRemoteMediaBuffer, normalizeRemoteMediaUrl, probeRemoteVisualMediaKind } from './load-remote-media';
import { SsrfBlockedError } from '../security/ssrf-guard';

// Media download goes through undici's fetch (via the SSRF-pinning helper); mock it, not global fetch.
jest.mock('undici', () => {
  const actual = jest.requireActual<typeof import('undici')>('undici');
  return { __esModule: true, ...actual, fetch: jest.fn() };
});

describe('loadRemoteMediaBuffer', () => {
  afterEach(() => {
    (undiciFetch as jest.Mock).mockReset();
    delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
  });

  // Build a Response-like with a single-chunk body stream.
  const fakeResponse = (bytes: number[], headers: Record<string, string>) => ({
    ok: true,
    status: 200,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    body: {
      getReader: () => {
        let done = false;
        return {
          read: () =>
            done
              ? Promise.resolve({ done: true, value: undefined })
              : ((done = true), Promise.resolve({ done: false, value: new Uint8Array(bytes) })),
          cancel: () => Promise.resolve(),
        };
      },
      cancel: () => Promise.resolve(),
    },
  });

  it('blocks an internal URL via the SSRF guard before any fetch', async () => {
    const fetchMock = undiciFetch as jest.Mock;
    await expect(loadRemoteMediaBuffer('http://127.0.0.1/x.png')).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches a public URL and returns the bytes + content-type', async () => {
    const fetchMock = undiciFetch as jest.Mock;
    fetchMock.mockResolvedValue(fakeResponse([1, 2, 3], { 'content-type': 'image/png', 'content-length': '3' }));
    const res = await loadRemoteMediaBuffer('http://8.8.8.8/x.png');
    expect(res.mimetype).toBe('image/png');
    expect(Array.from(res.data)).toEqual([1, 2, 3]);
    // Never follow redirects (a 3xx could reach an internal host the guard never validated).
    expect(fetchMock).toHaveBeenCalledWith('http://8.8.8.8/x.png', expect.objectContaining({ redirect: 'manual' }));
  });

  it('rejects a body that exceeds the byte cap', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1, 2, 3], { 'content-type': 'image/png' }));
    await expect(loadRemoteMediaBuffer('http://8.8.8.8/x.png')).rejects.toThrow(/exceeds/i);
  });
});

describe('normalizeRemoteMediaUrl', () => {
  it('converts a Google Drive sharing page to its public file-content endpoint', () => {
    expect(normalizeRemoteMediaUrl('https://drive.google.com/file/d/abc_DEF-123/view?usp=sharing')).toBe(
      'https://drive.usercontent.google.com/download?id=abc_DEF-123&export=download',
    );
  });

  it('does not rewrite other Google Drive pages or lookalike hosts', () => {
    expect(normalizeRemoteMediaUrl('https://drive.google.com/drive/folders/abc')).toBe(
      'https://drive.google.com/drive/folders/abc',
    );
    expect(normalizeRemoteMediaUrl('https://drive.google.com.example/file/d/abc/view')).toBe(
      'https://drive.google.com.example/file/d/abc/view',
    );
  });
});

describe('probeRemoteVisualMediaKind', () => {
  afterEach(() => (undiciFetch as jest.Mock).mockReset());

  const fakeResponse = (bytes: number[], contentType: string) => ({
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    body: {
      getReader: () => ({ read: () => Promise.resolve({ done: false, value: new Uint8Array(bytes) }) }),
      cancel: () => Promise.resolve(),
    },
  });

  it('uses an image content type without retaining the body', async () => {
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([1, 2, 3], 'image/jpeg'));
    await expect(probeRemoteVisualMediaKind('http://8.8.8.8/file')).resolves.toBe('image');
  });

  it('detects an octet-stream MP4 by its file signature', async () => {
    (undiciFetch as jest.Mock).mockResolvedValue(
      fakeResponse([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 'application/octet-stream'),
    );
    await expect(probeRemoteVisualMediaKind('http://8.8.8.8/file')).resolves.toBe('video');
  });

  it('rejects content that is neither an image nor a video', async () => {
    (undiciFetch as jest.Mock).mockResolvedValue(fakeResponse([0x25, 0x50, 0x44, 0x46], 'application/pdf'));
    await expect(probeRemoteVisualMediaKind('http://8.8.8.8/file')).rejects.toThrow(/Only image and video/);
  });
});
