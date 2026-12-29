import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { MOD } from "../../../platform/tauri/platform";
import { formatInteger } from "../../../shared/lib/numbers";
import { ChevronDown, ChevronUp, Copy, X } from "../../../shared/ui/icons";
import {
  ExplorerMenu,
  type ExplorerMenuItem,
} from "../../files/ui/ExplorerMenu";
import type { DatabaseCell, DatabaseRows } from "../model/databases";
import {
  cellPreview,
  cellText,
  columnWidths,
  missingCharacters,
  readable,
  rowJson,
  toCsv,
} from "../model/resultText";
import type { SortDirection } from "../model/sqlText";
import { iconButton } from "./fields";

const ROW = 26;
const OVERSCAN = 12;
const NUMBERS = 52;

type Spot = { row: number; column: number };

/** Rows of a query. Nothing in it can be edited. */
export function ResultGrid({
  result,
  offset = 0,
  sortOf,
  onSort,
  onFilter,
}: {
  result: DatabaseRows;
  /** The rows before the first one shown. */
  offset?: number;
  sortOf?: (column: string) => SortDirection | undefined;
  onSort?: (column: string) => void;
  /** Shows only the rows that have this value in the column. */
  onFilter?: (column: string, value: DatabaseCell) => void;
}) {
  const { columns, rows } = result;
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const [spot, setSpot] = useState<Spot>();
  const [valueOpen, setValueOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; at: Spot }>();
  const widths = useMemo(() => columnWidths(result), [result]);
  const total = widths.reduce((sum, width) => sum + width, NUMBERS);

  useEffect(() => {
    setSpot(undefined);
    setMenu(undefined);
    scroller.current?.scrollTo?.({ top: 0 });
  }, [result]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () =>
      setView((old) =>
        element.clientHeight && element.clientHeight !== old.height
          ? { ...old, height: element.clientHeight }
          : old,
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(
    rows.length,
    Math.ceil((view.top + view.height) / ROW) + OVERSCAN,
  );
  const cell = spot ? rows[spot.row]?.[spot.column] : undefined;

  const move = (next: Spot) => {
    const row = Math.min(Math.max(next.row, 0), rows.length - 1);
    const column = Math.min(Math.max(next.column, 0), columns.length - 1);
    setSpot({ row, column });
    const element = scroller.current;
    if (!element) return;
    const top = row * ROW;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + 2 * ROW > element.scrollTop + element.clientHeight)
      element.scrollTop = top + 2 * ROW - element.clientHeight;
    const left = widths.slice(0, column).reduce((sum, one) => sum + one, 0);
    if (left < element.scrollLeft) element.scrollLeft = left;
    else if (
      left + widths[column] + NUMBERS >
      element.scrollLeft + element.clientWidth
    )
      element.scrollLeft =
        left + widths[column] + NUMBERS - element.clientWidth;
  };

  const copyCell = (at: Spot) =>
    void copyText(cellText(rows[at.row][at.column]) ?? "NULL");

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!spot) return;
    const steps: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      PageUp: [-Math.floor(view.height / ROW), 0],
      PageDown: [Math.floor(view.height / ROW), 0],
    };
    const step = steps[event.key];
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    if (step && !modified) {
      move({ row: spot.row + step[0], column: spot.column + step[1] });
    } else if (event.key === "Enter" && !modified) {
      setValueOpen(true);
    } else if (event.key === "Escape" && valueOpen) {
      setValueOpen(false);
    } else if (
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === "c" &&
      !window.getSelection()?.toString()
    ) {
      copyCell(spot);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const menuItems = (at: Spot): ExplorerMenuItem[] => {
    const value = rows[at.row][at.column];
    return [
      { kind: "item", id: "value", label: "Show Value" },
      { kind: "item", id: "copy", label: "Copy Value", shortcut: `${MOD}C` },
      { kind: "item", id: "copy-json", label: "Copy Row as JSON" },
      { kind: "item", id: "copy-csv", label: "Copy All Rows as CSV" },
      { kind: "item", id: "copy-column", label: "Copy Column Name" },
      ...(onFilter
        ? ([
            { kind: "sep" },
            {
              kind: "item",
              id: "filter",
              label: "Only Rows With This Value",
              disabled: missingCharacters(value) > 0,
            },
          ] as const)
        : []),
    ];
  };

  const onPick = (id: string, at: Spot) => {
    setMenu(undefined);
    if (id === "value") setValueOpen(true);
    else if (id === "copy") copyCell(at);
    else if (id === "copy-json") void copyText(rowJson(columns, rows[at.row]));
    else if (id === "copy-csv") void copyText(toCsv(result));
    else if (id === "copy-column") void copyText(columns[at.column].name);
    else if (id === "filter")
      onFilter?.(columns[at.column].name, rows[at.row][at.column]);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        role="grid"
        aria-label="Rows"
        aria-readonly
        aria-rowcount={rows.length + 1}
        aria-colcount={columns.length}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          setView((old) => (old.top === top ? old : { ...old, top }));
        }}
        className="min-h-0 flex-1 overflow-auto overscroll-none font-mono text-[12px] outline-none"
      >
        <div style={{ width: total }} className="min-w-full">
          <div
            role="row"
            className="sticky top-0 z-10 flex border-b border-stroke bg-background-base"
            style={{ height: ROW }}
          >
            <span
              className="sticky left-0 z-10 shrink-0 border-r border-stroke bg-background-base"
              style={{ width: NUMBERS }}
            />
            {columns.map((column, index) => {
              const sort = sortOf?.(column.name);
              return (
                <button
                  key={index}
                  type="button"
                  role="columnheader"
                  aria-sort={
                    sort === "asc"
                      ? "ascending"
                      : sort === "desc"
                        ? "descending"
                        : undefined
                  }
                  title={`${column.name} (${column.type})`}
                  disabled={!onSort}
                  onClick={() => onSort?.(column.name)}
                  style={{ width: widths[index] }}
                  className="flex shrink-0 items-center gap-1 border-r border-content/5 px-2 text-left text-[11px] font-medium text-content/70 enabled:hover:bg-content/5"
                >
                  <span className="min-w-0 truncate">{column.name}</span>
                  {sort === "asc" ? (
                    <ChevronUp className="size-3 shrink-0" />
                  ) : sort === "desc" ? (
                    <ChevronDown className="size-3 shrink-0" />
                  ) : null}
                </button>
              );
            })}
          </div>
          <div style={{ height: rows.length * ROW }} className="relative">
            {rows.slice(first, last).map((row, position) => {
              const index = first + position;
              return (
                <div
                  key={index}
                  role="row"
                  aria-rowindex={index + 2}
                  className={`absolute left-0 flex min-w-full border-b border-content/4 ${
                    spot?.row === index ? "bg-content/4" : ""
                  }`}
                  style={{ top: index * ROW, height: ROW, width: total }}
                >
                  <span
                    className="sticky left-0 z-[1] flex shrink-0 items-center justify-end border-r border-stroke bg-background-base px-2 text-[11px] tabular-nums text-content/35"
                    style={{ width: NUMBERS }}
                  >
                    {offset + index + 1}
                  </span>
                  {row.map((value, column) => {
                    const selected =
                      spot?.row === index && spot.column === column;
                    return (
                      <span
                        key={column}
                        role="gridcell"
                        aria-selected={selected}
                        onMouseDown={() => setSpot({ row: index, column })}
                        onDoubleClick={() => setValueOpen(true)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          const at = { row: index, column };
                          setSpot(at);
                          setMenu({ x: event.clientX, y: event.clientY, at });
                        }}
                        style={{ width: widths[column] }}
                        className={`block shrink-0 cursor-default truncate border-r border-content/4 px-2 leading-[25px] ${
                          columns[column].numeric
                            ? "text-right tabular-nums"
                            : ""
                        } ${
                          selected
                            ? "bg-accent/20 outline-1 -outline-offset-1 outline-accent/70"
                            : ""
                        } ${value === null ? "text-content/30 italic" : "text-content/90"}`}
                      >
                        {value === null ? "NULL" : cellPreview(value)}
                      </span>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
        {rows.length ? null : (
          <p className="px-3 py-3 font-sans text-content/50">No rows</p>
        )}
      </div>
      {valueOpen && spot && cell !== undefined ? (
        <ValuePanel
          name={columns[spot.column].name}
          type={columns[spot.column].type}
          value={cell}
          onClose={() => setValueOpen(false)}
        />
      ) : null}
      {menu ? (
        <ExplorerMenu
          x={menu.x}
          y={menu.y}
          ariaLabel="Value actions"
          items={menuItems(menu.at)}
          onPick={(id) => onPick(id, menu.at)}
          onClose={() => setMenu(undefined)}
        />
      ) : null}
    </div>
  );
}

function ValuePanel({
  name,
  type,
  value,
  onClose,
}: {
  name: string;
  type: string;
  value: DatabaseCell;
  onClose: () => void;
}) {
  const text = cellText(value);
  const missing = missingCharacters(value);
  return (
    <section
      aria-label="Value"
      className="flex h-2/5 min-h-24 shrink-0 flex-col border-t border-stroke"
    >
      <div className="flex h-8 shrink-0 items-center gap-2 px-3 text-[12px]">
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="shrink-0 text-[11px] text-content/45">{type}</span>
        {missing && text !== null ? (
          <span className="min-w-0 truncate text-[11px] text-content/45">
            first {formatInteger([...text].length)} characters,{" "}
            {formatInteger(missing)} more in the database
          </span>
        ) : null}
        <button
          type="button"
          aria-label="Copy value"
          title="Copy value"
          onClick={() => void copyText(text ?? "NULL")}
          className={`ml-auto ${iconButton}`}
        >
          <Copy className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="Close value"
          title="Close"
          onClick={onClose}
          className={iconButton}
        >
          <X className="size-3.5" />
        </button>
      </div>
      <pre className="min-h-0 flex-1 overflow-auto overscroll-none px-3 pb-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-words select-text">
        {text === null ? (
          <span className="text-content/40 italic">NULL</span>
        ) : (
          readable(text)
        )}
      </pre>
    </section>
  );
}
