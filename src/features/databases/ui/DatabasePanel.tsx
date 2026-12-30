import { ask } from "@tauri-apps/plugin-dialog";
import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { formatInteger } from "../../../shared/lib/numbers";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Database,
  Eye,
  FolderTree,
  Loader,
  MoreHorizontal,
  Plus,
  Table,
} from "../../../shared/ui/icons";
import { PaneHeader } from "../../../shared/ui/PaneHeader";
import {
  ExplorerMenu,
  type ExplorerMenuItem,
} from "../../files/ui/ExplorerMenu";
import { isRemoteProjectPath } from "../../projects/model/recents";
import {
  connectionAddress,
  databases,
  errorText,
  KIND_LABELS,
  useDatabases,
  type DatabaseConnection,
} from "../model/databases";
import { saveConsole } from "../model/consoleText";
import type { DatabaseTabSource } from "../model/tab";
import {
  forgetConnection,
  openConnection,
  refreshConnection,
  toggleRow,
  treeRows,
  useTree,
  type TreeRow,
} from "../model/tree";
import { ConnectionDialog } from "./ConnectionDialog";
import { iconButton, primaryButton, quietButton, verbatim } from "./fields";
import { PhpstormDialog } from "./PhpstormDialog";

type Dialog =
  { kind: "form"; connection?: DatabaseConnection } | { kind: "phpstorm" };
type Menu = { row: TreeRow; x: number; y: number };

/** The project's database connections, and what is in the connected ones. */
export function DatabasePanel({
  project,
  compactHeader = false,
  onOpen,
}: {
  project: string;
  compactHeader?: boolean;
  onOpen: (source: DatabaseTabSource, pin?: boolean) => void;
}) {
  const local =
    Boolean(project) && project !== "~" && !isRemoteProjectPath(project);
  const { list, error } = useDatabases(local ? project : undefined);
  const tree = useTree();
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string>();
  const [menu, setMenu] = useState<Menu>();
  const [adding, setAdding] = useState<HTMLElement>();
  const [dialog, setDialog] = useState<Dialog>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const listRef = useRef<HTMLDivElement>(null);

  if (!local)
    return (
      <p className="px-3 py-2 text-[12px] text-content/50">
        {isRemoteProjectPath(project)
          ? "Databases are not available for a project on another machine."
          : "No project folder"}
      </p>
    );

  const rows = treeRows(list ?? [], tree, filter);
  const anyConnected = list?.some((one) => one.connected);

  const setProblem = (id: string, text?: string) =>
    setProblems((old) => {
      const next = new Map(old);
      if (text) next.set(id, text);
      else next.delete(id);
      return next;
    });
  const attempt = async (id: string, action: () => Promise<unknown>) => {
    setProblem(id);
    setBusy((old) => new Set(old).add(id));
    try {
      await action();
      return true;
    } catch (reason) {
      setProblem(id, errorText(reason));
      return false;
    } finally {
      setBusy((old) => {
        const next = new Set(old);
        next.delete(id);
        return next;
      });
    }
  };
  const connect = async (one: DatabaseConnection) => {
    if (busy.has(one.id)) return;
    if (await attempt(one.id, () => databases.connect(one.id)))
      openConnection(one);
  };

  const activate = (row: TreeRow, pin = false) => {
    setSelected(row.key);
    if (row.kind === "connection" && !row.connection.connected) {
      void connect(row.connection);
    } else if (row.kind === "table") {
      onOpen(
        {
          connection: row.connection.id,
          name: row.connection.name,
          schema: row.schema,
          table: row.table.name,
        },
        pin,
      );
    } else if ("open" in row && !pin) toggleRow(row, !row.open);
  };

  const openConsole = (one: DatabaseConnection) =>
    onOpen({ connection: one.id, name: one.name }, true);

  const menuItems = (row: TreeRow): ExplorerMenuItem[] => {
    const item = (id: string, label: string, more = {}): ExplorerMenuItem => ({
      kind: "item",
      id,
      label,
      ...more,
    });
    const one = row.connection;
    if (row.kind === "connection")
      return [
        ...(one.connected
          ? [item("console", "Open Console"), item("refresh", "Refresh")]
          : []),
        one.connected
          ? item("disconnect", "Disconnect")
          : item("connect", "Connect"),
        { kind: "sep" },
        item("agents", "Agents May Query It", { checked: one.agents }),
        ...(one.agents
          ? [
              item("redact", "Hide Personal Data", {
                checked: one.redact,
              }),
            ]
          : []),
        { kind: "sep" },
        item("edit", "Change Connection…"),
        item("remove", "Remove Connection…", { danger: true }),
      ];
    const copy = item("copy", "Copy Name");
    return row.kind === "table"
      ? [item("open", "Open Data"), item("console", "Open Console"), copy]
      : row.kind === "schema"
        ? [item("console", "Open Console"), item("refresh", "Refresh"), copy]
        : [copy];
  };

  const onPick = async (id: string, row: TreeRow) => {
    setMenu(undefined);
    const one = row.connection;
    if (id === "open") activate(row, true);
    else if (id === "console") openConsole(one);
    else if (id === "refresh") refreshConnection(one);
    else if (id === "connect") void connect(one);
    else if (id === "disconnect") {
      if (await attempt(one.id, () => databases.disconnect(one.id)))
        forgetConnection(one.id);
    } else if (id === "agents" || id === "redact") {
      const { id: _id, connected, phpstorm, hasPassword, ...details } = one;
      void attempt(one.id, () =>
        databases.save(
          one.id,
          id === "agents"
            ? { ...details, agents: !one.agents }
            : { ...details, redact: !one.redact },
        ),
      );
    } else if (id === "edit") setDialog({ kind: "form", connection: one });
    else if (id === "remove") {
      const sure = await ask(
        `Remove the connection ${one.name} from MonoCode? The database itself is not touched.`,
        { title: "MonoCode", kind: "warning", okLabel: "Remove" },
      );
      if (sure && (await attempt(one.id, () => databases.remove(one.id)))) {
        forgetConnection(one.id);
        saveConsole(one.id, "");
      }
    } else if (id === "copy") {
      if (row.kind === "table") void copyText(row.table.name);
      else if (row.kind === "schema") void copyText(row.schema);
      else if (row.kind === "column") void copyText(row.column.name);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const items = rows.filter((row) => row.kind !== "note");
    const at = items.findIndex((row) => row.key === selected);
    const row = items[at];
    const go = (index: number) => {
      const next = items[Math.min(Math.max(index, 0), items.length - 1)];
      if (!next) return;
      setSelected(next.key);
      requestAnimationFrame(() =>
        listRef.current
          ?.querySelector('[aria-selected="true"]')
          ?.scrollIntoView?.({ block: "nearest" }),
      );
    };
    if (event.key === "ArrowDown") go(at + 1);
    else if (event.key === "ArrowUp") go(at < 0 ? 0 : at - 1);
    else if (event.key === "Enter" && row) activate(row);
    else if (event.key === "ArrowRight" && row && "open" in row) {
      if (row.open) go(at + 1);
      else if (row.kind === "connection") activate(row);
      else toggleRow(row, true);
    } else if (event.key === "ArrowLeft" && row) {
      if ("open" in row && row.open) toggleRow(row, false);
      else {
        let parent = at - 1;
        while (parent >= 0 && items[parent].depth >= row.depth) parent--;
        if (parent >= 0) go(parent);
      }
    } else return;
    event.preventDefault();
  };

  const openMenu = (row: TreeRow, event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (row.kind === "note") return;
    setSelected(row.key);
    setMenu({ row, x: event.clientX, y: event.clientY });
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <PaneHeader compact={compactHeader} role="toolbar" aria-label="Databases">
        <span className="shrink-0">Databases</span>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={Boolean(adding)}
          aria-label="Add a database connection"
          title="Add a database connection"
          onClick={(event) => {
            const { currentTarget } = event;
            setAdding((open) => (open ? undefined : currentTarget));
          }}
          className={`ml-auto ${iconButton}`}
        >
          <Plus className="size-3.5" />
        </button>
      </PaneHeader>
      {anyConnected ? (
        <input
          {...verbatim}
          type="search"
          aria-label="Find a table"
          placeholder="Find a table…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && filter) {
              event.preventDefault();
              event.stopPropagation();
              setFilter("");
            }
          }}
          className="h-8 shrink-0 border-b border-stroke bg-transparent px-3 text-[12px] text-content outline-none placeholder:text-content/35"
        />
      ) : null}
      {error ? (
        <p className="px-3 py-2 text-[12px] text-red-400">{error}</p>
      ) : null}
      {list && !list.length ? (
        <div className="flex flex-col items-start gap-3 px-3 py-3 text-[12px] leading-relaxed text-content/60">
          <p>
            Look into this project's databases, and let agents query them.
            MonoCode only reads: it never changes what is in a database.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primaryButton}
              onClick={() => setDialog({ kind: "form" })}
            >
              New connection
            </button>
            <button
              type="button"
              className={quietButton}
              onClick={() => setDialog({ kind: "phpstorm" })}
            >
              Import from PhpStorm
            </button>
          </div>
        </div>
      ) : null}
      <div
        ref={(element) => {
          listRef.current = element;
          lockOverscroll(element);
        }}
        role="tree"
        aria-label="Database connections"
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none py-1 outline-none"
      >
        {rows.map((row) => (
          <div key={row.key}>
            <Row
              row={row}
              selected={selected === row.key}
              busy={row.kind === "connection" && busy.has(row.connection.id)}
              onActivate={(pin) => activate(row, pin)}
              onToggle={() => {
                setSelected(row.key);
                if (row.kind === "connection" && !row.connection.connected)
                  void connect(row.connection);
                else if ("open" in row) toggleRow(row, !row.open);
              }}
              onMenu={(event) => openMenu(row, event)}
            />
            {row.kind === "connection" && problems.has(row.connection.id) ? (
              <p
                role="alert"
                className="px-7 pt-0.5 pb-2 text-[11px] leading-4 break-words whitespace-pre-wrap text-red-400 select-text"
              >
                {problems.get(row.connection.id)}
              </p>
            ) : null}
          </div>
        ))}
        {filter && !rows.length ? (
          <p className="px-3 py-1 text-[12px] text-content/50">
            No table with this name in the schemas you opened
          </p>
        ) : null}
      </div>
      {adding ? (
        <ExplorerMenu
          anchor={adding}
          ariaLabel="Add a database connection"
          items={[
            { kind: "item", id: "new", label: "New Connection…" },
            { kind: "item", id: "phpstorm", label: "Import from PhpStorm…" },
          ]}
          onPick={(id) => {
            setAdding(undefined);
            setDialog({ kind: id === "new" ? "form" : "phpstorm" });
          }}
          onClose={() => setAdding(undefined)}
        />
      ) : null}
      {menu ? (
        <ExplorerMenu
          x={menu.x}
          y={menu.y}
          ariaLabel="Database actions"
          items={menuItems(menu.row)}
          onPick={(id) => void onPick(id, menu.row)}
          onClose={() => setMenu(undefined)}
        />
      ) : null}
      {dialog?.kind === "form" ? (
        <ConnectionDialog
          project={project}
          connection={dialog.connection}
          onClose={() => setDialog(undefined)}
          onSaved={(id, connected) => {
            setProblem(id);
            forgetConnection(id);
            if (!connected) return;
            void databases.list(project).then((all) => {
              const one = all.find((entry) => entry.id === id);
              if (one?.connected) openConnection(one);
            });
          }}
        />
      ) : null}
      {dialog?.kind === "phpstorm" ? (
        <PhpstormDialog
          project={project}
          onClose={() => setDialog(undefined)}
          onImported={(saved) => {
            for (const one of saved) forgetConnection(one.id);
          }}
        />
      ) : null}
    </div>
  );
}

function Row({
  row,
  selected,
  busy,
  onActivate,
  onToggle,
  onMenu,
}: {
  row: TreeRow;
  selected: boolean;
  busy: boolean;
  onActivate: (pin: boolean) => void;
  onToggle: () => void;
  onMenu: (event: ReactMouseEvent) => void;
}) {
  const indent = { paddingLeft: 8 + row.depth * 14 };
  if (row.kind === "note")
    return (
      <p
        style={{ paddingLeft: 28 + row.depth * 14 }}
        className={`py-1 pr-2 text-[12px] leading-4 break-words ${
          row.error ? "text-red-400 select-text" : "text-content/45"
        }`}
      >
        {row.text}
      </p>
    );
  const connected = row.connection.connected;
  const view = row.kind === "table" && row.table.view;
  const name =
    row.kind === "connection"
      ? row.connection.name
      : row.kind === "schema"
        ? row.schema
        : row.kind === "table"
          ? row.table.name
          : row.column.name;
  const detail =
    row.kind === "connection"
      ? connectionAddress(row.connection)
      : row.kind === "column"
        ? row.column.type
        : row.kind === "table" && row.table.rows
          ? `~${formatInteger(row.table.rows)}`
          : "";
  const title =
    row.kind === "connection"
      ? `${KIND_LABELS[row.connection.kind]}: ${detail}\n${
          connected ? "Connected" : "Not connected. Click to connect."
        }`
      : row.kind === "table"
        ? [name, detail && `about ${detail.slice(1)} rows`, row.table.comment]
            .filter(Boolean)
            .join("\n")
        : row.kind === "column"
          ? [`${name} ${detail}`, row.column.comment].filter(Boolean).join("\n")
          : name;
  const Icon =
    row.kind === "connection"
      ? Database
      : row.kind === "schema"
        ? FolderTree
        : view
          ? Eye
          : Table;
  return (
    <div
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={"open" in row ? row.open : undefined}
      title={title}
      onClick={() => onActivate(false)}
      onDoubleClick={() => row.kind === "table" && onActivate(true)}
      onContextMenu={onMenu}
      style={indent}
      className={`group flex h-7 w-full cursor-default items-center gap-1.5 pr-2 text-[13px] leading-none ${
        selected ? "bg-selection" : "hover:bg-content/5"
      } ${
        (row.kind === "connection" && !connected) ||
        (row.kind === "schema" && row.system)
          ? "text-content/50"
          : "text-content"
      }`}
    >
      {"open" in row ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={row.open ? `Close ${name}` : `Open ${name}`}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          className="grid size-4 shrink-0 place-items-center text-content/50 hover:text-content"
        >
          {busy ? (
            <Loader className="size-3.5 animate-spin" />
          ) : row.open ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
        </button>
      ) : (
        <span className="grid size-4 shrink-0 place-items-center">
          <span
            className={`size-1.5 rounded-full ${
              row.column.primary ? "bg-accent" : "bg-content/20"
            }`}
          />
        </span>
      )}
      {row.kind === "column" ? null : (
        <Icon
          className={`size-3.5 shrink-0 ${
            row.kind === "connection" && connected
              ? "text-emerald-500"
              : "text-content/50"
          }`}
        />
      )}
      <span className="min-w-0 shrink-[1] truncate leading-label">{name}</span>
      <span
        className={`ml-auto pl-2 text-[11px] leading-label text-content/40 ${
          row.kind === "table" ? "shrink-0" : "min-w-0 shrink-[3] truncate"
        }`}
      >
        {detail}
      </span>
      {row.kind === "connection" && connected && row.connection.agents ? (
        <span title="Agents may query it" className="shrink-0">
          <Bot
            aria-label="Agents may query it"
            className="size-3.5 text-content/50"
          />
        </span>
      ) : null}
      {row.kind === "connection" ? (
        <button
          type="button"
          tabIndex={-1}
          aria-haspopup="menu"
          aria-label={`Actions for ${name}`}
          title="Actions"
          onClick={onMenu}
          className={`-mr-1 size-5 shrink-0 place-items-center rounded text-content/50 hover:bg-content/10 hover:text-content ${
            selected ? "grid" : "hidden group-hover:grid"
          }`}
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}
