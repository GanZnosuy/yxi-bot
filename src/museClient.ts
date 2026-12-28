import { existsSync, readFileSync } from 'node:fs';

export interface MuseConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly apiKeyFile: string;
  readonly timeoutMs: number;
  readonly imageProvider?: 'pollinations' | 'muse';
  readonly pollinationsApiKey?: string;
}

export interface SummaryRequestMeta {
  readonly channelName: string;
  readonly messageCount: number;
  readonly timeframeLabel?: string;
  readonly focus?: string;
  readonly truncated?: boolean;
}

export interface ChatMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface SummaryResult {
  readonly summary: string;
  readonly model: string;
  readonly elapsedMs: number;
}

const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 800;

export const AI_CLIENT_HEADERS = {
  'HTTP-Referer': 'https://github.com/GanZnosuy/yxi-bot',
  'X-Title': 'Yxi Discord Bot',
} as const;

export async function readSafeErrorDetail(response: Response, maxChars = 140): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) {
      return '';
    }
    let detail = raw;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
      if (typeof parsed.error === 'string') {
        detail = parsed.error;
      } else if (parsed.error && typeof parsed.error.message === 'string') {
        detail = parsed.error.message;
      } else if (typeof parsed.message === 'string') {
        detail = parsed.message;
      }
    }
    const clean = detail.replace(/\s+/g, ' ').replace(/(?:sk-|Bearer\s+)\S+/gi, '[REDACTED]').trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
  } catch {
    return '';
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveMuseApiKey(config: Pick<MuseConfig, 'apiKey' | 'apiKeyFile'>): string {
  const direct = config.apiKey?.trim();
  if (direct) {
    return direct;
  }
  if (!config.apiKeyFile || !existsSync(config.apiKeyFile)) {
    throw new Error(
      'Không tìm thấy API key của Muse2API. Hãy kiểm tra file data/api_key hoặc biến MUSE_API_KEY.',
    );
  }
  const fromFile = readFileSync(config.apiKeyFile, 'utf8').trim();
  if (!fromFile) {
    throw new Error('File API key của Muse2API đang rỗng.');
  }
  return fromFile;
}

export function buildSummaryMessages(
  transcript: string,
  meta: SummaryRequestMeta,
): readonly ChatMessage[] {
  const systemContent = [
    'Bạn là trợ lý tóm tắt chat Discord chính xác, súc tích bằng tiếng Việt.',
    'Trình bày bằng Markdown gọn đẹp cho Discord, dưới 3200 ký tự, theo cấu trúc:',
    '**📌 Tổng quan**\n1-2 câu ngắn gọn về không khí và nội dung chính.',
    '**💬 Chủ đề chính**\n- Gạch đầu dòng theo từng chủ đề, nêu tên người nói chính.',
    '**✅ Việc cần làm / Quyết định**\n- Chỉ ghi mục này nếu thực sự có.',
    '**🔥 Điểm nổi bật / Link**\n- Chỉ ghi mục này nếu thực sự có.',
    'Quy tắc: Chỉ dựa trên tin nhắn đã cung cấp. Không bịa thông tin. Không lặp lại câu hỏi. Trả lời thẳng bản tóm tắt.',
  ].join('\n\n');

  const headerLines = [
    `Kênh: #${meta.channelName}`,
    `Số tin nhắn: ${meta.messageCount}${meta.truncated ? ' (đã lấy các tin mới nhất vừa giới hạn độ dài)' : ''}`,
  ];
  if (meta.timeframeLabel) {
    headerLines.push(`Khung giờ: ${meta.timeframeLabel}`);
  }
  if (meta.focus) {
    headerLines.push(`Trọng tâm yêu cầu: ${meta.focus}`);
  }

  return [
    { role: 'system', content: systemContent },
    {
      role: 'user',
      content: `${headerLines.join('\n')}\n\n--- ĐOẠN CHAT ---\n${transcript}`,
    },
  ];
}

interface ChatCompletionResponse {
  readonly model?: string;
  readonly choices?: ReadonlyArray<{
    readonly message?: {
      readonly content?: string;
    };
  }>;
}

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = `${error.name} ${error.message}`;
  return /ECONNREFUSED|fetch failed|ECONNRESET|socket hang up/i.test(msg);
}

export async function summarizeWithMuse(
  transcript: string,
  meta: SummaryRequestMeta,
  config: MuseConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<SummaryResult> {
  const apiKey = resolveMuseApiKey(config);
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const payload = JSON.stringify({
    model: config.model,
    messages: buildSummaryMessages(transcript, meta),
    max_tokens: 1400,
    temperature: 0.3,
    stream: false,
  });

  const startedAt = Date.now();
  let lastError: Error | null = null;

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
          await delay(RETRY_DELAY_MS);
          continue;
        }
        const detail = await readSafeErrorDetail(response);
        throw new Error(`Muse2API trả về lỗi HTTP ${response.status}${detail ? `: ${detail}` : ''}.`);
      }

      const data = (await response.json()) as ChatCompletionResponse;
      const content = data.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw new Error('Muse2API không trả về nội dung tóm tắt.');
      }

      return {
        summary: content,
        model: data.model ?? config.model,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (attempt === 0 && isConnectionError(error)) {
        lastError = error instanceof Error ? error : new Error(String(error));
        await delay(RETRY_DELAY_MS);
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

  throw lastError ?? new Error('Không thể gọi Muse2API để tóm tắt.');
}
