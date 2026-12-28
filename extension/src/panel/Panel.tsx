import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  applyBrowserChatUpdate,
  BROWSER_CHAT_TURNS,
  type BrowserChatView,
} from "../../../src/features/browser/model/browserChat";
import { AgentTranscript } from "../../../src/features/sessions/ui/AgentTranscript";
import { QuestionForm } from "../../../src/features/sessions/ui/QuestionForm";
import {
  ChevronDown,
  ExternalLink,
  Square,
  X,
} from "../../../src/shared/ui/icons";
import type { Connection, PanelState } from "../messages";
import { ChatPicker } from "./ChatPicker";
import { client } from "./client";
import { PanelComposer } from "./PanelComposer";

const BUTTON =
  "grid size-7 shrink-0 place-items-center rounded-md text-content/50 hover:bg-content/8 hover:text-content disabled:opacity-30";

export function Panel() {
  const state = useSyncExternalStore(client.subscribe, () => client.state);
  const [choosing, setChoosing] = useState(false);
  // A chat that was picked before the app went away stays readable.
  const seen = useRef(false);
  if (state.connection === "online") seen.current = true;
  const { chat } = state;
  const picking = choosing || !chat;
  return (
    <div className="flex h-full min-h-0 flex-col bg-background-base font-sans text-content">
      {state.connection !== "online" && (picking || !seen.current) ? (
        <NotConnected connection={state.connection} />
      ) : picking ? (
        <ChatPicker
          epoch={state.epoch}
          onChoose={(row) => {
            client.send({ type: "choose", id: row.id, title: row.title });
            setChoosing(false);
          }}
          onCancel={chat ? () => setChoosing(false) : undefined}
        />
      ) : (
        <Chat
          key={chat.id}
          chat={chat}
          state={state}
          onSwitch={() => setChoosing(true)}
        />
      )}
    </div>
  );
}

function Chat({
  chat,
  state,
  onSwitch,
}: {
  chat: { id: string; title: string };
  state: PanelState;
  onSwitch: () => void;
}) {
  const [view, setView] = useState<BrowserChatView>();
  const [error, setError] = useState<string>();
  const [gone, setGone] = useState(false);
  const turns = useRef(BROWSER_CHAT_TURNS);
  const prepend = useRef<(() => void) | undefined>(undefined);
  const online = state.connection === "online";

  useEffect(
    () =>
      client.onChat((message) => {
        if (message.sessionId !== chat.id) return;
        if (message.update.full) {
          prepend.current?.();
          prepend.current = undefined;
        }
        setView((current) => applyBrowserChatUpdate(current, message.update));
      }),
    [chat.id],
  );
  const open = useCallback(
    () => client.request("open", chat.id, { turns: turns.current }),
    [chat.id],
  );
  // Also after the app or the background script came back.
  useEffect(() => {
    if (!online) return;
    open().then(
      () => {
        setGone(false);
        setError(undefined);
      },
      (reason: Error) => {
        setError(reason.message);
        setGone(/no longer available/.test(reason.message));
      },
    );
  }, [open, online, state.epoch]);

  const act = useCallback(
    (kind: string, payload?: unknown) => {
      setError(undefined);
      client
        .request(kind, chat.id, payload)
        .catch((reason: Error) => setError(reason.message));
    },
    [chat.id],
  );
  const onLoadEarlier = useCallback(
    async (beforePrepend: () => void) => {
      prepend.current = beforePrepend;
      turns.current += BROWSER_CHAT_TURNS * 2;
      await open();
    },
    [open],
  );
  const reveal = useCallback(() => act("reveal"), [act]);

  const meta = view?.meta;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          !event.defaultPrevented &&
          meta?.busy
        ) {
          event.preventDefault();
          act("stop");
        }
      }}
    >
      <header className="flex shrink-0 items-center gap-0.5 border-b border-content/8 px-1.5 py-1.5">
        <button
          type="button"
          aria-label="Choose another chat"
          title="Choose another chat"
          onClick={onSwitch}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-content/6"
        >
          <span className="min-w-0">
            <span className="block truncate text-[13px] leading-4.5 font-semibold">
              {meta?.title || chat.title || "Untitled chat"}
            </span>
            <span className="block truncate text-[11px] leading-3.5 text-content/45">
              {meta
                ? `${meta.project} · ${
                    meta.pendingQuestion
                      ? "Waiting for you"
                      : meta.busy
                        ? "Working"
                        : "Idle"
                  }${meta.queued ? ` · ${meta.queued} queued` : ""}`
                : "Loading…"}
            </span>
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-content/40" />
        </button>
        {meta?.busy ? (
          <button
            type="button"
            aria-label="Stop"
            title="Stop (Escape)"
            disabled={!online}
            className={BUTTON}
            onClick={() => act("stop")}
          >
            <Square className="size-3 fill-current" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Show in MonoCode"
          title="Show in MonoCode"
          disabled={!online || gone}
          className={BUTTON}
          onClick={reveal}
        >
          <ExternalLink className="size-3.5" />
        </button>
      </header>
      {!online ? (
        <Banner>
          <span className="flex-1">{OFFLINE[state.connection]}</span>
          <OpenApp connection={state.connection} />
        </Banner>
      ) : null}
      {state.notice ? (
        <Banner onDismiss={() => client.send({ type: "dismissNotice" })}>
          <span className="flex-1">{state.notice}</span>
        </Banner>
      ) : null}
      {error ? (
        <Banner onDismiss={() => setError(undefined)}>
          <span role="alert" className="flex-1 text-red-400">
            {error}
          </span>
        </Banner>
      ) : null}
      <div className="@container relative min-h-0 flex-1">
        {view && meta ? (
          <AgentTranscript
            blocks={view.blocks}
            busy={meta.busy}
            cwd={meta.cwd}
            harness={meta.harness}
            model={meta.model}
            modelSettings={meta.modelSettings}
            pendingQuestion={!!meta.pendingQuestion}
            backgroundTasks={meta.backgroundTasks}
            sessionId={chat.id}
            initialTurns={BROWSER_CHAT_TURNS}
            hasEarlier={meta.hasEarlier}
            onLoadEarlier={onLoadEarlier}
            bottomAligned
            visible
            onApproval={(requestId, decision) =>
              act("approval", { requestId, decision })
            }
            onOpenFile={reveal}
            onOpenDiff={reveal}
            onOpenPlan={reveal}
          />
        ) : null}
      </div>
      {meta?.pendingQuestion ? (
        <div className="max-h-[50%] shrink-0 overflow-y-auto px-2 pb-2">
          <QuestionForm
            prompt={meta.pendingQuestion}
            onReply={(requestId, reply) =>
              act("question", { requestId, reply })
            }
            onInteraction={(requestId) =>
              act("questionInteraction", { requestId })
            }
          />
        </div>
      ) : null}
      {meta?.usageLimit ? (
        <Banner>
          <span className="flex-1">
            The provider's usage limit was reached.
          </span>
          <TextButton onClick={() => act("resume")}>Try again</TextButton>
        </Banner>
      ) : null}
      <PanelComposer
        chatId={chat.id}
        state={state}
        enabled={online && !gone && !meta?.worktreeRemoved}
        onError={setError}
      />
    </div>
  );
}

const OFFLINE: Record<Connection, string> = {
  online: "",
  connecting: "Connecting to MonoCode…",
  offline: "MonoCode is not running.",
  missing: "This browser does not know MonoCode yet.",
};

function OpenApp({ connection }: { connection: Connection }) {
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    if (!opening) return;
    const timer = setTimeout(() => setOpening(false), 15_000);
    return () => clearTimeout(timer);
  }, [opening]);
  if (connection !== "offline") return null;
  return (
    <TextButton
      disabled={opening}
      onClick={() => {
        setOpening(true);
        client.send({ type: "launch" });
      }}
    >
      {opening ? "Opening…" : "Open MonoCode"}
    </TextButton>
  );
}

function NotConnected({ connection }: { connection: Connection }) {
  if (connection === "online") return null;
  return (
    <div
      role="status"
      className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center"
    >
      <p className="text-[13px] font-medium">{OFFLINE[connection]}</p>
      {connection === "missing" ? (
        <p className="text-[12px] leading-relaxed text-content/50">
          In MonoCode, open Settings → Connections → Browser extension and click
          Set up. This panel connects by itself after that.
        </p>
      ) : null}
      <OpenApp connection={connection} />
    </div>
  );
}

function Banner({
  onDismiss,
  children,
}: {
  onDismiss?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-content/8 bg-content/3 px-3 py-2 text-[12px] text-content/70">
      {children}
      {onDismiss ? (
        <button
          type="button"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={onDismiss}
          className="grid size-5 shrink-0 place-items-center rounded text-content/45 hover:bg-content/10 hover:text-content"
        >
          <X className="size-3" />
        </button>
      ) : null}
    </div>
  );
}

function TextButton({
  disabled,
  onClick,
  children,
}: {
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="shrink-0 rounded-md bg-selection px-2.5 py-1 text-[12px] font-medium text-content hover:bg-selection-hover disabled:opacity-50"
    >
      {children}
    </button>
  );
}
