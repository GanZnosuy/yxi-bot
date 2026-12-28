import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSummaryMessages,
  resolveMuseApiKey,
  summarizeWithMuse,
  type MuseConfig,
} from '../src/museClient.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muse-client-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('museClient', () => {
  it('resolves API key from direct config, file, or throws on missing/empty', () => {
    const dir = makeTempDir();
    const keyFile = join(dir, 'api_key');
    writeFileSync(keyFile, '  file-secret-key\n', 'utf8');

    expect(resolveMuseApiKey({ apiKey: ' direct-key ', apiKeyFile: keyFile })).toBe('direct-key');
    expect(resolveMuseApiKey({ apiKeyFile: keyFile })).toBe('file-secret-key');
    expect(() => resolveMuseApiKey({ apiKeyFile: join(dir, 'missing') })).toThrow(/Không tìm thấy/);

    const emptyFile = join(dir, 'empty_key');
    writeFileSync(emptyFile, '   \n', 'utf8');
    expect(() => resolveMuseApiKey({ apiKeyFile: emptyFile })).toThrow(/rỗng/);
  });

  it('builds structured Vietnamese summary messages with metadata', () => {
    const msgs = buildSummaryMessages('[12:00] An: Tối nay chơi game không?', {
      channelName: 'chung',
      messageCount: 1,
      timeframeLabel: '1 giờ qua',
      focus: 'lịch chơi game',
      truncated: true,
    });
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('Tổng quan');
    expect(msgs[1].content).toContain('#chung');
    expect(msgs[1].content).toContain('1 giờ qua');
    expect(msgs[1].content).toContain('lịch chơi game');
    expect(msgs[1].content).toContain('mới nhất');
  });

  it('summarizes successfully via OpenAI-compatible response', async () => {
    const cfg: MuseConfig = {
      baseUrl: 'http://127.0.0.1:18610/v1',
      model: 'muse-spark-1.3',
      apiKey: 'test-key',
      apiKeyFile: '',
      timeoutMs: 5_000,
    };
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          model: 'muse-spark-1.3',
          choices: [{ message: { content: '**📌 Tổng quan**\nMọi người bàn lịch chơi game.' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await summarizeWithMuse(
      '[12:00] An: 20h vào gaming nhé',
      { channelName: 'chung', messageCount: 1 },
      cfg,
      fetchMock,
    );
    expect(res.summary).toContain('Tổng quan');
    expect(res.model).toBe('muse-spark-1.3');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries once on HTTP 502 and then succeeds', async () => {
    const cfg: MuseConfig = {
      baseUrl: 'http://127.0.0.1:18610/v1',
      model: 'muse-spark-1.3',
      apiKey: 'test-key',
      apiKeyFile: '',
      timeoutMs: 5_000,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'OK summary' } }] }),
          { status: 200 },
        ),
      );

    const res = await summarizeWithMuse(
      'chat',
      { channelName: 'chung', messageCount: 1 },
      cfg,
      fetchMock,
    );
    expect(res.summary).toBe('OK summary');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('maps connection errors and empty responses to clear Vietnamese errors', async () => {
    const cfg: MuseConfig = {
      baseUrl: 'http://127.0.0.1:18610/v1',
      model: 'muse-spark-1.3',
      apiKey: 'test-key',
      apiKeyFile: '',
      timeoutMs: 5_000,
    };
    const downFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    });
    await expect(
      summarizeWithMuse('chat', { channelName: 'chung', messageCount: 1 }, cfg, downFetch),
    ).rejects.toThrow(/Không kết nối được Muse2API/);

    const emptyFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 }),
    );
    await expect(
      summarizeWithMuse('chat', { channelName: 'chung', messageCount: 1 }, cfg, emptyFetch),
    ).rejects.toThrow(/không trả về nội dung/);
  });

  it('sends OpenRouter headers and includes safe upstream detail on HTTP 401', async () => {
    const cfg: MuseConfig = {
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'meta-llama/llama-3.3-70b-instruct:free',
      apiKey: 'test-key',
      apiKeyFile: '',
      timeoutMs: 5_000,
    };
    const unauthorizedFetch = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ error: { message: 'User not found sk-secret-123' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await expect(
      summarizeWithMuse('chat', { channelName: 'chung', messageCount: 1 }, cfg, unauthorizedFetch),
    ).rejects.toThrow(/HTTP 401: User not found \[REDACTED\]/);

    const headers = unauthorizedFetch.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers['HTTP-Referer']).toBe('https://github.com/GanZnosuy/yxi-bot');
    expect(headers['X-Title']).toBe('Yxi Discord Bot');
  });
});
