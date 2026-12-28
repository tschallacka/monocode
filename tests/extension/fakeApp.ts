import { createServer, type Server, type Socket } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BrowserChatFeed,
  browserChatRows,
} from "../../src/features/browser/model/browserChat";
import {
  newSession,
  type Session,
} from "../../src/features/sessions/model/session";

type Message = Record<string, unknown> & { type: string };

/** Speaks the app's side of the link, as src-tauri/src/browser_link.rs does. */
export class FakeApp {
  links: { sessionId: string; tabs: { tabId: number; url: string }[] }[] = [];
  requests: Message[] = [];
  sessions: Session[] = [];
  /** How often a browser connected. */
  hellos = 0;
  private server: Server | undefined;
  private socket: Socket | undefined;
  private feeds = new Map<string, BrowserChatFeed>();
  private answers = new Map<string, (message: Message) => void>();
  private nextId = 1;

  constructor(
    private readonly dataDir: string,
    public build: string,
  ) {}

  async start() {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(
      path.join(this.dataDir, "browser-link.json"),
      JSON.stringify({
        endpoint: `127.0.0.1:${port}`,
        clientToken: "client-secret",
        serverToken: "server-secret",
      }),
    );
  }

  async stop() {
    this.socket?.destroy();
    this.socket = undefined;
    this.feeds.clear();
    this.links = [];
    await new Promise((resolve) => this.server?.close(resolve));
  }

  private serve(socket: Socket) {
    let buffer = "";
    let known = false;
    socket.on("error", () => {});
    socket.on("data", (data) => {
      buffer += data.toString("utf8");
      let end = buffer.indexOf("\n");
      for (; end >= 0; end = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, end)) as Message;
        buffer = buffer.slice(end + 1);
        if (known) this.receive(message);
        else if (message.token === "client-secret") {
          known = true;
          this.hellos += 1;
          this.socket = socket;
          this.send({
            type: "hello",
            token: "server-secret",
            version: "test",
            build: this.build,
          });
        } else socket.destroy();
      }
    });
  }

  private send(message: Message) {
    this.socket?.write(`${JSON.stringify(message)}\n`);
  }

  private receive(message: Message) {
    if (message.type === "links") this.links = message.links as never;
    if (message.type === "result")
      this.answers.get(message.id as string)?.(message);
    if (message.type !== "request") return;
    this.requests.push(message);
    let result: unknown = null;
    if (message.kind === "list")
      result = browserChatRows(
        this.sessions.map((session, index) => ({
          id: session.id,
          cwd: session.cwd,
          harness: session.harness,
          model: session.model,
          title: session.title,
          updatedAt: Date.now() - index * 3_600_000 * 5,
          branch: index ? undefined : "feature/checkout",
        })),
        this.sessions,
      );
    if (message.kind === "open") {
      this.feeds.set(message.sessionId as string, new BrowserChatFeed());
      this.publish(message.sessionId as string);
    }
    if (message.kind === "toolDetail") result = "the full output";
    this.send({ type: "reply", id: message.id, ok: true, result });
  }

  addChat(title: string, cwd: string): Session {
    const session = { ...newSession("claude", cwd), title };
    this.sessions.push(session);
    return session;
  }

  update(id: string, change: (session: Session) => Session) {
    this.sessions = this.sessions.map((session) =>
      session.id === id ? change(session) : session,
    );
    this.publish(id);
  }

  private publish(id: string) {
    const session = this.sessions.find((entry) => entry.id === id);
    const update = session && this.feeds.get(id)?.next(session);
    if (update) this.send({ type: "chat", sessionId: id, update });
  }

  /** Does what `monocode app browser.*` does once it is let through. */
  async command(
    sessionId: string,
    action: string,
    input: object = {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    const id = `command-${this.nextId++}`;
    const answer = new Promise<Message>((resolve) =>
      this.answers.set(id, resolve),
    );
    this.send({ type: "command", id, sessionId, action, input });
    const message = await answer;
    if (!message.ok) throw new Error(message.error as string);
    return message.result;
  }
}
