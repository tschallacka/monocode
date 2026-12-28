import { useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { ApprovalDecision } from "../../integrations/harness";
import {
  BrowserChatFeed,
  browserChatRows,
  type BrowserChatRequest,
  type RecentSession,
} from "../../features/browser/model/browserChat";
import {
  setBrowserLinks,
  type BrowserLinks,
} from "../../features/browser/model/browserLinks";
import { loadToolDetail } from "../../features/sessions/data/sessionStore";
import type {
  Attachment,
  Session,
} from "../../features/sessions/model/session";
import type { UserQuestionReply } from "../../features/sessions/model/userQuestion";

const REQUEST_EVENT = "monocode-browser-request";
const LINKS_EVENT = "monocode-browser-links";
const LISTED_CHATS = 200;
/** Streaming changes a chat on every frame; the panel needs fewer. */
const PUBLISH_MS = 100;

export type BrowserLinkHost = {
  open(sessionId: string): Promise<Session | null>;
  /** Chats with a place of their own in the app stay out of the list. */
  listed(sessionId: string): boolean;
  submit(
    sessionId: string,
    text: string,
    attachments: Attachment[],
  ): boolean | void;
  stop(sessionId: string): void;
  approval(
    sessionId: string,
    requestId: number,
    decision: ApprovalDecision,
  ): void;
  question(
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ): void;
  questionInteraction(sessionId: string, requestId: number): void;
  resume(sessionId: string): void;
  reveal(sessionId: string): void;
};

type IncomingRequest = BrowserChatRequest & {
  id: string;
  sessionId?: string | null;
};

type Published = {
  feed: BrowserChatFeed;
  session: Session;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Answers the browser extension and keeps the chats it shows up to date. */
export function useBrowserLink(sessions: Session[], host: BrowserLinkHost) {
  const current = useRef({ sessions, host });
  current.current = { sessions, host };
  const published = useRef(new Map<string, Published>());

  const send = useRef((sessionId: string) => {
    const entry = published.current.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.at = Date.now();
    const update = entry.feed.next(entry.session);
    if (update)
      void invoke("browser_link_publish", { sessionId, update }).catch(
        console.error,
      );
  }).current;

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const stops: (() => void)[] = [];
    const chats = published.current;
    const forget = (sessionId: string) => {
      clearTimeout(chats.get(sessionId)?.timer);
      chats.delete(sessionId);
    };
    const receiveLinks = (links: BrowserLinks) => {
      setBrowserLinks(links);
      for (const id of [...chats.keys()]) if (!(id in links)) forget(id);
    };
    const show = (session: Session, turns?: number) => {
      forget(session.id);
      chats.set(session.id, {
        feed: new BrowserChatFeed(turns),
        session,
        at: 0,
      });
      send(session.id);
    };
    const answer = async (request: IncomingRequest): Promise<unknown> => {
      const { host } = current.current;
      if (request.kind === "list") {
        const recent = await invoke<RecentSession[]>("session_list_recent", {
          limit: LISTED_CHATS,
        });
        return browserChatRows(
          recent.filter((row) => host.listed(row.id)),
          current.current.sessions,
        );
      }
      const id = request.sessionId;
      const session = id && host.listed(id) ? await host.open(id) : null;
      if (!session) throw new Error("This chat is no longer available.");
      switch (request.kind) {
        case "open":
          show(session, request.payload?.turns);
          return null;
        case "submit":
          if (session.worktreeRemoved)
            throw new Error(
              "This chat's worktree was removed. Open it in MonoCode and choose where to continue.",
            );
          if (host.submit(session.id, request.payload.text, []) === false)
            throw new Error(
              "The message could not be sent. Open the chat in MonoCode to see why.",
            );
          return null;
        case "stop":
          host.stop(session.id);
          return null;
        case "approval":
          host.approval(
            session.id,
            request.payload.requestId,
            request.payload.decision,
          );
          return null;
        case "question":
          host.question(
            session.id,
            request.payload.requestId,
            request.payload.reply,
          );
          return null;
        case "questionInteraction":
          host.questionInteraction(session.id, request.payload.requestId);
          return null;
        case "toolDetail": {
          const { blockId, stepId } = request.payload;
          const live = stepId
            ? undefined
            : session.blocks.find((block) => block.id === blockId)?.tool
                ?.detail;
          return live ?? (await loadToolDetail(session.id, blockId, stepId));
        }
        case "resume":
          host.resume(session.id);
          return null;
        case "reveal":
          host.reveal(session.id);
          return null;
        default:
          throw new Error(
            "This version of MonoCode does not know that action. Restart it to update.",
          );
      }
    };
    const handle = async (request: IncomingRequest) => {
      let result: unknown = null;
      let error: string | null = null;
      try {
        result = await answer(request);
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason);
      }
      await invoke("browser_link_reply", { id: request.id, result, error });
    };
    const keep = (stop: () => void) => {
      if (disposed) stop();
      else stops.push(stop);
    };
    void (async () => {
      const window = getCurrentWebviewWindow();
      keep(
        await window.listen<BrowserLinks>(LINKS_EVENT, (event) =>
          receiveLinks(event.payload),
        ),
      );
      keep(
        await window.listen<IncomingRequest>(REQUEST_EVENT, (event) => {
          void handle(event.payload).catch(console.error);
        }),
      );
      if (disposed) return;
      const links = await invoke<BrowserLinks>("browser_link_state");
      if (disposed) return;
      receiveLinks(links);
      // This window may have reloaded while a panel was showing its chat.
      for (const session of current.current.sessions)
        if (session.id in links && !chats.has(session.id)) show(session);
    })().catch(console.error);
    return () => {
      disposed = true;
      for (const stop of stops) stop();
      for (const id of [...chats.keys()]) forget(id);
    };
  }, [send]);

  const hosted = sessions
    .map((session) => session.id)
    .sort()
    .join("|");
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("browser_link_hosted", {
      sessionIds: hosted ? hosted.split("|") : [],
    }).catch(console.error);
  }, [hosted]);

  useEffect(() => {
    if (!published.current.size) return;
    for (const session of sessions) {
      const entry = published.current.get(session.id);
      if (!entry || entry.session === session) continue;
      entry.session = session;
      if (entry.timer !== undefined) continue;
      const wait = entry.at + PUBLISH_MS - Date.now();
      // Straight away when it can: a hidden window's timers run late.
      if (wait <= 0) send(session.id);
      else entry.timer = setTimeout(() => send(session.id), wait);
    }
  }, [sessions, send]);
}
