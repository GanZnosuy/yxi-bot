import { describe, expect, it, vi } from 'vitest';
import type { MuseConfig } from '../src/museClient.js';
import {
  askMuseChat,
  enhanceImagePromptWithMuse,
  extractImageRequestFromChat,
  fetchAttachmentAsDataUrl,
  generateImageSmart,
  generateImageWithMuse,
  generateImageWithPollinations,
  generateVideoWithMuse,
} from '../src/museMedia.js';

const cfg: MuseConfig = {
  baseUrl: 'http://127.0.0.1:18610/v1',
  model: 'muse-spark-1.3',
  apiKey: 'test-key',
  apiKeyFile: '',
  timeoutMs: 5_000,
};

describe('museMedia', () => {
  it('converts image attachments to data URLs and validates mime/size', async () => {
    const okFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png; charset=utf-8' },
      }),
    );
    const dataUrl = await fetchAttachmentAsDataUrl('https://cdn.example/a.png', okFetch);
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    const textFetch = vi.fn<typeof fetch>(async () =>
      new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
    await expect(fetchAttachmentAsDataUrl('https://cdn.example/a.txt', textFetch)).rejects.toThrow(
      /phải là ảnh/,
    );

    const bigFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(1024), { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    );
    await expect(fetchAttachmentAsDataUrl('https://cdn.example/big.jpg', bigFetch, 100)).rejects.toThrow(
      /quá lớn/,
    );
  });

  it('answers chat and multimodal image questions with 502 retry', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('gateway error', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'muse-spark-1.3',
            choices: [{ message: { content: 'Đây là con mèo xanh.' } }],
          }),
          { status: 200 },
        ),
      );

    const res = await askMuseChat('Đây là gì?', cfg, {
      imageDataUrl: 'data:image/png;base64,AQID',
      fetchImpl: fetchMock,
    });
    expect(res.answer).toContain('con mèo xanh');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(Array.isArray(body.messages[1].content)).toBe(true);

    const downFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    });
    await expect(askMuseChat('Hi', cfg, { fetchImpl: downFetch })).rejects.toThrow(
      /Không kết nối được Muse2API/,
    );

    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers['HTTP-Referer']).toBe('https://github.com/GanZnosuy/yxi-bot');
    expect(headers['X-Title']).toBe('Yxi Discord Bot');

    const unauthFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }),
    );
    await expect(askMuseChat('Hi', cfg, { fetchImpl: unauthFetch })).rejects.toThrow(
      /HTTP 401: Invalid API key/,
    );
  });

  it('polls async image generation task and downloads resulting PNG', async () => {
    const progressValues: number[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'task_img1', status: 'queued', progress: 0 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'task_img1', status: 'running', progress: 50 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'task_img1',
            status: 'succeeded',
            progress: 100,
            model: 'muse-image',
            result: { data: [{ url: 'http://127.0.0.1:18610/v1/media/img_abc.png' }] },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

    const media = await generateImageWithMuse(
      {
        prompt: 'mèo anime',
        size: '1024x1792',
        background: 'transparent',
        referenceImageDataUrl: 'data:image/png;base64,AA==',
      },
      cfg,
      {
        fetchImpl: fetchMock,
        pollIntervalMs: 5,
        onProgress: (p) => progressValues.push(p),
      },
    );

    expect(media.filename).toBe('yxi-image.png');
    expect(media.buffer.length).toBe(4);
    expect(progressValues).toEqual([50, 100]);

    const webpBytes = Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary');
    const webpFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'task_webp',
            status: 'succeeded',
            model: 'muse-image',
            result: { data: [{ url: 'http://127.0.0.1:18610/v1/media/img_abc.webp' }] },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(webpBytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      );
    const webpMedia = await generateImageWithMuse({ prompt: 'shiba' }, cfg, {
      fetchImpl: webpFetch,
    });
    expect(webpMedia.mime).toBe('image/webp');
    expect(webpMedia.filename).toBe('yxi-image.webp');

    const failFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 't2', status: 'queued' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: 't2', status: 'failed', error: { message: 'Hết quota ảnh' } }),
          { status: 200 },
        ),
      );
    await expect(
      generateImageWithMuse({ prompt: 'fail' }, cfg, { fetchImpl: failFetch, pollIntervalMs: 5 }),
    ).rejects.toThrow(/Hết quota ảnh/);
  });

  it('polls async video generation task and handles cancellation', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'task_vid1', status: 'queued', progress: 0 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'task_vid1',
            status: 'succeeded',
            progress: 100,
            model: 'muse-video',
            result: { url: 'http://127.0.0.1:18610/v1/media/vid_abc.mp4', mime: 'video/mp4' },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
      );

    const media = await generateVideoWithMuse(
      { prompt: 'sóng biển', duration: 5 },
      cfg,
      { fetchImpl: fetchMock, pollIntervalMs: 5 },
    );
    expect(media.filename).toBe('yxi-video.mp4');
    expect(media.buffer.length).toBe(3);

    const cancelFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 't3', status: 'queued' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 't3', status: 'cancelled' }), { status: 200 }),
      );
    await expect(
      generateVideoWithMuse({ prompt: 'cancel' }, cfg, { fetchImpl: cancelFetch, pollIntervalMs: 5 }),
    ).rejects.toThrow(/bị hủy/);
  });

  it('enhances prompts via Muse and falls back gracefully on error', async () => {
    const okFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '"cute anime shiba inu dog, cherry blossoms, studio lighting"' } }],
        }),
        { status: 200 },
      ),
    );
    const enhanced = await enhanceImagePromptWithMuse('con chó trong anime', cfg, {
      fetchImpl: okFetch,
    });
    expect(enhanced).toBe('cute anime shiba inu dog, cherry blossoms, studio lighting');

    const failFetch = vi.fn<typeof fetch>(async () => new Response('err', { status: 500 }));
    const fallback = await enhanceImagePromptWithMuse('con chó trong anime', cfg, {
      fetchImpl: failFetch,
    });
    expect(fallback).toBe('con chó trong anime');
  });

  it('renders images via Pollinations FLUX and handles 402 rate-limit cleanly', async () => {
    const statuses: string[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1st call: Muse prompt enhancer fails -> fallback to raw prompt
      .mockResolvedValueOnce(new Response('err', { status: 503 }))
      // 2nd call: Pollinations 402 Retry after 1s
      .mockResolvedValueOnce(
        new Response('{"error":{"message":"Free limit reached. Retry after 1s"}}', {
          status: 402,
          headers: { 'content-type': 'application/json' },
        }),
      )
      // 3rd call: Pollinations 200 JPEG
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }),
      );

    const media = await generateImageSmart(
      { prompt: 'con chó trong anime', size: '1024x1024', background: 'transparent' },
      cfg,
      { fetchImpl: fetchMock, onStatus: (s) => statuses.push(s) },
    );
    expect(media.filename).toBe('yxi-image.jpg');
    expect(media.model).toBe('Muse AI + FLUX');
    expect(media.buffer.length).toBe(4);
    expect(statuses.some((s) => s.includes('chờ lượt vẽ'))).toBe(true);

    const slowLimitFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('err', { status: 503 }))
      .mockResolvedValueOnce(
        new Response('{"error":{"message":"Free limit reached. Retry after 40s"}}', {
          status: 402,
        }),
      );
    await expect(
      generateImageWithPollinations({ prompt: 'test' }, cfg, { fetchImpl: slowLimitFetch }),
    ).rejects.toThrow(/40s/);
  });

  it('detects direct image creation requests inside /hoi chat', () => {
    expect(extractImageRequestFromChat('tạo ảnh con chó màu vàng')).toBe('con chó màu vàng');
    expect(extractImageRequestFromChat('vẽ cho mình 1 bức tranh mèo anime')).toBe('mèo anime');
    expect(extractImageRequestFromChat('draw a blue dragon')).toBe('a blue dragon');
    expect(extractImageRequestFromChat('cách tạo ảnh đẹp bằng AI là gì?')).toBeNull();
    expect(extractImageRequestFromChat('hôm nay thời tiết thế nào?')).toBeNull();
  });
});
