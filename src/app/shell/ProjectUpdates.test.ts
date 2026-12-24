// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  saveProjectGroupAssignments,
  saveProjectGroups,
} from "../../features/projects/model/projectGroups";
import {
  loadProjectUpdates,
  noteProjectUpdate,
  noteUnreadReply,
} from "../../features/projects/model/projectUpdates";
import {
  loadProjectRailOrder,
  saveProjectRailOrder,
} from "../../features/projects/model/recents";
import { saveSortProjectsByUpdate } from "../../features/settings/model/displayPrefs";
import { Sidebar } from "./Sidebar";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => null),
  convertFileSrc: (path: string) => path,
}));
vi.mock("../../features/source-control/hooks/useProjectDiffStats", () => ({
  useProjectDiffStats: () => null,
}));
vi.mock("../../features/source-control/hooks/useGitFileStatuses", () => ({
  useGitFileStatuses: () => ({ files: new Map(), dirs: new Map() }),
}));
vi.mock("./SidebarUpdate", () => ({ SidebarUpdateFooter: () => null }));

const paths = ["/work/alpha", "/work/beta", "/work/gamma"];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  saveProjectRailOrder(paths);
  paths.forEach((path, index) => noteProjectUpdate(path, 30 - index));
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

function render(busy: string[] = []) {
  act(() =>
    root.render(
      createElement(Sidebar, {
        cwd: "/work/alpha",
        open: true,
        projectRailOpen: true,
        recents: paths.map((path) => ({ path, openedAt: 1 })),
        onSelectProject: vi.fn(),
        onOpenProject: vi.fn(),
        sessions: ["one", "two"].map((id) => ({
          id,
          cwd: "/work/alpha",
          harness: "codex" as const,
          model: "",
          runtimeMode: "supervised" as const,
          title: id,
          createdAt: 1,
          updatedAt: 1,
        })),
        busySessionIds: new Set(busy),
        approvalSessionIds: new Set<string>(),
        activeSessionId: "one",
        unseenFinishedIds: new Set<string>(),
        status: "idle",
        pending: false,
        tab: "sessions",
        filesSearchOpen: false,
        onSelectSession: vi.fn(),
        onOpenFile: vi.fn(),
        onTabChange: vi.fn(),
        onFilesSearchOpenChange: vi.fn(),
      }),
    ),
  );
}

const rail = () =>
  container.querySelector<HTMLElement>('nav[aria-label="Projects"]')!;
const rows = () =>
  [...rail().querySelectorAll<HTMLElement>(".project-reorder-item")].filter(
    (row) => row.querySelector(".project-card-logo"),
  );
const label = (row: Element) =>
  row.querySelector("button")!.getAttribute("aria-label");
const names = () => rows().map((row) => label(row)!.split(",")[0]);
const badge = (within: Element) =>
  within.querySelector("[data-unread]")?.textContent;

it("moves a project up when it gets an update, and marks what is unread", () => {
  render();
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
  act(() => {
    noteProjectUpdate("/work/gamma", 99);
    noteUnreadReply("g", "/work/gamma");
    noteUnreadReply("g", "/work/gamma");
  });
  expect(names()).toEqual(["gamma", "alpha", "beta"]);
  expect(label(rows()[0])).toBe("gamma, 2 new replies");
  expect(badge(rows()[0])).toBe("2");
  expect(rows()[0].className).not.toContain("opacity-65");
  expect(badge(rows()[2])).toBeUndefined();
  // The order you dragged them in is kept for when sorting is turned off.
  expect(loadProjectRailOrder()).toEqual(paths);
  act(() => saveSortProjectsByUpdate(false));
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
});

it("does not swap rows under a moving pointer", () => {
  render();
  const move = () =>
    act(() => {
      rows()[0].dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true }),
      );
    });
  move();
  act(() => noteProjectUpdate("/work/gamma", 99));
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
  act(() => vi.advanceTimersByTime(1_000));
  move();
  act(() => vi.advanceTimersByTime(1_000));
  expect(names()).toEqual(["alpha", "beta", "gamma"]);
  // Left there, it does not hold the list forever.
  act(() => vi.advanceTimersByTime(1_000));
  expect(names()).toEqual(["gamma", "alpha", "beta"]);
});

it("marks the unread session in its project, also after a restart", () => {
  noteUnreadReply("two", "/work/alpha");
  const card = (id: string) =>
    container.querySelector(`[data-session-card="${id}"]`)!;
  render();
  expect(badge(card("two"))).toBe("1");
  expect(card("two").textContent).toContain("Done");
  expect(badge(card("one"))).toBeUndefined();
  // At work again it is not done, but what it said is still unread.
  render(["two"]);
  expect(card("two").textContent).toContain("Working");
  expect(badge(card("two"))).toBe("1");
});

it("adds up what a closed group hides", () => {
  saveProjectGroups([
    { id: "g", name: "Clients", collapsed: true, colorIndex: 1 },
  ]);
  saveProjectGroupAssignments({ "/work/beta": "g", "/work/gamma": "g" });
  noteUnreadReply("b", "/work/beta");
  noteUnreadReply("g", "/work/gamma");
  render();
  const group = rail().querySelector('[data-project-group="g"]')!;
  expect(badge(group)).toBe("2");
  expect(label(group)).toBe("Clients, 2 projects, 2 new replies");
});

it("marks a project as read from its menu", async () => {
  noteUnreadReply("b", "/work/beta");
  render();
  const open = async (index: number) => {
    await act(async () => {
      rows()[index].dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
    return [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === "Mark as read");
  };
  expect(await open(0)).toBeUndefined();
  const item = await open(1);
  await act(async () => item!.click());
  expect(loadProjectUpdates().unread).toEqual({});
  expect(badge(rows()[1])).toBeUndefined();
});
