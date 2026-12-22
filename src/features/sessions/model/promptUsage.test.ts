import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OwnedProcess } from "../../../platform/tauri/resources";
import {
  PromptUsageRecorder,
  thinPoints,
  type UsagePoint,
} from "./promptUsage";

const MB = 1024 * 1024;

function row(pid: number, extra: Partial<OwnedProcess> = {}): OwnedProcess {
  return {
    pid,
    parent: 1,
    command: "x",
    identity: `${pid}:1`,
    sessionId: "s1",
    cwd: "/repo",
    cpuPercent: 0,
    memoryBytes: 0,
    agent: false,
    startedAtMs: 1_000,
    cpuTimeMs: 0,
    diskReadBytes: 0,
    diskWrittenBytes: 0,
    ...extra,
  };
}

let send: ((processes: OwnedProcess[]) => void) | undefined;
const stop = vi.fn(() => {
  send = undefined;
});
const observe = vi.fn((observer: typeof send) => {
  send = observer;
  return stop;
});
let recorder: PromptUsageRecorder;

function sample(processes: OwnedProcess[], afterMs = 2_000) {
  vi.advanceTimersByTime(afterMs);
  send?.(processes);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 100_000 });
  vi.clearAllMocks();
  recorder = new PromptUsageRecorder(observe);
});
afterEach(() => vi.useRealTimers());

it("adds up the agent and all it started, from what was used in between", () => {
  recorder.follow(["s1"]);
  sample([
    row(1, { agent: true, cpuTimeMs: 50_000, memoryBytes: 300 * MB }),
    row(9, { sessionId: "s2", memoryBytes: 900 * MB }),
  ]);
  expect(recorder.points("s1")).toEqual([]);
  sample([
    // `ps` still says 90%; it only used 200 ms of these two seconds.
    row(1, {
      agent: true,
      cpuTimeMs: 50_200,
      cpuPercent: 90,
      memoryBytes: 310 * MB,
    }),
    row(2, {
      startedAtMs: 103_000,
      cpuTimeMs: 1_800,
      memoryBytes: 100 * MB,
      diskReadBytes: 3 * MB,
      diskWrittenBytes: MB,
    }),
    row(3, { sessionId: "s1#side", memoryBytes: 10 * MB }),
    row(9, { sessionId: "s2", cpuTimeMs: 2_000, memoryBytes: 900 * MB }),
  ]);
  expect(recorder.points("s1")).toEqual([
    {
      at: 104_000,
      cpuPercent: 100,
      memoryBytes: 420 * MB,
      processes: 3,
      diskBytesPerSecond: 2 * MB,
    },
  ]);
});

it("does not book a process's whole past on the sample that finds it", () => {
  recorder.follow(["s1"]);
  sample([row(1)]);
  sample([
    row(1),
    row(2, { cpuTimeMs: 600_000, cpuPercent: 25, diskReadBytes: 900 * MB }),
  ]);
  expect(recorder.points("s1")[0]).toMatchObject({
    cpuPercent: 25,
    diskBytesPerSecond: 0,
  });
});

it("never drops below zero when a busy process exits", () => {
  recorder.follow(["s1"]);
  sample([row(1), row(2, { cpuTimeMs: 9_000, diskReadBytes: MB })]);
  sample([row(1)]);
  expect(recorder.points("s1")[0]).toMatchObject({
    cpuPercent: 0,
    processes: 1,
    diskBytesPerSecond: 0,
  });
});

it("starts empty for each prompt and stops when none runs", () => {
  recorder.follow(["s1", "s2"]);
  recorder.follow(["s1"]);
  expect(observe).toHaveBeenCalledTimes(1);
  sample([row(1)]);
  sample([row(1)]);
  expect(recorder.points("s1")).toHaveLength(1);
  expect(recorder.points("s2")).toEqual([]);
  recorder.follow([]);
  expect(stop).toHaveBeenCalledTimes(1);
  recorder.follow(["s1"]);
  expect(recorder.points("s1")).toEqual([]);
  expect(observe).toHaveBeenCalledTimes(2);
});

it("records nothing for a session with no process on this computer", () => {
  recorder.follow(["s1"]);
  sample([row(9, { sessionId: "s2" })]);
  sample([]);
  expect(recorder.points("s1")).toEqual([]);
});

it("waits for a stretch long enough to give a rate", () => {
  recorder.follow(["s1"]);
  sample([row(1)]);
  sample([row(1, { cpuTimeMs: 100 })], 50);
  expect(recorder.points("s1")).toEqual([]);
  sample([row(1, { cpuTimeMs: 1_000 })], 950);
  expect(recorder.points("s1")[0].cpuPercent).toBe(100);
});

it("keeps hours from their start, evenly, and the spikes in them", () => {
  recorder.follow(["s1"]);
  for (let index = 0; index < 2_000; index += 1)
    sample([
      row(1, {
        memoryBytes: index === 40 ? 900 : index === 1_998 ? 500 : 100,
      }),
    ]);
  const points = recorder.points("s1");
  expect(points.length).toBeLessThanOrEqual(240);
  expect(points.length).toBeGreaterThan(100);
  expect(points[0].at).toBeLessThan(140_000);
  expect(points[points.length - 1]).toMatchObject({
    at: 100_000 + 2_000 * 2_000,
    memoryBytes: 100,
  });
  expect(Math.max(...points.map((point) => point.memoryBytes))).toBe(900);
  const gaps = points
    .slice(1)
    .map((point, index) => point.at - points[index].at);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(34_000);
});

it("joins the points of one stretch and keeps their highest values", () => {
  const point = (at: number, cpuPercent: number): UsagePoint => ({
    at,
    cpuPercent,
    memoryBytes: 0,
    processes: 1,
    diskBytesPerSecond: 0,
  });
  expect(
    thinPoints([point(1, 9), point(2, 3), point(10, 5), point(35, 1)], 10).map(
      (entry) => [entry.at, entry.cpuPercent],
    ),
  ).toEqual([
    [2, 9],
    [10, 5],
    [35, 1],
  ]);
});
