import { describe, expect, it, vi } from 'vitest';
import {
  buildTtsUrl,
  checkFfmpeg,
  createCachedOggResource,
  fetchTtsAudio,
  getVoicePreset,
  listTawaClips,
  OggAudioCache,
  pickTawaClip,
  synthesizeLeaveChimeOggBuffer,
  synthesizeLeaveChimeOpusFrames,
  transcodeBufferToOggBuffer,
  transcodeFileToOggBuffer,
  transcodeTawaStitchedToOggBuffer,
  VOICE_PRESETS,
} from '../src/tts.js';

async function readFirstChunkLength(stream: NodeJS.ReadableStream): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ffmpeg stream timeout')), 10_000);
    stream.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      resolve(chunk.length);
    });
    stream.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('tts helpers', () => {
  it('resolves all voice presets and defaults safely to tawa', () => {
    expect(getVoicePreset('tawa').useTawaStitch).toBe(true);
    expect(getVoicePreset('tawa_clip').useTawaClipOnly).toBe(true);
    expect(getVoicePreset('anime').audioFilter).toContain('asetrate=57600');
    expect(getVoicePreset('waifu').audioFilter).toContain('asetrate=54240');
    expect(getVoicePreset('chibi').audioFilter).toContain('asetrate=63360');
    expect(getVoicePreset('nhat_anime').lang).toBe('ja');
    expect(getVoicePreset('goc').audioFilter).toContain('silenceremove');
    expect(getVoicePreset(undefined, 'ja').useTawaStitch).toBe(true);
  });

  it('caches OggOpus buffers with bounded LRU eviction', () => {
    const cache = new OggAudioCache(2);
    cache.set('k1', Buffer.from([1, 2]));
    cache.set('k2', Buffer.from([3, 4]));
    expect(cache.size()).toBe(2);
    // Touch k1 so k2 becomes least-recently-used.
    expect(cache.get('k1')?.equals(Buffer.from([1, 2]))).toBe(true);
    cache.set('k3', Buffer.from([5, 6]));
    expect(cache.get('k2')).toBeUndefined();
    expect(cache.get('k1')).toBeDefined();
    expect(cache.get('k3')).toBeDefined();
  });

  it('bundles all 5 real Tawa MP3 clips and prefers short clip for greetings', () => {
    const clips = listTawaClips();
    expect(clips.length).toBe(5);
    expect(pickTawaClip(true)?.toLowerCase()).toContain('tawa_voice3.mp3');
    expect(pickTawaClip(false)).toBeTruthy();
  });

  it('builds Google Translate TTS URL and rejects empty text', () => {
    const url = buildTtsUrl('An đã vào kênh', 'vi');
    expect(url).toContain('translate.google.com/translate_tts');
    expect(url).toContain('tl=vi');
    expect(url).toContain(encodeURIComponent('An đã vào kênh'));
    expect(() => buildTtsUrl('   ', 'vi')).toThrow(/empty/i);
  });

  it('fetches MP3 buffer and throws on HTTP error or empty body', async () => {
    const okFetch = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const buf = await fetchTtsAudio('Xin chào', 'vi', okFetch);
    expect(buf.length).toBe(3);

    const errFetch = vi.fn<typeof fetch>(async () => new Response('err', { status: 429 }));
    await expect(fetchTtsAudio('Xin chào', 'vi', errFetch)).rejects.toThrow(/429/);

    const emptyFetch = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([]), { status: 200 }));
    await expect(fetchTtsAudio('Xin chào', 'vi', emptyFetch)).rejects.toThrow(/empty/i);
  });

  it('trims silence, speeds up tempo, and produces valid cached OggOpus packets', async () => {
    const ver = await checkFfmpeg('ffmpeg');
    expect(ver.toLowerCase()).toContain('ffmpeg');

    const tawaShort = pickTawaClip(true)!;
    const clipOgg = await transcodeFileToOggBuffer(tawaShort, 'ffmpeg');
    expect(clipOgg.subarray(0, 4).toString('ascii')).toBe('OggS');

    const mp3 = await fetchTtsAudio('An さま', 'ja');
    expect(mp3.length).toBeGreaterThan(500);

    const stitchedOgg = await transcodeTawaStitchedToOggBuffer(
      tawaShort,
      mp3,
      'ffmpeg',
      VOICE_PRESETS.tawa.audioFilter,
    );
    expect(stitchedOgg.subarray(0, 4).toString('ascii')).toBe('OggS');

    const handle = createCachedOggResource(stitchedOgg);
    try {
      expect(await readFirstChunkLength(handle.resource.playStream)).toBeGreaterThan(0);
    } finally {
      handle.cleanup();
    }

    const ttsOgg = await transcodeBufferToOggBuffer(mp3, 'ffmpeg', VOICE_PRESETS.nhat_anime.audioFilter);
    expect(ttsOgg.subarray(0, 4).toString('ascii')).toBe('OggS');
  });

  it('synthesizes a descending 2-note leave chime into OggOpus and raw Opus frames', async () => {
    const chimeOgg = await synthesizeLeaveChimeOggBuffer('ffmpeg');
    expect(chimeOgg.subarray(0, 4).toString('ascii')).toBe('OggS');

    const chimeFrames = await synthesizeLeaveChimeOpusFrames('ffmpeg');
    expect(chimeFrames.length).toBeGreaterThanOrEqual(18);
    expect(chimeFrames.length).toBeLessThanOrEqual(26);
  });
});
