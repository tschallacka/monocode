import {
  autocompletion,
  closeBrackets,
  completionKeymap,
} from "@codemirror/autocomplete";
import {
  MySQL,
  PostgreSQL,
  sql,
  SQLite,
  type SQLDialect,
} from "@codemirror/lang-sql";
import { Compartment, Prec } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useColorScheme } from "../../../shared/hooks/useColorScheme";
import { formatInteger } from "../../../shared/lib/numbers";
import { MOD } from "../../../platform/tauri/platform";
import { Loader, Play, Square } from "../../../shared/ui/icons";
import { SearchableSelect } from "../../../shared/ui/SearchableSelect";
import { schemeExtensions } from "../../files/editor/editorChrome";
import {
  databases,
  type DatabaseConnection,
  type DatabaseKind,
  type DatabaseRows,
} from "../model/databases";
import { loadConsole, saveConsole } from "../model/consoleText";
import { statementAt } from "../model/sqlText";
import {
  defaultSchema,
  loadSchemas,
  loadTables,
  onlySchema,
  treeKey,
  useTree,
} from "../model/tree";
import { useQuery } from "../model/useQuery";
import { Problem } from "./fields";
import { ResultGrid } from "./ResultGrid";

const LIMIT = 500;
const DIALECTS: Record<DatabaseKind, SQLDialect> = {
  mysql: MySQL,
  postgres: PostgreSQL,
  sqlite: SQLite,
};

/** Runs statements the user types, as long as they only read. */
export function QueryConsole({
  connection,
  visible,
}: {
  connection: DatabaseConnection;
  visible: boolean;
}) {
  const { id, kind } = connection;
  const tree = useTree();
  const only = onlySchema(connection);
  const [chosen, setChosen] = useState<string>();
  const schema = chosen ?? defaultSchema(connection);
  const { result, error, running, run, stop } = useQuery<DatabaseRows>();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [share, setShare] = useState(0.4);
  const body = useRef<HTMLDivElement>(null);
  const scheme = useColorScheme();
  const parts = useMemo(
    () => ({ language: new Compartment(), scheme: new Compartment() }),
    [],
  );

  const execute = () => {
    const view = editor.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    const text = view.state.doc.toString();
    const picked =
      from === to
        ? statementAt(text, from, kind)?.text
        : text.slice(from, to).trim();
    if (!picked) return;
    void run((query) =>
      databases.query(id, schema ?? null, picked, LIMIT, query),
    );
  };
  const executeRef = useRef(execute);
  executeRef.current = execute;

  useEffect(() => {
    if (!host.current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const view = new EditorView({
      parent: host.current,
      doc: loadConsole(id),
      extensions: [
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                executeRef.current();
                return true;
              },
            },
          ]),
        ),
        minimalSetup,
        lineNumbers(),
        closeBrackets(),
        autocompletion(),
        keymap.of(completionKeymap),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": "SQL" }),
        placeholder("SELECT …"),
        parts.language.of(sql({ dialect: DIALECTS[kind] })),
        parts.scheme.of([]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          clearTimeout(timer);
          timer = setTimeout(
            () => saveConsole(id, update.state.doc.toString()),
            400,
          );
        }),
      ],
    });
    editor.current = view;
    return () => {
      clearTimeout(timer);
      saveConsole(id, view.state.doc.toString());
      editor.current = null;
      view.destroy();
    };
  }, [id, kind, parts]);

  useEffect(() => {
    editor.current?.dispatch({
      effects: parts.scheme.reconfigure(schemeExtensions(scheme)),
    });
  }, [scheme, parts, id, kind]);

  // The names of the tables complete while typing.
  const schemas = tree.schemas.get(id);
  const tables = schema
    ? tree.tables.get(treeKey(id, schema))?.value
    : undefined;
  useEffect(() => {
    if (!visible || !connection.connected) return;
    if (!only && !schemas) void loadSchemas(id);
    if (schema && !tree.tables.has(treeKey(id, schema)))
      void loadTables(id, schema);
  }, [visible, connection.connected, only, schemas, schema, id, tree.tables]);
  useEffect(() => {
    editor.current?.dispatch({
      effects: parts.language.reconfigure(
        sql({
          dialect: DIALECTS[kind],
          schema: Object.fromEntries(
            (tables ?? []).map((table) => [table.name, []]),
          ),
        }),
      ),
    });
  }, [tables, kind, parts, id]);

  useEffect(() => {
    if (visible) editor.current?.focus();
  }, [visible]);

  const onResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const area = body.current?.getBoundingClientRect();
    if (!area?.height || event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const onMove = (move: PointerEvent) =>
      setShare(
        Math.min(0.85, Math.max(0.12, (move.clientY - area.top) / area.height)),
      );
    const onEnd = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="toolbar"
        aria-label="Console"
        className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-2 text-[12px]"
      >
        <button
          type="button"
          onClick={() => (running ? stop() : execute())}
          title={
            running
              ? "Stop the query"
              : "Run the selection, or the statement at the cursor"
          }
          className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-selection px-2 text-[11px] font-medium hover:bg-selection-hover"
        >
          {running ? (
            <Square className="size-3" />
          ) : (
            <Play className="size-3" />
          )}
          {running ? "Stop" : "Run"}
          {running ? null : (
            <kbd className="font-sans text-content/45">{MOD}↵</kbd>
          )}
        </button>
        {only ? null : (
          <SearchableSelect
            label="Schema"
            variant="row"
            value={schema ?? ""}
            placeholder="No schema"
            searchPlaceholder="Search schemas…"
            options={(schemas?.value ?? (schema ? [{ name: schema }] : [])).map(
              ({ name }) => ({ value: name, label: name }),
            )}
            onChange={setChosen}
          />
        )}
        {running ? (
          <Loader className="size-3.5 animate-spin text-content/50" />
        ) : null}
        {result && !error ? (
          <span className="ml-auto min-w-0 truncate text-[11px] tabular-nums text-content/45">
            {result.more
              ? `First ${formatInteger(result.rows.length)} rows`
              : `${formatInteger(result.rows.length)} ${result.rows.length === 1 ? "row" : "rows"}`}
            {" · "}
            {formatInteger(result.millis)} ms
          </span>
        ) : (
          <span className="ml-auto min-w-0 truncate text-[11px] text-content/35">
            Reads only
          </span>
        )}
      </div>
      <div ref={body} className="flex min-h-0 flex-1 flex-col">
        <div
          ref={host}
          className="min-h-0 shrink-0 overflow-hidden border-b border-stroke"
          style={{ height: `${share * 100}%` }}
        />
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the query"
          onPointerDown={onResize}
          className="relative z-20 -my-1 h-2 shrink-0 cursor-row-resize touch-none"
        />
        {error ? (
          <div className="min-h-0 flex-1 overflow-auto p-3">
            <Problem>{error}</Problem>
          </div>
        ) : result ? (
          <ResultGrid result={result} />
        ) : (
          <p className="p-3 text-[12px] text-content/40">
            Results show up here.
          </p>
        )}
      </div>
    </div>
  );
}
