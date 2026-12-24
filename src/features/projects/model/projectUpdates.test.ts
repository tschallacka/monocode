import { beforeEach, expect, it, vi } from "vitest";
import { saveSortProjectsByUpdate } from "../../settings/model/displayPrefs";
import {
  byLatestUpdate,
  forgetProjectUpdates,
  loadProjectUpdates,
  markProjectRead,
  markSessionRead,
  noteProjectUpdate,
  noteUnreadReply,
  rebaseProjectUpdates,
  seedProjectUpdates,
  unreadByProject,
} from "./projectUpdates";
import {
  projectRailItems,
  savePinnedProjects,
  saveProjectRailOrder,
} from "./recents";

let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});

const unread = (path: string) =>
  unreadByProject(loadProjectUpdates()).get(path) ?? 0;

it("adds up unread replies per project until each session is read", () => {
  noteUnreadReply("a", "/work/one");
  noteUnreadReply("a", "/work/one");
  noteUnreadReply("b", "/work/one");
  noteUnreadReply("c", "/work/two");
  expect(unread("/work/one")).toBe(3);
  markSessionRead("a");
  expect(unread("/work/one")).toBe(1);
  expect(unread("/work/two")).toBe(1);
  markProjectRead("/work/one");
  expect(unread("/work/one")).toBe(0);
  expect(unread("/work/two")).toBe(1);
});

it("keeps the unread replies in storage, and shrugs at a broken value", () => {
  noteUnreadReply("a", "/work/one");
  const [[key, saved]] = [...stored];
  stored.set(key, "{broken");
  expect(loadProjectUpdates().unread).toEqual({});
  // What another window, or the last run, left behind.
  stored.set(key, saved);
  expect(unread("/work/one")).toBe(1);
  stored.set(
    key,
    '{"updatedAt":{"/x":"soon"},"unread":{"a":{"project":"/x","count":-1}}}',
  );
  expect(loadProjectUpdates()).toEqual({ updatedAt: {}, unread: {} });
});

it("hands out the same object until something changes", () => {
  noteUnreadReply("a", "/work/one");
  const before = loadProjectUpdates();
  markSessionRead("other");
  noteProjectUpdate("~", 5);
  expect(loadProjectUpdates()).toBe(before);
  noteProjectUpdate("/work/one", 5);
  expect(loadProjectUpdates()).not.toBe(before);
});

it("never moves a project's latest update back", () => {
  noteProjectUpdate("/work/one", 50);
  noteProjectUpdate("/work/one", 20);
  seedProjectUpdates(
    new Map([
      ["/work/one", 90],
      ["/work/two", 10],
    ]),
  );
  expect(loadProjectUpdates().updatedAt).toEqual({
    "/work/one": 50,
    "/work/two": 10,
  });
});

it("follows a renamed project and forgets a removed one", () => {
  noteProjectUpdate("/work/one", 50);
  noteUnreadReply("a", "/work/one");
  rebaseProjectUpdates("/work/one", "/work/renamed");
  expect(loadProjectUpdates()).toEqual({
    updatedAt: { "/work/renamed": 50 },
    unread: { a: { project: "/work/renamed", count: 1 } },
  });
  forgetProjectUpdates("/work/renamed");
  expect(loadProjectUpdates()).toEqual({ updatedAt: {}, unread: {} });
});

it("puts the latest update first, and the unknown by when they opened", () => {
  const project = (path: string, openedAt: number) => ({ path, openedAt });
  expect(
    byLatestUpdate(
      [
        project("/a", 99),
        project("/b", 1),
        project("/c", 20),
        project("/d", 2),
      ],
      { "/a": 5, "/b": 30, "/d": 5 },
    ).map((item) => item.path),
  ).toEqual(["/b", "/c", "/a", "/d"]);
});

it("orders projects by update, leaving pinned ones and a manual order alone", () => {
  const recents = ["/work/a", "/work/b", "/work/c", "/work/d"].map((path) => ({
    path,
    openedAt: 1,
  }));
  const order = () =>
    projectRailItems(recents, "/work/a").map((item) => item.path);
  saveProjectRailOrder(["/work/d", "/work/a", "/work/b", "/work/c"]);
  savePinnedProjects(["/work/a", "/work/d"]);
  noteProjectUpdate("/work/a", 40);
  noteProjectUpdate("/work/b", 20);
  noteProjectUpdate("/work/c", 30);
  noteProjectUpdate("/work/d", 10);
  expect(order()).toEqual(["/work/d", "/work/a", "/work/c", "/work/b"]);
  saveSortProjectsByUpdate(false);
  expect(order()).toEqual(["/work/d", "/work/a", "/work/b", "/work/c"]);
});
