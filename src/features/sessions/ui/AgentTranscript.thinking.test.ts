// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Block } from "../model/session";
import { AgentTranscript } from "./AgentTranscript";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../settings/model/sounds", () => ({ playCue: vi.fn() }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValue([]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function render(
  blocks: Block[],
  props: Partial<ComponentProps<typeof AgentTranscript>> = {},
) {
  act(() =>
    root.render(
      createElement(AgentTranscript, { blocks, sessionId: "s1", ...props }),
    ),
  );
}

const command = (id: string, text: string, status = "completed"): Block => ({
  id,
  role: "tool",
  text,
  tool: { kind: "execute", title: text, status },
});

const turn: Block[] = [
  { id: "user", role: "user", text: "Fix it", durationMs: 4_000 },
  {
    id: "r1",
    role: "reasoning",
    text: "The config looks off.\n\nI should read it first.",
  },
  command("c1", "cat config.json"),
  { id: "r2", role: "reasoning", text: "It is missing a key." },
  command("c2", "npm run build"),
  { id: "answer", role: "assistant", text: "Fixed the config." },
];

const thoughts = () => [
  ...container.querySelectorAll<HTMLElement>("[data-thinking]"),
];

it("keeps thinking in the conversation while a finished turn's work folds", () => {
  render(turn);
  expect(thoughts().map((thought) => thought.textContent)).toEqual([
    "The config looks off.I should read it first.",
    "It is missing a key.",
  ]);
  for (const thought of thoughts()) {
    // Same gutter as the answer: not on the work's rail, not behind a toggle.
    expect(
      thought.closest(".zen-fold-rail, .zen-phase-body, button"),
    ).toBeNull();
    expect(thought.className).toContain("px-4");
  }
  expect(container.textContent).not.toContain("npm run build");
  const text = container.textContent!;
  expect(text.indexOf("Worked for")).toBeLessThan(
    text.indexOf("The config looks off."),
  );
  expect(text.indexOf("It is missing a key.")).toBeLessThan(
    text.indexOf("Fixed the config."),
  );
});

it("opens the work around the thinking, in the order it happened", () => {
  render(turn);
  const line = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Worked for"),
  )!;
  act(() => line.click());
  act(() => vi.advanceTimersByTime(1_000));
  const text = container.textContent!;
  const at = [
    "The config looks off.",
    "config.json",
    "It is missing a key.",
    "npm run build",
    "Fixed the config.",
  ].map((part) => text.indexOf(part));
  expect(at.every((index) => index >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  for (const thought of thoughts())
    expect(thought.closest(".zen-fold-rail")).toBeNull();
});

it("streams thinking as text before the first reply", () => {
  render(
    [
      { id: "user", role: "user", text: "Fix it", startedAt: Date.now() },
      { id: "r1", role: "reasoning", text: "Weighing it up", streaming: true },
    ],
    { busy: true },
  );
  expect(thoughts()).toHaveLength(1);
  expect(thoughts()[0].textContent).toContain("Weighing it up");
});

it("opens a running command's process tree and keeps its numbers afterwards", async () => {
  const process = {
    identity: "11:1",
    pid: 11,
    parent: 10,
    sessionId: "s1",
    cwd: "/repo",
    command: "/bin/zsh -lc npm run build",
    cpuPercent: 1,
    memoryBytes: 1_048_576,
    agent: false,
    startedAtMs: Date.now(),
    cpuTimeMs: 40,
    threads: 1,
    diskReadBytes: 0,
    diskWrittenBytes: 2_048,
  };
  invoke.mockImplementation(async (name: string) =>
    name === "resource_processes"
      ? [
          process,
          {
            ...process,
            identity: "12:1",
            pid: 12,
            parent: 11,
            command: "node vite build",
            cpuPercent: 149,
            memoryBytes: 209_715_200,
            threads: 11,
          },
        ]
      : [],
  );
  const running = (status: string): Block[] => [
    { id: "user", role: "user", text: "Build", startedAt: Date.now() },
    command("build", "npm run build", status),
  ];
  render(running("in_progress"), { busy: true });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  const gauge = () =>
    container.querySelector<HTMLButtonElement>(
      '[aria-label="Process stats for npm run build"]',
    )!;
  await act(async () => gauge().click());
  const panel = () => document.querySelector('[role="dialog"]')!.textContent!;
  expect(panel()).toContain("150%");
  expect(panel()).toContain("201 MB");
  expect(panel()).toContain("12 threads");
  expect(panel()).toContain("4 KB written");
  expect(
    [...document.querySelectorAll<HTMLElement>("[data-process]")].map((row) => [
      row.dataset.process,
      row.style.paddingLeft,
    ]),
  ).toEqual([
    ["11", "0px"],
    ["12", "12px"],
  ]);

  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  render(running("completed"), { busy: true });
  expect(panel()).toContain("Peak memory201 MB");
  expect(panel()).toContain("Last seen running");
  const calls = invoke.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(invoke.mock.calls.length).toBe(calls);
});

it("has no stats to offer for commands from before this window opened", () => {
  render([
    { id: "user", role: "user", text: "Build" },
    command("old", "npm run lint"),
  ]);
  expect(container.textContent).toContain("npm run lint");
  expect(container.querySelector('[aria-label^="Process stats"]')).toBeNull();
});
