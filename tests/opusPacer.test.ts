import { describe, expect, it, vi } from 'vitest';
import {
  playOpusFramesPaced,
  resolvePacerMode,
  SILENCE_FRAME,
  type OpusPacketSink,
} from '../src/opusPacer.js';

function createMockSink(ready = true) {
  const sent: Buffer[] = [];
  const speakingChanges: boolean[] = [];
  const sink: OpusPacketSink = {
    playOpusPacket: (buf) => {
      sent.push(buf);
    },
    setSpeaking: (enabled) => {
      speakingChanges.push(enabled);
    },
    isReady: () => ready,
  };
  return { sink, sent, speakingChanges };
}

describe('opusPacer', () => {
  it('dispatches 20ms frames with ultra-low jitter and appends trailing silence', async () => {
    const { sink, sent, speakingChanges } = createMockSink();
    const frames = Array.from({ length: 15 }, (_, i) => Buffer.from([0xfc, i]));

    const ctrl = playOpusFramesPaced(sink, frames, undefined, { trailingSilenceFrames: 5 });
    const stats = await ctrl.done;

    expect(stats.aborted).toBe(false);
    expect(stats.underruns).toBe(0);
    expect(stats.framesSent).toBe(20);
    expect(sent).toHaveLength(20);
    expect(stats.avgIntervalMs).toBeGreaterThan(19.0);
    expect(stats.avgIntervalMs).toBeLessThan(21.0);
    expect(stats.maxJitterMs).toBeLessThan(25.0);
    expect(sent[19].equals(SILENCE_FRAME)).toBe(true);
    expect(speakingChanges.at(-1)).toBe(false);
  });

  it('bridges leadFrames into async tailFramesPromise with a clean silence frame', async () => {
    const { sink, sent } = createMockSink();
    const lead = [Buffer.from([1, 1]), Buffer.from([1, 2]), Buffer.from([1, 3])];
    const tail = [Buffer.from([2, 1]), Buffer.from([2, 2])];
    const tailPromise = new Promise<readonly Buffer[]>((resolve) => {
      setTimeout(() => resolve(tail), 25);
    });

    const ctrl = playOpusFramesPaced(sink, lead, tailPromise, {
      bridgeSilenceFrames: 1,
      trailingSilenceFrames: 2,
    });
    const stats = await ctrl.done;

    expect(stats.aborted).toBe(false);
    expect(stats.underruns).toBe(0);
    // 3 lead + 1 bridge + 2 tail + 2 trailing = 8
    expect(sent).toHaveLength(8);
    expect(sent[3].equals(SILENCE_FRAME)).toBe(true);
    expect(sent[4].equals(tail[0])).toBe(true);
    expect(sent[5].equals(tail[1])).toBe(true);
  });

  it('handles rejected tailFramesPromise gracefully after lead frames', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sink, sent } = createMockSink();
    const lead = [Buffer.from([1, 1])];

    const ctrl = playOpusFramesPaced(sink, lead, Promise.reject(new Error('tail fail')), {
      bridgeSilenceFrames: 1,
      trailingSilenceFrames: 1,
    });
    const stats = await ctrl.done;

    expect(stats.aborted).toBe(false);
    expect(sent).toHaveLength(3); // 1 lead + 1 bridge + 1 trailing
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('aborts immediately when abort() is called', async () => {
    const { sink, sent, speakingChanges } = createMockSink();
    const frames = Array.from({ length: 50 }, (_, i) => Buffer.from([0xfc, i]));
    const start = Date.now();
    const ctrl = playOpusFramesPaced(sink, frames);
    setTimeout(() => ctrl.abort(), 15);
    const stats = await ctrl.done;
    const elapsed = Date.now() - start;

    expect(stats.aborted).toBe(true);
    expect(elapsed).toBeLessThan(100);
    expect(sent.length).toBeLessThan(10);
    expect(speakingChanges.at(-1)).toBe(false);
  });

  it('resolves pacer mode by platform and explicit override', () => {
    expect(resolvePacerMode('auto', 'linux')).toBe('sleep');
    expect(resolvePacerMode('auto', 'darwin')).toBe('sleep');
    expect(resolvePacerMode('auto', 'win32')).toBe('hybrid');
    expect(resolvePacerMode('sleep', 'win32')).toBe('sleep');
    expect(resolvePacerMode('hybrid', 'linux')).toBe('hybrid');
  });

  it('dispatches all frames in sleep mode without calling setImmediate', async () => {
    const immSpy = vi.spyOn(globalThis, 'setImmediate');
    try {
      const { sink, sent } = createMockSink();
      const frames = Array.from({ length: 8 }, (_, i) => Buffer.from([0xfc, i]));

      const ctrl = playOpusFramesPaced(sink, frames, undefined, {
        trailingSilenceFrames: 2,
        mode: 'sleep',
      });
      const stats = await ctrl.done;

      expect(stats.aborted).toBe(false);
      expect(stats.underruns).toBe(0);
      expect(stats.framesSent).toBe(10);
      expect(sent).toHaveLength(10);
      expect(immSpy).not.toHaveBeenCalled();
    } finally {
      immSpy.mockRestore();
    }
  });
});
