/** A table to look at or, without one, the console of a connection. */
export type DatabaseTabSource = {
  connection: string;
  /** The connection's name when the tab was opened. */
  name: string;
  schema?: string;
  table?: string;
};

export function databaseTabKey(source: DatabaseTabSource): string {
  return source.table === undefined
    ? `database:${JSON.stringify([source.connection])}`
    : `database:${JSON.stringify([source.connection, source.schema, source.table])}`;
}

export function databaseTabTitle(source: DatabaseTabSource): string {
  return source.table ?? `${source.name} console`;
}

/** Reads a tab from a saved workspace. */
export function sanitizeDatabaseTab(
  raw: unknown,
): DatabaseTabSource | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { connection, name, schema, table } = raw as Record<string, unknown>;
  if (typeof connection !== "string" || !connection) return undefined;
  const source = { connection, name: typeof name === "string" ? name : "" };
  if (table === undefined) return source;
  return typeof table === "string" && table && typeof schema === "string"
    ? { ...source, schema, table }
    : undefined;
}
