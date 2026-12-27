import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../src/store.js';

describe('SettingsStore', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('returns defaults, updates guild settings, sets/resets custom names, and persists to disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vab-store-'));
    dirs.push(dir);
    const file = join(dir, 'nested', 'settings.json');

    const store = new SettingsStore(file);
    expect(store.getGuild('g1').enabled).toBe(true);
    expect(store.getGuild('g1').announceLeave).toBe(true);
    expect(store.getGuild('g1').onlyWhenOthersPresent).toBe(true);
    expect(store.getGuild('g1').voiceStyle).toBe('tawa');
    expect(store.getGuild('g1').joinTemplate).toBe('ようこそ、{name} さま');
    expect(store.getGuild('g1').leaveTemplate).toBe('またね、{name} さま');

    store.updateGuild('g1', {
      announceLeave: false,
      joinTemplate: 'Chào {name}',
      leaveTemplate: 'Tạm biệt {name}',
      voiceStyle: 'chibi',
    });
    store.setCustomName('g1', 'u1', 'Anh Ba');

    const reloaded = new SettingsStore(file);
    expect(reloaded.getGuild('g1').announceLeave).toBe(false);
    expect(reloaded.getGuild('g1').joinTemplate).toBe('Chào {name}');
    expect(reloaded.getGuild('g1').leaveTemplate).toBe('Tạm biệt {name}');
    expect(reloaded.getGuild('g1').voiceStyle).toBe('chibi');
    expect(reloaded.getGuild('g1').customNames.u1).toBe('Anh Ba');

    reloaded.setCustomName('g1', 'u1', null);
    expect(new SettingsStore(file).getGuild('g1').customNames.u1).toBeUndefined();
  });
});
