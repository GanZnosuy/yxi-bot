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

  let buffer: Buffer;
  let hash: string;
  let state: Record<string, string>;
  try {
    buffer = readFileSync(avatarPath);
    hash = createHash('sha256').update(buffer).digest('hex');
    state = readJsonFile<Record<string, string>>(statePath, {});
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[${botKey}] Avatar sync skipped: ${msg}`);
    return false;
  }

  const nextState: Record<string, string> = { ...state };
  const syncedParts: string[] = [];

  const needsUserAvatar = state[botKey] !== hash || client.user.avatar === null;
  if (needsUserAvatar) {
    try {
      await client.user.setAvatar(buffer);
      nextState[botKey] = hash;
      syncedParts.push('avatar');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[${botKey}] Bot avatar sync skipped: ${msg}`);
    }
  }

  const appIconKey = `${botKey}:appIcon`;
  const needsAppIcon =
    typeof client.application?.edit === 'function' && state[appIconKey] !== hash;
  if (needsAppIcon) {
    try {
      await client.application.edit({ icon: buffer });
      nextState[appIconKey] = hash;
      syncedParts.push('app icon');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[${botKey}] App icon sync skipped: ${msg}`);
    }
  }

  if (syncedParts.length === 0) {
    return false;
  }

  writeJsonFileAtomic(statePath, nextState);
  console.log(`[${botKey}] Synced ${syncedParts.join(' + ')} (${hash.slice(0, 8)}).`);
  return true;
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
