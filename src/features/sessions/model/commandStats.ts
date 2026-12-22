import {
  listOwnedProcesses,
  type OwnedProcess,
} from "../../../platform/tauri/resources";
import { isWeakToolTitle } from "../../../integrations/harness/core/preview";

/** Which command to look for, and whose processes to look among. */
export type CommandTarget = {
  /** The command as its row shows it: the first line is enough. */
  command: string;
  /** The session whose agent runs it. */
  sessionId?: string;
  /** A `!command` the user ran, which has no agent above it. */
  bash?: boolean;
};

export type CommandProcess = OwnedProcess & {
  /** How far below the command's own shell it runs. */
  depth: number;
};

export type CommandStats = {
  /** When its process started, or when its row was first seen running. */
  startedAt: number;
  endedAt?: number;
  /** Nobody was watching when it ended, so it may have run for longer. */
  endUnseen?: boolean;
  /** False until a sample found the command's process. */
  measured: boolean;
  /** The newest sample, parents before their children. */
  processes: CommandProcess[];
  cpuPercent: number;
  peakCpuPercent: number;
  memoryBytes: number;
  peakMemoryBytes: number;
  threads: number;
  /** Summed over every process seen, those that have exited included. */
  processCount: number;
  cpuTimeMs: number;
  diskReadBytes: number;
  diskWrittenBytes: number;
  /** Why the last sample failed. */
  error?: string;
};

type Totals = Pick<
  CommandStats,
  "cpuTimeMs" | "diskReadBytes" | "diskWrittenBytes"
>;

type Entry = {
  target: CommandTarget;
  stats: CommandStats;
  /** Birth stamp of the command's own process, once found. */
  root?: string;
  /** Kernel counters only grow, so the last reading of each process counts. */
  totals: Map<string, Totals>;
  sampledAt: number;
};

const FIRST_SAMPLE_MS = 200;
const SAMPLE_MS = 2_000;
/** While someone is reading the numbers. */
const FOCUSED_SAMPLE_MS = 1_000;
/** Past this the last sample says little about when the command ended. */
const END_SEEN_MS = 5_000;
const MAX_ENTRIES = 300;
/** Text this short turns up inside other commands by chance. */
const DISTINCT_LENGTH = 8;

/**
 * A command as both its row and `ps` can agree on it: no quoting or spacing,
 * which every shell wrapper rewrites, and none of the characters `ps` escapes.
 */
function normalize(command: string): string {
  return command
    .trim()
    .replace(/\\012|\r?\n/g, "\n")
    .replace(/\\011/g, "")
    .replace(/\\M[-^]./g, "")
    .replace(/[^\n\x21-\x7e]+/g, "")
    .replace(/['"\\]/g, "");
}

/** How well a process fits a command: 0 is not at all, 3 a whole match. */
function matchScore(haystack: string, needle: string): number {
  let best = 0;
  for (
    let at = haystack.indexOf(needle);
    at >= 0;
    at = haystack.indexOf(needle, at + 1)
  ) {
    const before = haystack.slice(0, at);
    const after = haystack.slice(at + needle.length);
    // `zsh -lc <command>` and `eval '<command>' < /dev/null`.
    const starts = !before || /(?:eval|-[a-z]*c|\n)$/.test(before);
    const ends = !after || /^(?:\n|<\/dev\/null)/.test(after);
    best = Math.max(best, 1 + Number(starts) + Number(ends));
  }
  return best;
}

/** A provider's child key is its session id, with a suffix for side children. */
function ownsProcess(target: CommandTarget, process: OwnedProcess): boolean {
  if (target.bash)
    return process.agent && process.sessionId.startsWith("bash:");
  return (
    !process.agent &&
    !!target.sessionId &&
    process.sessionId.split("#")[0] === target.sessionId
  );
}

/**
 * The process a command runs as: the outermost one that carries its text, and
 * the newest of those that fit equally well.
 */
export function findCommandProcess(
  processes: readonly OwnedProcess[],
  target: CommandTarget,
  taken: ReadonlySet<string> = new Set(),
): OwnedProcess | undefined {
  const needle = normalize(target.command);
  if (!needle || isWeakToolTitle(target.command)) return undefined;
  const scores = new Map<number, { process: OwnedProcess; score: number }>();
  for (const process of processes) {
    if (!ownsProcess(target, process) || taken.has(process.identity)) continue;
    const score = matchScore(normalize(process.command), needle);
    if (score === 3 || (score > 0 && needle.length >= DISTINCT_LENGTH))
      scores.set(process.pid, { process, score });
  }
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const nested = (process: OwnedProcess) => {
    const seen = new Set<number>();
    let parent = byPid.get(process.parent);
    while (parent && !seen.has(parent.pid)) {
      if (scores.has(parent.pid)) return true;
      seen.add(parent.pid);
      parent = byPid.get(parent.parent);
    }
    return false;
  };
  return [...scores.values()]
    .filter(({ process }) => !nested(process))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.process.startedAtMs ?? 0) - (a.process.startedAtMs ?? 0),
    )[0]?.process;
}

/** A process and everything below it, parents first, oldest child first. */
export function processTree(
  processes: readonly OwnedProcess[],
  root: OwnedProcess,
): CommandProcess[] {
  const children = new Map<number, OwnedProcess[]>();
  for (const process of processes) {
    const siblings = children.get(process.parent);
    if (siblings) siblings.push(process);
    else children.set(process.parent, [process]);
  }
  const tree: CommandProcess[] = [];
  const seen = new Set<number>();
  const add = (process: OwnedProcess, depth: number) => {
    if (seen.has(process.pid)) return;
    seen.add(process.pid);
    tree.push({ ...process, depth });
    (children.get(process.pid) ?? [])
      .sort(
        (a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0) || a.pid - b.pid,
      )
      .forEach((child) => add(child, depth + 1));
  };
  add(root, 0);
  return tree;
}

function sum<T>(items: Iterable<T>, value: (item: T) => number): number {
  let total = 0;
  for (const item of items) total += value(item);
  return total;
}

/**
 * Measures commands while they run. One `ps` serves every command on screen
 * and every observer, nothing runs when there are none, and the numbers
 * outlive the command so its row can still say what it cost.
 */
export class CommandStatsMonitor {
  private entries = new Map<string, Entry>();
  private running = new Map<string, number>();
  private listeners = new Set<() => void>();
  private observers = new Set<(processes: OwnedProcess[]) => void>();
  private focused = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  private sampling = false;

  constructor(
    private readonly list: () => Promise<OwnedProcess[]> = listOwnedProcesses,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get(key: string): CommandStats | undefined {
    return this.entries.get(key)?.stats;
  }

  /** Measures a running command until the returned function is called. */
  watch(key: string, target: CommandTarget): () => void {
    const known = this.entries.get(key);
    if (known) known.target = target;
    else {
      this.entries.set(key, {
        target,
        totals: new Map(),
        sampledAt: Date.now(),
        stats: {
          startedAt: Date.now(),
          measured: false,
          processes: [],
          cpuPercent: 0,
          peakCpuPercent: 0,
          memoryBytes: 0,
          peakMemoryBytes: 0,
          threads: 0,
          processCount: 0,
          cpuTimeMs: 0,
          diskReadBytes: 0,
          diskWrittenBytes: 0,
        },
      });
      this.trim();
      this.emit();
    }
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    this.schedule(FIRST_SAMPLE_MS);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      const left = (this.running.get(key) ?? 1) - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
      if (this.idle()) this.cancel();
    };
  }

  /**
   * Hands every sample to `observer` as well, and keeps sampling for it until
   * the returned function is called.
   */
  observe(observer: (processes: OwnedProcess[]) => void): () => void {
    this.observers.add(observer);
    this.schedule(FIRST_SAMPLE_MS);
    return () => {
      this.observers.delete(observer);
      if (this.idle()) this.cancel();
    };
  }

  /** The command's row says it is over. */
  finish(key: string) {
    const entry = this.entries.get(key);
    if (!entry || entry.stats.endedAt != null) return;
    const now = Date.now();
    const seen = now - entry.sampledAt <= END_SEEN_MS;
    entry.stats = {
      ...entry.stats,
      endedAt: seen ? now : entry.sampledAt,
      ...(seen ? {} : { endUnseen: true }),
      error: undefined,
    };
    this.emit();
  }

  /** Samples faster while someone reads the numbers. */
  focus(): () => void {
    this.focused += 1;
    this.schedule(0);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.focused -= 1;
    };
  }

  private idle(): boolean {
    return !this.running.size && !this.observers.size;
  }

  private schedule(delay: number) {
    if (this.sampling || this.idle()) return;
    const due = Date.now() + delay;
    if (this.timer != null) {
      if (this.due <= due) return;
      clearTimeout(this.timer);
    }
    this.due = due;
    this.timer = setTimeout(() => void this.sample(), delay);
  }

  private cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async sample() {
    this.timer = undefined;
    this.sampling = true;
    try {
      const processes = await this.list();
      this.apply(processes);
      for (const observer of this.observers) observer(processes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.update((entry) => ({ ...entry.stats, error: message }));
    } finally {
      this.sampling = false;
      this.emit();
      this.schedule(this.focused ? FOCUSED_SAMPLE_MS : SAMPLE_MS);
    }
  }

  private update(next: (entry: Entry) => CommandStats) {
    for (const key of this.running.keys()) {
      const entry = this.entries.get(key);
      if (entry && entry.stats.endedAt == null) entry.stats = next(entry);
    }
  }

  private apply(processes: OwnedProcess[]) {
    const byIdentity = new Map(
      processes.map((process) => [process.identity, process]),
    );
    // Two rows can run the same command at once; each gets its own process.
    const taken = new Set<string>();
    for (const key of this.running.keys()) {
      const root = this.entries.get(key)?.root;
      if (root && byIdentity.has(root)) taken.add(root);
    }
    const now = Date.now();
    this.update((entry) => {
      entry.sampledAt = now;
      const root =
        (entry.root ? byIdentity.get(entry.root) : undefined) ??
        findCommandProcess(processes, entry.target, taken);
      if (!root) return { ...entry.stats, error: undefined };
      entry.root = root.identity;
      taken.add(root.identity);
      const tree = processTree(processes, root);
      for (const process of tree)
        entry.totals.set(process.identity, {
          cpuTimeMs: process.cpuTimeMs ?? 0,
          diskReadBytes: process.diskReadBytes ?? 0,
          diskWrittenBytes: process.diskWrittenBytes ?? 0,
        });
      const totals = [...entry.totals.values()];
      const cpuPercent = sum(tree, (process) => process.cpuPercent);
      const memoryBytes = sum(tree, (process) => process.memoryBytes);
      return {
        startedAt: root.startedAtMs ?? entry.stats.startedAt,
        measured: true,
        processes: tree,
        cpuPercent,
        peakCpuPercent: Math.max(entry.stats.peakCpuPercent, cpuPercent),
        memoryBytes,
        peakMemoryBytes: Math.max(entry.stats.peakMemoryBytes, memoryBytes),
        threads: sum(tree, (process) => process.threads ?? 0),
        processCount: entry.totals.size,
        cpuTimeMs: sum(totals, (total) => total.cpuTimeMs),
        diskReadBytes: sum(totals, (total) => total.diskReadBytes),
        diskWrittenBytes: sum(totals, (total) => total.diskWrittenBytes),
      };
    });
  }

  private trim() {
    for (const key of this.entries.keys()) {
      if (this.entries.size <= MAX_ENTRIES) return;
      if (!this.running.has(key)) this.entries.delete(key);
    }
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export const commandStats = new CommandStatsMonitor();

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

export function formatSpan(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const whole = Math.floor(seconds);
  if (whole < 60) return `${whole}s`;
  const pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m ${pad(whole % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/** The program and its arguments, without the folder it was started from. */
export function processLabel(command: string): string {
  const [program = "", ...rest] = command.split(" ");
  const name = program.split("/").pop() || program;
  // A provider's shell carries the whole command and its setup; the command is
  // already named above the list.
  const isShell = /^-?(?:ba|z|da|k|fi)?sh$/.test(name);
  if (isShell && rest.some((arg) => /^-[a-z]*c$/.test(arg))) return name;
  return [name, ...rest].join(" ");
}
