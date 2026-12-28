import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatInputCommandInteraction } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleAiCommand,
  hasConfiguredAiKey,
  isAlreadyAcknowledgedError,
} from '../src/aiCommands.js';
import type { MuseConfig } from '../src/museClient.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'yxi-ai-cmd-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeInteraction(
  commandName: string,
  overrides: Partial<{
    replied: boolean;
    deferred: boolean;
    reply: () => Promise<void>;
    deferReply: () => Promise<void>;
  }> = {},
) {
  const reply = vi.fn(overrides.reply ?? (async () => {}));
  const deferReply = vi.fn(overrides.deferReply ?? (async () => {}));
  const interaction = {
    commandName,
    replied: overrides.replied ?? false,
    deferred: overrides.deferred ?? false,
    user: { id: 'u1' },
    guildId: 'g1',
    reply,
    deferReply,
    editReply: vi.fn(async () => {}),
    options: {
      getString: vi.fn(() => 'xin chào'),
      getAttachment: vi.fn(() => null),
      getBoolean: vi.fn(() => false),
      getInteger: vi.fn(() => null),
    },
  } as unknown as ChatInputCommandInteraction;
  return { interaction, reply, deferReply };
}

const baseMuse: MuseConfig = {
  baseUrl: 'http://127.0.0.1:18610/v1',
  model: 'muse-spark-1.3',
  apiKey: undefined,
  apiKeyFile: '',
  timeoutMs: 5_000,
};

describe('aiCommands hybrid mode', () => {
  it('detects Discord already-acknowledged and unknown-interaction errors', () => {
    expect(isAlreadyAcknowledgedError({ code: 40060 })).toBe(true);
    expect(isAlreadyAcknowledgedError({ code: '10062' })).toBe(true);
    expect(isAlreadyAcknowledgedError(new Error('Interaction has already been acknowledged.'))).toBe(
      true,
    );
    expect(isAlreadyAcknowledgedError(new Error('Unknown interaction'))).toBe(true);
    expect(isAlreadyAcknowledgedError({ code: 50013, message: 'Missing Permissions' })).toBe(false);
    expect(isAlreadyAcknowledgedError(null)).toBe(false);
  });

  it('checks configured AI key from env or existing file', () => {
    expect(hasConfiguredAiKey(baseMuse)).toBe(false);
    expect(hasConfiguredAiKey({ apiKey: '  sk-test  ', apiKeyFile: '' })).toBe(true);

    const dir = makeTempDir();
    const keyFile = join(dir, 'api_key');
    writeFileSync(keyFile, 'local-key', 'utf8');
    expect(hasConfiguredAiKey({ apiKey: undefined, apiKeyFile: keyFile })).toBe(true);
    expect(hasConfiguredAiKey({ apiKey: undefined, apiKeyFile: join(dir, 'missing') })).toBe(false);
  });

  it('ignores non-AI commands', async () => {
    const { interaction, reply } = makeInteraction('thongbao');
    const handled = await handleAiCommand(interaction, baseMuse, '123', { aiMode: 'local_only' });
    expect(handled).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('replies disabled message immediately in disabled mode', async () => {
    const { interaction, reply } = makeInteraction('hoi');
    const handled = await handleAiCommand(interaction, baseMuse, '123', { aiMode: 'disabled' });
    expect(handled).toBe(true);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(String(reply.mock.calls[0][0].content)).toContain('tắt');
  });

  it('waits and replies offline message in local_only or keyless auto mode', async () => {
    const { interaction, reply } = makeInteraction('hoi');
    const start = Date.now();
    await handleAiCommand(interaction, baseMuse, '123', { aiMode: 'local_only', waitMs: 30 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(20);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(String(reply.mock.calls[0][0].content)).toContain('Máy tính đang tắt');

    const keyless = makeInteraction('tomtat');
    await handleAiCommand(keyless.interaction, baseMuse, '123', { aiMode: 'auto', waitMs: 5 });
    expect(keyless.reply).toHaveBeenCalledTimes(1);
  });

  it('stays silent when PC worker already acknowledged interaction (40060 or deferred)', async () => {
    const alreadyAck = makeInteraction('hoi', {
      reply: async () => {
        const err = new Error('Interaction has already been acknowledged') as Error & { code: number };
        err.code = 40060;
        throw err;
      },
    });
    await expect(
      handleAiCommand(alreadyAck.interaction, baseMuse, '123', {
        aiMode: 'local_only',
        waitMs: 5,
      }),
    ).resolves.toBe(true);

    const alreadyDeferred = makeInteraction('taoanh', { deferred: true });
    await handleAiCommand(alreadyDeferred.interaction, baseMuse, '123', {
      aiMode: 'local_only',
      waitMs: 5,
    });
    expect(alreadyDeferred.reply).not.toHaveBeenCalled();
  });

  it('swallows 40060 on deferReply when racing another instance', async () => {
    const raced = makeInteraction('hoi', {
      deferReply: async () => {
        const err = new Error('Interaction has already been acknowledged') as Error & { code: number };
        err.code = 40060;
        throw err;
      },
    });
    const handled = await handleAiCommand(
      raced.interaction,
      { ...baseMuse, apiKey: 'pc-key' },
      '123',
      { aiMode: 'auto' },
    );
    expect(handled).toBe(true);
    expect(raced.deferReply).toHaveBeenCalledTimes(1);
    expect(raced.interaction.editReply).not.toHaveBeenCalled();
  });
});
