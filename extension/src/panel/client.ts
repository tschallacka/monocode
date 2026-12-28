import type { FromPanel, PanelState, ToPanel } from "../messages";

type Waiting = { resolve(value: unknown): void; reject(error: Error): void };
type ChatMessage = Extract<ToPanel, { type: "chat" }>;

const CONNECTING: PanelState = {
  connection: "connecting",
  epoch: 0,
  shared: [],
  contexts: [],
};

/** The panel's line to the background script, which holds all the state. */
class PanelClient {
  state = CONNECTING;
  windowId = 0;
  private port: chrome.runtime.Port | undefined;
  private waiting = new Map<number, Waiting>();
  private nextId = 1;
  private listeners = new Set<() => void>();
  private chatListeners = new Set<(message: ChatMessage) => void>();
  private focusListeners = new Set<() => void>();

  async start() {
    this.windowId = (await chrome.windows.getCurrent()).id;
    this.connect();
  }

  private connect() {
    const port = chrome.runtime.connect({ name: `panel:${this.windowId}` });
    this.port = port;
    port.onMessage.addListener((message: ToPanel) => this.receive(message));
    port.onDisconnect.addListener(() => {
      // The browser stopped the background script. Connecting starts it again.
      for (const { reject } of this.waiting.values())
        reject(new Error("The connection was interrupted. Try again."));
      this.waiting.clear();
      setTimeout(() => this.connect(), 250);
    });
  }

  private receive(message: ToPanel) {
    switch (message.type) {
      case "state":
        this.state = message.state;
        for (const listener of this.listeners) listener();
        return;
      case "chat":
        for (const listener of this.chatListeners) listener(message);
        return;
      case "focus":
        for (const listener of this.focusListeners) listener();
        return;
      case "reply": {
        const waiting = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.ok) waiting?.resolve(message.result);
        else waiting?.reject(new Error(message.error));
      }
    }
  }

  send(message: FromPanel) {
    try {
      this.port?.postMessage(message);
    } catch {
      // Between two background scripts; `connect` is about to run.
    }
  }

  request<T>(
    kind: string,
    sessionId?: string,
    payload?: unknown,
    shareTab?: number,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.send({
        type: "request",
        id,
        kind,
        ...(sessionId ? { sessionId } : {}),
        ...(payload ? { payload } : {}),
        ...(shareTab === undefined ? {} : { shareTab }),
      });
    });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onChat(listener: (message: ChatMessage) => void) {
    this.chatListeners.add(listener);
    return () => {
      this.chatListeners.delete(listener);
    };
  }

  onFocus(listener: () => void) {
    this.focusListeners.add(listener);
    return () => {
      this.focusListeners.delete(listener);
    };
  }
}

export const client = new PanelClient();
