import { useSyncExternalStore } from "react";
import {
  databases,
  errorText,
  type DatabaseColumn,
  type DatabaseConnection,
  type DatabaseSchema,
  type DatabaseTable,
} from "./databases";

type Loaded<T> = { value?: T; loading?: boolean; error?: string };

/** What is open in the tree and what was read for it, kept while hidden. */
export type TreeState = {
  open: ReadonlySet<string>;
  schemas: ReadonlyMap<string, Loaded<DatabaseSchema[]>>;
  tables: ReadonlyMap<string, Loaded<DatabaseTable[]>>;
  columns: ReadonlyMap<string, Loaded<DatabaseColumn[]>>;
};

export type TreeRow = {
  key: string;
  depth: number;
  connection: DatabaseConnection;
} & (
  | { kind: "connection"; open: boolean }
  | { kind: "schema"; schema: string; open: boolean; system: boolean }
  | { kind: "table"; schema: string; table: DatabaseTable; open: boolean }
  | { kind: "column"; schema: string; column: DatabaseColumn }
  | { kind: "note"; text: string; error?: boolean }
);

export const treeKey = (...parts: string[]) => JSON.stringify(parts);

let state: TreeState = {
  open: new Set(),
  schemas: new Map(),
  tables: new Map(),
  columns: new Map(),
};
const listeners = new Set<() => void>();

function update(next: Partial<TreeState>) {
  state = { ...state, ...next };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTree(): TreeState {
  return useSyncExternalStore(subscribe, () => state);
}

/** One schema is all there is, so the tree leaves it out. */
export function onlySchema(one: DatabaseConnection): string | undefined {
  return one.kind === "sqlite" ? "main" : undefined;
}

/** The schema a connection starts in. */
export function defaultSchema(one: DatabaseConnection): string | undefined {
  return (
    onlySchema(one) ??
    (one.kind === "postgres" ? "public" : (one.database ?? undefined))
  );
}

async function load<T>(
  part: "schemas" | "tables" | "columns",
  key: string,
  read: () => Promise<T>,
) {
  const all = () => state[part] as ReadonlyMap<string, Loaded<T>>;
  if (all().get(key)?.loading) return;
  const set = (value: Loaded<T>) =>
    update({ [part]: new Map(all()).set(key, value) });
  const old = all().get(key)?.value;
  set({ value: old, loading: true });
  const mine = () => all().get(key)?.loading;
  try {
    const value = await read();
    if (mine()) set({ value });
  } catch (error) {
    if (mine()) set({ error: errorText(error) });
  }
}

export function loadSchemas(id: string) {
  return load("schemas", id, () => databases.schemas(id));
}

export function loadTables(id: string, schema: string) {
  return load("tables", treeKey(id, schema), () =>
    databases.tables(id, schema),
  );
}

function loadColumns(id: string, schema: string, table: string) {
  return load(
    "columns",
    treeKey(id, schema, table),
    async () => (await databases.table(id, schema, table)).columns,
  );
}

function setOpen(keys: string[], open: boolean) {
  const next = new Set(state.open);
  for (const key of keys) {
    if (open) next.add(key);
    else next.delete(key);
  }
  update({ open: next });
}

/** Opens a connection that answers, at the schema it starts in. */
export function openConnection(one: DatabaseConnection) {
  const schema = defaultSchema(one);
  setOpen([one.id, ...(schema ? [treeKey(one.id, schema)] : [])], true);
  if (!onlySchema(one) && !state.schemas.get(one.id)?.value)
    void loadSchemas(one.id);
  if (schema && !state.tables.get(treeKey(one.id, schema))?.value)
    void loadTables(one.id, schema);
}

/** Opens or closes a row and reads what it shows for the first time. */
export function toggleRow(row: TreeRow, open: boolean) {
  if (row.kind === "column" || row.kind === "note") return;
  if (row.kind === "connection") {
    if (open) openConnection(row.connection);
    else setOpen([row.key], false);
    return;
  }
  setOpen([row.key], open);
  const id = row.connection.id;
  if (!open) return;
  if (row.kind === "schema") {
    if (!state.tables.get(row.key)?.value) void loadTables(id, row.schema);
  } else if (!state.columns.get(row.key)?.value) {
    void loadColumns(id, row.schema, row.table.name);
  }
}

/** Forgets what was read, for a connection that changed or went away. */
export function forgetConnection(id: string) {
  const keep = <T>(all: ReadonlyMap<string, T>) =>
    new Map([...all].filter(([key]) => key !== id && !within(key, id)));
  update({
    open: new Set(
      [...state.open].filter((key) => key !== id && !within(key, id)),
    ),
    schemas: keep(state.schemas),
    tables: keep(state.tables),
    columns: keep(state.columns),
  });
}

function within(key: string, id: string): boolean {
  return key.startsWith(`[${JSON.stringify(id)},`);
}

/** Reads again everything that is open under a connection. */
export function refreshConnection(one: DatabaseConnection) {
  const open = [...state.open].filter((key) => within(key, one.id));
  if (!onlySchema(one)) void loadSchemas(one.id);
  const columns = new Map(state.columns);
  for (const key of columns.keys())
    if (within(key, one.id)) columns.delete(key);
  update({ columns });
  for (const key of open) {
    const [id, schema, table] = JSON.parse(key) as string[];
    if (table === undefined) void loadTables(id, schema);
    else void loadColumns(id, schema, table);
  }
}

/** The rows to draw. A filter shows the read tables whose name has it. */
export function treeRows(
  list: readonly DatabaseConnection[],
  tree: TreeState,
  filter = "",
): TreeRow[] {
  const wanted = filter.trim().toLowerCase();
  const rows: TreeRow[] = [];
  for (const connection of list) {
    const id = connection.id;
    const open = connection.connected && tree.open.has(id);
    const note = (
      depth: number,
      key: string,
      loaded: Loaded<unknown> | undefined,
      empty: string,
    ): TreeRow => ({
      key: treeKey(key, "note"),
      depth,
      connection,
      kind: "note",
      text: loaded?.error ?? (loaded?.value ? empty : "Loading…"),
      error: Boolean(loaded?.error),
    });

    const tablesOf = (schema: string, depth: number): TreeRow[] => {
      const key = treeKey(id, schema);
      const loaded = tree.tables.get(key);
      if (!loaded?.value?.length)
        return wanted ? [] : [note(depth, key, loaded, "No tables")];
      return loaded.value
        .filter((table) => table.name.toLowerCase().includes(wanted))
        .flatMap((table) => {
          const own = treeKey(id, schema, table.name);
          const base = { depth, connection, schema };
          const shown = tree.open.has(own);
          const row: TreeRow = {
            ...base,
            key: own,
            kind: "table",
            table,
            open: shown,
          };
          if (!shown) return [row];
          const columns = tree.columns.get(own);
          return [
            row,
            ...(columns?.value?.map((column): TreeRow => ({
              ...base,
              depth: depth + 1,
              key: treeKey(id, schema, table.name, column.name),
              kind: "column",
              column,
            })) ?? [note(depth + 1, own, columns, "")]),
          ];
        });
    };

    const children: TreeRow[] = [];
    const only = onlySchema(connection);
    if (connection.connected && (open || wanted)) {
      const loaded = tree.schemas.get(id);
      if (only) children.push(...tablesOf(only, 1));
      else if (!loaded?.value) {
        if (!wanted) children.push(note(1, id, loaded, ""));
      } else {
        const first = defaultSchema(connection);
        const schemas = [...loaded.value].sort(
          (a, b) => Number(b.name === first) - Number(a.name === first),
        );
        for (const schema of schemas) {
          const key = treeKey(id, schema.name);
          const own = tree.open.has(key);
          const inside = own || wanted ? tablesOf(schema.name, 2) : [];
          if (wanted && !inside.length) continue;
          children.push(
            {
              key,
              depth: 1,
              connection,
              kind: "schema",
              schema: schema.name,
              system: schema.system,
              open: own || Boolean(wanted),
            },
            ...inside,
          );
        }
      }
    }
    if (
      wanted &&
      !children.length &&
      !connection.name.toLowerCase().includes(wanted)
    )
      continue;
    rows.push(
      {
        key: id,
        depth: 0,
        connection,
        kind: "connection",
        open: open || children.length > 0,
      },
      ...children,
    );
  }
  return rows;
}
