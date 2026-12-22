import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnedProcess } from "../../../platform/tauri/resources";
import {
  CommandStatsMonitor,
  findCommandProcess,
  formatBytes,
  formatSpan,
  processLabel,
  processTree,
} from "./commandStats";

function row(
  pid: number,
  parent: number,
  command: string,
  extra: Partial<OwnedProcess> = {},
): OwnedProcess {
  return {
    pid,
    parent,
    command,
    identity: `${pid}:1`,
    sessionId: "s1",
    cwd: "/repo",
    cpuPercent: 0,
    memoryBytes: 0,
    agent: false,
    startedAtMs: 1_000 + pid,
    ...extra,
  };
}

/** What `ps` prints for a command Claude Code runs. */
const claudeShell = (quoted: string) =>
  `/bin/zsh -c source /Users/me/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && \\builtin setopt NO_EXTENDED_GLOB 2>/dev/null || true && eval '${quoted}' < /dev/null && pwd -P >| /tmp/claude-9bb1-cwd`;

const agent = row(10, 1, "/Users/me/.local/bin/claude --verbose", {
  agent: true,
});
const target = (command: string) => ({ command, sessionId: "s1" });

describe("findCommandProcess", () => {
  it("finds a quoted command inside the provider's own shell line", () => {
    const shell = row(
      11,
      10,
      claudeShell(`awk '"'"'$1==p'"'"' "a b.txt" | tail -n 5`),
    );
    expect(
      findCommandProcess(
        [agent, shell],
        target(`awk '$1==p' "a b.txt" | tail -n 5`),
      )?.pid,
    ).toBe(11);
  });

  it("matches a script by the first line its row shows", () => {
    const shell = row(11, 10, claudeShell("cd app\\012npm test"));
    expect(findCommandProcess([agent, shell], target("cd app"))?.pid).toBe(11);
  });

  it("takes the shell that runs a command, not the command inside it", () => {
    const rows = [
      row(12, 11, "npm test"),
      agent,
      row(11, 10, "/bin/zsh -lc npm test"),
    ];
    expect(findCommandProcess(rows, target("npm test"))?.pid).toBe(11);
  });

  it("tells a command from a longer one that starts the same", () => {
    const rows = [
      agent,
      row(11, 10, claudeShell("npm test")),
      row(12, 10, claudeShell("npm test -- --watch")),
    ];
    expect(findCommandProcess(rows, target("npm test"))?.pid).toBe(11);
    expect(findCommandProcess(rows, target("npm test -- --watch"))?.pid).toBe(
      12,
    );
  });

  it("does not take a short command for text inside another", () => {
    const rows = [agent, row(11, 10, claudeShell("node tools/ls-files.js"))];
    expect(findCommandProcess(rows, target("ls"))).toBeUndefined();
  });

  it("never reaches into another session, or the agent itself", () => {
    const other = row(21, 20, claudeShell("npm run build"), {
      sessionId: "s2",
    });
    const prompt = row(10, 1, "claude --prompt npm run build", { agent: true });
    expect(
      findCommandProcess([prompt, other], target("npm run build")),
    ).toBeUndefined();
    expect(
      findCommandProcess([other], { command: "npm run build" }),
    ).toBeUndefined();
  });

  it("finds a side conversation's child under its session", () => {
    const rows = [
      row(11, 10, claudeShell("npm run build"), { sessionId: "s1#side" }),
    ];
    expect(findCommandProcess(rows, target("npm run build"))?.pid).toBe(11);
  });

  it("finds a bash-mode run by its own shell", () => {
    const rows = [
      row(11, 10, claudeShell("make all")),
      row(30, 5, "/bin/zsh -c make all", { sessionId: "bash:x", agent: true }),
    ];
    expect(
      findCommandProcess(rows, { command: "make all", bash: true })?.pid,
    ).toBe(30);
  });

  it("has nothing to look for before the command is known", () => {
    expect(
      findCommandProcess([row(11, 10, "bash")], target("Bash")),
    ).toBeUndefined();
  });
});

it("lists a process tree parents first, without its siblings", () => {
  const rows = [
    row(14, 12, "grandchild"),
    row(13, 11, "second"),
    row(12, 11, "first"),
    row(15, 10, "sibling"),
    agent,
    row(11, 10, "root"),
  ];
  expect(
    processTree(rows, rows[5]).map(({ command, depth }) => [command, depth]),
  ).toEqual([
    ["root", 0],
    ["first", 1],
    ["grandchild", 2],
    ["second", 1],
  ]);
});

describe("CommandStatsMonitor", () => {
  let rows: OwnedProcess[];
  const list = vi.fn(async () => rows);
  let monitor: CommandStatsMonitor;

  beforeEach(() => {
    vi.useFakeTimers({ now: 100_000 });
    list.mockClear();
    monitor = new CommandStatsMonitor(list);
    rows = [
      agent,
      row(11, 10, claudeShell("npm test"), {
        startedAtMs: 99_500,
        memoryBytes: 10,
        cpuTimeMs: 5,
      }),
      row(12, 11, "node vitest", {
        cpuPercent: 80,
        memoryBytes: 500,
        cpuTimeMs: 400,
        threads: 7,
        diskReadBytes: 64,
      }),
    ];
  });
  afterEach(() => vi.useRealTimers());

  it("adds up the whole tree and remembers its peaks and exited children", async () => {
    monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    expect(monitor.get("a")).toMatchObject({
      startedAt: 99_500,
      measured: true,
      cpuPercent: 80,
      memoryBytes: 510,
      threads: 7,
      cpuTimeMs: 405,
      diskReadBytes: 64,
    });
    expect(monitor.get("a")?.processes.map(({ pid }) => pid)).toEqual([11, 12]);

    rows = [
      agent,
      { ...rows[1], cpuTimeMs: 6 },
      row(13, 11, "node report", { cpuPercent: 3, cpuTimeMs: 20 }),
    ];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(monitor.get("a")).toMatchObject({
      cpuPercent: 3,
      peakCpuPercent: 80,
      memoryBytes: 10,
      peakMemoryBytes: 510,
      cpuTimeMs: 426,
      processCount: 3,
    });
  });

  it("stops asking once nothing runs, and keeps the numbers", async () => {
    const stop = monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    monitor.finish("a");
    const calls = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(list).toHaveBeenCalledTimes(calls);
    expect(monitor.get("a")).toMatchObject({
      endedAt: 101_200,
      peakMemoryBytes: 510,
    });
    expect(monitor.get("a")?.endUnseen).toBeUndefined();
  });

  it("does not claim to know when a command ended out of sight", async () => {
    const hide = monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    hide();
    await vi.advanceTimersByTimeAsync(60_000);
    monitor.finish("a");
    expect(monitor.get("a")).toMatchObject({
      endedAt: 100_200,
      endUnseen: true,
    });
  });

  it("gives two runs of one command a process each", async () => {
    rows = [
      agent,
      row(11, 10, claudeShell("npm test")),
      row(12, 10, claudeShell("npm test")),
    ];
    monitor.watch("a", target("npm test"));
    monitor.watch("b", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(2_000);
    const pids = ["a", "b"].map((key) => monitor.get(key)?.processes[0].pid);
    expect(new Set(pids)).toEqual(new Set([11, 12]));
  });

  it("samples faster while someone is reading", async () => {
    monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    const release = monitor.focus();
    await vi.advanceTimersByTimeAsync(3_000);
    const focused = list.mock.calls.length;
    expect(focused).toBeGreaterThanOrEqual(4);
    release();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(list.mock.calls.length - focused).toBeLessThanOrEqual(3);
  });

  it("samples for an observer without a command, once for everyone", async () => {
    const seen = vi.fn();
    const leave = monitor.observe(seen);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen).toHaveBeenCalledWith(rows);
    const stop = monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(list).toHaveBeenCalledTimes(seen.mock.calls.length);
    // The command ending does not end the observer's samples.
    stop();
    const before = seen.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(seen.mock.calls.length).toBeGreaterThan(before);
    leave();
    const calls = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(calls);
  });

  it("reports a failed sample and recovers from it", async () => {
    list.mockRejectedValueOnce("no ps");
    monitor.watch("a", target("npm test"));
    await vi.advanceTimersByTimeAsync(200);
    expect(monitor.get("a")).toMatchObject({ error: "no ps", measured: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(monitor.get("a")?.error).toBeUndefined();
    expect(monitor.get("a")?.measured).toBe(true);
  });
});

it("formats sizes, spans and process names for a narrow list", () => {
  expect([0, 900, 2_048, 5_767_168, 3_221_225_472].map(formatBytes)).toEqual([
    "0 B",
    "900 B",
    "2 KB",
    "5.5 MB",
    "3.0 GB",
  ]);
  expect([340, 42_900, 125_000, 3_720_000].map(formatSpan)).toEqual([
    "0.3s",
    "42s",
    "2m 05s",
    "1h 02m",
  ]);
  expect(processLabel(claudeShell("npm test"))).toBe("zsh");
  expect(processLabel("/opt/bin/node vitest run")).toBe("node vitest run");
});
