import type { BrowserChatUpdate } from "../../src/features/browser/model/browserChat";
import type { SharedTab } from "../../src/features/browser/model/browserLinks";
import type { PageContext } from "../../src/features/browser/model/pageContext";

/** Background script to page. */
export type PageCall = {
  type: "page";
  method:
    | "elements"
    | "text"
    | "html"
    | "locate"
    | "focus"
    | "cursor"
    | "select"
    | "scroll"
    | "present";
  args: Record<string, unknown>;
};

export type Connection =
  | "connecting"
  /** MonoCode is not running. */
  | "offline"
  /** The browser does not know MonoCode's native host. */
  | "missing"
  | "online";

export type PanelState = {
  connection: Connection;
  /** Counts connections, so a panel knows to ask for its chat again. */
  epoch: number;
  chat?: { id: string; title: string };
  shared: SharedTab[];
  contexts: PageContext[];
  /** Said once, above the composer. */
  notice?: string;
};

export type ToPanel =
  | { type: "state"; state: PanelState }
  | { type: "chat"; sessionId: string; update: BrowserChatUpdate }
  | { type: "reply"; id: number; ok: boolean; result?: unknown; error?: string }
  | { type: "focus" };

export type FromPanel =
  | {
      type: "request";
      id: number;
      kind: string;
      sessionId?: string;
      payload?: unknown;
      /** With a message: the tab its chat may use from now on. */
      shareTab?: number;
    }
  | { type: "choose"; id: string; title: string }
  | { type: "leave" }
  | { type: "share"; tabId: number; on: boolean }
  | { type: "dropContext"; id: string }
  | { type: "clearContexts" }
  | { type: "dismissNotice" }
  | { type: "launch" }
  | { type: "retry" };

/** What may be shared: pages, not the browser's own screens. */
export function isPage(url: string | undefined): boolean {
  return /^https?:\/\//.test(url ?? "");
}
