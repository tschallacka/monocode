// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserTabsFor } from "../../features/browser/model/browserLinks";
import {
  newSession,
  type Session,
} from "../../features/sessions/model/session";
import { useBrowserLink, type BrowserLinkHost } from "./useBrowserLink";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: native.invoke,
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (
      name: string,
      listener: (event: { payload: unknown }) => void,
    ) => {
      native.listeners.set(name, listener);
      return () => native.listeners.delete(name);
    },
  }),
}));

let root: Root;
let host: { [K in keyof BrowserLinkHost]: ReturnType<typeof vi.fn> };
let sessions: Session[];

const calls = (command: string) =>
  native.invoke.mock.calls
    .filter(([name]) => name === command)
    .map(([, args]) => args);

function Probe({ list }: { list: Session[] }) {
  useBrowserLink(list, host as unknown as BrowserLinkHost);
  return null;
}
async function show(list: Session[]) {
  sessions = list;
  await act(async () => root.render(createElement(Probe, { list })));
}
async function ask(kind: string, sessionId?: string, payload: object = {}) {
  const id = `${kind}-${native.invoke.mock.calls.length}`;
  await act(async () => {
    native.listeners.get("monocode-browser-request")!({
      payload: { id, kind, sessionId, payload },
    });
  });
  await vi.waitFor(() =>
    expect(calls("browser_link_reply").some((r) => r.id === id)).toBe(true),
  );
  return calls("browser_link_reply").find((reply) => reply.id === id);
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.listeners.clear();
  native.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "browser_link_state") return {};
    if (command === "session_list_recent")
      return [
        { id: "mono", cwd: "/m", harness: "claude", title: "M", updatedAt: 9 },
        { id: "one", cwd: "/w", harness: "claude", title: "One", updatedAt: 5 },
      ];
    return null;
  });
  host = {
    open: vi.fn(
      async (id: string) => sessions.find((s) => s.id === id) ?? null,
    ),
    listed: vi.fn((id: string) => id !== "mono"),
    submit: vi.fn(() => true),
    stop: vi.fn(),
    approval: vi.fn(),
    question: vi.fn(),
    questionInteraction: vi.fn(),
    resume: vi.fn(),
    reveal: vi.fn(),
  };
  root = createRoot(document.createElement("div"));
  await show([{ ...newSession("claude", "/w"), id: "one", title: "One" }]);
  await vi.waitFor(() => expect(calls("browser_link_state")).toHaveLength(1));
});
afterEach(() => act(async () => root.unmount()));

const links = (value: object) =>
  act(async () =>
    native.listeners.get("monocode-browser-links")!({ payload: value }),
  );

it("lists chats without the ones that live elsewhere in the app", async () => {
  const reply = await ask("list");
  expect(reply.error).toBeNull();
  expect(reply.result.map((row: { id: string }) => row.id)).toEqual(["one"]);
  expect(calls("browser_link_hosted")).toEqual([{ sessionIds: ["one"] }]);
});

it("publishes an open chat until the browser leaves it", async () => {
  await links({ one: [{ tabId: 3, title: "T", url: "https://a.test" }] });
  expect(browserTabsFor("one")).toHaveLength(1);
  await ask("open", "one");
  expect(calls("browser_link_publish")).toHaveLength(1);
  expect(calls("browser_link_publish")[0]).toMatchObject({
    sessionId: "one",
    update: { full: true },
  });

  // A burst of changes goes out together.
  for (const text of ["H", "He", "Hel"])
    await show([
      { ...sessions[0], blocks: [{ id: "a", role: "assistant", text }] },
    ]);
  await vi.waitFor(() => expect(calls("browser_link_publish")).toHaveLength(2));
  expect(calls("browser_link_publish")[1].update.blocks[0].text).toBe("Hel");

  await links({});
  await show([{ ...sessions[0], title: "Later" }]);
  await new Promise((resolve) => setTimeout(resolve, 130));
  expect(calls("browser_link_publish")).toHaveLength(2);
  expect(browserTabsFor("one")).toBeUndefined();
});

it("passes on messages, answers and stops, and reports refusals", async () => {
  expect((await ask("submit", "one", { text: "Hi" })).error).toBeNull();
  expect(host.submit).toHaveBeenCalledWith("one", "Hi", []);
  await ask("approval", "one", { requestId: 4, decision: "deny" });
  expect(host.approval).toHaveBeenCalledWith("one", 4, "deny");
  await ask("stop", "one");
  expect(host.stop).toHaveBeenCalledWith("one");

  host.submit.mockReturnValue(false);
  expect((await ask("submit", "one", { text: "Hi" })).error).toMatch(
    /could not be sent/,
  );
  expect((await ask("open", "gone")).error).toMatch(/no longer available/);
  // Even by its id a Mono's chat stays out of reach.
  expect((await ask("submit", "mono", { text: "Hi" })).error).toMatch(
    /no longer/,
  );
  expect((await ask("format-disk", "one")).error).toMatch(/does not know/);
});
