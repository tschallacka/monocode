import type {
  BrowserChatUpdate,
  BrowserChatMeta,
} from "../../src/features/browser/model/browserChat";
import type { SharedTab } from "../../src/features/browser/model/browserLinks";
import type { PageContext } from "../../src/features/browser/model/pageContext";
import { AppLink, type AppMessage } from "./appLink";
import { Commands, type Access } from "./commands";
import {
  isPage,
  type FromPanel,
  type PanelState,
  type ToPanel,
} from "./messages";
import type { Picked } from "./page";
import { askPage } from "./tab";

const STATE = "windows";
const RESUME = "resumeWindows";
const RELOADED_FOR = "reloadedFor";
/** How long after a turn the debugging notice stays, in case another follows. */
const RELEASE_MS = 4_000;
const MAX_CONTEXTS = 12;

/** What one browser window's side panel is working with. */
type WindowState = {
  chat?: { id: string; title: string };
  /** Tabs the chat's agent may use, the last shared at the end. */
  tabs: number[];
  /** Of those, the ones the agent opened. */
  opened: number[];
  current?: number;
  contexts: PageContext[];
  stopped?: boolean;
  notice?: string;
};

const windows = new Map<number, WindowState>();
const panels = new Map<number, Set<chrome.runtime.Port>>();
const busy = new Map<string, boolean>();
const releases = new Map<string, ReturnType<typeof setTimeout>>();
let epoch = 0;

const commands = new Commands(() => /Mac/.test(navigator.userAgent));
const app = new AppLink({
  wanted: () =>
    [...panels.values()].some((ports) => ports.size) ||
    [...windows.values()].some((state) => state.chat),
  changed: () => {
    // Without the app no agent is using a tab.
    if (app.connection !== "online")
      void commands.release([...windows.values()].flatMap((one) => one.tabs));
    void showAll();
  },
  message: (message) => void receive(message),
});

/** Waits until what an earlier run of this worker knew is loaded again. */
const ready = (async () => {
  const [kept, resumed] = await Promise.all([
    chrome.storage.session.get(STATE),
    chrome.storage.local.get(RESUME),
  ]);
  const saved = (kept[STATE] ?? resumed[RESUME]) as
    [number, WindowState][] | undefined;
  for (const [id, state] of saved ?? []) {
    // The window may have closed while nobody was watching.
    if (await chrome.windows.get(id).catch(() => undefined))
      windows.set(id, state);
  }
  await chrome.storage.local.remove(RESUME);
  app.ensure();
})();

function stateOf(windowId: number): WindowState {
  let state = windows.get(windowId);
  if (!state) {
    state = { tabs: [], opened: [], contexts: [] };
    windows.set(windowId, state);
  }
  return state;
}

function save() {
  void chrome.storage.session.set({ [STATE]: [...windows] });
}

async function describeTabs(ids: readonly number[]): Promise<SharedTab[]> {
  const tabs = await Promise.all(
    ids.map((id) => chrome.tabs.get(id).catch(() => undefined)),
  );
  return tabs.flatMap((tab) =>
    tab?.id === undefined
      ? []
      : [{ tabId: tab.id, title: tab.title ?? "", url: tab.url ?? "" }],
  );
}

function toPanels(windowId: number, message: ToPanel) {
  for (const port of panels.get(windowId) ?? []) port.postMessage(message);
}

async function show(windowId: number) {
  if (!panels.get(windowId)?.size) return;
  const state = stateOf(windowId);
  const shared = await describeTabs(state.tabs);
  const panel: PanelState = {
    connection: app.connection,
    epoch,
    chat: state.chat,
    shared,
    contexts: state.contexts,
    notice: state.notice,
  };
  toPanels(windowId, { type: "state", state: panel });
}

async function showAll() {
  await Promise.all([...panels.keys()].map(show));
}

let linksSent: Promise<void> = Promise.resolve();

/**
 * Tells the app which chats are open here and which tabs they may use. One at
 * a time, so an older answer never replaces a newer one.
 */
function sendLinks(): Promise<void> {
  linksSent = linksSent.then(async () => {
    const links = [];
    for (const state of windows.values())
      if (state.chat)
        links.push({
          sessionId: state.chat.id,
          tabs: await describeTabs(state.tabs),
        });
    app.send({ type: "links", links });
  });
  return linksSent;
}

/** After any change to a window: remember it, show it, tell the app. */
async function changed(windowId: number) {
  save();
  await Promise.all([show(windowId), sendLinks()]);
}

async function receive(message: AppMessage) {
  await ready;
  switch (message.type) {
    case "hello":
      if (await updateSelf(message.build as string | null)) return;
      epoch += 1;
      await sendLinks();
      await showAll();
      return;
    case "chat": {
      const sessionId = message.sessionId as string;
      const update = message.update as BrowserChatUpdate;
      if (update.meta) noteMeta(sessionId, update.meta);
      for (const [windowId, state] of windows)
        if (state.chat?.id === sessionId)
          toPanels(windowId, { type: "chat", sessionId, update });
      return;
    }
    case "command": {
      const answer = { type: "result", id: message.id };
      try {
        const result = await commands.run(
          message.action as string,
          (message.input ?? {}) as Record<string, unknown>,
          accessFor(message.sessionId as string),
        );
        app.send({ ...answer, ok: true, result: result ?? {} });
      } catch (error) {
        app.send({ ...answer, ok: false, error: textOf(error) });
      }
    }
  }
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** MonoCode rewrote the extension's files; only a reload runs the new ones. */
async function updateSelf(build: string | null): Promise<boolean> {
  if (!build || build === __EXTENSION_BUILD__) return false;
  const kept = await chrome.storage.local.get(RELOADED_FOR);
  if (kept[RELOADED_FOR] === build) return false;
  await chrome.storage.local.set({
    [RELOADED_FOR]: build,
    [RESUME]: [...windows],
  });
  chrome.runtime.reload();
  return true;
}

function noteMeta(sessionId: string, meta: BrowserChatMeta) {
  for (const [windowId, state] of windows)
    if (state.chat?.id === sessionId && state.chat.title !== meta.title) {
      state.chat.title = meta.title;
      save();
      void show(windowId);
    }
  const was = busy.get(sessionId);
  busy.set(sessionId, meta.busy);
  clearTimeout(releases.get(sessionId));
  if (was !== false && !meta.busy)
    releases.set(
      sessionId,
      setTimeout(() => void release(sessionId), RELEASE_MS),
    );
}

function linked(sessionId: string): [number, WindowState][] {
  return [...windows].filter(([, state]) => state.chat?.id === sessionId);
}

/** Lets go of a chat's tabs, except where another chat is using one. */
async function release(sessionId: string) {
  const others = new Set(
    [...windows.values()]
      .filter((state) => state.chat && state.chat.id !== sessionId)
      .filter((state) => busy.get(state.chat!.id))
      .flatMap((state) => state.tabs),
  );
  await commands.release(
    linked(sessionId)
      .flatMap(([, state]) => state.tabs)
      .filter((id) => !others.has(id)),
  );
}

function accessFor(sessionId: string): Access {
  const states = () => linked(sessionId).map(([, state]) => state);
  return {
    shared: () => describeTabs(states().flatMap((state) => state.tabs)),
    current: () => {
      for (const state of states()) {
        if (state.current !== undefined && state.tabs.includes(state.current))
          return state.current;
        if (state.tabs.length) return state.tabs[state.tabs.length - 1];
      }
      return undefined;
    },
    used: (tabId) => {
      for (const state of states())
        if (state.tabs.includes(tabId)) state.current = tabId;
      save();
    },
    open: async (url) => {
      const [entry] = linked(sessionId);
      if (!entry)
        throw new Error("This chat is no longer open in the browser.");
      const [windowId, state] = entry;
      const tab = await chrome.tabs.create({ url, windowId, active: true });
      state.tabs.push(tab.id!);
      state.opened.push(tab.id!);
      state.current = tab.id;
      await changed(windowId);
      return tab.id!;
    },
    opened: (tabId) => states().some((state) => state.opened.includes(tabId)),
    stopped: () => states().some((state) => state.stopped),
  };
}

async function share(windowId: number, tabId: number, on: boolean) {
  const state = stateOf(windowId);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  state.tabs = state.tabs.filter((id) => id !== tabId);
  if (on && isPage(tab?.url)) {
    state.tabs.push(tabId);
    state.current = tabId;
    state.stopped = false;
  } else {
    if (state.current === tabId) state.current = undefined;
    await commands.release([tabId]);
  }
  await changed(windowId);
}

async function leave(windowId: number) {
  const state = stateOf(windowId);
  const chat = state.chat;
  if (chat) await release(chat.id);
  state.chat = undefined;
  state.tabs = [];
  state.opened = [];
  state.current = undefined;
  state.stopped = false;
  state.notice = undefined;
  if (chat && !linked(chat.id).length) busy.delete(chat.id);
}

async function fromPanel(
  windowId: number,
  port: chrome.runtime.Port,
  message: FromPanel,
) {
  await ready;
  const state = stateOf(windowId);
  switch (message.type) {
    case "request": {
      const { id, kind, sessionId, payload } = message;
      // Writing again is the user's go-ahead after they stopped the browser.
      if (kind === "submit") {
        state.stopped = false;
        state.notice = undefined;
        if (message.shareTab !== undefined)
          await share(windowId, message.shareTab, true);
      }
      // The app answers for the links it knows, so those go first.
      await linksSent;
      let reply: ToPanel;
      try {
        const result = await app.request(kind, sessionId, payload);
        reply = { type: "reply", id, ok: true, result };
      } catch (error) {
        reply = { type: "reply", id, ok: false, error: textOf(error) };
      }
      if (panels.get(windowId)?.has(port)) port.postMessage(reply);
      return;
    }
    case "choose":
      if (state.chat?.id !== message.id) await leave(windowId);
      state.chat = { id: message.id, title: message.title };
      return changed(windowId);
    case "leave":
      await leave(windowId);
      return changed(windowId);
    case "share":
      return share(windowId, message.tabId, message.on);
    case "dropContext":
      state.contexts = state.contexts.filter((item) => item.id !== message.id);
      return changed(windowId);
    case "clearContexts":
      state.contexts = [];
      return changed(windowId);
    case "dismissNotice":
      state.notice = undefined;
      return changed(windowId);
    case "launch":
      app.send({ type: "launch" });
      return;
    case "retry":
      app.ensure();
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const windowId = Number(/^panel:(\d+)$/.exec(port.name)?.[1]);
  if (!windowId) return;
  const ports = panels.get(windowId) ?? new Set();
  panels.set(windowId, ports.add(port));
  port.onMessage.addListener((message: FromPanel) => {
    void fromPanel(windowId, port, message);
  });
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (!ports.size) panels.delete(windowId);
    app.releaseUnused();
  });
  void ready.then(() => {
    app.ensure();
    return show(windowId);
  });
});

async function pick(
  info: chrome.contextMenus.Info,
  tab: chrome.tabs.Tab,
): Promise<PageContext | undefined> {
  const selection = info.menuItemId === "selection";
  const picked = (await askPage(
    tab.id!,
    { type: "picked", selection },
    info.frameId ?? 0,
  ).catch(() => null)) as Picked | null;
  const text = selection
    ? picked?.selection || info.selectionText
    : picked?.text;
  if (selection ? !text : !picked) return undefined;
  return {
    id: crypto.randomUUID(),
    kind: selection ? "selection" : "element",
    tabId: tab.id,
    url: tab.url ?? info.pageUrl ?? "",
    title: tab.title ?? "",
    text,
    ...(picked
      ? {
          path: picked.path,
          // Enough for the message; a whole page would only fill the storage.
          ...(selection ? {} : { html: picked.html.slice(0, 20_000) }),
          ...(picked.frameUrl ? { frameUrl: picked.frameUrl } : {}),
        }
      : {}),
  };
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id === undefined || tab.windowId === undefined) return;
  const { id: tabId, windowId } = tab;
  // First and without waiting: only the click itself may open the panel.
  void chrome.sidePanel.open({ windowId }).catch(() => {});
  void (async () => {
    await ready;
    const context = await pick(info, tab);
    const state = stateOf(windowId);
    if (context) {
      state.contexts = [...state.contexts, context].slice(-MAX_CONTEXTS);
      state.notice = undefined;
    } else
      state.notice =
        "That element could not be read. Reload the page and try again.";
    await share(windowId, tabId, true);
    toPanels(windowId, { type: "focus" });
  })();
});

function addMenus() {
  const documentUrlPatterns = ["http://*/*", "https://*/*"];
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({
      id: "selection",
      title: "Send selection to MonoCode chat",
      contexts: ["selection"],
      documentUrlPatterns,
    });
    chrome.contextMenus.create({
      id: "element",
      title: "Send element to MonoCode chat",
      contexts: [
        "page",
        "frame",
        "link",
        "editable",
        "image",
        "video",
        "audio",
      ],
      documentUrlPatterns,
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  addMenus();
  void (async () => {
    for (const tab of await chrome.tabs.query({}))
      if (tab.id !== undefined && isPage(tab.url) && tab.status !== "unloaded")
        void chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ["content.js"],
          })
          .catch(() => {});
  })();
});
chrome.runtime.onStartup.addListener(addMenus);
void chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== undefined)
    commands.known(source.tabId)?.event(method, params ?? {});
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  commands.known(source.tabId)?.detached();
  if (reason !== "canceled_by_user") return;
  void ready.then(() => {
    for (const [windowId, state] of windows) {
      if (!state.tabs.includes(source.tabId!)) continue;
      state.stopped = true;
      state.notice =
        "You stopped browser control. Your next message here allows it again.";
      void changed(windowId);
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.title && !change.url) return;
  void ready.then(() => {
    for (const [windowId, state] of windows)
      if (state.tabs.includes(tabId)) void changed(windowId);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  commands.forget(tabId);
  void ready.then(() => {
    for (const [windowId, state] of windows) {
      if (!state.tabs.includes(tabId)) continue;
      state.tabs = state.tabs.filter((id) => id !== tabId);
      state.opened = state.opened.filter((id) => id !== tabId);
      if (state.current === tabId) state.current = undefined;
      void changed(windowId);
    }
  });
});
chrome.windows.onRemoved.addListener((windowId) => {
  void ready.then(async () => {
    if (!windows.delete(windowId)) return;
    save();
    await sendLinks();
    app.releaseUnused();
  });
});
