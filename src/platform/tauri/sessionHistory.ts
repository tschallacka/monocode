import { invoke } from "@tauri-apps/api/core";

export type SessionHistoryFile = { path: string; lines: number };

/** A saved conversation, written out as text files. */
export type SessionHistory = {
  /** Holds this conversation's files and nothing else. */
  dir: string;
  /** The messages, with each tool call on one line. */
  conversation: SessionHistoryFile;
  /** What those calls returned; null when none returned anything. */
  toolOutput: SessionHistoryFile | null;
};

/** Writes the saved conversation out; null when nothing is saved for it. */
export function exportSessionHistory(
  sessionId: string,
): Promise<SessionHistory | null> {
  return invoke<SessionHistory | null>("session_history_export", { sessionId });
}

/** The folder an earlier export left for this conversation, if any. */
export function sessionHistoryDir(sessionId: string): Promise<string | null> {
  return invoke<string | null>("session_history_dir", { sessionId });
}
