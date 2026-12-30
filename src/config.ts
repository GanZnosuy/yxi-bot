import 'dotenv/config';
import { join } from 'node:path';
import { z } from 'zod';

const DEFAULT_MUSE_BASE_URL = 'http://127.0.0.1:18610/v1';
const DEFAULT_MUSE_MODEL = 'muse-spark-1.3';
const DEFAULT_MUSE_TIMEOUT_MS = 90_000;

function defaultMuseKeyFile(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (!localAppData) {
    return '';
  }
  return join(localAppData, 'Muse2API-Antigravity-Windows', 'data', 'api_key');
}

const optionalNonEmptyString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

export type AiMode = 'auto' | 'local_only' | 'disabled';

const configSchema = z
  .object({
    DISCORD_TOKEN: optionalNonEmptyString,
    DISCORD_CLIENT_ID: optionalNonEmptyString,
    DISCORD_GUILD_ID: optionalNonEmptyString,
    SUITE_ONLY: z
      .preprocess((v) => v === true || v === 'true' || v === '1', z.boolean())
      .default(false),
  FFMPEG_PATH: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : 'ffmpeg')),
  TTS_LANG: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : 'vi')),
  IDLE_LEAVE_MS: z.coerce.number().int().positive().default(300_000),
  DATA_FILE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : 'data/settings.json')),
  PORT: z.preprocess(
    (value) => (value === '' || value === undefined ? undefined : value),
    z.coerce.number().int().min(1).max(65535).optional(),
  ),
  AI_BASE_URL: optionalNonEmptyString,
  AI_MODEL: optionalNonEmptyString,
  AI_API_KEY: optionalNonEmptyString,
  MUSE_BASE_URL: optionalNonEmptyString,
  MUSE_MODEL: optionalNonEmptyString,
  MUSE_API_KEY: optionalNonEmptyString,
  MUSE_API_KEY_FILE: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value && value.length > 0 ? value : defaultMuseKeyFile())),
  MUSE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(300_000)
    .default(DEFAULT_MUSE_TIMEOUT_MS),
  IMAGE_PROVIDER: z
    .enum(['pollinations', 'muse'])
    .optional()
    .default('pollinations'),
  POLLINATIONS_API_KEY: optionalNonEmptyString,
  AI_MODE: z
    .enum(['auto', 'local_only', 'disabled'])
    .optional()
    .default('auto'),
    MAHIRU_TOKEN: optionalNonEmptyString,
    NINO_TOKEN: optionalNonEmptyString,
    VIOLET_TOKEN: optionalNonEmptyString,
    IDQH_WORKER_URL: optionalNonEmptyString,
    IDQH_ADMIN_API_KEY: optionalNonEmptyString,
  })
  .superRefine((data, ctx) => {
    if (Boolean(data.IDQH_WORKER_URL) !== Boolean(data.IDQH_ADMIN_API_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['IDQH_WORKER_URL'],
        message: 'IDQH_WORKER_URL and IDQH_ADMIN_API_KEY must both be set together',
      });
    }
    if (data.IDQH_WORKER_URL && !/^https:\/\//i.test(data.IDQH_WORKER_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['IDQH_WORKER_URL'],
        message: 'IDQH_WORKER_URL must start with https://',
      });
    }
    if (data.SUITE_ONLY) {
      if (!data.MAHIRU_TOKEN && !data.NINO_TOKEN && !data.VIOLET_TOKEN) {
        ctx.addIssue({
          code: 'custom',
          path: ['MAHIRU_TOKEN'],
          message: 'SUITE_ONLY=true requires at least one of MAHIRU_TOKEN, NINO_TOKEN, VIOLET_TOKEN',
        });
      }
      return;
    }
    if (!data.DISCORD_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['DISCORD_TOKEN'],
        message: 'DISCORD_TOKEN is required',
      });
    }
    if (!data.DISCORD_CLIENT_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['DISCORD_CLIENT_ID'],
        message: 'DISCORD_CLIENT_ID is required',
      });
    }
  });

export interface BotConfig {
  readonly discordToken: string;
  readonly discordClientId: string;
  readonly discordGuildId?: string;
  readonly suiteOnly: boolean;
  readonly ffmpegPath: string;
  readonly ttsLang: string;
  readonly idleLeaveMs: number;
  readonly dataFile: string;
  readonly port?: number;
  readonly museBaseUrl: string;
  readonly museModel: string;
  readonly museApiKey?: string;
  readonly museApiKeyFile: string;
  readonly museTimeoutMs: number;
  readonly imageProvider: 'pollinations' | 'muse';
  readonly pollinationsApiKey?: string;
  readonly aiMode: AiMode;
  readonly mahiruToken?: string;
  readonly ninoToken?: string;
  readonly violetToken?: string;
  readonly idqhWorkerUrl?: string;
  readonly idqhAdminApiKey?: string;
}

export function parseConfig(env: NodeJS.ProcessEnv): BotConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const baseUrl = (
    parsed.data.AI_BASE_URL ??
    parsed.data.MUSE_BASE_URL ??
    DEFAULT_MUSE_BASE_URL
  ).replace(/\/+$/, '');

  return {
    discordToken: parsed.data.DISCORD_TOKEN ?? '',
    discordClientId: parsed.data.DISCORD_CLIENT_ID ?? '',
    discordGuildId: parsed.data.DISCORD_GUILD_ID,
    suiteOnly: parsed.data.SUITE_ONLY,
    ffmpegPath: parsed.data.FFMPEG_PATH,
    ttsLang: parsed.data.TTS_LANG,
    idleLeaveMs: parsed.data.IDLE_LEAVE_MS,
    dataFile: parsed.data.DATA_FILE,
    port: parsed.data.PORT,
    museBaseUrl: baseUrl,
    museModel: parsed.data.AI_MODEL ?? parsed.data.MUSE_MODEL ?? DEFAULT_MUSE_MODEL,
    museApiKey: parsed.data.AI_API_KEY ?? parsed.data.MUSE_API_KEY,
    museApiKeyFile: parsed.data.MUSE_API_KEY_FILE,
    museTimeoutMs: parsed.data.MUSE_TIMEOUT_MS,
    imageProvider: parsed.data.IMAGE_PROVIDER,
    pollinationsApiKey: parsed.data.POLLINATIONS_API_KEY,
    aiMode: parsed.data.AI_MODE,
    mahiruToken: parsed.data.MAHIRU_TOKEN,
    ninoToken: parsed.data.NINO_TOKEN,
    violetToken: parsed.data.VIOLET_TOKEN,
    idqhWorkerUrl: parsed.data.IDQH_WORKER_URL?.replace(/\/+$/, ''),
    idqhAdminApiKey: parsed.data.IDQH_ADMIN_API_KEY,
  };
}

export function loadConfig(): BotConfig {
  return parseConfig(process.env);
}
