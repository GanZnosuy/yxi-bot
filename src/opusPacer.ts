import { VoiceConnectionStatus, type VoiceConnection } from '@discordjs/voice';

export const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const FRAME_DURATION_MS = 20;
const FRAME_NS = 20_000_000n;
const SPIN_THRESHOLD_MS = 0.35;
const TIMEOUT_THRESHOLD_MS = 17;

export interface OpusPacketSink {
  playOpusPacket(buffer: Buffer): unknown;
  setSpeaking(enabled: boolean): unknown;
  isReady(): boolean;
}

export interface PlaybackStats {
  readonly framesSent: number;
  readonly underruns: number;
  readonly avgIntervalMs: number;
  readonly maxJitterMs: number;
  readonly aborted: boolean;
}

export interface PlaybackController {
  readonly done: Promise<PlaybackStats>;
  abort(): void;
}

export type PacerMode = 'auto' | 'sleep' | 'hybrid';

export interface PacerOptions {
  readonly trailingSilenceFrames?: number;
  readonly bridgeSilenceFrames?: number;
  readonly maxWaitFrames?: number;
  readonly mode?: PacerMode;
}

export function resolvePacerMode(
  mode: PacerMode = 'auto',
  platform: NodeJS.Platform = process.platform,
): 'sleep' | 'hybrid' {
  if (mode === 'sleep') {
    return 'sleep';
  }
  if (mode === 'hybrid') {
    return 'hybrid';
  }
  return platform === 'win32' ? 'hybrid' : 'sleep';
}

export function createVoiceConnectionSink(connection: VoiceConnection): OpusPacketSink {
  return {
    playOpusPacket(buffer: Buffer) {
      return connection.playOpusPacket(buffer);
    },
    setSpeaking(enabled: boolean) {
      return connection.setSpeaking(enabled);
    },
    isReady() {
      return connection.state.status === VoiceConnectionStatus.Ready;
    },
  };
}

export function playOpusFramesPaced(
  sink: OpusPacketSink,
  leadFrames: readonly Buffer[],
  tailFramesPromise?: Promise<readonly Buffer[]>,
  options: PacerOptions = {},
): PlaybackController {
  const trailingSilenceFrames = options.trailingSilenceFrames ?? 5;
  const bridgeSilenceFrames = options.bridgeSilenceFrames ?? 1;
  const maxWaitFrames = options.maxWaitFrames ?? 125;
  const effectiveMode = resolvePacerMode(options.mode);

  let aborted = false;
  let settled = false;
  let timeoutHandle: NodeJS.Timeout | null = null;
  let immediateHandle: NodeJS.Immediate | null = null;

  let tailReady = tailFramesPromise === undefined;
  let tailFrames: readonly Buffer[] = [];
  if (tailFramesPromise) {
    tailFramesPromise.then(
      (frames) => {
        tailFrames = frames;
        tailReady = true;
      },
      (error) => {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[OpusPacer] Tail frames failed after lead clip: ${msg}`);
        tailFrames = [];
        tailReady = true;
      },
    );
  }

  let stage: 'lead' | 'bridge' | 'wait' | 'tail' | 'trailing' = 'lead';
  let stageIndex = 0;
  let waitFrames = 0;
  let framesSent = 0;
  let underruns = 0;
  let intervalSumMs = 0;
  let intervalCount = 0;
  let maxJitterMs = 0;
  let lastDispatchNs: bigint | null = null;
  const startNs = process.hrtime.bigint();
  let tickIndex = 0;

  let resolveDone!: (stats: PlaybackStats) => void;
  const done = new Promise<PlaybackStats>((resolve) => {
    resolveDone = resolve;
  });

  const clearTimers = () => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (immediateHandle) {
      clearImmediate(immediateHandle);
      immediateHandle = null;
    }
  };

  const finish = (wasAborted: boolean) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimers();
    try {
      sink.setSpeaking(false);
    } catch {
      // Connection may already be destroyed.
    }
    resolveDone({
      framesSent,
      underruns,
      avgIntervalMs: intervalCount > 0 ? intervalSumMs / intervalCount : 0,
      maxJitterMs,
      aborted: wasAborted,
    });
  };

  const nextFrame = (): Buffer | null => {
    while (true) {
      if (stage === 'lead') {
        if (stageIndex < leadFrames.length) {
          return leadFrames[stageIndex++];
        }
        stage = tailFramesPromise ? 'bridge' : 'trailing';
        stageIndex = 0;
        continue;
      }

      if (stage === 'bridge') {
        if (stageIndex < bridgeSilenceFrames) {
          stageIndex += 1;
          return SILENCE_FRAME;
        }
        stage = tailReady ? 'tail' : 'wait';
        stageIndex = 0;
        continue;
      }

      if (stage === 'wait') {
        if (tailReady) {
          stage = 'tail';
          stageIndex = 0;
          continue;
        }
        if (waitFrames < maxWaitFrames) {
          waitFrames += 1;
          underruns += 1;
          return SILENCE_FRAME;
        }
        stage = 'trailing';
        stageIndex = 0;
        continue;
      }

      if (stage === 'tail') {
        if (stageIndex < tailFrames.length) {
          return tailFrames[stageIndex++];
        }
        stage = 'trailing';
        stageIndex = 0;
        continue;
      }

      if (stageIndex < trailingSilenceFrames) {
        stageIndex += 1;
        return SILENCE_FRAME;
      }
      return null;
    }
  };

  const scheduleNextTick = () => {
    if (aborted || settled) {
      return;
    }
    const targetNs = startNs + BigInt(tickIndex) * FRAME_NS;
    const waitLoop = () => {
      timeoutHandle = null;
      immediateHandle = null;
      if (aborted || settled) {
        return;
      }
      const remMs = Number(targetNs - process.hrtime.bigint()) / 1e6;
      if (effectiveMode === 'sleep') {
        if (remMs <= 1.0) {
          dispatchNext();
        } else if (remMs > 3.0) {
          timeoutHandle = setTimeout(waitLoop, Math.floor(remMs - 1.5));
        } else {
          timeoutHandle = setTimeout(waitLoop, 1);
        }
      } else if (remMs <= SPIN_THRESHOLD_MS) {
        dispatchNext();
      } else if (remMs > TIMEOUT_THRESHOLD_MS) {
        timeoutHandle = setTimeout(waitLoop, 1);
      } else {
        immediateHandle = setImmediate(waitLoop);
      }
    };
    waitLoop();
  };

  const dispatchNext = () => {
    if (aborted || settled) {
      return;
    }
    if (!sink.isReady()) {
      finish(true);
      return;
    }

    const frame = nextFrame();
    if (frame === null) {
      finish(false);
      return;
    }

    const nowNs = process.hrtime.bigint();
    if (lastDispatchNs !== null) {
      const intervalMs = Number(nowNs - lastDispatchNs) / 1e6;
      intervalSumMs += intervalMs;
      intervalCount += 1;
      const jitter = Math.abs(intervalMs - FRAME_DURATION_MS);
      if (jitter > maxJitterMs) {
        maxJitterMs = jitter;
      }
    }
    lastDispatchNs = nowNs;

    try {
      sink.playOpusPacket(frame);
      framesSent += 1;
    } catch {
      finish(true);
      return;
    }

    tickIndex += 1;
    scheduleNextTick();
  };

  dispatchNext();

  return {
    done,
    abort() {
      if (aborted || settled) {
        return;
      }
      aborted = true;
      finish(true);
    },
  };
}
