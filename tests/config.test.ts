import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';

describe('parseConfig', () => {
  it('parses required Discord vars and fills defaults', () => {
    const cfg = parseConfig({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123456',
    });
    expect(cfg).toMatchObject({
      discordToken: 'tok',
      discordClientId: '123456',
      discordGuildId: undefined,
      suiteOnly: false,
      ffmpegPath: 'ffmpeg',
      ttsLang: 'vi',
      idleLeaveMs: 300_000,
      dataFile: 'data/settings.json',
      port: undefined,
      museBaseUrl: 'http://127.0.0.1:18610/v1',
      museModel: 'muse-spark-1.3',
      museApiKey: undefined,
      museTimeoutMs: 90_000,
      imageProvider: 'pollinations',
      pollinationsApiKey: undefined,
      aiMode: 'auto',
    });
    expect(cfg.museApiKeyFile).toContain('api_key');
  });

  it('parses optional overrides and rejects missing required vars', () => {
    const cfg = parseConfig({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      DISCORD_GUILD_ID: '456',
      TTS_LANG: 'en',
      IDLE_LEAVE_MS: '15000',
      PORT: '8080',
    });
    expect(cfg.discordGuildId).toBe('456');
    expect(cfg.ttsLang).toBe('en');
    expect(cfg.idleLeaveMs).toBe(15_000);
    expect(cfg.port).toBe(8080);

    expect(() => parseConfig({})).toThrow(/Invalid environment configuration/);
  });

  it('prefers AI_* cloud env vars over MUSE_* defaults', () => {
    const cfg = parseConfig({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      AI_MODEL: 'gemini-2.5-flash',
      AI_API_KEY: 'cloud-key',
      MUSE_BASE_URL: 'http://127.0.0.1:18610/v1',
      MUSE_MODEL: 'muse-spark-1.3',
      MUSE_API_KEY: 'local-key',
    });
    expect(cfg.museBaseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(cfg.museModel).toBe('gemini-2.5-flash');
    expect(cfg.museApiKey).toBe('cloud-key');

    expect(
      parseConfig({ DISCORD_TOKEN: 'tok', DISCORD_CLIENT_ID: '123', AI_MODE: 'local_only' }).aiMode,
    ).toBe('local_only');
    expect(
      parseConfig({ DISCORD_TOKEN: 'tok', DISCORD_CLIENT_ID: '123', AI_MODE: 'disabled' }).aiMode,
    ).toBe('disabled');

    const suiteCfg = parseConfig({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: '123',
      MAHIRU_TOKEN: 'm-tok',
      NINO_TOKEN: 'n-tok',
      VIOLET_TOKEN: 'v-tok',
    });
    expect(suiteCfg.mahiruToken).toBe('m-tok');
    expect(suiteCfg.ninoToken).toBe('n-tok');
    expect(suiteCfg.violetToken).toBe('v-tok');

    const standalone = parseConfig({
      SUITE_ONLY: 'true',
      MAHIRU_TOKEN: 'm-only',
    });
    expect(standalone.suiteOnly).toBe(true);
    expect(standalone.discordToken).toBe('');
    expect(standalone.mahiruToken).toBe('m-only');

    expect(() => parseConfig({ SUITE_ONLY: 'true' })).toThrow(/SUITE_ONLY=true requires/);

    const idqhCfg = parseConfig({
      SUITE_ONLY: 'true',
      VIOLET_TOKEN: 'v-tok',
      IDQH_WORKER_URL: 'https://idqh.example.workers.dev/',
      IDQH_ADMIN_API_KEY: 'admin-key',
    });
    expect(idqhCfg.idqhWorkerUrl).toBe('https://idqh.example.workers.dev');
    expect(idqhCfg.idqhAdminApiKey).toBe('admin-key');

    expect(() =>
      parseConfig({
        SUITE_ONLY: 'true',
        VIOLET_TOKEN: 'v-tok',
        IDQH_WORKER_URL: 'https://idqh.example.workers.dev',
      }),
    ).toThrow(/must both be set together/);

    expect(() =>
      parseConfig({
        SUITE_ONLY: 'true',
        VIOLET_TOKEN: 'v-tok',
        IDQH_WORKER_URL: 'http://insecure.example.com',
        IDQH_ADMIN_API_KEY: 'admin-key',
      }),
    ).toThrow(/https:\/\//);
  });
});
