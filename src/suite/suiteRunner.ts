import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BotConfig } from '../config.js';
import { startMahiruBot, type ManagedBotHandle } from './mahiruBot.js';
import { startNinoBot } from './ninoBot.js';
import { startVioletBot } from './violetBot.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const AVATARS_DIR = join(MODULE_DIR, '..', '..', 'assets', 'avatars');

export interface BotSuiteHandle {
  getActiveBots(): readonly string[];
  stopAll(): void;
}

export async function startBotSuite(config: BotConfig): Promise<BotSuiteHandle> {
  const dataDir = dirname(config.dataFile);
  const avatarStatePath = join(dataDir, 'avatar-hashes.json');
  const handles: ManagedBotHandle[] = [];

  const specs: Array<{
    readonly key: string;
    readonly token?: string;
    readonly start: (token: string) => Promise<ManagedBotHandle>;
  }> = [
    {
      key: 'mahiru',
      token: config.mahiruToken,
      start: (token) =>
        startMahiruBot({
          token,
          dataFile: join(dataDir, 'mahiru.json'),
          avatarPath: join(AVATARS_DIR, 'mahiru.png'),
          avatarStatePath,
          guildId: config.discordGuildId,
        }),
    },
    {
      key: 'nino',
      token: config.ninoToken,
      start: (token) =>
        startNinoBot({
          token,
          dataFile: join(dataDir, 'nino.json'),
          avatarPath: join(AVATARS_DIR, 'nino.png'),
          avatarStatePath,
          guildId: config.discordGuildId,
        }),
    },
    {
      key: 'violet',
      token: config.violetToken,
      start: (token) =>
        startVioletBot({
          token,
          dataFile: join(dataDir, 'violet.json'),
          avatarPath: join(AVATARS_DIR, 'violet.png'),
          avatarStatePath,
          guildId: config.discordGuildId,
          idqhWorkerUrl: config.idqhWorkerUrl,
          idqhAdminApiKey: config.idqhAdminApiKey,
        }),
    },
  ];

  for (const spec of specs) {
    if (!spec.token) {
      continue;
    }
    try {
      const handle = await spec.start(spec.token);
      handles.push(handle);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[${spec.key}] Failed to start (Yxi unaffected): ${msg}`);
    }
  }

  return {
    getActiveBots: () => handles.map((h) => h.name),
    stopAll: () => {
      for (const h of handles) {
        try {
          h.stop();
        } catch {
          // Ignore shutdown error.
        }
      }
      handles.length = 0;
    },
  };
}
