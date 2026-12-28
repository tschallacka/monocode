import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  messageWithContext,
  pageContextLabel,
} from "../../../src/features/browser/model/pageContext";
import { isImeComposition } from "../../../src/shared/lib/keyboard";
import {
  AppWindow,
  ArrowUp,
  Code,
  Copy,
  X,
} from "../../../src/shared/ui/icons";
import { isPage, type PanelState } from "../messages";
import { client } from "./client";

const MAX_HEIGHT = 180;

function draftKey(chatId: string) {
  return `draft:${chatId}`;
}

/** The tab in front of the reader, beside the panel. */
function useActiveTab(): chrome.tabs.Tab | undefined {
  const [tab, setTab] = useState<chrome.tabs.Tab>();
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      const windowId =
        client.windowId || (await chrome.windows.getCurrent()).id;
      const [active] = await chrome.tabs.query({ active: true, windowId });
      if (!disposed) setTab(active);
    };
    const refresh = () => void load().catch(() => {});
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(refresh);
    return () => {
      disposed = true;
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(refresh);
    };
  }, []);
  return tab;
}

export function PanelComposer({
  chatId,
  state,
  enabled,
  onError,
}: {
  chatId: string;
  state: PanelState;
  enabled: boolean;
  onError: (message: string | undefined) => void;
}) {
  const [text, setText] = useState(
    () => localStorage.getItem(draftKey(chatId)) ?? "",
  );
  const [sending, setSending] = useState(false);
  /** Tabs the user took out; the rest go along with a message. */
  const [kept, setKept] = useState<ReadonlySet<number>>(new Set());
  const field = useRef<HTMLTextAreaElement>(null);
  const tab = useActiveTab();
  const tabId = isPage(tab?.url) ? tab?.id : undefined;
  const included =
    tabId !== undefined &&
    (state.shared.some((entry) => entry.tabId === tabId) || !kept.has(tabId));
  const others = state.shared.filter((entry) => entry.tabId !== tabId);
  const ready =
    enabled && !sending && (!!text.trim() || state.contexts.length > 0);

  useEffect(() => {
    if (text) localStorage.setItem(draftKey(chatId), text);
    else localStorage.removeItem(draftKey(chatId));
  }, [chatId, text]);
  useEffect(() => client.onFocus(() => field.current?.focus()), []);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
    element.style.overflowY =
      element.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [text]);

  const send = useCallback(async () => {
    if (!ready) return;
    setSending(true);
    onError(undefined);
    try {
      await client.request(
        "submit",
        chatId,
        { text: messageWithContext(text, state.contexts) },
        included ? tabId : undefined,
      );
      setText("");
      client.send({ type: "clearContexts" });
    } catch (reason) {
      onError((reason as Error).message);
    } finally {
      setSending(false);
      field.current?.focus();
    }
  }, [ready, chatId, text, state.contexts, included, tabId, onError]);

  const toggleTab = () => {
    if (tabId === undefined) return;
    setKept((current) => {
      const next = new Set(current);
      if (included) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
    client.send({ type: "share", tabId, on: !included });
  };

  return (
    <div className="shrink-0 px-2 pb-2">
      <div className="rounded-xl border border-content/12 bg-content/4 focus-within:border-content/25">
        {state.contexts.length ? (
          <ul className="flex flex-col gap-1 px-2 pt-2">
            {state.contexts.map((context) => (
              <li
                key={context.id}
                data-page-context={context.kind}
                title={`${context.path ?? ""}\n${context.url}`}
                className="flex items-center gap-2 rounded-md bg-content/6 py-1 pr-1 pl-2 text-[12px]"
              >
                {context.kind === "selection" ? (
                  <Copy className="size-3.5 shrink-0 text-content/50" />
                ) : (
                  <Code className="size-3.5 shrink-0 text-content/50" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {pageContextLabel(context)}
                </span>
                <Remove
                  label={`Remove ${context.kind}`}
                  onClick={() =>
                    client.send({ type: "dropContext", id: context.id })
                  }
                />
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-end gap-1 p-1.5">
          <textarea
            ref={field}
            autoFocus
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !isImeComposition(event.nativeEvent)
              ) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder={
              state.contexts.length
                ? "What should happen with this?"
                : "Message"
            }
            aria-label="Message"
            className="block min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-[13px] leading-4.5 outline-none placeholder:text-content/35"
          />
          <button
            type="button"
            aria-label="Send"
            title="Send (Enter)"
            disabled={!ready}
            onClick={() => void send()}
            className="grid size-7.5 shrink-0 place-items-center rounded-lg bg-content text-background-base disabled:opacity-25"
          >
            <ArrowUp className="size-4" />
          </button>
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1 px-1">
        {tabId !== undefined ? (
          <Chip
            on={included}
            title={
              included
                ? "The agent may see and use this tab. Click to take it out."
                : "The agent cannot use this tab. Click to share it."
            }
            onClick={toggleTab}
          >
            {tab?.title || tab?.url}
          </Chip>
        ) : (
          <span className="px-1 text-[11px] text-content/40">
            This page cannot be shared with the chat
          </span>
        )}
        {others.map((entry) => (
          <Chip
            key={entry.tabId}
            on
            title="The agent may see and use this tab. Click to take it out."
            onClick={() =>
              client.send({ type: "share", tabId: entry.tabId, on: false })
            }
          >
            {entry.title || entry.url}
          </Chip>
        ))}
      </div>
    </div>
  );
}

function Chip({
  on,
  title,
  onClick,
  children,
}: {
  on: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      title={title}
      onClick={onClick}
      className={`flex max-w-56 min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] hover:bg-content/8 ${
        on ? "bg-content/6 text-content/75" : "text-content/40 line-through"
      }`}
    >
      <AppWindow className="size-3 shrink-0" />
      <span className="truncate">{children}</span>
      {on ? <X className="size-3 shrink-0 text-content/40" /> : null}
    </button>
  );
}

function Remove({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid size-5 shrink-0 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
    >
      <X className="size-3" />
    </button>
  );
}
