import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { formatInteger } from "../../../shared/lib/numbers";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Loader,
  RefreshCw,
  Square,
} from "../../../shared/ui/icons";
import {
  databases,
  errorText,
  type DatabaseConnection,
  type DatabaseRows,
  type DatabaseTableDetail,
} from "../model/databases";
import { cellText } from "../model/resultText";
import { nextOrder, quoteName, quoteText, sortOf } from "../model/sqlText";
import { useQuery } from "../model/useQuery";
import { iconButton, Problem, verbatim } from "./fields";
import { ResultGrid } from "./ResultGrid";

const PAGE = 200;

type Wanted = { filter: string; order: string; offset: number };

/** The rows and the structure of one table, to read. */
export function TableView({
  connection,
  schema,
  table,
  visible,
}: {
  connection: DatabaseConnection;
  schema: string;
  table: string;
  visible: boolean;
}) {
  const { id, kind } = connection;
  const [structure, setStructure] = useState(false);
  const [wanted, setWanted] = useState<Wanted>({
    filter: "",
    order: "",
    offset: 0,
  });
  const [filter, setFilter] = useState("");
  const [order, setOrder] = useState("");
  const [total, setTotal] = useState<number>();
  const [counting, setCounting] = useState(false);
  const [turn, setTurn] = useState(0);
  const { result, error, running, run, stop } = useQuery<
    DatabaseRows & { offset: number }
  >();
  // A tab restored in the background waits until it is looked at.
  const [seen, setSeen] = useState(visible);
  if (visible && !seen) setSeen(true);

  useEffect(() => {
    if (!seen) return;
    void run(async (query) => ({
      ...(await databases.browse(
        id,
        { schema, table, ...wanted, limit: PAGE },
        query,
      )),
      offset: wanted.offset,
    }));
  }, [id, schema, table, wanted, turn, seen, run]);
  useEffect(() => setTotal(undefined), [wanted.filter, turn]);

  const apply = (next: Partial<Wanted>) => {
    const value = { filter, order, offset: 0, ...next };
    setFilter(value.filter);
    setOrder(value.order);
    if (
      value.filter === wanted.filter &&
      value.order === wanted.order &&
      value.offset === wanted.offset
    )
      setTurn((old) => old + 1);
    else setWanted(value);
  };

  const counted = useRef(wanted.filter);
  counted.current = wanted.filter;
  const count = async () => {
    const asked = wanted.filter;
    setCounting(true);
    try {
      const rows = await databases.browse(
        id,
        { schema, table, ...wanted, limit: 1, count: true },
        crypto.randomUUID(),
      );
      if (counted.current === asked)
        setTotal(Number(cellText(rows.rows[0]?.[0] ?? null)));
    } catch {
      if (counted.current === asked) setTotal(NaN);
    } finally {
      setCounting(false);
    }
  };

  const rows = result?.rows.length ?? 0;
  const offset = result?.offset ?? 0;
  const known = result && !result.more ? offset + rows : total;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="toolbar"
        aria-label="Table"
        className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2 text-[12px]"
      >
        <div className="mr-1 flex rounded-md bg-content/5 p-0.5">
          {[false, true].map((value) => (
            <button
              key={String(value)}
              type="button"
              aria-pressed={structure === value}
              onClick={() => setStructure(value)}
              className={`h-5 rounded px-2 text-[11px] ${
                structure === value
                  ? "bg-selection text-content"
                  : "text-content/55 hover:text-content"
              }`}
            >
              {value ? "Structure" : "Data"}
            </button>
          ))}
        </div>
        {structure ? null : (
          <>
            <button
              type="button"
              aria-label={running ? "Stop" : "Reload"}
              title={running ? "Stop" : "Reload"}
              onClick={() => (running ? stop() : apply({ ...wanted }))}
              className={iconButton}
            >
              {running ? (
                <Square className="size-3" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </button>
            <button
              type="button"
              aria-label="Previous rows"
              title="Previous rows"
              disabled={running || !wanted.offset}
              onClick={() =>
                setWanted({
                  ...wanted,
                  offset: Math.max(0, wanted.offset - PAGE),
                })
              }
              className={iconButton}
            >
              <ChevronLeft className="size-3.5" />
            </button>
            <span className="min-w-0 truncate tabular-nums text-content/60">
              {rows
                ? `${formatInteger(offset + 1)}–${formatInteger(offset + rows)}`
                : "0"}
              {known !== undefined
                ? ` of ${Number.isNaN(known) ? "unknown" : formatInteger(known)}`
                : ""}
            </span>
            <button
              type="button"
              aria-label="Next rows"
              title="Next rows"
              disabled={running || !result?.more}
              onClick={() =>
                setWanted({ ...wanted, offset: wanted.offset + PAGE })
              }
              className={iconButton}
            >
              <ChevronRight className="size-3.5" />
            </button>
            {result?.more && known === undefined ? (
              <button
                type="button"
                disabled={counting}
                onClick={() => void count()}
                className="h-6 shrink-0 rounded-md px-2 text-[11px] text-content/50 hover:bg-content/5 hover:text-content disabled:opacity-40"
              >
                {counting ? "Counting…" : "Count rows"}
              </button>
            ) : null}
            {running ? (
              <Loader className="size-3.5 shrink-0 animate-spin text-content/50" />
            ) : null}
            {result ? (
              <span className="ml-auto shrink-0 text-[11px] text-content/40 tabular-nums">
                {formatInteger(result.millis)} ms
              </span>
            ) : null}
          </>
        )}
      </div>
      {structure ? (
        <Structure id={id} schema={schema} table={table} />
      ) : (
        <>
          <form
            className="grid shrink-0 grid-cols-2 border-b border-stroke"
            onSubmit={(event) => {
              event.preventDefault();
              apply({});
            }}
          >
            <Clause
              label="WHERE"
              placeholder="status = 'open'"
              value={filter}
              onChange={setFilter}
            />
            <Clause
              label="ORDER BY"
              placeholder="id DESC"
              value={order}
              onChange={setOrder}
            />
            {/* Enter in a form with two fields needs a submit button. */}
            <button type="submit" className="sr-only" tabIndex={-1}>
              Apply
            </button>
          </form>
          {error ? (
            <div className="shrink-0 px-3 py-2">
              <Problem>{error}</Problem>
            </div>
          ) : null}
          {result ? (
            <ResultGrid
              result={result}
              offset={result.offset}
              sortOf={(column) => sortOf(kind, wanted.order, column)}
              onSort={(column) =>
                apply({ order: nextOrder(kind, wanted.order, column) })
              }
              onFilter={(column, value) => {
                const text = cellText(value);
                const name = quoteName(kind, column);
                const only =
                  text === null
                    ? `${name} IS NULL`
                    : `${name} = ${quoteText(kind, text)}`;
                const now = wanted.filter.trim();
                apply({ filter: now ? `(${now}) AND ${only}` : only });
              }}
            />
          ) : (
            <div className="flex-1" />
          )}
        </>
      )}
    </div>
  );
}

function Clause({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex h-8 min-w-0 items-center gap-2 border-r border-stroke px-3 last-of-type:border-r-0">
      <span className="shrink-0 text-[10px] font-semibold tracking-wide text-content/40">
        {label}
      </span>
      <input
        {...verbatim}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-content outline-none placeholder:text-content/25"
      />
    </label>
  );
}

function Structure({
  id,
  schema,
  table,
}: {
  id: string;
  schema: string;
  table: string;
}) {
  const [detail, setDetail] = useState<DatabaseTableDetail>();
  const [error, setError] = useState("");
  useEffect(() => {
    let gone = false;
    databases.table(id, schema, table).then(
      (value) => {
        if (!gone) setDetail(value);
      },
      (reason: unknown) => {
        if (!gone) setError(errorText(reason));
      },
    );
    return () => {
      gone = true;
    };
  }, [id, schema, table]);
  if (error)
    return (
      <div className="p-3">
        <Problem>{error}</Problem>
      </div>
    );
  if (!detail)
    return <p className="p-3 text-[12px] text-content/50">Loading…</p>;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto overscroll-none p-4 text-[12px] select-text">
      <Listing
        title="Columns"
        heads={["Name", "Type", "Null", "Default", "Comment"]}
        rows={detail.columns.map((column) => [
          <span className={column.primary ? "font-semibold" : ""}>
            {column.name}
            {column.primary ? (
              <span className="ml-1.5 text-[10px] font-normal text-content/45">
                key
              </span>
            ) : null}
          </span>,
          column.type,
          column.nullable ? "yes" : "no",
          column.default ?? "",
          <span className="font-sans">{column.comment}</span>,
        ])}
      />
      {detail.indexes.length ? (
        <Listing
          title="Indexes"
          heads={["Name", "Columns", "Unique"]}
          rows={detail.indexes.map((index) => [
            index.name,
            index.columns,
            index.unique ? "yes" : "no",
          ])}
        />
      ) : null}
      {detail.foreignKeys.length ? (
        <Listing
          title="Foreign keys"
          heads={["Name", "Columns", "Refers to"]}
          rows={detail.foreignKeys.map((key) => [
            key.name,
            key.columns,
            key.references,
          ])}
        />
      ) : null}
      {detail.ddl ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-1 text-[11px] font-semibold text-content/50">
            Definition
            <button
              type="button"
              aria-label="Copy definition"
              title="Copy definition"
              onClick={() => void copyText(detail.ddl ?? "")}
              className={iconButton}
            >
              <Copy className="size-3.5" />
            </button>
          </h3>
          <pre className="overflow-x-auto rounded-md border border-content/8 bg-content/3 p-3 font-mono leading-5">
            {detail.ddl}
          </pre>
        </section>
      ) : null}
    </div>
  );
}

function Listing({
  title,
  heads,
  rows,
}: {
  title: string;
  heads: string[];
  rows: ReactNode[][];
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-[11px] font-semibold text-content/50">{title}</h3>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-content/10 text-[11px] text-content/45">
              {heads.map((head) => (
                <th key={head} className="py-1 pr-4 font-normal">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className="border-b border-content/5 align-top">
                {row.map((cell, column) => (
                  <td key={column} className="py-1 pr-4 font-mono">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
