import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GuildAnnouncerSettings } from './types.js';

export const DEFAULT_GUILD_SETTINGS: GuildAnnouncerSettings = {
  enabled: true,
  announceLeave: true,
  onlyWhenOthersPresent: true,
  voiceStyle: 'tawa',
  joinTemplate: 'ようこそ、{name} さま',
  leaveTemplate: 'またね、{name} さま',
  customNames: {},
};

export class SettingsStore {
  private data: Record<string, GuildAnnouncerSettings> = {};

  constructor(private readonly filePath: string) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      this.data = {};
      return;
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, Partial<GuildAnnouncerSettings>>;
      const normalized: Record<string, GuildAnnouncerSettings> = {};
      for (const [guildId, entry] of Object.entries(parsed)) {
        normalized[guildId] = {
          ...DEFAULT_GUILD_SETTINGS,
          ...entry,
          customNames: { ...(entry?.customNames ?? {}) },
        };
      }
      this.data = normalized;
    } catch {
      this.data = {};
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
  }

  getGuild(guildId: string): GuildAnnouncerSettings {
    const found = this.data[guildId];
    if (!found) {
      return {
        ...DEFAULT_GUILD_SETTINGS,
        customNames: {},
      };
    }
    return {
      ...found,
      customNames: { ...found.customNames },
    };
  }

  updateGuild(
    guildId: string,
    patch: Partial<Omit<GuildAnnouncerSettings, 'customNames'>>,
  ): GuildAnnouncerSettings {
    const current = this.getGuild(guildId);
    const updated: GuildAnnouncerSettings = {
      ...current,
      ...patch,
      customNames: { ...current.customNames },
    };
    this.data = {
      ...this.data,
      [guildId]: updated,
    };
    this.persist();
    return this.getGuild(guildId);
  }

  setCustomName(guildId: string, userId: string, name: string | null): GuildAnnouncerSettings {
    const current = this.getGuild(guildId);
    const nextNames: Record<string, string> = { ...current.customNames };
    if (name === null || name.trim().length === 0) {
      delete nextNames[userId];
    } else {
      nextNames[userId] = name.trim().slice(0, 40);
    }
    const updated: GuildAnnouncerSettings = {
      ...current,
      customNames: nextNames,
    };
    this.data = {
      ...this.data,
      [guildId]: updated,
    };
    this.persist();
    return this.getGuild(guildId);
  }
}
