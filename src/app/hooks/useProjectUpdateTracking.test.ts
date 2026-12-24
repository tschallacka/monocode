// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProjectUpdates } from "../../features/projects/model/projectUpdates";
import {
  deleteSession,
  setSessionArchived,
} from "../../features/sessions/data/sessionStore";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import { useProjectUpdateTracking } from "./useProjectUpdateTracking";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

type Input = Parameters<typeof useProjectUpdateTracking>[0];

let root: Root;
let input: Input;

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  ...newSession("claude", "/work/one"),
  id,
  cwd: "/work/one",
  ...extra,
});

function Probe({ value }: { value: Input }) {
  useProjectUpdateTracking(value);
  return null;
}

async function render(change: Partial<Input> = {}) {
  input = { ...input, ...change };
  await act(async () => root.render(createElement(Probe, { value: input })));
}

/** The session works, then finishes. */
async function finish(id: string, change: Partial<Input> = {}) {
  await render({ busySessionIds: new Set([id]) });
  await render({ busySessionIds: new Set(), ...change });
}

const counts = () =>
  Object.fromEntries(
    Object.entries(loadProjectUpdates().unread).map(([id, { count }]) => [
      id,
      count,
    ]),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
  localStorage.clear();
  invoke.mockReset().mockResolvedValue([]);
  root = createRoot(document.createElement("div"));
  input = {
    sessions: [session("a"), session("b", { cwd: "/work/two" })],
    busySessionIds: new Set(),
    waitingSessionIds: new Set(),
    activeSessionId: "a",
    ownedElsewhereIds: new Set(),
    recents: [],
  };
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("marks a reply that finished elsewhere, until its session is opened", async () => {
  await finish("b");
  await finish("b");
  expect(counts()).toEqual({ b: 2 });
  expect(loadProjectUpdates().updatedAt).toEqual({ "/work/two": 1_000 });
  await render({ activeSessionId: "b" });
  expect(counts()).toEqual({});
  // Reading is not an update.
  expect(loadProjectUpdates().updatedAt).toEqual({ "/work/two": 1_000 });
});

it("moves the project of a reply you watched, without marking it", async () => {
  await finish("a");
  await finish("b", { shownSessionId: "b" });
  expect(counts()).toEqual({});
  expect(Object.keys(loadProjectUpdates().updatedAt)).toEqual([
    "/work/one",
    "/work/two",
  ]);
});

it("counts a question as an update, but not as a reply", async () => {
  await render({ busySessionIds: new Set(["b"]) });
  expect(loadProjectUpdates().updatedAt).toEqual({});
  await render({ waitingSessionIds: new Set(["b"]) });
  expect(loadProjectUpdates().updatedAt).toEqual({ "/work/two": 1_000 });
  expect(counts()).toEqual({});
});

it("leaves out sessions the project does not list", async () => {
  await render({
    sessions: [
      session("mono"),
      session("worker", { orchestrationLeadId: "a" }),
      session("habit", { ephemeral: true }),
      session("hidden", { cwd: "/work/two", sidebarHidden: true }),
    ],
    ownedElsewhereIds: new Set(["mono"]),
  });
  for (const id of ["mono", "worker", "habit", "gone"]) await finish(id);
  expect(loadProjectUpdates().updatedAt).toEqual({});
  await finish("hidden");
  expect(loadProjectUpdates().updatedAt).toEqual({ "/work/two": 1_000 });
  expect(counts()).toEqual({});
});

it("forgets the unread replies of a session that is archived or deleted", async () => {
  await finish("b");
  await act(() => setSessionArchived("b", false));
  expect(counts()).toEqual({ b: 1 });
  await act(() => setSessionArchived("b", true));
  expect(counts()).toEqual({});
  await finish("b");
  await act(() => deleteSession("b"));
  expect(counts()).toEqual({});
});

it("starts known projects from their saved sessions, once", async () => {
  invoke.mockImplementation(async (command: string, args: { cwd: string }) => {
    if (command !== "session_list_by_project") return null;
    if (args.cwd === "/work/broken") throw new Error("locked");
    if (args.cwd !== "/work/two") return [];
    const row = { ...session("x"), createdAt: 1 };
    return [
      { ...row, updatedAt: 300 },
      { ...row, id: "y", updatedAt: 700 },
      { ...row, id: "z", updatedAt: 900, sidebarHidden: true },
    ];
  });
  const recents = ["/work/two", "/work/empty", "/work/broken"].map((path) => ({
    path,
    openedAt: 50,
  }));
  await render({ recents });
  expect(loadProjectUpdates().updatedAt).toEqual({
    "/work/two": 700,
    "/work/empty": 50,
  });
  invoke.mockClear();
  // Opening a project gives it a new `openedAt`, which is no update.
  await render({
    recents: recents.slice(0, 2).map((item) => ({ ...item, openedAt: 999 })),
  });
  expect(invoke).not.toHaveBeenCalled();
  expect(loadProjectUpdates().updatedAt["/work/empty"]).toBe(50);
});
