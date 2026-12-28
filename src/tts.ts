import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAudioResource, StreamType, type AudioResource } from '@discordjs/voice';
import { demuxOggToOpusFrames } from './opusCache.js';
import type { VoiceStyle } from './types.js';

export interface AudioHandle {
  readonly resource: AudioResource;
  readonly cleanup: () => void;
}

export interface VoicePreset {
  readonly label: string;
  readonly lang: string;
  readonly audioFilter?: string;
  readonly useTawaStitch?: boolean;
  readonly useTawaClipOnly?: boolean;
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const TAWA_ASSETS_DIR = join(MODULE_DIR, '..', 'assets', 'tawa');
export const AUDIO_CACHE_VERSION = 'v4';

const OPUS_ENCODE_ARGS = [
  '-c:a',
  'libopus',
  '-b:a',
  '64k',
  '-vbr',
  'constrained',
  '-application',
  'audio',
  '-compression_level',
  '5',
  '-frame_duration',
  '20',
  '-ar',
  '48000',
  '-ac',
  '2',
  '-f',
  'ogg',
  'pipe:1',
] as const;

const SILENCE_TRIM =
  'silenceremove=start_periods=1:start_threshold=-35dB:stop_periods=-1:stop_duration=0.22:stop_threshold=-38dB:detection=peak';

const JAPANESE_ANIME_FILTER =
  `aresample=48000,asetrate=56640,aresample=48000,atempo=1.08,treble=g=2.5:f=4000,${SILENCE_TRIM}`;

const TAWA_CLIP_FILTER = `aresample=48000,${SILENCE_TRIM},atempo=1.10`;

const TTS_TIMEOUT_MS = 5_000;

export const VOICE_PRESETS: Readonly<Record<VoiceStyle, VoicePreset>> = {
  tawa: {
    label: '🌸 Tawa thật + đọc {name}-sama (Mặc định)',
    lang: 'ja',
    audioFilter: JAPANESE_ANIME_FILTER,
    useTawaStitch: true,
  },
  tawa_clip: {
    label: '🎀 Chỉ giọng Tawa thật (tức thì, không TTS)',
    lang: 'ja',
    audioFilter: TAWA_CLIP_FILTER,
    useTawaClipOnly: true,
  },
  nhat_anime: {
    label: '🇯🇵 Anime Nhật Bản',
    lang: 'ja',
    audioFilter: JAPANESE_ANIME_FILTER,
  },
  anime: {
    label: '🌸 Anime tiếng Việt',
    lang: 'vi',
    audioFilter: `aresample=48000,asetrate=57600,aresample=48000,atempo=1.00,treble=g=2.5:f=4000,${SILENCE_TRIM}`,
  },
  waifu: {
    label: '✨ Waifu / Chị gái nhẹ nhàng',
    lang: 'vi',
    audioFilter: `aresample=48000,asetrate=54240,aresample=48000,atempo=0.98,treble=g=1.5:f=4000,${SILENCE_TRIM}`,
  },
  chibi: {
    label: '🎀 Chibi / Loli siêu cute',
    lang: 'vi',
    audioFilter: `aresample=48000,asetrate=63360,aresample=48000,atempo=0.92,treble=g=3:f=4500,${SILENCE_TRIM}`,
  },
  goc: {
    label: '🔊 Giọng gốc bình thường',
    lang: 'vi',
    audioFilter: SILENCE_TRIM,
  },
};

export function getVoicePreset(style?: VoiceStyle, fallbackLang = 'ja'): VoicePreset {
  if (style && style in VOICE_PRESETS) {
    return VOICE_PRESETS[style];
  }
  return {
    ...VOICE_PRESETS.tawa,
    lang: fallbackLang || VOICE_PRESETS.tawa.lang,
  };
}

export class OggAudioCache {
  private readonly entries = new Map<string, Buffer>();

  constructor(private readonly maxEntries = 100) {}

  get(key: string): Buffer | undefined {
    const hit = this.entries.get(key);
    if (!hit) {
      return undefined;
    }
    // Refresh recency for simple LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, value: Buffer): void {
    if (value.length === 0) {
      return;
    }
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, value);
  }

  size(): number {
    return this.entries.size;
  }
}

export function createCachedOggResource(oggBytes: Buffer): AudioHandle {
  const stream = Readable.from([oggBytes]);
  const resource = createAudioResource(stream, {
    inputType: StreamType.OggOpus,
  });
  return {
    resource,
    cleanup: () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    },
  };
}

export function listTawaClips(dir = TAWA_ASSETS_DIR): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((file) => /\.mp3$/i.test(file))
    .sort()
    .map((file) => join(dir, file));
}

let tawaClipCursor = 0;

export function pickTawaClip(preferShort = false, dir = TAWA_ASSETS_DIR): string | null {
  const clips = listTawaClips(dir);
  if (clips.length === 0) {
    return null;
  }
  if (preferShort) {
    const shortClip = clips.find((p) => p.toLowerCase().endsWith('tawa_voice3.mp3'));
    if (shortClip) {
      return shortClip;
    }
  }
  const chosen = clips[tawaClipCursor % clips.length];
  tawaClipCursor = (tawaClipCursor + 1) % clips.length;
  return chosen;
}

const MAX_TTS_QUERY_CHARS = 180;
const TTS_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export function buildTtsUrl(text: string, lang = 'vi'): string {
  const safeText = String(text || '').trim().slice(0, MAX_TTS_QUERY_CHARS);
  if (!safeText) {
    throw new Error('TTS text cannot be empty');
  }
  const safeLang = encodeURIComponent(String(lang || 'vi').trim() || 'vi');
  return `https://translate.google.com/translate_tts?ie=UTF-8&tl=${safeLang}&client=tw-ob&q=${encodeURIComponent(safeText)}`;
}

export async function fetchTtsAudio(
  text: string,
  lang = 'vi',
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const url = buildTtsUrl(text, lang);
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': TTS_USER_AGENT },
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`TTS request failed with HTTP ${response.status}`);
  }
  const arrayBuf = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.length === 0) {
    throw new Error('TTS returned empty audio payload');
  }
  return buffer;
}

function killProcessSafely(proc: ChildProcess): void {
  if (!proc.stdin?.destroyed) {
    proc.stdin?.destroy();
  }
  if (!proc.stdout?.destroyed) {
    proc.stdout?.destroy();
  }
  if (!proc.stderr?.destroyed) {
    proc.stderr?.destroy();
  }
  if (proc.exitCode === null && !proc.killed) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

function transcodeToOggBuffer(
  ffmpegPath: string,
  args: readonly string[],
  stdinBytes?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-threads', '1', ...args], {
      shell: false,
      windowsHide: true,
      stdio: [stdinBytes ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let stderr = '';

    proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.stdin?.on('error', () => {
      // Ignore EPIPE when ffmpeg exits early.
    });
    proc.on('error', (error) => {
      killProcessSafely(proc);
      reject(error);
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      const out = Buffer.concat(chunks);
      if (out.length === 0) {
        reject(new Error('ffmpeg produced empty OggOpus output'));
        return;
      }
      resolve(out);
    });

    if (stdinBytes && proc.stdin) {
      proc.stdin.end(stdinBytes);
    }
  });
}

export function transcodeFileToOggBuffer(
  filePath: string,
  ffmpegPath: string,
  audioFilter = TAWA_CLIP_FILTER,
): Promise<Buffer> {
  return transcodeToOggBuffer(ffmpegPath, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    filePath,
    '-vn',
    ...(audioFilter ? ['-af', audioFilter] : []),
    ...OPUS_ENCODE_ARGS,
  ]);
}

export function transcodeBufferToOggBuffer(
  mp3Bytes: Buffer,
  ffmpegPath: string,
  audioFilter?: string,
): Promise<Buffer> {
  return transcodeToOggBuffer(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vn',
      ...(audioFilter ? ['-af', audioFilter] : []),
      ...OPUS_ENCODE_ARGS,
    ],
    mp3Bytes,
  );
}

export function transcodeTawaStitchedToOggBuffer(
  tawaFilePath: string,
  ttsMp3Bytes: Buffer,
  ffmpegPath: string,
  ttsFilter = JAPANESE_ANIME_FILTER,
): Promise<Buffer> {
  const filterComplex = `[0:a]${TAWA_CLIP_FILTER},aformat=channel_layouts=stereo[a0];[1:a]${ttsFilter},aformat=channel_layouts=stereo[a1];[a0][a1]concat=n=2:v=0:a=1[out]`;
  return transcodeToOggBuffer(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      tawaFilePath,
      '-i',
      'pipe:0',
      '-filter_complex',
      filterComplex,
      '-map',
      '[out]',
      ...OPUS_ENCODE_ARGS,
    ],
    ttsMp3Bytes,
  );
}

export async function transcodeFileToOpusFrames(
  filePath: string,
  ffmpegPath: string,
  audioFilter = TAWA_CLIP_FILTER,
): Promise<readonly Buffer[]> {
  const ogg = await transcodeFileToOggBuffer(filePath, ffmpegPath, audioFilter);
  return demuxOggToOpusFrames(ogg);
}

export async function transcodeBufferToOpusFrames(
  mp3Bytes: Buffer,
  ffmpegPath: string,
  audioFilter?: string,
): Promise<readonly Buffer[]> {
  const ogg = await transcodeBufferToOggBuffer(mp3Bytes, ffmpegPath, audioFilter);
  return demuxOggToOpusFrames(ogg);
}

export function synthesizeLeaveChimeOggBuffer(ffmpegPath: string): Promise<Buffer> {
  const filterComplex =
    '[0:a]afade=t=in:st=0:d=0.015,afade=t=out:st=0.10:d=0.06,volume=0.25[n1];' +
    '[1:a]afade=t=in:st=0:d=0.015,afade=t=out:st=0.12:d=0.16,volume=0.23[n2];' +
    '[n1][n2]concat=n=2:v=0:a=1[out]';
  return transcodeToOggBuffer(ffmpegPath, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1318.5:sample_rate=48000:duration=0.16',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=987.77:sample_rate=48000:duration=0.28',
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    ...OPUS_ENCODE_ARGS,
  ]);
}

export async function synthesizeLeaveChimeOpusFrames(
  ffmpegPath: string,
): Promise<readonly Buffer[]> {
  const ogg = await synthesizeLeaveChimeOggBuffer(ffmpegPath);
  return demuxOggToOpusFrames(ogg);
}

export function getTawaClipFilter(): string {
  return TAWA_CLIP_FILTER;
}

export function checkFfmpeg(ffmpegPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-version'], {
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg check failed (code ${code}): ${stderr || stdout}`));
        return;
      }
      resolve(stdout.split(/\r?\n/)[0] ?? 'ffmpeg ok');
    });
  });
}
