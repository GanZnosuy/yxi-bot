import {
  AI_CLIENT_HEADERS,
  readSafeErrorDetail,
  resolveMuseApiKey,
  type MuseConfig,
} from './museClient.js';

export type ImageSize = '1024x1024' | '1024x1792' | '1792x1024';

export interface GeneratedMedia {
  readonly buffer: Buffer;
  readonly mime: string;
  readonly filename: string;
  readonly revisedPrompt?: string;
  readonly model: string;
  readonly elapsedMs: number;
}

export interface ChatResult {
  readonly answer: string;
  readonly model: string;
  readonly elapsedMs: number;
}

export interface MediaHooks {
  readonly onProgress?: (progress: number) => void;
  readonly onStatus?: (message: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
}

interface TaskResponse {
  readonly id?: string;
  readonly status?: string;
  readonly progress?: number;
  readonly model?: string;
  readonly error?: { readonly message?: string; readonly code?: string } | null;
  readonly result?: {
    readonly url?: string;
    readonly mime?: string;
    readonly data?: ReadonlyArray<{
      readonly url?: string;
      readonly b64_json?: string;
      readonly revised_prompt?: string;
    }>;
  } | null;
}

interface ChatCompletionResponse {
  readonly model?: string;
  readonly choices?: ReadonlyArray<{
    readonly message?: { readonly content?: string };
  }>;
}

const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /ECONNREFUSED|fetch failed|ECONNRESET|socket hang up/i.test(`${error.name} ${error.message}`);
}

function extFromMime(mime: string, fallback: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('webm')) return 'webm';
  return fallback;
}

export async function fetchAttachmentAsDataUrl(
  url: string,
  fetchImpl: typeof fetch = fetch,
  maxBytes = DEFAULT_MAX_IMAGE_BYTES,
): Promise<string> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`Không tải được ảnh đính kèm (HTTP ${response.status}).`);
  }
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('image/')) {
    throw new Error('Tệp đính kèm phải là ảnh (PNG, JPG, WebP, GIF).');
  }
  const arr = await response.arrayBuffer();
  const buf = Buffer.from(arr);
  if (buf.length === 0) {
    throw new Error('Ảnh đính kèm bị rỗng.');
  }
  if (buf.length > maxBytes) {
    throw new Error(`Ảnh đính kèm quá lớn (tối đa ${Math.round(maxBytes / (1024 * 1024))} MB).`);
  }
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function askMuseChat(
  prompt: string,
  config: MuseConfig,
  options: { readonly imageDataUrl?: string; readonly fetchImpl?: typeof fetch } = {},
): Promise<ChatResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = resolveMuseApiKey(config);
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const userContent = options.imageDataUrl
    ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: options.imageDataUrl } },
      ]
    : prompt;

  const payload = JSON.stringify({
    model: config.model,
    messages: [
      {
        role: 'system',
        content:
          'Bạn là Yxi, trợ lý AI thông minh và thân thiện trên Discord. Trả lời bằng tiếng Việt rõ ràng, súc tích bằng Markdown gọn đẹp, dưới 3500 ký tự.',
      },
      { role: 'user', content: userContent },
    ],
    max_tokens: 1500,
    temperature: 0.5,
    stream: false,
  });

  const startedAt = Date.now();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...AI_CLIENT_HEADERS,
        },
        body: payload,
        signal: AbortSignal.timeout(config.timeoutMs),
      });

      if (!response.ok) {
        if (RETRYABLE_STATUSES.has(response.status) && attempt === 0) {
          await delay(800);
          continue;
        }
        const detail = await readSafeErrorDetail(response);
        throw new Error(`Muse2API trả về lỗi HTTP ${response.status}${detail ? `: ${detail}` : ''}.`);
      }

      const data = (await response.json()) as ChatCompletionResponse;
      const answer = data.choices?.[0]?.message?.content?.trim();
      if (!answer) {
        throw new Error('Muse2API không trả về câu trả lời.');
      }

      return {
        answer,
        model: data.model ?? config.model,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (attempt === 0 && isConnectionError(error)) {
        await delay(800);
        continue;
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new Error(`Muse2API phản hồi quá hạn (${Math.round(config.timeoutMs / 1000)}s).`);
      }
      if (isConnectionError(error)) {
        throw new Error(
          `Không kết nối được Muse2API tại ${config.baseUrl}. Hãy đảm bảo Muse2API đang chạy.`,
        );
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  throw new Error('Không thể gọi Muse2API lúc này.');
}

async function pollTaskUntilDone(
  pollUrl: string,
  apiKey: string,
  hooks: MediaHooks,
  defaultIntervalMs: number,
  defaultMaxWaitMs: number,
  label: string,
): Promise<TaskResponse> {
  const fetchImpl = hooks.fetchImpl ?? fetch;
  const intervalMs = hooks.pollIntervalMs ?? defaultIntervalMs;
  const maxWaitMs = hooks.maxWaitMs ?? defaultMaxWaitMs;
  const deadline = Date.now() + maxWaitMs;
  let lastProgress = -1;

  while (Date.now() < deadline) {
    await delay(intervalMs);
    const res = await fetchImpl(pollUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      if (RETRYABLE_STATUSES.has(res.status)) {
        continue;
      }
      throw new Error(`Lỗi kiểm tra tiến độ ${label} (HTTP ${res.status}).`);
    }

    const task = (await res.json()) as TaskResponse;
    const progress = typeof task.progress === 'number' ? task.progress : 0;
    if (progress !== lastProgress && hooks.onProgress) {
      lastProgress = progress;
      hooks.onProgress(progress);
    }

    if (task.status === 'succeeded') {
      return task;
    }
    if (task.status === 'failed') {
      const reason = task.error?.message?.trim() || `Tạo ${label} thất bại.`;
      throw new Error(reason);
    }
    if (task.status === 'cancelled') {
      throw new Error(`Tác vụ tạo ${label} đã bị hủy.`);
    }
  }

  throw new Error(`Tạo ${label} quá thời gian chờ (${Math.round(maxWaitMs / 1000)}s).`);
}

function sniffMimeFromBuffer(buffer: Buffer, url: string, fallback: string): string {
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  const cleanUrl = url.split('?')[0].toLowerCase();
  if (cleanUrl.endsWith('.webp')) return 'image/webp';
  if (cleanUrl.endsWith('.jpg') || cleanUrl.endsWith('.jpeg')) return 'image/jpeg';
  if (cleanUrl.endsWith('.png')) return 'image/png';
  if (cleanUrl.endsWith('.gif')) return 'image/gif';
  if (cleanUrl.endsWith('.mp4')) return 'video/mp4';
  if (cleanUrl.endsWith('.webm')) return 'video/webm';
  return fallback;
}

async function downloadMedia(
  mediaUrl: string,
  fetchImpl: typeof fetch,
  fallbackMime: string,
): Promise<{ readonly buffer: Buffer; readonly mime: string }> {
  const res = await fetchImpl(mediaUrl, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    throw new Error(`Không tải được tệp media từ Muse2API (HTTP ${res.status}).`);
  }
  const headerMime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error('Muse2API trả về tệp media rỗng.');
  }
  const mime =
    headerMime && headerMime !== 'application/octet-stream'
      ? headerMime
      : sniffMimeFromBuffer(buffer, mediaUrl, fallbackMime);
  return { buffer, mime };
}

export async function generateImageWithMuse(
  params: {
    readonly prompt: string;
    readonly size?: ImageSize;
    readonly background?: 'auto' | 'transparent';
    readonly referenceImageDataUrl?: string;
  },
  config: MuseConfig,
  hooks: MediaHooks = {},
): Promise<GeneratedMedia> {
  const fetchImpl = hooks.fetchImpl ?? fetch;
  const apiKey = resolveMuseApiKey(config);
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const startedAt = Date.now();

  const body: Record<string, unknown> = {
    prompt: params.prompt,
    model: 'muse-image',
    size: params.size ?? '1024x1024',
    background: params.background ?? 'auto',
    async: true,
  };
  if (params.referenceImageDataUrl) {
    body.image = params.referenceImageDataUrl;
  }

  hooks.onStatus?.('🎨 Đang vẽ ảnh bằng Muse AI...');

  let task: TaskResponse;
  try {
    const submitRes = await fetchImpl(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!submitRes.ok) {
      throw new Error(`Muse2API từ chối yêu cầu tạo ảnh (HTTP ${submitRes.status}).`);
    }
    task = (await submitRes.json()) as TaskResponse;
  } catch (error) {
    if (isConnectionError(error)) {
      throw new Error(
        `Không kết nối được Muse2API tại ${config.baseUrl}. Hãy đảm bảo Muse2API đang chạy.`,
      );
    }
    throw error instanceof Error ? error : new Error(String(error));
  }

  if (task.status !== 'succeeded') {
    if (!task.id) {
      throw new Error('Muse2API không trả về task ID cho ảnh.');
    }
    task = await pollTaskUntilDone(
      `${baseUrl}/images/generations/${encodeURIComponent(task.id)}`,
      apiKey,
      hooks,
      2_000,
      240_000,
      'ảnh',
    );
  }

  const item = task.result?.data?.[0];
  if (!item) {
    throw new Error('Muse2API không trả về dữ liệu ảnh.');
  }

  let buffer: Buffer;
  let mime = 'image/png';
  if (item.url) {
    const dl = await downloadMedia(item.url, fetchImpl, 'image/png');
    buffer = dl.buffer;
    mime = dl.mime;
  } else if (item.b64_json) {
    buffer = Buffer.from(item.b64_json, 'base64');
  } else {
    throw new Error('Muse2API không có URL hoặc base64 ảnh.');
  }

  return {
    buffer,
    mime,
    filename: `yxi-image.${extFromMime(mime, 'png')}`,
    revisedPrompt: item.revised_prompt,
    model: task.model ?? 'muse-image',
    elapsedMs: Date.now() - startedAt,
  };
}

export async function generateVideoWithMuse(
  params: {
    readonly prompt: string;
    readonly duration?: number;
    readonly firstFrameDataUrl?: string;
  },
  config: MuseConfig,
  hooks: MediaHooks = {},
): Promise<GeneratedMedia> {
  const fetchImpl = hooks.fetchImpl ?? fetch;
  const apiKey = resolveMuseApiKey(config);
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const startedAt = Date.now();

  const body: Record<string, unknown> = {
    prompt: params.prompt,
    model: 'muse-video',
  };
  if (params.duration !== undefined) {
    body.duration = params.duration;
  }
  if (params.firstFrameDataUrl) {
    body.image = params.firstFrameDataUrl;
  }

  let task: TaskResponse;
  try {
    const submitRes = await fetchImpl(`${baseUrl}/videos`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!submitRes.ok) {
      throw new Error(`Muse2API từ chối yêu cầu tạo video (HTTP ${submitRes.status}).`);
    }
    task = (await submitRes.json()) as TaskResponse;
  } catch (error) {
    if (isConnectionError(error)) {
      throw new Error(
        `Không kết nối được Muse2API tại ${config.baseUrl}. Hãy đảm bảo Muse2API đang chạy.`,
      );
    }
    throw error instanceof Error ? error : new Error(String(error));
  }

  if (task.status !== 'succeeded') {
    if (!task.id) {
      throw new Error('Muse2API không trả về task ID cho video.');
    }
    task = await pollTaskUntilDone(
      `${baseUrl}/videos/${encodeURIComponent(task.id)}`,
      apiKey,
      hooks,
      3_000,
      420_000,
      'video',
    );
  }

  const videoUrl = task.result?.url;
  if (!videoUrl) {
    throw new Error('Muse2API không trả về URL video.');
  }

  const dl = await downloadMedia(videoUrl, fetchImpl, task.result?.mime ?? 'video/mp4');
  return {
    buffer: dl.buffer,
    mime: dl.mime,
    filename: `yxi-video.${extFromMime(dl.mime, 'mp4')}`,
    model: task.model ?? 'muse-video',
    elapsedMs: Date.now() - startedAt,
  };
}

export async function enhanceImagePromptWithMuse(
  prompt: string,
  config: MuseConfig,
  options: {
    readonly referenceImageDataUrl?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? (options.referenceImageDataUrl ? 15_000 : 5_000);
  try {
    const apiKey = resolveMuseApiKey(config);
    const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const instruction = options.referenceImageDataUrl
      ? `Describe the attached image briefly and combine it with this edit request into ONE vivid English image-generation prompt (max 360 chars, no quotes, no markdown, plain prompt only): ${prompt}`
      : `Translate and enhance this image request into ONE vivid English image-generation prompt (max 360 chars, no quotes, no markdown, plain prompt only): ${prompt}`;
    const userContent = options.referenceImageDataUrl
      ? [
          { type: 'text', text: instruction },
          { type: 'image_url', image_url: { url: options.referenceImageDataUrl } },
        ]
      : instruction;

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...AI_CLIENT_HEADERS,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          {
            role: 'system',
            content:
              'You are an image prompt engineer. Output only one concise English image prompt with style, lighting, and composition. No explanations.',
          },
          { role: 'user', content: userContent },
        ],
        max_tokens: 180,
        temperature: 0.4,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      return prompt;
    }
    const data = (await response.json()) as ChatCompletionResponse;
    const enhanced = data.choices?.[0]?.message?.content
      ?.replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!enhanced) {
      return prompt;
    }
    return enhanced.slice(0, 400);
  } catch {
    return prompt;
  }
}

function parseSize(size: ImageSize = '1024x1024'): { width: number; height: number } {
  if (size === '1024x1792') return { width: 1024, height: 1792 };
  if (size === '1792x1024') return { width: 1792, height: 1024 };
  return { width: 1024, height: 1024 };
}

function parseRetrySeconds(text: string): number {
  const m = text.match(/retry after\s+(\d+)\s*s/i);
  return m ? Number(m[1]) : 45;
}

export async function generateImageWithPollinations(
  params: {
    readonly prompt: string;
    readonly size?: ImageSize;
    readonly background?: 'auto' | 'transparent';
    readonly referenceImageDataUrl?: string;
    readonly apiKey?: string;
  },
  config: MuseConfig,
  hooks: MediaHooks = {},
): Promise<GeneratedMedia> {
  const fetchImpl = hooks.fetchImpl ?? fetch;
  const startedAt = Date.now();

  hooks.onStatus?.('🎨 Đang tối ưu mô tả bằng Muse AI...');
  const enhancedPrompt = await enhanceImagePromptWithMuse(params.prompt, config, {
    referenceImageDataUrl: params.referenceImageDataUrl,
    fetchImpl,
  });

  const finalPrompt =
    params.background === 'transparent'
      ? `${enhancedPrompt.replace(/[.\s]+$/, '')}, isolated subject on plain solid white studio background, clean edges`
      : enhancedPrompt;

  const { width, height } = parseSize(params.size);
  const seed = Math.floor(Math.random() * 1_000_000_000);
  const url =
    `https://image.pollinations.ai/prompt/${encodeURIComponent(finalPrompt)}` +
    `?width=${width}&height=${height}&nologo=true&enhance=false&seed=${seed}`;

  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0',
  };
  const apiKey = params.apiKey ?? config.pollinationsApiKey;
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  hooks.onStatus?.('🎨 Đang vẽ ảnh bằng FLUX...');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(35_000),
      });
    } catch (error) {
      if (attempt === 0 && isConnectionError(error)) {
        await delay(1_000);
        continue;
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new Error('Dịch vụ vẽ ảnh phản hồi quá hạn (35s).');
      }
      throw new Error('Không kết nối được dịch vụ vẽ ảnh lúc này.');
    }

    if (response.status === 402 || response.status === 429) {
      const errText = await response.text();
      const retrySec = parseRetrySeconds(errText);
      if (attempt === 0 && retrySec <= 22) {
        hooks.onStatus?.(`⏳ Đang chờ lượt vẽ miễn phí (${retrySec}s)...`);
        await delay((retrySec + 1) * 1_000);
        hooks.onStatus?.('🎨 Đang vẽ ảnh bằng FLUX...');
        continue;
      }
      throw new Error(`API ảnh miễn phí giới hạn 1 ảnh / 45s. Vui lòng thử lại sau ${retrySec}s.`);
    }

    if (!response.ok) {
      throw new Error(`Dịch vụ vẽ ảnh trả về lỗi HTTP ${response.status}.`);
    }

    const mime = (response.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!mime.startsWith('image/')) {
      throw new Error('Dịch vụ vẽ ảnh không trả về tệp ảnh hợp lệ.');
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0) {
      throw new Error('Dịch vụ vẽ ảnh trả về ảnh rỗng.');
    }

    return {
      buffer,
      mime,
      filename: `yxi-image.${extFromMime(mime, 'jpg')}`,
      revisedPrompt: finalPrompt,
      model: 'Muse AI + FLUX',
      elapsedMs: Date.now() - startedAt,
    };
  }

  throw new Error('Không thể tạo ảnh lúc này.');
}

export async function generateImageSmart(
  params: {
    readonly prompt: string;
    readonly size?: ImageSize;
    readonly background?: 'auto' | 'transparent';
    readonly referenceImageDataUrl?: string;
  },
  config: MuseConfig,
  hooks: MediaHooks = {},
): Promise<GeneratedMedia> {
  if (config.imageProvider === 'muse') {
    return generateImageWithMuse(params, config, hooks);
  }
  return generateImageWithPollinations(params, config, hooks);
}

const INFO_QUESTION_RE = /\b(cách|làm sao|hướng dẫn|how to|what is|là gì|tại sao)\b/i;
const IMAGE_INTENT_RE =
  /^(?:hãy\s+|xin\s+|nhờ\s+)?(?:giúp\s+(?:mình|tôi|em|tao)\s+)?(?:(?:tạo|gen|generate|create|make)\s+(?:cho\s+(?:mình|tôi|em|tao)\s+)?(?:(?:1|một|a|an)\s+)?(?:bức\s+|tấm\s+)?(?:ảnh|hình(?:\s+ảnh)?|tranh|image|picture|photo|artwork|art|avatar|logo|wallpaper)\b|(?:vẽ|draw)\s+(?:cho\s+(?:mình|tôi|em|tao)\s+)?(?:(?:(?:1|một)\s+)?(?:bức\s+|tấm\s+)?(?:ảnh|hình(?:\s+ảnh)?|tranh)\b)?)\s*[:,-]?\s*(.+)$/i;

export function extractImageRequestFromChat(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.endsWith('?') || INFO_QUESTION_RE.test(trimmed)) {
    return null;
  }
  const match = trimmed.match(IMAGE_INTENT_RE);
  if (!match) {
    return null;
  }
  const extracted = match[1]?.trim();
  return extracted && extracted.length >= 2 ? extracted : null;
}
