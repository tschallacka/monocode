import type { Connection } from "./messages";

const HOST = "com.monocode.browser";
const REQUEST_MS = 35_000;
const RETRY_MS = 3_000;

type Waiting = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export type AppMessage = { type: string } & Record<string, unknown>;

/** Puts messages back together that were too large for the browser to take whole. */
export class Chunks {
  private parts = new Map<string, string[]>();

  add(message: {
    id: string;
    index: number;
    count: number;
    data: string;
  }): string | undefined {
    const parts = this.parts.get(message.id) ?? [];
    this.parts.set(message.id, parts);
    parts[message.index] = message.data;
    if (parts.filter((part) => part !== undefined).length < message.count)
      return undefined;
    this.parts.delete(message.id);
    return parts.join("");
  }

  clear() {
    this.parts.clear();
  }
}

/**
 * The line to the MonoCode app, through its native host. An open port also
 * keeps this service worker running, so it is only held while in use.
 */
export class AppLink {
  connection: Connection = "connecting";
  private port: chrome.runtime.Port | undefined;
  private waiting = new Map<number, Waiting>();
  private chunks = new Chunks();
  private nextId = 1;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly events: {
      wanted(): boolean;
      changed(): void;
      message(message: AppMessage): void;
    },
  ) {}

  ensure() {
    clearTimeout(this.retry);
    if (this.port || !this.events.wanted()) return;
    const port = chrome.runtime.connectNative(HOST);
    this.port = port;
    port.onMessage.addListener((message: AppMessage) => this.receive(message));
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message ?? "";
      if (this.port !== port) return;
      this.port = undefined;
      this.chunks.clear();
      this.fail("MonoCode disconnected.");
      this.become(/not found|forbidden/i.test(reason) ? "missing" : "offline");
      this.retry = setTimeout(() => this.ensure(), RETRY_MS);
    });
  }

  /** Lets go of the app once nothing in the browser uses it. */
  releaseUnused() {
    if (this.events.wanted()) return;
    clearTimeout(this.retry);
    const port = this.port;
    this.port = undefined;
    port?.disconnect();
    this.fail("MonoCode disconnected.");
    this.become("connecting");
  }

  send(message: AppMessage) {
    this.port?.postMessage(message);
  }

  request(
    kind: string,
    sessionId?: string,
    payload?: unknown,
  ): Promise<unknown> {
    if (this.connection !== "online")
      return Promise.reject(new Error("MonoCode is not connected."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("MonoCode did not answer. Try again."));
      }, REQUEST_MS);
      this.waiting.set(id, { resolve, reject, timer });
      this.send({
        type: "request",
        id,
        kind,
        ...(sessionId ? { sessionId } : {}),
        payload: payload ?? {},
      });
    });
  }

  private receive(message: AppMessage) {
    switch (message.type) {
      case "chunk": {
        const whole = this.chunks.add(
          message as unknown as Parameters<Chunks["add"]>[0],
        );
        if (whole) this.receive(JSON.parse(whole) as AppMessage);
        return;
      }
      case "offline":
        this.chunks.clear();
        this.fail("MonoCode disconnected.");
        this.become("offline");
        return;
      case "reply": {
        const waiting = this.waiting.get(message.id as number);
        if (!waiting) return;
        this.waiting.delete(message.id as number);
        clearTimeout(waiting.timer);
        if (message.ok) waiting.resolve(message.result);
        else
          waiting.reject(
            new Error(String(message.error ?? "MonoCode could not do that.")),
          );
        return;
      }
      case "hello":
        this.connection = "online";
        break;
    }
    this.events.message(message);
  }

  private become(connection: Connection) {
    if (this.connection === connection) return;
    this.connection = connection;
    this.events.changed();
  }

  private fail(reason: string) {
    for (const waiting of this.waiting.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(reason));
    }
    this.waiting.clear();
  }
}
