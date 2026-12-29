import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { REST, Routes, type Client } from 'discord.js';
import { readJsonFile, writeJsonFileAtomic } from './jsonStore.js';

export type AvatarSyncState = Readonly<Record<string, string>>;

export async function syncBotAvatarOnce(
  client: Client<true>,
  botKey: string,
  avatarPath: string,
  statePath: string,
): Promise<boolean> {
  if (!existsSync(avatarPath)) {
    return false;
  }
  try {
    const buffer = readFileSync(avatarPath);
    const hash = createHash('sha256').update(buffer).digest('hex');
    const state = readJsonFile<Record<string, string>>(statePath, {});
    if (state[botKey] === hash) {
      return false;
    }
    await client.user.setAvatar(buffer);
    writeJsonFileAtomic(statePath, {
      ...state,
      [botKey]: hash,
    });
    console.log(`[${botKey}] Synced avatar (${hash.slice(0, 8)}).`);
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[${botKey}] Avatar sync skipped: ${msg}`);
    return false;
  }
}

export async function registerBotGlobalCommands(
  token: string,
  clientId: string,
  commands: readonly unknown[],
  guildId?: string,
): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(token);
  await rest.put(Routes.applicationCommands(clientId), { body: commands });
  if (guildId) {
    await rest
      .put(Routes.applicationGuildCommands(clientId, guildId), { body: [] })
      .catch(() => {});
  }
}
