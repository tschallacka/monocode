import { useCallback, useEffect, useMemo, useState } from "react";
import type { BrowserChatRow } from "../../../src/features/browser/model/browserChat";
import { HarnessIcon } from "../../../src/features/sessions/ui/HarnessIcon";
import { client } from "./client";
import { ago, matches } from "./rows";

/** Every chat in MonoCode, last active first. */
export function ChatPicker({
  epoch,
  onChoose,
  onCancel,
}: {
  epoch: number;
  onChoose: (row: BrowserChatRow) => void;
  /** Back to the chat that is still open, when there is one. */
  onCancel?: () => void;
}) {
  const [rows, setRows] = useState<BrowserChatRow[]>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const load = useCallback(() => {
    client.request<BrowserChatRow[]>("list").then(
      (next) => {
        setRows(next);
        setError(undefined);
      },
      (reason: Error) => setError(reason.message),
    );
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load, epoch]);

  const found = useMemo(
    () => rows?.filter((row) => matches(row, query)),
    [rows, query],
  );
  const now = Date.now();
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel?.();
      }}
    >
      <div className="shrink-0 px-3 pt-3 pb-2">
        <h1 className="text-[13px] font-semibold">Choose a chat</h1>
        <p className="mt-0.5 text-[12px] text-content/50">
          This browser window stays with it until you pick another.
        </p>
        <input
          autoFocus
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && found?.[0]) onChoose(found[0]);
          }}
          placeholder="Search chats and projects"
          aria-label="Search chats and projects"
          className="mt-2.5 w-full rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none placeholder:text-content/35 focus:border-content/35"
        />
      </div>
      {error ? (
        <p role="alert" className="px-3 py-2 text-[12px] text-red-400">
          {error}
        </p>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {found?.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              data-chat-row={row.id}
              onClick={() => onChoose(row)}
              className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-selection-subtle focus-visible:bg-selection-subtle focus-visible:outline-none"
            >
              <HarnessIcon harness={row.harness} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">
                  {row.title || "Untitled chat"}
                </span>
                <span className="block truncate text-[11px] text-content/45">
                  {row.project}
                  {row.branch ? ` · ${row.branch}` : ""}
                </span>
              </span>
              <span
                className={`shrink-0 text-[11px] ${row.waiting || row.busy ? "text-accent" : "text-content/40"}`}
              >
                {row.waiting
                  ? "Waiting for you"
                  : row.busy
                    ? "Working"
                    : ago(row.updatedAt, now)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {found && !found.length ? (
        <p className="flex-1 px-3 text-center text-[12px] text-content/45">
          {query ? "No chat matches." : "There are no chats yet."}
        </p>
      ) : null}
    </div>
  );
}
