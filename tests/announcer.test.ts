import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VoiceConnectionStatus, type VoiceConnection } from '@discordjs/voice';
import { Collection, type Guild, type VoiceState } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuildVoiceAnnouncer, waitForDaveReady } from '../src/announcer.js';
import { SettingsStore } from '../src/store.js';
import type { AnnouncementJob } from '../src/types.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'va-ann-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class FakeVoiceConnection extends EventEmitter {
  state: Record<string, unknown>;
  voicePrivacyCode: string | undefined;

  constructor(
    status: VoiceConnectionStatus,
    protocolVersion: number,
    privacyCode?: string,
    connectedClients: string[] = ['123456789'],
  ) {
    super();
    this.voicePrivacyCode = privacyCode;
    this.state = {
      status,
      networking: {
        state: {
          code: 4,
          dave: { protocolVersion },
          connectionData: {
            connectedClients: new Set(connectedClients),
          },
        },
      },
    };
  }
}

describe('waitForDaveReady', () => {
  it('returns immediately when connection is not Ready', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Connecting, 1);
    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 500);
    expect(res).toEqual({ daveMs: 0, protocolVersion: 0, hasPrivacyCode: false });
  });

  it('returns immediately when DAVE protocolVersion is 0', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Ready, 0);
    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 500);
    expect(res).toEqual({ daveMs: 0, protocolVersion: 0, hasPrivacyCode: false });
  });

  it('returns immediately when voicePrivacyCode is already present', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Ready, 1, '123456');
    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 500);
    expect(res).toEqual({ daveMs: 0, protocolVersion: 1, hasPrivacyCode: true });
  });

  it('resolves promptly when transitioned event fires with privacy code', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Ready, 1);
    setTimeout(() => {
      conn.voicePrivacyCode = '999888';
      conn.emit('transitioned', 1);
    }, 30);

    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 500);
    expect(res.hasPrivacyCode).toBe(true);
    expect(res.protocolVersion).toBe(1);
    expect(res.daveMs).toBeGreaterThanOrEqual(20);
    expect(res.daveMs).toBeLessThan(300);
  });

  it('caps wait at timeoutMs when DAVE never transitions', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Ready, 1);
    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 60);
    expect(res.hasPrivacyCode).toBe(false);
    expect(res.daveMs).toBeGreaterThanOrEqual(50);
  });

  it('returns immediately when no other clients are in the voice channel', async () => {
    const conn = new FakeVoiceConnection(VoiceConnectionStatus.Ready, 1, undefined, []);
    const res = await waitForDaveReady(conn as unknown as VoiceConnection, 500);
    expect(res).toEqual({ daveMs: 0, protocolVersion: 1, hasPrivacyCode: false });
  });
});

function makeMember(id: string, displayName: string, bot = false) {
  return {
    id,
    displayName,
    user: { id, username: displayName, bot },
  };
}

function makeChannel(id: string, members: ReturnType<typeof makeMember>[]) {
  const col = new Collection<string, ReturnType<typeof makeMember>>();
  for (const m of members) {
    col.set(m.id, m);
  }
  return { id, members: col };
}

describe('GuildVoiceAnnouncer leave handling', () => {
  it('orders leave before join when switching away from the bots current channel', () => {
    const dir = makeTempDir();
    const store = new SettingsStore(join(dir, 'settings.json'));
    const announcer = new GuildVoiceAnnouncer('g1', store, {
      ffmpegPath: 'ffmpeg',
      ttsLang: 'ja',
      idleLeaveMs: 60_000,
    });

    const enqueued: AnnouncementJob[] = [];
    const internal = announcer as unknown as {
      voiceChannelId: string | null;
      enqueue: (guild: Guild, job: AnnouncementJob) => void;
    };
    internal.voiceChannelId = 'vc1';
    vi.spyOn(internal, 'enqueue').mockImplementation((_guild, job) => {
      enqueued.push(job);
    });

    const mover = makeMember('u1', 'An');
    const other1 = makeMember('u2', 'Binh');
    const other2 = makeMember('u3', 'Chi');
    const oldState = {
      guild: { id: 'g1' },
      channelId: 'vc1',
      channel: makeChannel('vc1', [mover, other1]),
      member: mover,
    } as unknown as VoiceState;
    const newState = {
      guild: { id: 'g1' },
      channelId: 'vc2',
      channel: makeChannel('vc2', [mover, other2]),
      member: mover,
    } as unknown as VoiceState;

    announcer.handleVoiceStateUpdate(oldState, newState);
    expect(enqueued).toHaveLength(2);
    expect(enqueued[0].eventType).toBe('leave');
    expect(enqueued[0].channelId).toBe('vc1');
    expect(enqueued[0].text).toBe('またね、An さま');
    expect(enqueued[1].eventType).toBe('join');
    expect(enqueued[1].channelId).toBe('vc2');
    expect(enqueued[1].text).toBe('ようこそ、An さま');
  });

  it('does not announce leave when no other humans remain in the old channel', () => {
    const dir = makeTempDir();
    const store = new SettingsStore(join(dir, 'settings.json'));
    const announcer = new GuildVoiceAnnouncer('g1', store, {
      ffmpegPath: 'ffmpeg',
      ttsLang: 'ja',
      idleLeaveMs: 60_000,
    });

    const enqueued: AnnouncementJob[] = [];
    const internal = announcer as unknown as {
      enqueue: (guild: Guild, job: AnnouncementJob) => void;
    };
    vi.spyOn(internal, 'enqueue').mockImplementation((_guild, job) => {
      enqueued.push(job);
    });

    const mover = makeMember('u1', 'An');
    const oldState = {
      guild: { id: 'g1' },
      channelId: 'vc1',
      channel: makeChannel('vc1', [mover]),
      member: mover,
    } as unknown as VoiceState;
    const newState = {
      guild: { id: 'g1' },
      channelId: null,
      channel: null,
      member: mover,
    } as unknown as VoiceState;

    announcer.handleVoiceStateUpdate(oldState, newState);
    expect(enqueued).toHaveLength(0);
  });

  it('coalesces queued jobs and aborts active playback for the same user', () => {
    const dir = makeTempDir();
    const store = new SettingsStore(join(dir, 'settings.json'));
    const announcer = new GuildVoiceAnnouncer('g1', store, {
      ffmpegPath: 'ffmpeg',
      ttsLang: 'ja',
      idleLeaveMs: 60_000,
    });

    const abortSpy = vi.fn();
    const internal = announcer as unknown as {
      queue: AnnouncementJob[];
      activeJob: AnnouncementJob | null;
      activePlayback: { abort: () => void } | null;
      processQueue: (guild: Guild) => Promise<void>;
      enqueue: (guild: Guild, job: AnnouncementJob) => void;
    };
    vi.spyOn(internal, 'processQueue').mockImplementation(async () => {});

    internal.activeJob = {
      channelId: 'vc1',
      eventType: 'leave',
      text: 'またね、An さま',
      spokenName: 'An',
      userId: 'u1',
      createdAt: Date.now(),
    };
    internal.activePlayback = { abort: abortSpy };
    internal.queue.push({
      channelId: 'vc1',
      eventType: 'join',
      text: 'stale',
      userId: 'u1',
      createdAt: Date.now(),
    });
    internal.queue.push({
      channelId: 'vc1',
      eventType: 'join',
      text: 'other user',
      userId: 'u2',
      createdAt: Date.now(),
    });

    internal.enqueue({ id: 'g1' } as unknown as Guild, {
      channelId: 'vc1',
      eventType: 'join',
      text: 'ようこそ、An さま',
      spokenName: 'An',
      userId: 'u1',
      createdAt: Date.now(),
    });

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(internal.queue).toHaveLength(2);
    expect(internal.queue[0].userId).toBe('u2');
    expect(internal.queue[1].userId).toBe('u1');
    expect(internal.queue[1].text).toBe('ようこそ、An さま');
  });

  it('defers prewarmMemberName when a join announcement is queued and warms on solo join', () => {
    const dir = makeTempDir();
    const store = new SettingsStore(join(dir, 'settings.json'));
    const announcer = new GuildVoiceAnnouncer('g1', store, {
      ffmpegPath: 'ffmpeg',
      ttsLang: 'ja',
      idleLeaveMs: 60_000,
    });

    const prewarmSpy = vi.spyOn(announcer, 'prewarmMemberName').mockResolvedValue();
    const internal = announcer as unknown as {
      enqueue: (guild: Guild, job: AnnouncementJob) => void;
    };
    const enqueueSpy = vi.spyOn(internal, 'enqueue').mockImplementation(() => {});

    const joiner = makeMember('u1', 'An');
    const other = makeMember('u2', 'Binh');
    const emptyOld = {
      guild: { id: 'g1' },
      channelId: null,
      channel: null,
      member: joiner,
    } as unknown as VoiceState;

    // Join with another human present -> joinJob queued, do NOT pre-warm synchronously.
    announcer.handleVoiceStateUpdate(emptyOld, {
      guild: { id: 'g1' },
      channelId: 'vc1',
      channel: makeChannel('vc1', [joiner, other]),
      member: joiner,
    } as unknown as VoiceState);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).not.toHaveBeenCalled();

    // Solo join (onlyWhenOthersPresent defaults to true) -> no joinJob, warm while idle.
    announcer.handleVoiceStateUpdate(emptyOld, {
      guild: { id: 'g1' },
      channelId: 'vc2',
      channel: makeChannel('vc2', [joiner]),
      member: joiner,
    } as unknown as VoiceState);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(prewarmSpy).toHaveBeenCalledWith('An');
  });
});
