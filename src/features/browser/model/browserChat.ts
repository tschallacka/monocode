import type { ApprovalDecision } from "../../../integrations/harness";
import { projectName } from "../../../shared/lib/paths";
import {
  sessionWorkCwd,
  type Attachment,
  type Block,
  type Session,
} from "../../sessions/model/session";
import type { UserQuestionReply } from "../../sessions/model/userQuestion";

/**
 * What crosses between the app and its browser extension. The extension's side
 * panel imports this module too, so both ends share one definition.
 */

/** One row in the panel's list of chats. */
export type BrowserChatRow = {
  id: string;
  title: string;
  project: string;
  cwd: string;
  branch?: string;
  harness: Session["harness"];
  updatedAt: number;
  busy: boolean;
  /** Waiting for an answer or an approval. */
  waiting: boolean;
};

/** A saved chat as the session store lists it across projects. */
export type RecentSession = {
  id: string;
  cwd: string;
  harness: Session["harness"];
  model: string;
  title: string;
  updatedAt: number;
  branch?: string;
};

export type BrowserChatMeta = {
  id: string;
  title: string;
  project: string;
  cwd: string;
  harness: Session["harness"];
  model: string;
  modelSettings: Record<string, string>;
  busy: boolean;
  queued: number;
  usageLimit: boolean;
  worktreeRemoved: boolean;
  hasEarlier: boolean;
  pendingQuestion?: Session["pendingQuestion"];
  backgroundTasks?: Session["backgroundTasks"];
};

/** The parts of a chat that changed since the previous update. */
export type BrowserChatUpdate = {
  /** Replaces everything the panel had. */
  full?: boolean;
  meta?: BrowserChatMeta;
  /** Ids of every block shown, in order. Left out while it is unchanged. */
  order?: string[];
  blocks: Block[];
};

export type BrowserChatView = { meta: BrowserChatMeta; blocks: Block[] };

/** What the side panel can ask of a chat. */
export type BrowserChatRequest =
  | { kind: "list" }
  | { kind: "open"; payload: { turns?: number } }
  | { kind: "submit"; payload: { text: string } }
  | { kind: "stop" }
  | {
      kind: "approval";
      payload: { requestId: number; decision: ApprovalDecision };
    }
  | {
      kind: "question";
      payload: { requestId: number; reply: UserQuestionReply };
    }
  | { kind: "questionInteraction"; payload: { requestId: number } }
  | { kind: "toolDetail"; payload: { blockId: string; stepId?: string } }
  | { kind: "resume" }
  | { kind: "reveal" };

/** Turns sent when a chat opens in the panel; it can ask for more. */
export const BROWSER_CHAT_TURNS = 12;
/** Longer tool output stays in the app until its row is opened. */
const INLINE_DETAIL = 20_000;

/**
 * Saved chats and open ones together, last active first. An open chat's own
 * state wins over what was last saved of it.
 */
export function browserChatRows(
  recent: readonly RecentSession[],
  open: readonly Session[],
  now = Date.now(),
): BrowserChatRow[] {
  const live = new Map(open.map((session) => [session.id, session]));
  return recent
    .map((row) => {
      const session = live.get(row.id);
      const busy = !!session?.busy;
      return {
        id: row.id,
        title: session?.title || row.title,
        project: projectName(row.cwd),
        cwd: row.cwd,
        ...(row.branch ? { branch: row.branch } : {}),
        harness: session?.harness ?? row.harness,
        updatedAt: busy ? now : row.updatedAt,
        busy,
        waiting: !!session && isWaiting(session),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function isWaiting(session: Session): boolean {
  return (
    !!session.pendingQuestion ||
    (!!session.busy &&
      session.blocks.some((block) => block.approval && !block.approval.decided))
  );
}

function browserChatMeta(
  session: Session,
  hasEarlier: boolean,
): BrowserChatMeta {
  return {
    id: session.id,
    title: session.title,
    project: projectName(session.cwd),
    cwd: sessionWorkCwd(session),
    harness: session.harness,
    model: session.model,
    modelSettings: session.modelSettings,
    busy: !!session.busy,
    queued: session.queuedMessages?.length ?? 0,
    usageLimit: !!session.usageLimit,
    worktreeRemoved: !!session.worktreeRemoved,
    hasEarlier,
    pendingQuestion: session.pendingQuestion,
    backgroundTasks: session.backgroundTasks,
  };
}

function browserAttachment({
  data: _data,
  previewUrl: _preview,
  ...file
}: Attachment): Attachment {
  return file;
}

/** A block without what only this window can use or what is too large to send. */
function browserBlock(block: Block): Block {
  const next = { ...block };
  if (block.attachments?.length)
    next.attachments = block.attachments.map(browserAttachment);
  if (block.tool?.detail && block.tool.detail.length > INLINE_DETAIL)
    next.tool = { ...block.tool, detail: undefined, detailOmitted: true };
  // Files on this computer cannot be shown on an extension page.
  if (block.role === "image")
    return {
      id: block.id,
      role: "assistant",
      text: "*Made an image. Open this chat in MonoCode to see it.*",
    };
  return next;
}

/** Where the last `turns` user messages begin. */
function windowStart(blocks: readonly Block[], turns: number): number {
  let left = turns;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (blocks[index].role !== "user") continue;
    left -= 1;
    if (left === 0) return index;
  }
  return 0;
}

/**
 * Turns a session's successive states into updates. Blocks are replaced, never
 * changed in place, so comparing them by identity finds what is new.
 */
export class BrowserChatFeed {
  private sent: Map<string, Block> | null = null;
  private order = "";
  private meta = "";
  private start: string | undefined;

  constructor(private readonly turns = BROWSER_CHAT_TURNS) {}

  next(session: Session): BrowserChatUpdate | undefined {
    const full = !this.sent;
    const before = this.sent ?? new Map<string, Block>();
    // The window only grows while the chat stays open, so a new message never
    // pushes an old one out from under the reader.
    let start = session.blocks.findIndex((block) => block.id === this.start);
    if (start < 0) start = windowStart(session.blocks, this.turns);
    const shown = session.blocks.slice(start);
    this.start = shown[0]?.id;
    const sent = new Map(shown.map((block) => [block.id, block]));
    const blocks = shown
      .filter((block) => before.get(block.id) !== block)
      .map(browserBlock);
    const ids = shown.map((block) => block.id);
    const order = ids.join("\n");
    const meta = browserChatMeta(session, start > 0);
    const metaKey = JSON.stringify(meta);
    const update: BrowserChatUpdate = {
      ...(full ? { full } : {}),
      ...(full || metaKey !== this.meta ? { meta } : {}),
      ...(full || order !== this.order ? { order: ids } : {}),
      blocks,
    };
    this.sent = sent;
    this.order = order;
    this.meta = metaKey;
    return update.meta || update.order || blocks.length ? update : undefined;
  }
}

/** The panel's side of `BrowserChatFeed`. */
export function applyBrowserChatUpdate(
  view: BrowserChatView | undefined,
  update: BrowserChatUpdate,
): BrowserChatView | undefined {
  const before = update.full ? undefined : view;
  const meta = update.meta ?? before?.meta;
  // A change without its beginning: the panel asks for the chat again.
  if (!meta || (!before && !update.full)) return view;
  const known = new Map(
    (before?.blocks ?? []).map((block) => [block.id, block]),
  );
  for (const block of update.blocks) known.set(block.id, block);
  const order = update.order ?? before?.blocks.map((block) => block.id) ?? [];
  return { meta, blocks: order.flatMap((id) => known.get(id) ?? []) };
}
