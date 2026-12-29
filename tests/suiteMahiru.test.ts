import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { syncBotAvatarOnce } from '../src/suite/avatarSync.js';
import { readJsonFile, writeJsonFileAtomic } from '../src/suite/jsonStore.js';
import {
  buildScheduleEmbed,
  GAME_ROLE_CATALOG,
  parseRelativeMinutes,
  toggleRsvpState,
  type ScheduleEvent,
} from '../src/suite/mahiruBot.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mahiru-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('mahiruBot helpers & suite utilities', () => {
  it('toggles RSVP choices cleanly without mutating the original event', () => {
    const base: ScheduleEvent = {
      id: 'abc12',
      guildId: 'g1',
      channelId: 'c1',
      title: 'Leo rank Val',
      timeLabel: '20:30',
      startAtMs: Date.now() + 3_600_000,
      creatorId: 'u1',
      yes: ['u1'],
      maybe: [],
      no: [],
    };
    const switched = toggleRsvpState(base, 'u1', 'maybe');
    expect(base.yes).toEqual(['u1']);
    expect(switched.yes).toEqual([]);
    expect(switched.maybe).toEqual(['u1']);

    const toggledOff = toggleRsvpState(switched, 'u1', 'maybe');
    expect(toggledOff.maybe).toEqual([]);

    const embed = buildScheduleEmbed(switched).toJSON();
    expect(embed.title).toContain('Leo rank Val');
    expect(embed.fields?.[1].name).toContain('(1)');
  });

  it('parses relative minutes, hours, and HH:MM schedules', () => {
    const now = new Date('2026-12-29T10:00:00Z').getTime();
    expect(parseRelativeMinutes('30m', now)).toBe(now + 30 * 60_000);
    expect(parseRelativeMinutes('2h', now)).toBe(now + 120 * 60_000);
    expect(parseRelativeMinutes('999h', now)).toBeNull();
    expect(parseRelativeMinutes('invalid', now)).toBeNull();
    expect(parseRelativeMinutes('25:00', now)).toBeNull();
    expect(parseRelativeMinutes('23:59', now)).toBeGreaterThan(now);
  });

  it('exposes the 6 game roles for button toggles', () => {
    expect(GAME_ROLE_CATALOG.map((r) => r.key)).toEqual([
      'lol',
      'valorant',
      'cs2',
      'roblox',
      'minecraft',
      'genshin',
    ]);
  });

  it('reads/writes JSON atomically and falls back on missing or corrupt files', () => {
    const dir = makeTempDir();
    const file = join(dir, 'nested', 'db.json');
    expect(readJsonFile(file, { ok: false })).toEqual({ ok: false });

    writeJsonFileAtomic(file, { ok: true, count: 3 });
    expect(readJsonFile(file, { ok: false })).toEqual({ ok: true, count: 3 });

    writeFileSync(file, '{broken-json', 'utf8');
    expect(readJsonFile(file, { ok: false })).toEqual({ ok: false });
  });

  it('syncs bot avatar and application icon once per SHA-256 hash and skips duplicates', async () => {
    const dir = makeTempDir();
    const avatar = join(dir, 'avatar.png');
    const state = join(dir, 'hashes.json');
    const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
    writeFileSync(avatar, bytes);

    const setAvatar = vi.fn(async () => {});
    const editApp = vi.fn(async () => {});
    const fakeClient = {
      user: { setAvatar, avatar: 'existing-hash' },
      application: { edit: editApp },
    } as unknown as Client<true>;

    expect(await syncBotAvatarOnce(fakeClient, 'mahiru', avatar, state)).toBe(true);
    expect(setAvatar).toHaveBeenCalledTimes(1);
    expect(setAvatar).toHaveBeenCalledWith(bytes);
    expect(editApp).toHaveBeenCalledTimes(1);
    expect(editApp).toHaveBeenCalledWith({ icon: bytes });

    expect(await syncBotAvatarOnce(fakeClient, 'mahiru', avatar, state)).toBe(false);
    expect(setAvatar).toHaveBeenCalledTimes(1);
    expect(editApp).toHaveBeenCalledTimes(1);

    expect(await syncBotAvatarOnce(fakeClient, 'mahiru', join(dir, 'missing.png'), state)).toBe(
      false,
    );
  });

  it('upgrades v1 hash state by syncing only the missing application icon', async () => {
    const dir = makeTempDir();
    const avatar = join(dir, 'avatar.png');
    const state = join(dir, 'hashes.json');
    const bytes = Buffer.from([137, 80, 78, 71, 9, 8, 7]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(avatar, bytes);
    writeJsonFileAtomic(state, { mahiru: hash });

    const setAvatar = vi.fn(async () => {});
    const editApp = vi.fn(async () => {});
    const fakeClient = {
      user: { setAvatar, avatar: 'already-set' },
      application: { edit: editApp },
    } as unknown as Client<true>;

    expect(await syncBotAvatarOnce(fakeClient, 'mahiru', avatar, state)).toBe(true);
    expect(setAvatar).not.toHaveBeenCalled();
    expect(editApp).toHaveBeenCalledTimes(1);
    expect(editApp).toHaveBeenCalledWith({ icon: bytes });
    expect(readJsonFile<Record<string, string>>(state, {})).toEqual({
      mahiru: hash,
      'mahiru:appIcon': hash,
    });
  });

  it('isolates failures between bot avatar sync and application icon sync', async () => {
    const dir = makeTempDir();
    const avatar = join(dir, 'avatar.png');
    const state = join(dir, 'hashes.json');
    const bytes = Buffer.from([137, 80, 78, 71, 4, 5, 6]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(avatar, bytes);

    const setAvatar = vi.fn(async () => {});
    const editApp = vi.fn(async () => {
      throw new Error('app icon forbidden');
    });
    const fakeClient = {
      user: { setAvatar, avatar: null },
      application: { edit: editApp },
    } as unknown as Client<true>;

    expect(await syncBotAvatarOnce(fakeClient, 'nino', avatar, state)).toBe(true);
    expect(setAvatar).toHaveBeenCalledTimes(1);
    expect(editApp).toHaveBeenCalledTimes(1);
    expect(readJsonFile<Record<string, string>>(state, {})).toEqual({ nino: hash });

    const setAvatar2 = vi.fn(async () => {
      throw new Error('avatar rate limited');
    });
    const editApp2 = vi.fn(async () => {});
    const fakeClient2 = {
      user: { setAvatar: setAvatar2, avatar: null },
      application: { edit: editApp2 },
    } as unknown as Client<true>;

    expect(await syncBotAvatarOnce(fakeClient2, 'violet', avatar, state)).toBe(true);
    expect(setAvatar2).toHaveBeenCalledTimes(1);
    expect(editApp2).toHaveBeenCalledTimes(1);
    expect(readJsonFile<Record<string, string>>(state, {})).toEqual({
      nino: hash,
      'violet:appIcon': hash,
    });
  });
});
