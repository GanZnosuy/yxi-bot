import {
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from '@discordjs/voice';
import { PermissionFlagsBits, type Guild, type VoiceBasedChannel, type VoiceState } from 'discord.js';
import { formatAnnouncementText, sanitizeSpokenName } from './nameFormat.js';
import type { SettingsStore } from './store.js';
import {
  AUDIO_CACHE_VERSION,
  fetchTtsAudio,
  getTawaClipFilter,
  getVoicePreset,
  listTawaClips,
  pickTawaClip,
  synthesizeLeaveChimeOpusFrames,
  transcodeBufferToOpusFrames,
  transcodeFileToOpusFrames,
} from './tts.js';
import { OpusFrameCache } from './opusCache.js';
import {
  createVoiceConnectionSink,
  playOpusFramesPaced,
  type PlaybackController,
} from './opusPacer.js';
import type { AnnouncementEventType, AnnouncementJob } from './types.js';

export interface AnnouncerOptions {
  readonly ffmpegPath: string;
  readonly ttsLang: string;
  readonly idleLeaveMs: number;
  readonly cacheDir?: string;
  readonly sharedCache?: OpusFrameCache;
}

export interface DaveReadyResult {
  readonly daveMs: number;
  readonly protocolVersion: number;
  readonly hasPrivacyCode: boolean;
}

interface PreparedAudio {
  readonly leadFrames: readonly Buffer[];
  readonly tailFramesPromise?: Promise<readonly Buffer[]>;
  readonly cacheMode: 'HIT' | 'STREAM' | 'MISS';
  readonly audioMs: number;
}

const DEDUP_WINDOW_MS = 1_200;
const STALE_JOB_MAX_AGE_MS = 4_000;
const READY_TIMEOUT_MS = 4_500;
const DAVE_READY_TIMEOUT_MS = 1_500;
const DAVE_POLL_INTERVAL_MS = 25;
const FALLBACK_LEAD_IN_MS = 20;
const RETRY_DELAY_MS = 200;

interface DaveNetworkingLike {
  state?: {
    code?: number;
    dave?: {
      protocolVersion?: number;
    };
    connectionData?: {
      connectedClients?: Set<string>;
    };
  };
}

export function waitForDaveReady(
  connection: VoiceConnection,
  timeoutMs = DAVE_READY_TIMEOUT_MS,
): Promise<DaveReadyResult> {
  if (connection.state.status !== VoiceConnectionStatus.Ready) {
    return Promise.resolve({ daveMs: 0, protocolVersion: 0, hasPrivacyCode: false });
  }

  const networking = (connection.state as unknown as { networking?: DaveNetworkingLike }).networking;
  const dave = networking?.state?.code === 4 ? networking.state.dave : undefined;
  const protocolVersion = dave?.protocolVersion ?? 0;

  if (!dave || protocolVersion === 0) {
    return Promise.resolve({ daveMs: 0, protocolVersion: 0, hasPrivacyCode: false });
  }

  if (connection.voicePrivacyCode) {
    return Promise.resolve({
      daveMs: 0,
      protocolVersion,
      hasPrivacyCode: true,
    });
  }

  // When no other clients are present, Discord holds DAVE in PENDING until someone else joins.
  const clients = networking?.state?.connectionData?.connectedClients;
  if (clients && clients.size === 0) {
    return Promise.resolve({
      daveMs: 0,
      protocolVersion,
      hasPrivacyCode: false,
    });
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const finish = (hasPrivacyCode: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      connection.off('transitioned', onTransitioned);
      const latestNetworking = (
        connection.state as unknown as { networking?: DaveNetworkingLike }
      ).networking;
      const latestProto = latestNetworking?.state?.dave?.protocolVersion ?? protocolVersion;
      resolve({
        daveMs: Date.now() - startedAt,
        protocolVersion: latestProto,
        hasPrivacyCode,
      });
    };

    const onTransitioned = () => {
      if (connection.voicePrivacyCode) {
        finish(true);
        return;
      }
      const latestNetworking = (
        connection.state as unknown as { networking?: DaveNetworkingLike }
      ).networking;
      const latestProto = latestNetworking?.state?.dave?.protocolVersion ?? protocolVersion;
      if (latestProto === 0) {
        finish(false);
      }
    };

    connection.on('transitioned', onTransitioned);

    pollTimer = setInterval(() => {
      if (connection.state.status !== VoiceConnectionStatus.Ready) {
        finish(false);
        return;
      }
      if (connection.voicePrivacyCode) {
        finish(true);
      }
    }, DAVE_POLL_INTERVAL_MS);

    timeoutTimer = setTimeout(() => {
      finish(Boolean(connection.voicePrivacyCode));
    }, timeoutMs);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canJoinAndSpeak(channel: VoiceBasedChannel): boolean {
  const me = channel.guild.members.me;
  if (!me) {
    return true;
  }
  const perms = channel.permissionsFor(me);
  return perms.has(PermissionFlagsBits.Connect) && perms.has(PermissionFlagsBits.Speak);
}

function countHumanMembers(channel: VoiceBasedChannel, excludeUserId?: string): number {
  return channel.members.filter(
    (member) => !member.user.bot && member.id !== excludeUserId,
  ).size;
}

export class GuildVoiceAnnouncer {
  private connection: VoiceConnection | null = null;
  private voiceChannelId: string | null = null;
  private readonly queue: AnnouncementJob[] = [];
  private readonly audioCache: OpusFrameCache;
  private readonly inFlight = new Map<string, Promise<readonly Buffer[]>>();
  private recentKeys = new Map<string, number>();
  private activeJob: AnnouncementJob | null = null;
  private activePlayback: PlaybackController | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private processing = false;

  constructor(
    readonly guildId: string,
    private readonly store: SettingsStore,
    private readonly options: AnnouncerOptions,
  ) {
    this.audioCache = options.sharedCache ?? new OpusFrameCache(200, options.cacheDir);
  }

  isActive(): boolean {
    return this.voiceChannelId !== null || this.processing || this.queue.length > 0;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleLeave(guild?: Guild): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.processing || this.queue.length > 0) {
        return;
      }
      if (guild && this.voiceChannelId) {
        const ch = guild.channels.cache.get(this.voiceChannelId);
        if (ch && ch.isVoiceBased() && countHumanMembers(ch) > 0) {
          this.scheduleIdleLeave(guild);
          return;
        }
      }
      this.leave();
    }, this.options.idleLeaveMs);
  }

  private pruneDedup(): void {
    const now = Date.now();
    for (const [key, ts] of this.recentKeys.entries()) {
      if (now - ts > DEDUP_WINDOW_MS) {
        this.recentKeys.delete(key);
      }
    }
  }

  private connectToChannel(voiceChannel: VoiceBasedChannel): VoiceConnection {
    if (
      this.connection &&
      this.connection.state.status === VoiceConnectionStatus.Ready &&
      this.voiceChannelId === voiceChannel.id
    ) {
      return this.connection;
    }

    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
      daveEncryption: true,
      debug: true,
    });

    this.connection = connection;
    this.voiceChannelId = voiceChannel.id;

    connection.on('debug', (message) => {
      if (
        message.includes('[DAVE]') &&
        /error|invalid|fail|downgrad|reset/i.test(message)
      ) {
        console.warn(`[Guild ${this.guildId}] ${message}`);
      }
    });

    connection.on('error', (error) => {
      console.error(`[Guild ${this.guildId}] VoiceConnection error:`, error.message);
      if (
        /Cannot perform IP discovery/i.test(error.message) &&
        !this.processing &&
        this.queue.length === 0 &&
        this.connection === connection
      ) {
        this.leave();
      }
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await entersState(connection, VoiceConnectionStatus.Ready, 5_000);
      } catch {
        if (this.connection === connection) {
          this.leave();
        }
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.connection === connection) {
        this.connection = null;
        this.voiceChannelId = null;
      }
    });

    return connection;
  }

  private async ensureReadyConnection(voiceChannel: VoiceBasedChannel): Promise<VoiceConnection> {
    const first = this.connectToChannel(voiceChannel);
    try {
      await entersState(first, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      return first;
    } catch {
      // Transient UDP "Cannot perform IP discovery - socket closed" recovery: retry once cleanly.
      if (this.connection === first && first.state.status !== VoiceConnectionStatus.Destroyed) {
        first.destroy();
      }
      this.connection = null;
      this.voiceChannelId = null;
      await delay(RETRY_DELAY_MS);
      const second = this.connectToChannel(voiceChannel);
      await entersState(second, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      return second;
    }
  }

  private enqueue(guild: Guild, job: AnnouncementJob): void {
    if (job.userId !== 'test') {
      // Coalesce stale pending jobs for the same user so rapid join/leave never builds a backlog.
      for (let i = this.queue.length - 1; i >= 0; i -= 1) {
        if (this.queue[i].userId === job.userId) {
          this.queue.splice(i, 1);
        }
      }
      if (this.activeJob && this.activeJob.userId === job.userId) {
        this.activePlayback?.abort();
      }
    }
    this.queue.push(job);
    void this.processQueue(guild);
  }

  private tawaClipKey(clipPath: string): string {
    return `${AUDIO_CACHE_VERSION}|clip|${clipPath}`;
  }

  private leaveChimeKey(): string {
    return `${AUDIO_CACHE_VERSION}|leave_chime`;
  }

  private ttsFramesKey(style: string, lang: string, text: string): string {
    return `${AUDIO_CACHE_VERSION}|tts|${style}|${lang}|${text}`;
  }

  private getOrBuildLeaveChimeFrames(): Promise<readonly Buffer[]> {
    const key = this.leaveChimeKey();
    const cached = this.audioCache.get(key);
    if (cached) {
      return Promise.resolve(cached);
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = synthesizeLeaveChimeOpusFrames(this.options.ffmpegPath)
      .then((frames) => {
        this.audioCache.set(key, frames);
        return frames;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  private getOrBuildClipFrames(clipPath: string): Promise<readonly Buffer[]> {
    const key = this.tawaClipKey(clipPath);
    const cached = this.audioCache.get(key);
    if (cached) {
      return Promise.resolve(cached);
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = transcodeFileToOpusFrames(
      clipPath,
      this.options.ffmpegPath,
      getTawaClipFilter(),
    )
      .then((frames) => {
        this.audioCache.set(key, frames);
        return frames;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  private getOrBuildTtsFrames(
    style: string,
    lang: string,
    text: string,
    audioFilter?: string,
  ): Promise<readonly Buffer[]> {
    const key = this.ttsFramesKey(style, lang, text);
    const cached = this.audioCache.get(key);
    if (cached) {
      return Promise.resolve(cached);
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }
    const promise = fetchTtsAudio(text, lang)
      .then((mp3Bytes) => transcodeBufferToOpusFrames(mp3Bytes, this.options.ffmpegPath, audioFilter))
      .then((frames) => {
        this.audioCache.set(key, frames);
        return frames;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  async prewarmTawaClips(): Promise<number> {
    const clips = listTawaClips();
    let warmed = 0;
    for (const clip of clips) {
      try {
        await this.getOrBuildClipFrames(clip);
        warmed += 1;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[Guild ${this.guildId}] Tawa clip pre-warm failed (${clip}): ${msg}`);
      }
    }
    try {
      await this.getOrBuildLeaveChimeFrames();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[Guild ${this.guildId}] Leave chime pre-warm failed: ${msg}`);
    }
    return warmed;
  }

  async prewarmMemberLeave(spokenName: string): Promise<void> {
    const settings = this.store.getGuild(this.guildId);
    const preset = getVoicePreset(settings.voiceStyle, this.options.ttsLang);
    if (!settings.announceLeave || preset.useTawaClipOnly) {
      return;
    }
    const leaveText = formatAnnouncementText(settings.leaveTemplate, spokenName);
    try {
      await this.getOrBuildTtsFrames(
        settings.voiceStyle,
        preset.lang,
        leaveText,
        preset.audioFilter,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[Guild ${this.guildId}] Member leave pre-warm failed (${spokenName}): ${msg}`);
    }
  }

  async prewarmMemberName(spokenName: string): Promise<void> {
    const settings = this.store.getGuild(this.guildId);
    const preset = getVoicePreset(settings.voiceStyle, this.options.ttsLang);
    if (preset.useTawaClipOnly) {
      return;
    }
    const joinText = preset.useTawaStitch
      ? `${spokenName} さま`
      : formatAnnouncementText(settings.joinTemplate, spokenName);
    try {
      await this.getOrBuildTtsFrames(settings.voiceStyle, preset.lang, joinText, preset.audioFilter);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[Guild ${this.guildId}] Member join pre-warm failed (${spokenName}): ${msg}`);
    }
    await this.prewarmMemberLeave(spokenName);
  }

  private async prepareAudioHandle(job: AnnouncementJob): Promise<PreparedAudio> {
    const startedAt = Date.now();
    const settings = this.store.getGuild(this.guildId);
    const preset = getVoicePreset(settings.voiceStyle, this.options.ttsLang);

    if (preset.useTawaClipOnly) {
      if (job.eventType === 'leave') {
        const hit = this.audioCache.get(this.leaveChimeKey());
        if (hit) {
          return {
            leadFrames: hit,
            cacheMode: 'HIT',
            audioMs: Date.now() - startedAt,
          };
        }
        const frames = await this.getOrBuildLeaveChimeFrames();
        return {
          leadFrames: frames,
          cacheMode: 'MISS',
          audioMs: Date.now() - startedAt,
        };
      }
      const clip = pickTawaClip(false);
      if (clip) {
        const key = this.tawaClipKey(clip);
        const hit = this.audioCache.get(key);
        if (hit) {
          return {
            leadFrames: hit,
            cacheMode: 'HIT',
            audioMs: Date.now() - startedAt,
          };
        }
        const frames = await this.getOrBuildClipFrames(clip);
        return {
          leadFrames: frames,
          cacheMode: 'MISS',
          audioMs: Date.now() - startedAt,
        };
      }
    }

    if (preset.useTawaStitch) {
      if (job.eventType === 'leave') {
        const chimeFrames = await this.getOrBuildLeaveChimeFrames();
        const leaveText = job.text;
        const leaveKey = this.ttsFramesKey(settings.voiceStyle, preset.lang, leaveText);
        const cachedLeave = this.audioCache.get(leaveKey);
        if (cachedLeave) {
          return {
            leadFrames: chimeFrames,
            tailFramesPromise: Promise.resolve(cachedLeave),
            cacheMode: 'HIT',
            audioMs: Date.now() - startedAt,
          };
        }
        const leavePromise = this.getOrBuildTtsFrames(
          settings.voiceStyle,
          preset.lang,
          leaveText,
          preset.audioFilter,
        );
        return {
          leadFrames: chimeFrames,
          tailFramesPromise: leavePromise,
          cacheMode: 'STREAM',
          audioMs: Date.now() - startedAt,
        };
      }

      const clip = pickTawaClip(true);
      const nameOnly = job.spokenName ? `${job.spokenName} さま` : job.text;
      if (clip) {
        const tawaFrames = await this.getOrBuildClipFrames(clip);
        const nameKey = this.ttsFramesKey(settings.voiceStyle, preset.lang, nameOnly);
        const cachedName = this.audioCache.get(nameKey);
        if (cachedName) {
          return {
            leadFrames: tawaFrames,
            tailFramesPromise: Promise.resolve(cachedName),
            cacheMode: 'HIT',
            audioMs: Date.now() - startedAt,
          };
        }
        // Start Tawa frames at t=0ms while TTS fetches + transcodes in parallel.
        const namePromise = this.getOrBuildTtsFrames(
          settings.voiceStyle,
          preset.lang,
          nameOnly,
          preset.audioFilter,
        );
        return {
          leadFrames: tawaFrames,
          tailFramesPromise: namePromise,
          cacheMode: 'STREAM',
          audioMs: Date.now() - startedAt,
        };
      }

      const nameKey = this.ttsFramesKey(settings.voiceStyle, preset.lang, nameOnly);
      const cachedName = this.audioCache.get(nameKey);
      if (cachedName) {
        return {
          leadFrames: cachedName,
          cacheMode: 'HIT',
          audioMs: Date.now() - startedAt,
        };
      }
      const frames = await this.getOrBuildTtsFrames(
        settings.voiceStyle,
        preset.lang,
        nameOnly,
        preset.audioFilter,
      );
      return {
        leadFrames: frames,
        cacheMode: 'MISS',
        audioMs: Date.now() - startedAt,
      };
    }

    const key = this.ttsFramesKey(settings.voiceStyle, preset.lang, job.text);
    const cached = this.audioCache.get(key);
    if (cached) {
      return {
        leadFrames: cached,
        cacheMode: 'HIT',
        audioMs: Date.now() - startedAt,
      };
    }
    const frames = await this.getOrBuildTtsFrames(
      settings.voiceStyle,
      preset.lang,
      job.text,
      preset.audioFilter,
    );
    return {
      leadFrames: frames,
      cacheMode: 'MISS',
      audioMs: Date.now() - startedAt,
    };
  }

  private async processQueue(guild: Guild): Promise<void> {
    if (this.processing) {
      return;
    }
    this.processing = true;
    this.clearIdleTimer();

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        const queueWaitMs = Date.now() - job.createdAt;
        if (queueWaitMs > STALE_JOB_MAX_AGE_MS) {
          continue;
        }
        const channel = guild.channels.cache.get(job.channelId);
        if (!channel || !channel.isVoiceBased() || !canJoinAndSpeak(channel)) {
          continue;
        }

        const wasDifferentChannel = this.voiceChannelId !== channel.id;
        const totalStart = Date.now();

        try {
          const connectStart = Date.now();
          const [connection, prepared] = await Promise.all([
            this.ensureReadyConnection(channel).then((conn) => ({
              conn,
              connectMs: Date.now() - connectStart,
            })),
            this.prepareAudioHandle(job),
          ]);

          const daveInfo = await waitForDaveReady(connection.conn, DAVE_READY_TIMEOUT_MS);
          if (wasDifferentChannel && daveInfo.daveMs === 0 && !daveInfo.hasPrivacyCode) {
            await delay(FALLBACK_LEAD_IN_MS);
          }

          this.activePlayback?.abort();
          const startTotalMs = Date.now() - totalStart;
          const playback = playOpusFramesPaced(
            createVoiceConnectionSink(connection.conn),
            prepared.leadFrames,
            prepared.tailFramesPromise,
          );
          this.activeJob = job;
          this.activePlayback = playback;

          const stats = await playback.done;
          if (this.activePlayback === playback) {
            this.activeJob = null;
            this.activePlayback = null;
          }

          console.log(
            `[Guild ${this.guildId}] Announced [${job.eventType}] "${job.text}" | queueWait=${queueWaitMs}ms connect=${connection.connectMs}ms dave=${daveInfo.daveMs}ms audio=${prepared.audioMs}ms startTotal=${startTotalMs}ms jitterMax=${stats.maxJitterMs.toFixed(2)}ms underruns=${stats.underruns} aborted=${stats.aborted} cache=${prepared.cacheMode} daveProto=${daveInfo.protocolVersion} e2ee=${daveInfo.hasPrivacyCode ? 'OK' : 'OFF'}`,
          );

          if (job.eventType === 'join' && this.queue.length === 0 && job.spokenName) {
            void this.prewarmMemberLeave(job.spokenName);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[Guild ${this.guildId}] TTS announce error:`, msg);
          this.activePlayback?.abort();
          this.activeJob = null;
          this.activePlayback = null;
        }
      }
    } finally {
      this.processing = false;
      this.scheduleIdleLeave(guild);
    }
  }

  handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    const member = newState.member ?? oldState.member;
    if (!member || member.user.bot) {
      return;
    }
    if (oldState.channelId === newState.channelId) {
      return;
    }

    const settings = this.store.getGuild(this.guildId);

    if (oldState.channel && this.voiceChannelId === oldState.channelId) {
      if (countHumanMembers(oldState.channel) === 0) {
        this.leave();
      }
    }

    if (!settings.enabled) {
      return;
    }

    this.pruneDedup();
    const spokenName =
      settings.customNames[member.id] ??
      sanitizeSpokenName(member.displayName, member.user.username);

    let joinJob: AnnouncementJob | null = null;
    if (newState.channel) {
      const otherHumans = countHumanMembers(newState.channel, member.id);
      if (!settings.onlyWhenOthersPresent || otherHumans >= 1) {
        const dedupKey = `join:${newState.channel.id}:${member.id}`;
        if (!this.recentKeys.has(dedupKey)) {
          this.recentKeys.set(dedupKey, Date.now());
          const text = formatAnnouncementText(settings.joinTemplate, spokenName);
          joinJob = {
            channelId: newState.channel.id,
            eventType: 'join',
            text,
            spokenName,
            userId: member.id,
            createdAt: Date.now(),
          };
        }
      }
      // Pre-warm only when idle (no join playback queued) so ffmpeg never competes with live audio.
      if (!joinJob) {
        void this.prewarmMemberName(spokenName);
      }
    }

    let leaveJob: AnnouncementJob | null = null;
    if (oldState.channel && settings.announceLeave) {
      const remainingHumans = countHumanMembers(oldState.channel, member.id);
      if (remainingHumans >= 1) {
        const dedupKey = `leave:${oldState.channel.id}:${member.id}`;
        if (!this.recentKeys.has(dedupKey)) {
          this.recentKeys.set(dedupKey, Date.now());
          const text = formatAnnouncementText(settings.leaveTemplate, spokenName);
          leaveJob = {
            channelId: oldState.channel.id,
            eventType: 'leave',
            text,
            spokenName,
            userId: member.id,
            createdAt: Date.now(),
          };
        }
      }
    }

    if (joinJob && leaveJob) {
      if (this.voiceChannelId === oldState.channelId) {
        this.enqueue(oldState.guild, leaveJob);
        this.enqueue(newState.guild, joinJob);
      } else {
        this.enqueue(newState.guild, joinJob);
        this.enqueue(oldState.guild, leaveJob);
      }
    } else if (joinJob) {
      this.enqueue(newState.guild, joinJob);
    } else if (leaveJob) {
      this.enqueue(oldState.guild, leaveJob);
    }
  }

  announceCustom(
    voiceChannel: VoiceBasedChannel,
    text: string,
    spokenName?: string,
    eventType: AnnouncementEventType = 'join',
  ): void {
    this.enqueue(voiceChannel.guild, {
      channelId: voiceChannel.id,
      eventType,
      text: text.trim().slice(0, 180),
      spokenName,
      userId: 'test',
      createdAt: Date.now(),
    });
  }

  leave(): void {
    this.clearIdleTimer();
    this.queue.length = 0;
    this.activePlayback?.abort();
    this.activeJob = null;
    this.activePlayback = null;
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
    }
    this.connection = null;
    this.voiceChannelId = null;
  }
}

export class VoiceAnnouncerManager {
  private readonly announcers = new Map<string, GuildVoiceAnnouncer>();
  private readonly sharedCache: OpusFrameCache;

  constructor(
    private readonly store: SettingsStore,
    private readonly options: AnnouncerOptions,
  ) {
    this.sharedCache = options.sharedCache ?? new OpusFrameCache(300, options.cacheDir);
  }

  getOrCreate(guildId: string): GuildVoiceAnnouncer {
    const existing = this.announcers.get(guildId);
    if (existing) {
      return existing;
    }
    const created = new GuildVoiceAnnouncer(guildId, this.store, {
      ...this.options,
      sharedCache: this.sharedCache,
    });
    this.announcers.set(guildId, created);
    return created;
  }

  getActiveGuildCount(): number {
    let count = 0;
    for (const announcer of this.announcers.values()) {
      if (announcer.isActive()) {
        count += 1;
      }
    }
    return count;
  }

  async prewarmAll(guilds: Iterable<[string, Guild]>): Promise<void> {
    const startedAt = Date.now();
    let totalClips = 0;
    let totalMembers = 0;
    let clipsWarmed = false;
    for (const [guildId, guild] of guilds) {
      const announcer = this.getOrCreate(guildId);
      if (!clipsWarmed) {
        totalClips += await announcer.prewarmTawaClips();
        clipsWarmed = true;
      }

      const settings = this.store.getGuild(guildId);
      const seenNames = new Set<string>();
      for (const state of guild.voiceStates.cache.values()) {
        const member = state.member;
        if (!member || member.user.bot || !state.channelId) {
          continue;
        }
        const spokenName =
          settings.customNames[member.id] ??
          sanitizeSpokenName(member.displayName, member.user.username);
        if (seenNames.has(spokenName)) {
          continue;
        }
        seenNames.add(spokenName);
        await announcer.prewarmMemberName(spokenName);
        totalMembers += 1;
      }
    }
    console.log(
      `Pre-warmed ${totalClips} Tawa clips & ${totalMembers} active voice member names in ${Date.now() - startedAt}ms.`,
    );
  }

  stopAll(): void {
    for (const announcer of this.announcers.values()) {
      announcer.leave();
    }
    this.announcers.clear();
  }
}
