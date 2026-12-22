import type { OwnedProcess } from "../../../platform/tauri/resources";
import { commandStats } from "./commandStats";

/** What a running prompt used around one moment: its agent and all below it. */
export type UsagePoint = {
  /** Epoch ms at the end of the stretch it covers. */
  at: number;
  /** 100 is one core kept busy. */
  cpuPercent: number;
  memoryBytes: number;
  processes: number;
  /** Read and written together. */
  diskBytesPerSecond: number;
};

type Reading = { cpuTimeMs: number; diskBytes: number };

type Track = {
  points: readonly UsagePoint[];
  /** How long each point but the newest covers; doubles when they get many. */
  everyMs: number;
  /** The last reading of each process, by identity. */
  before: Map<string, Reading>;
  sampledAt?: number;
};

type Observe = (observer: (processes: OwnedProcess[]) => void) => () => void;

/** More than a graph has pixels for. */
const MAX_POINTS = 240;
/** A rate over less than this says more about the timer than the work. */
const MIN_STRETCH_MS = 500;
const NO_POINTS: readonly UsagePoint[] = [];

/**
 * Joins the points of each `everyMs`, the same length early and late, so a
 * long prompt still fits from its start. The highest value of each stays: a
 * spike is what a graph is read for.
 */
export function thinPoints(
  points: readonly UsagePoint[],
  everyMs: number,
): UsagePoint[] {
  const thinned: UsagePoint[] = [];
  let stretch: number | undefined;
  for (const point of points) {
    const own = Math.floor(point.at / everyMs);
    const last = thinned[thinned.length - 1];
    if (!last || own !== stretch) thinned.push(point);
    else
      thinned[thinned.length - 1] = {
        at: point.at,
        cpuPercent: Math.max(last.cpuPercent, point.cpuPercent),
        memoryBytes: Math.max(last.memoryBytes, point.memoryBytes),
        processes: Math.max(last.processes, point.processes),
        diskBytesPerSecond: Math.max(
          last.diskBytesPerSecond,
          point.diskBytesPerSecond,
        ),
      };
    stretch = own;
  }
  return thinned;
}

/**
 * Records what every running prompt uses, on screen or not, so its graphs are
 * whole when you come back to it. A prompt that ends takes its record along.
 */
export class PromptUsageRecorder {
  private tracks = new Map<string, Track>();
  private listeners = new Set<() => void>();
  private stop: (() => void) | undefined;

  constructor(
    private readonly observe: Observe = (observer) =>
      commandStats.observe(observer),
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  points(sessionId: string | undefined): readonly UsagePoint[] {
    return (sessionId && this.tracks.get(sessionId)?.points) || NO_POINTS;
  }

  /** The sessions with a prompt running now; the others are dropped. */
  follow(sessionIds: readonly string[]) {
    const wanted = new Set(sessionIds);
    for (const id of this.tracks.keys())
      if (!wanted.has(id)) this.tracks.delete(id);
    for (const id of wanted)
      if (!this.tracks.has(id))
        this.tracks.set(id, {
          points: NO_POINTS,
          everyMs: MIN_STRETCH_MS,
          before: new Map(),
        });
    if (this.tracks.size) this.stop ??= this.observe(this.record);
    else {
      this.stop?.();
      this.stop = undefined;
    }
    this.emit();
  }

  private record = (processes: OwnedProcess[]) => {
    const now = Date.now();
    for (const [id, track] of this.tracks) {
      // A provider's child key is its session id, with a suffix for side ones.
      const own = processes.filter(
        (process) => process.sessionId.split("#")[0] === id,
      );
      // Between two agent processes there is nothing to measure.
      if (!own.length) continue;
      this.sample(track, own, now);
    }
    this.emit();
  };

  private sample(track: Track, own: OwnedProcess[], now: number) {
    const since = track.sampledAt;
    const stretch = since == null ? 0 : now - since;
    if (since != null && stretch < MIN_STRETCH_MS) return;
    const readings = new Map<string, Reading>();
    let cpuMs = 0;
    let diskBytes = 0;
    for (const process of own) {
      // `ps` averages CPU over a minute, which smears a graph; the kernel's
      // counters say what was used since the last sample.
      const estimate = (process.cpuPercent / 100) * stretch;
      const reading = {
        cpuTimeMs: process.cpuTimeMs ?? 0,
        diskBytes:
          (process.diskReadBytes ?? 0) + (process.diskWrittenBytes ?? 0),
      };
      readings.set(process.identity, reading);
      const before = track.before.get(process.identity);
      const born = since != null && (process.startedAtMs ?? 0) >= since;
      if (before) diskBytes += reading.diskBytes - before.diskBytes;
      else if (born) diskBytes += reading.diskBytes;
      if (process.cpuTimeMs == null) cpuMs += estimate;
      else if (before) cpuMs += reading.cpuTimeMs - before.cpuTimeMs;
      else cpuMs += born ? reading.cpuTimeMs : estimate;
    }
    track.before = readings;
    track.sampledAt = now;
    // The first sample is only where the next one counts from.
    if (since == null) return;
    let past = thinPoints(track.points, track.everyMs);
    while (past.length >= MAX_POINTS) {
      track.everyMs *= 2;
      past = thinPoints(past, track.everyMs);
    }
    // The newest stays as measured: its values are shown as the current ones.
    track.points = [
      ...past,
      {
        at: now,
        cpuPercent: Math.max(0, (cpuMs / stretch) * 100),
        memoryBytes: own.reduce((sum, { memoryBytes }) => sum + memoryBytes, 0),
        processes: own.length,
        diskBytesPerSecond: Math.max(0, (diskBytes / stretch) * 1000),
      },
    ];
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export const promptUsage = new PromptUsageRecorder();
