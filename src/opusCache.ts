import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createAudioResource, StreamType } from '@discordjs/voice';
import prism from 'prism-media';
import type { AudioHandle } from './tts.js';

const OPUS_MAGIC = Buffer.from('OPF1', 'ascii');
const HEADER_BYTES = 8; // 4-byte magic + 4-byte uint32BE frame count
const MAX_FRAME_BYTES = 4096;

export function demuxOggToOpusFrames(oggBytes: Buffer): Promise<readonly Buffer[]> {
  return new Promise((resolve, reject) => {
    const frames: Buffer[] = [];
    const input = Readable.from([oggBytes]);
    const demuxer = new prism.opus.OggDemuxer();

    const fail = (error: Error) => {
      if (!input.destroyed) {
        input.destroy();
      }
      if (!demuxer.destroyed) {
        demuxer.destroy();
      }
      reject(error);
    };

    input.on('error', fail);
    demuxer.on('error', fail);
    demuxer.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        frames.push(Buffer.from(chunk));
      }
    });
    demuxer.on('end', () => {
      if (frames.length === 0) {
        reject(new Error('OggDemuxer produced 0 Opus frames'));
        return;
      }
      resolve(frames);
    });

    input.pipe(demuxer);
  });
}

export function encodeOpusFrames(frames: readonly Buffer[]): Buffer {
  if (frames.length === 0) {
    throw new Error('Cannot encode empty Opus frame list');
  }
  let totalBytes = HEADER_BYTES;
  for (const frame of frames) {
    if (frame.length === 0 || frame.length > MAX_FRAME_BYTES) {
      throw new Error(`Invalid Opus frame length: ${frame.length}`);
    }
    totalBytes += 2 + frame.length;
  }

  const out = Buffer.allocUnsafe(totalBytes);
  OPUS_MAGIC.copy(out, 0);
  out.writeUInt32BE(frames.length, 4);

  let offset = HEADER_BYTES;
  for (const frame of frames) {
    out.writeUInt16BE(frame.length, offset);
    offset += 2;
    frame.copy(out, offset);
    offset += frame.length;
  }
  return out;
}

export function decodeOpusFrames(data: Buffer): readonly Buffer[] {
  if (data.length < HEADER_BYTES) {
    throw new Error('Opus frame cache buffer too short');
  }
  if (!data.subarray(0, 4).equals(OPUS_MAGIC)) {
    throw new Error('Invalid Opus frame cache magic header');
  }
  const count = data.readUInt32BE(4);
  if (count === 0) {
    throw new Error('Opus frame cache contains 0 frames');
  }

  const frames: Buffer[] = [];
  let offset = HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    if (offset + 2 > data.length) {
      throw new Error('Truncated Opus frame length field');
    }
    const len = data.readUInt16BE(offset);
    offset += 2;
    if (len === 0 || len > MAX_FRAME_BYTES || offset + len > data.length) {
      throw new Error(`Corrupt Opus frame payload at index ${i}`);
    }
    frames.push(Buffer.from(data.subarray(offset, offset + len)));
    offset += len;
  }
  if (offset !== data.length) {
    throw new Error('Unexpected trailing bytes in Opus frame cache');
  }
  return frames;
}

function keyToFilename(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `${hash}.opf`;
}

export class OpusFrameCache {
  private readonly entries = new Map<string, readonly Buffer[]>();

  constructor(
    private readonly maxEntries = 200,
    private readonly diskDir?: string,
  ) {
    if (this.diskDir && !existsSync(this.diskDir)) {
      mkdirSync(this.diskDir, { recursive: true });
    }
  }

  private setMemory(key: string, frames: readonly Buffer[]): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, frames);
  }

  get(key: string): readonly Buffer[] | undefined {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }

    if (!this.diskDir) {
      return undefined;
    }

    const filePath = join(this.diskDir, keyToFilename(key));
    if (!existsSync(filePath)) {
      return undefined;
    }

    try {
      const raw = readFileSync(filePath);
      const frames = decodeOpusFrames(raw);
      this.setMemory(key, frames);
      return frames;
    } catch {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure for corrupted cache file.
      }
      return undefined;
    }
  }

  set(key: string, frames: readonly Buffer[]): void {
    if (frames.length === 0) {
      return;
    }
    this.setMemory(key, frames);

    if (!this.diskDir) {
      return;
    }

    if (!existsSync(this.diskDir)) {
      mkdirSync(this.diskDir, { recursive: true });
    }
    const target = join(this.diskDir, keyToFilename(key));
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      const encoded = encodeOpusFrames(frames);
      writeFileSync(tmp, encoded);
      renameSync(tmp, target);
    } catch {
      try {
        if (existsSync(tmp)) {
          unlinkSync(tmp);
        }
      } catch {
        // Ignore temp file cleanup failure.
      }
    }
  }

  hasInMemory(key: string): boolean {
    return this.entries.has(key);
  }

  size(): number {
    return this.entries.size;
  }
}

export function createOpusFrameResource(frames: readonly Buffer[]): AudioHandle {
  const stream = Readable.from([...frames], { objectMode: true });
  const resource = createAudioResource(stream, {
    inputType: StreamType.Opus,
    silencePaddingFrames: 5,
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

export function createStreamingTawaNameResource(
  tawaFrames: readonly Buffer[],
  nameFramesPromise: Promise<readonly Buffer[]>,
): AudioHandle {
  let cancelled = false;
  // Prevent unhandled rejection if caller cancels before promise settles.
  const safeNamePromise = nameFramesPromise.catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[StreamingTTS] Name audio fallback after Tawa clip: ${msg}`);
    return [] as readonly Buffer[];
  });

  async function* generateFrames(): AsyncGenerator<Buffer> {
    for (const frame of tawaFrames) {
      if (cancelled) {
        return;
      }
      yield frame;
    }
    const nameFrames = await safeNamePromise;
    for (const frame of nameFrames) {
      if (cancelled) {
        return;
      }
      yield frame;
    }
  }

  const stream = Readable.from(generateFrames(), { objectMode: true });
  const resource = createAudioResource(stream, {
    inputType: StreamType.Opus,
    silencePaddingFrames: 5,
  });
  return {
    resource,
    cleanup: () => {
      cancelled = true;
      if (!stream.destroyed) {
        stream.destroy();
      }
    },
  };
}
