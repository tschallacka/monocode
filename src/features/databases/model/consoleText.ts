const KEY = "monocode.databaseConsoles.v1";
const LONGEST = 200_000;

function readAll(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, text]) => typeof text === "string"),
    );
  } catch {
    return {};
  }
}

/** What was typed in a connection's console the last time. */
export function loadConsole(connection: string): string {
  return readAll()[connection] ?? "";
}

export function saveConsole(connection: string, text: string) {
  const { [connection]: _old, ...all } = readAll();
  if (text.trim()) all[connection] = text.slice(0, LONGEST);
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // private mode / quota
  }
}
