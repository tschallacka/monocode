import type { PageCall } from "./messages";

const COMMAND_MS = 25_000;
const LOAD_MS = 15_000;
const LOG_LIMIT = 300;

export type ConsoleEntry = { level: string; text: string; url?: string };
export type NetworkEntry = {
  method: string;
  url: string;
  type?: string;
  status?: number;
  error?: string;
};
export type Dialog = { type: string; message: string };

const DIALOG = Symbol("dialog");

export function clip(text: string, limit: number): string {
  return text.length > limit
    ? `${text.slice(0, limit)}… (${text.length - limit} more characters)`
    : text;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One tab under the debugger. What it logged stays after it is let go. */
export class ControlledTab {
  readonly console: ConsoleEntry[] = [];
  readonly network: NetworkEntry[] = [];
  dialog: Dialog | undefined;
  private attached: Promise<void> | undefined;
  private requests = new Map<string, NetworkEntry>();
  private dialogOpened: (() => void)[] = [];

  constructor(readonly id: number) {}

  get isAttached(): boolean {
    return !!this.attached;
  }

  async attach(): Promise<void> {
    this.attached ??= this.start().catch((error) => {
      this.attached = undefined;
      throw error;
    });
    await this.attached;
  }

  private async start() {
    const target = { tabId: this.id };
    try {
      await chrome.debugger.attach(target, "1.3");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        /cannot access|cannot attach/i.test(reason)
          ? `The browser does not let extensions control this page (${reason}).`
          : /already attached/i.test(reason)
            ? "Something else is already debugging this tab. Close it and try again."
            : reason,
      );
    }
    for (const domain of ["Page", "Runtime", "Network", "Log"])
      await chrome.debugger.sendCommand(target, `${domain}.enable`);
  }

  async release() {
    if (!this.attached) return;
    this.attached = undefined;
    this.dialog = undefined;
    await chrome.debugger.detach({ tabId: this.id }).catch(() => {});
  }

  /** The browser let go of the tab by itself. */
  detached() {
    this.attached = undefined;
    this.dialog = undefined;
  }

  event(method: string, params: Record<string, never>) {
    const data = params as Record<string, unknown>;
    switch (method) {
      case "Page.javascriptDialogOpening":
        this.dialog = {
          type: String(data.type),
          message: clip(String(data.message ?? ""), 500),
        };
        for (const wake of this.dialogOpened.splice(0)) wake();
        break;
      case "Page.javascriptDialogClosed":
        this.dialog = undefined;
        break;
      case "Runtime.consoleAPICalled":
        this.log({
          level: String(data.type),
          text: (data.args as RemoteObject[]).map(remoteText).join(" "),
        });
        break;
      case "Runtime.exceptionThrown":
        this.log({
          level: "error",
          text: exceptionText(data.exceptionDetails as ExceptionDetails),
        });
        break;
      case "Log.entryAdded": {
        const entry = data.entry as {
          level: string;
          text: string;
          url?: string;
        };
        this.log({
          level: entry.level,
          text: entry.text,
          ...(entry.url ? { url: clip(entry.url, 300) } : {}),
        });
        break;
      }
      case "Network.requestWillBeSent": {
        const request = data.request as { method: string; url: string };
        if (request.url.startsWith("data:")) break;
        const entry: NetworkEntry = {
          method: request.method,
          url: clip(request.url, 500),
          type: data.type as string | undefined,
        };
        this.requests.set(String(data.requestId), entry);
        this.network.push(entry);
        if (this.network.length > LOG_LIMIT) this.network.shift();
        if (this.requests.size > LOG_LIMIT) {
          const [oldest] = this.requests.keys();
          this.requests.delete(oldest);
        }
        break;
      }
      case "Network.responseReceived": {
        const entry = this.requests.get(String(data.requestId));
        if (entry) entry.status = (data.response as { status: number }).status;
        break;
      }
      case "Network.loadingFailed": {
        const entry = this.requests.get(String(data.requestId));
        if (entry) entry.error = String(data.errorText);
        break;
      }
    }
  }

  private log(entry: ConsoleEntry) {
    this.console.push({ ...entry, text: clip(entry.text, 2_000) });
    if (this.console.length > LOG_LIMIT) this.console.shift();
  }

  /**
   * Sends one debugger command. A dialog holds the page still, so an action
   * that opens one counts as done instead of waiting for the user.
   */
  async send<T>(method: string, params: object = {}): Promise<T | undefined> {
    await this.attach();
    const answer = await this.untilDialog(
      chrome.debugger.sendCommand({ tabId: this.id }, method, params),
    );
    return answer === DIALOG ? undefined : (answer as T);
  }

  /** Sends a command that has to have an answer. */
  async ask<T>(method: string, params: object = {}): Promise<T> {
    const answer = await this.send<T>(method, params);
    if (answer === undefined) throw new Error(this.dialogMessage());
    return answer;
  }

  /** Asks the content script, adding it to a page that was open before it. */
  async page<T>(method: PageCall["method"], args: object = {}): Promise<T> {
    this.refuseDialog();
    const message: PageCall = {
      type: "page",
      method,
      args: args as Record<string, unknown>,
    };
    const answer = await this.untilDialog(askPage(this.id, message));
    if (answer === DIALOG) throw new Error(this.dialogMessage());
    return answer as T;
  }

  refuseDialog() {
    if (this.dialog) throw new Error(this.dialogMessage());
  }

  private dialogMessage(): string {
    return this.dialog
      ? `The page shows a ${this.dialog.type} dialog: "${this.dialog.message}". Answer it with browser.dialog first.`
      : "The page showed a dialog.";
  }

  private async untilDialog(work: Promise<unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    try {
      return await Promise.race([
        work,
        new Promise((resolve) => {
          wake = () => resolve(DIALOG);
          this.dialogOpened.push(wake);
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("The page did not respond in time.")),
            COMMAND_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.dialogOpened = this.dialogOpened.filter((entry) => entry !== wake);
      // The loser of the race may still fail later, with nobody listening.
      work.catch(() => {});
    }
  }

  /** Waits for a page load that an action may have started. */
  async settle(): Promise<{ url: string; title: string }> {
    await sleep(150);
    const until = Date.now() + LOAD_MS;
    let tab = await chrome.tabs.get(this.id);
    while (tab.status === "loading" && !this.dialog && Date.now() < until) {
      await sleep(100);
      tab = await chrome.tabs.get(this.id);
    }
    return { url: tab.url ?? "", title: tab.title ?? "" };
  }
}

export async function askPage(
  tabId: number,
  message: unknown,
  frameId = 0,
): Promise<unknown> {
  type Answer = { ok: boolean; value?: unknown; error?: string } | undefined;
  const ask = () =>
    chrome.tabs.sendMessage(tabId, message, { frameId }) as Promise<Answer>;
  let answer: Answer;
  try {
    answer = await ask();
  } catch {
    await chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true },
        files: ["content.js"],
      })
      .catch((error) => {
        throw new Error(
          `The browser does not let extensions read this page (${error instanceof Error ? error.message : String(error)}).`,
        );
      });
    answer = await ask();
  }
  if (!answer?.ok) throw new Error(answer?.error ?? "The page did not answer.");
  return answer.value;
}

export type RemoteObject = {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
};
export type ExceptionDetails = {
  text: string;
  exception?: RemoteObject;
  lineNumber?: number;
};

function remoteText(object: RemoteObject): string {
  if (typeof object.value === "string") return object.value;
  if (object.value !== undefined) return JSON.stringify(object.value);
  return object.unserializableValue ?? object.description ?? object.type;
}

export function exceptionText(details: ExceptionDetails): string {
  return details.exception?.description ?? details.text;
}
