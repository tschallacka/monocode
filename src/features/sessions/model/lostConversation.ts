import type {
  SessionHistory,
  SessionHistoryFile,
} from "../../../platform/tauri/sessionHistory";
import { HARNESS_TITLE, type HarnessId } from "./session";

/**
 * A provider can delete a conversation MonoCode still shows; Claude Code does
 * after a month. The next message then starts a new one, and this is what that
 * message says about it.
 */

/** The row the user sees in the transcript. */
export function lostConversationStatus(
  harness: HarnessId,
  history: SessionHistory | null,
): string {
  const lost = `${HARNESS_TITLE[harness]} no longer has this conversation, so this message starts a new one.`;
  return history
    ? `${lost} It can read the earlier messages back from MonoCode's history.`
    : `${lost} It does not know the earlier messages.`;
}

const file = ({ path, lines }: SessionHistoryFile) =>
  `${path} (${lines} lines)`;

/** What the agent is told along with the first message it does get. */
export function lostConversationNote(
  harness: HarnessId,
  history: SessionHistory | null,
): string {
  const lost = `MonoCode adds this; the user did not write it. ${HARNESS_TITLE[harness]} no longer has the earlier part of this conversation, so you start without it. The user still sees it above their message and expects you to know it.`;
  const body = history
    ? `${lost} MonoCode kept all of it in text files you can read:\n- ${file(history.conversation)}: the messages, oldest first, with each tool call on one line.${
        history.toolOutput
          ? `\n- ${file(history.toolOutput)}: what those calls returned, under the same T numbers.`
          : ""
      }\nIf the message continues earlier work or refers to anything you do not have, read it back before you answer; never answer that you cannot know it without looking. How much you read is up to you: the end is the most recent, so start there or search for what the user refers to, rather than reading it whole. Project files may have changed since.`
    : `${lost} MonoCode could not provide a copy. If the message depends on it, say so and ask.`;
  return `<monocode_history>\n${body}\n</monocode_history>`;
}

/**
 * Notes not handed over yet. A native command such as `/review` takes the
 * whole message as its arguments, so its note waits for the next one.
 */
const undelivered = new Map<string, string>();

export function holdLostConversationNote(sessionId: string, note: string) {
  undelivered.set(sessionId, note);
}

export function heldLostConversationNote(
  sessionId: string,
): string | undefined {
  return undelivered.get(sessionId);
}

export function lostConversationNoteDelivered(sessionId: string) {
  undelivered.delete(sessionId);
}
