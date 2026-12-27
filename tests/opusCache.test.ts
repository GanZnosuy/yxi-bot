import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OpusFrameCache,
  createOpusFrameResource,
  createStreamingTawaNameResource,
  decodeOpusFrames,
  demuxOggToOpusFrames,
  encodeOpusFrames,
} from '../src/opusCache.js';
import { pickTawaClip, transcodeFileToOggBuffer } from '../src/tts.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opus-cache-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('opusCache', () => {
  it('round-trips encodeOpusFrames and decodeOpusFrames', () => {
    const frames = [Buffer.from([1, 2, 3]), Buffer.from([10, 20, 30, 40])];
    const encoded = encodeOpusFrames(frames);
    const decoded = decodeOpusFrames(encoded);
    expect(decoded).toHaveLength(2);
    expect(decoded[0].equals(frames[0])).toBe(true);
    expect(decoded[1].equals(frames[1])).toBe(true);
  });

  it('rejects empty or corrupted opus frame buffers', () => {
    expect(() => encodeOpusFrames([])).toThrow();
    expect(() => encodeOpusFrames([Buffer.alloc(0)])).toThrow();
    expect(() => decodeOpusFrames(Buffer.from('short'))).toThrow();
    expect(() => decodeOpusFrames(Buffer.from('BAD1\x00\x00\x00\x01'))).toThrow();

    const zeroCount = Buffer.alloc(8);
    Buffer.from('OPF1').copy(zeroCount, 0);
    zeroCount.writeUInt32BE(0, 4);
    expect(() => decodeOpusFrames(zeroCount)).toThrow();

    const valid = encodeOpusFrames([Buffer.from([1, 2, 3])]);
    expect(() => decodeOpusFrames(Buffer.concat([valid, Buffer.from([9])]))).toThrow();
    expect(() => decodeOpusFrames(valid.subarray(0, valid.length - 1))).toThrow();
  });

  it('demuxes real Tawa MP3 transcoded OggOpus into raw Opus frames', async () => {
    const clip = pickTawaClip(true);
    expect(clip).not.toBeNull();
    const ogg = await transcodeFileToOggBuffer(clip!, 'ffmpeg');
    const frames = await demuxOggToOpusFrames(ogg);
    expect(frames.length).toBeGreaterThan(30);
    expect(frames[0].length).toBeGreaterThan(0);
  });

  it('rejects invalid Ogg data when demuxing', async () => {
    await expect(demuxOggToOpusFrames(Buffer.from('not-an-ogg'))).rejects.toThrow();
  });

  it('supports RAM LRU eviction and disk persistence across cache instances', () => {
    const dir = makeTempDir();
    const f1 = [Buffer.from([1, 1, 1])];
    const f2 = [Buffer.from([2, 2, 2])];
    const f3 = [Buffer.from([3, 3, 3])];

    const cache1 = new OpusFrameCache(2, dir);
    cache1.set('k1', f1);
    cache1.set('k2', f2);
    expect(cache1.get('k1')?.[0].equals(f1[0])).toBe(true);
    cache1.set('k3', f3);
    expect(cache1.size()).toBe(2);
    expect(cache1.hasInMemory('k2')).toBe(false);
    expect(cache1.hasInMemory('k1')).toBe(true);

    // Reload from disk via a brand-new cache instance.
    const cache2 = new OpusFrameCache(2, dir);
    const reloaded = cache2.get('k2');
    expect(reloaded).toBeDefined();
    expect(reloaded![0].equals(f2[0])).toBe(true);
    expect(cache2.hasInMemory('k2')).toBe(true);
  });

  it('handles corrupted disk cache file by deleting it and returning undefined', () => {
    const dir = makeTempDir();
    const cache1 = new OpusFrameCache(5, dir);
    cache1.set('badkey', [Buffer.from([5, 6, 7])]);

    const opf = readdirSync(dir).find((f) => f.endsWith('.opf'))!;
    writeFileSync(join(dir, opf), Buffer.from('corrupt'));

    const cache2 = new OpusFrameCache(5, dir);
    expect(cache2.get('badkey')).toBeUndefined();
    expect(readdirSync(dir).filter((f) => f.endsWith('.opf'))).toHaveLength(0);
  });

  it('creates playable Opus resource from cached frames', () => {
    const handle = createOpusFrameResource([Buffer.from([0xf8, 0xff, 0xfe])]);
    expect(handle.resource).toBeDefined();
    handle.cleanup();
  });

  it('streams Tawa frames immediately before nameFramesPromise resolves', async () => {
    const tawaFrames = [Buffer.from([1, 2]), Buffer.from([3, 4])];
    const nameFrames = [Buffer.from([5, 6]), Buffer.from([7, 8])];
    let resolveName!: (value: readonly Buffer[]) => void;
    const namePromise = new Promise<readonly Buffer[]>((resolve) => {
      resolveName = resolve;
    });

    const handle = createStreamingTawaNameResource(tawaFrames, namePromise);
    const stream = handle.resource.playStream;

    const first = await new Promise<Buffer>((resolve) => {
      stream.once('data', (chunk: Buffer) => resolve(chunk));
    });
    expect(first.equals(tawaFrames[0])).toBe(true);

    // Resolve name frames AFTER Tawa playback has already started.
    resolveName(nameFrames);

    const rest: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => rest.push(chunk));
      stream.once('end', () => resolve());
      stream.once('error', reject);
    });
    expect(rest.length).toBe(3);
    expect(rest[0].equals(tawaFrames[1])).toBe(true);
    expect(rest[1].equals(nameFrames[0])).toBe(true);
    expect(rest[2].equals(nameFrames[1])).toBe(true);
    handle.cleanup();
  });

  it('ends gracefully after Tawa frames when nameFramesPromise rejects', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tawaFrames = [Buffer.from([1, 2])];
    const handle = createStreamingTawaNameResource(
      tawaFrames,
      Promise.reject(new Error('tts boom')),
    );
    const collected: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      handle.resource.playStream.on('data', (chunk: Buffer) => collected.push(chunk));
      handle.resource.playStream.once('end', () => resolve());
      handle.resource.playStream.once('error', reject);
    });
    expect(collected).toHaveLength(1);
    expect(collected[0].equals(tawaFrames[0])).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
    handle.cleanup();
  });
});
