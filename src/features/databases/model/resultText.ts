import type { DatabaseCell, DatabaseRows } from "./databases";

export function cellText(cell: DatabaseCell): string | null {
  return cell === null || typeof cell === "string" ? cell : cell.text;
}

/** How many characters of the value are missing. */
export function missingCharacters(cell: DatabaseCell): number {
  return cell === null || typeof cell === "string"
    ? 0
    : Math.max(0, cell.length - [...cell.text].length);
}

/** One line of a value for in the grid. */
export function cellPreview(cell: DatabaseCell): string {
  const text = cellText(cell) ?? "";
  const short = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return short.replace(/\r?\n/g, " ⏎ ").replace(/\t/g, " ");
}

function csvField(text: string): string {
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** NULL becomes an empty field and empty text a quoted one. */
export function toCsv({
  columns,
  rows,
}: Pick<DatabaseRows, "columns" | "rows">): string {
  const lines = [columns.map((column) => csvField(column.name)).join(",")];
  for (const row of rows)
    lines.push(
      row
        .map((cell) => {
          const text = cellText(cell);
          return text === null ? "" : text === "" ? '""' : csvField(text);
        })
        .join(","),
    );
  return `${lines.join("\n")}\n`;
}

/** One row as JSON. Two columns of one name both stay. */
export function rowJson(
  columns: DatabaseRows["columns"],
  row: DatabaseCell[],
): string {
  const entries: Record<string, string | number | null> = Object.create(null);
  columns.forEach((column, index) => {
    let name = column.name;
    for (let more = 2; name in entries; more++) name = `${column.name}_${more}`;
    const text = cellText(row[index]);
    const number = column.numeric && text !== null ? Number(text) : NaN;
    // Only when nothing gets lost, as in long ids and exact decimals.
    entries[name] = String(number) === text ? number : text;
  });
  return JSON.stringify(entries, null, 2);
}

/** JSON values are easier to read with line breaks. */
export function readable(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const CHARACTER = 7.3;

/** A width for each column that suits what is in its first rows. */
export function columnWidths({
  columns,
  rows,
}: Pick<DatabaseRows, "columns" | "rows">): number[] {
  const sample = rows.slice(0, 60);
  return columns.map((column, index) => {
    let longest = column.name.length + 3;
    for (const row of sample)
      longest = Math.max(
        longest,
        row[index] === null ? 4 : cellPreview(row[index]).length,
      );
    return Math.round(Math.min(Math.max(longest, 5), 44) * CHARACTER) + 18;
  });
}
