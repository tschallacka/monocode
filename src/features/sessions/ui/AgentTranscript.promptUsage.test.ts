// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OwnedProcess } from "../../../platform/tauri/resources";
import { commandStats } from "../model/commandStats";
import { promptUsage, type UsagePoint } from "../model/promptUsage";
import type { Block } from "../model/session";

const invoke = vi.hoisted(() => vi.fn());
const prefs = vi.hoisted(() => ({ foldWork: true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../settings/model/sounds", () => ({ playCue: vi.fn() }));
vi.mock("../../settings/model/displayPrefs", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../settings/model/displayPrefs")
  >()),
  useFoldWork: () => prefs.foldWork,
}));

const { AgentTranscript } = await import("./AgentTranscript");
const { graphLine } = await import("./PromptUsageGraphs");

const MB = 1024 * 1024;
const START = 1_000_000;
let container: HTMLDivElement;
let root: Root;
let send: (processes: OwnedProcess[]) => void;

const blocks: Block[] = [
  { id: "u0", role: "user", text: "Before", durationMs: 4_000 },
  { id: "a0", role: "assistant", text: "Done." },
  { id: "u1", role: "user", text: "Fix it", startedAt: START },
  {
    id: "c1",
    role: "tool",
    text: "npm test",
    tool: { kind: "execute", title: "npm test", status: "in_progress" },
  },
];

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  invoke.mockReset().mockResolvedValue([]);
  prefs.foldWork = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(commandStats, "observe").mockImplementation((observer) => {
    send = observer;
    return () => {};
  });
  promptUsage.follow(["s1"]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  promptUsage.follow([]);
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(props: Partial<ComponentProps<typeof AgentTranscript>> = {}) {
  act(() =>
    root.render(
      createElement(AgentTranscript, {
        blocks,
        sessionId: "s1",
        busy: true,
        ...props,
      }),
    ),
  );
}

/** Two seconds in which the agent used this much. */
function sample(cpuTimeMs: number, memoryBytes: number) {
  act(() => {
    vi.advanceTimersByTime(2_000);
    send([
      {
        pid: 1,
        parent: 0,
        command: "claude",
        identity: "1:1",
        sessionId: "s1",
        cwd: "/repo",
        cpuPercent: 0,
        memoryBytes,
        agent: true,
        startedAtMs: 1,
        cpuTimeMs,
        diskReadBytes: 0,
        diskWrittenBytes: 0,
      },
    ]);
  });
}

const graphs = () => [
  ...container.querySelectorAll<HTMLElement>("[data-prompt-usage]"),
];

it("draws what a running prompt uses under its status line, as it goes", () => {
  render();
  sample(0, 100 * MB);
  sample(3_000, 400 * MB);
  expect(graphs()).toHaveLength(0);
  sample(3_500, 200 * MB);
  expect(graphs()).toHaveLength(1);
  const [cpu, memory, processes, disk] = [...graphs()[0].children].map(
    (tile) => tile.textContent,
  );
  expect(cpu).toBe("CPU25%peak 150%");
  expect(memory).toBe("Memory200 MBpeak 400 MB");
  expect(processes).toBe("Processes1peak 1");
  expect(disk).toContain("Disk0");
  sample(5_500, 300 * MB);
  expect(graphs()[0].children[0].textContent).toBe("CPU100%peak 150%");
});

it("reads every graph at the moment you point at", () => {
  render();
  sample(0, 0);
  sample(3_000, 400 * MB);
  sample(3_500, 200 * MB);
  const memory = graphs()[0].children[1] as HTMLElement;
  vi.spyOn(memory, "getBoundingClientRect").mockReturnValue({
    left: 100,
    width: 100,
  } as DOMRect);
  act(() => {
    memory.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 110 }),
    );
  });
  expect(graphs()[0].children[0].textContent).toBe("CPU150%at 4.0s");
  expect(memory.textContent).toBe("Memory400 MBat 4.0s");
});

it.each<[string, () => Partial<ComponentProps<typeof AgentTranscript>>]>([
  [
    "with the work kept open",
    () => {
      prefs.foldWork = false;
      return {};
    },
  ],
  ["in Mono's inline work", () => ({ inlineWork: true })],
  ["for a session that runs nothing", () => ({ sessionId: "s2" })],
  ["once the prompt has ended", () => ({ busy: false })],
])("shows no graphs %s", (_, props) => {
  const given = props();
  render(given);
  sample(0, 0);
  sample(1_000, MB);
  sample(2_000, MB);
  expect(graphs()).toHaveLength(0);
});

it("leaves out what an earlier prompt used", () => {
  render({
    blocks: blocks.map((block) =>
      block.id === "u1" ? { ...block, startedAt: START + 5_000 } : block,
    ),
  });
  sample(0, 0);
  sample(8_000, 900 * MB);
  sample(8_100, 100 * MB);
  expect(graphs()).toHaveLength(0);
  sample(8_200, 100 * MB);
  expect(graphs()[0].children[1].textContent).toBe("Memory100 MBpeak 100 MB");
});

it("scales a graph to its peak, but never makes idling look like work", () => {
  const point = (at: number, cpuPercent: number): UsagePoint => ({
    at,
    cpuPercent,
    memoryBytes: 0,
    processes: 1,
    diskBytesPerSecond: 0,
  });
  const cpu = (entry: UsagePoint) => entry.cpuPercent;
  expect(
    graphLine([point(0, 0), point(1, 200), point(4, 100)], cpu, 100),
  ).toEqual([
    { x: 0, y: 28 },
    { x: 25, y: 0 },
    { x: 100, y: 14 },
  ]);
  expect(graphLine([point(0, 1), point(1, 1)], cpu, 100)[1].y).toBeGreaterThan(
    27,
  );
});
