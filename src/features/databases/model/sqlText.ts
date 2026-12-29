import type { DatabaseKind } from "./databases";

export type SqlStatement = { from: number; to: number; text: string };

/** Where the quoted text, comment or tag starting at `at` ends, or `at`. */
function skip(text: string, at: number, kind: DatabaseKind): number {
  const until = (end: string, from: number) => {
    const found = text.indexOf(end, from);
    return found < 0 ? text.length : found + end.length;
  };
  const char = text[at];
  const line =
    (char === "-" && text[at + 1] === "-") ||
    (char === "#" && kind === "mysql");
  if (line) return until("\n", at);
  if (char === "/" && text[at + 1] === "*") return until("*/", at + 2);
  if (char === "$" && kind === "postgres") {
    const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(at, at + 64))?.[0];
    return tag ? until(tag, at + tag.length) : at;
  }
  if (char !== "'" && char !== '"' && char !== "`") return at;
  for (let index = at + 1; index < text.length; index++) {
    if (text[index] === "\\" && kind === "mysql" && char !== "`") index++;
    else if (text[index] === char) {
      if (text[index + 1] !== char) return index + 1;
      index++;
    }
  }
  return text.length;
}

/** The statements in `text`, without the space and semicolons around them. */
export function statements(text: string, kind: DatabaseKind): SqlStatement[] {
  const found: SqlStatement[] = [];
  let start = 0;
  let filled = false;
  const close = (end: number) => {
    if (filled) {
      const raw = text.slice(start, end);
      const from = start + (raw.length - raw.trimStart().length);
      const trimmed = raw.trim();
      found.push({ from, to: from + trimmed.length, text: trimmed });
    }
    start = end + 1;
    filled = false;
  };
  for (let at = 0; at < text.length;) {
    const next = skip(text, at, kind);
    if (next > at) {
      // Comments alone are no statement.
      if (/['"`$]/.test(text[at])) filled = true;
      at = next;
      continue;
    }
    if (text[at] === ";") close(at);
    else if (/\S/.test(text[at])) filled = true;
    at++;
  }
  close(text.length);
  return found;
}

/**
 * The statement the cursor is in. Behind the last character or a semicolon it
 * is the one just written; in the space between two it is the next one.
 */
export function statementAt(
  text: string,
  position: number,
  kind: DatabaseKind,
): SqlStatement | undefined {
  const all = statements(text, kind);
  return (
    all.find((one) => position >= one.from && position <= one.to + 1) ??
    all.find((one) => one.from >= position) ??
    all[all.length - 1]
  );
}

export function quoteName(kind: DatabaseKind, name: string): string {
  const mark = kind === "mysql" ? "`" : '"';
  return mark + name.split(mark).join(mark + mark) + mark;
}

export function quoteText(kind: DatabaseKind, value: string): string {
  const text = kind === "mysql" ? value.replace(/\\/g, "\\\\") : value;
  return `'${text.replace(/'/g, "''")}'`;
}

export type SortDirection = "asc" | "desc";

/** The ORDER BY for the next click on a column's header: up, down, none. */
export function nextOrder(
  kind: DatabaseKind,
  order: string,
  column: string,
): string {
  const name = quoteName(kind, column);
  const now = sortOf(kind, order, column);
  return now === "asc" ? `${name} DESC` : now === "desc" ? "" : name;
}

/** How `order` sorts by this column, when it is that and nothing else. */
export function sortOf(
  kind: DatabaseKind,
  order: string,
  column: string,
): SortDirection | undefined {
  const name = quoteName(kind, column);
  const text = order.trim();
  if (text === name) return "asc";
  return text === `${name} DESC` ? "desc" : undefined;
}
