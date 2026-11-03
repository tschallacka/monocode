import type { ClipboardEvent } from "react";
import { Eye, Plus, Trash2 } from "../../../shared/ui/icons";
import {
  parseEnvAssignments,
  sessionEnvRows,
  type SessionEnv,
  type SessionEnvRow,
} from "../model/sessionEnv";

const EMPTY_ROW: SessionEnvRow = { name: "", value: "" };

const FIELD =
  "h-8 min-w-0 rounded-md border border-content/10 bg-content/5 px-2 font-mono text-[12px] text-content outline-none placeholder:text-content/30 focus:border-content/30";

/** Rows to edit, with one blank row when there are none yet. */
export function envEditorRows(env: SessionEnv | undefined): SessionEnvRow[] {
  const rows = sessionEnvRows(env);
  return rows.length ? rows : [EMPTY_ROW];
}

/** Name and value per row, + to add, a trash icon to remove. */
export function EnvVarsEditor({
  rows,
  onRowsChange,
  revealed,
  onRevealedChange,
  autoFocus = false,
}: {
  rows: SessionEnvRow[];
  onRowsChange: (rows: SessionEnvRow[]) => void;
  revealed: boolean;
  onRevealedChange: (revealed: boolean) => void;
  autoFocus?: boolean;
}) {
  const update = (index: number, patch: Partial<SessionEnvRow>) =>
    onRowsChange(
      rows.map((row, at) => (at === index ? { ...row, ...patch } : row)),
    );

  const remove = (index: number) => {
    const next = rows.filter((_, at) => at !== index);
    onRowsChange(next.length ? next : [EMPTY_ROW]);
  };

  // `A=1 B='two words'` or a pasted .env block fills in rows of its own.
  const paste = (index: number, event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    if (!text.includes("=")) return;
    const parsed = parseEnvAssignments(text);
    if (!parsed) return;
    event.preventDefault();
    const pasted = new Set(parsed.map((entry) => entry.name));
    const kept = (row: SessionEnvRow) => !pasted.has(row.name.trim());
    onRowsChange([
      ...rows.slice(0, index).filter(kept),
      ...parsed,
      ...rows.slice(index + 1).filter(kept),
    ]);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-x-2 gap-y-1.5">
        <span className="font-medium text-content/60">Name</span>
        <span className="flex items-center justify-between font-medium text-content/60">
          Value
          <button
            type="button"
            aria-pressed={revealed}
            aria-label={revealed ? "Hide values" : "Show values"}
            title={revealed ? "Hide values" : "Show values"}
            onClick={() => onRevealedChange(!revealed)}
            className={`grid size-6 place-items-center rounded-md hover:bg-content/8 ${
              revealed ? "text-content" : "text-content/45"
            }`}
          >
            <Eye className="size-3.5" />
          </button>
        </span>
        <span />
        {rows.map((row, index) => (
          <EnvRow
            key={index}
            row={row}
            index={index}
            revealed={revealed}
            autoFocus={autoFocus && index === rows.length - 1 && !row.name}
            onChange={(patch) => update(index, patch)}
            onPaste={(event) => paste(index, event)}
            onRemove={() => remove(index)}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => onRowsChange([...rows, EMPTY_ROW])}
        className="flex w-fit items-center gap-1.5 rounded-md px-2 py-1 text-content/70 hover:bg-content/8 hover:text-content active:scale-[0.97]"
      >
        <Plus className="size-3.5" />
        Add variable
      </button>
    </div>
  );
}

function EnvRow({
  row,
  index,
  revealed,
  autoFocus,
  onChange,
  onPaste,
  onRemove,
}: {
  row: SessionEnvRow;
  index: number;
  revealed: boolean;
  autoFocus: boolean;
  onChange: (patch: Partial<SessionEnvRow>) => void;
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  onRemove: () => void;
}) {
  const label = row.name || `variable ${index + 1}`;
  return (
    <>
      <input
        autoFocus={autoFocus}
        value={row.name}
        aria-label={`Name of ${label}`}
        placeholder="API_TOKEN"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(event) => onChange({ name: event.target.value })}
        onPaste={onPaste}
        className={FIELD}
      />
      <input
        type={revealed ? "text" : "password"}
        value={row.value}
        aria-label={`Value of ${label}`}
        placeholder="value"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        onChange={(event) => onChange({ value: event.target.value })}
        className={FIELD}
      />
      <button
        type="button"
        aria-label={`Remove ${label}`}
        title="Remove"
        onClick={onRemove}
        className="grid size-8 place-items-center rounded-md text-content/45 hover:bg-red-400/10 hover:text-red-400 active:scale-[0.97]"
      >
        <Trash2 className="size-3.5" />
      </button>
    </>
  );
}
