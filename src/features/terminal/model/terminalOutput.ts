import type { IBuffer, Terminal } from "@xterm/xterm";

export const TERMINAL_READ_LINES = 200;
/** Every line an open terminal keeps, and then some. */
export const TERMINAL_READ_LINES_MAX = 2000;
/** Agents cut long command output themselves; stay below that. */
export const TERMINAL_READ_CHARS = 24_000;
/** A terminal still parsing a flood of output is read as far as it got. */
const SETTLE_MS = 1000;

export type TerminalOutput = {
  text: string;
  totalLines: number;
  /** Pass as `skip` to read the lines before these. Absent at the start. */
  olderSkip?: number;
};

type ReadableTerminal = Pick<Terminal, "write" | "buffer">;

const terminals = new Map<string, ReadableTerminal>();

/** Makes an open terminal readable until the returned function is called. */
export function registerTerminalOutput(
  id: string,
  terminal: ReadableTerminal,
): () => void {
  terminals.set(id, terminal);
  return () => {
    if (terminals.get(id) === terminal) terminals.delete(id);
  };
}

/** The text as shown: colors gone, redrawn lines settled, wrapped rows joined. */
export function terminalLines(buffer: IBuffer): string[] {
  const lines: string[] = [];
  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const continues = buffer.getLine(row + 1)?.isWrapped === true;
    // A wrapped row keeps its trailing spaces: they are part of the line.
    const text = line.translateToString(!continues);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/** The last `lines` lines before the newest `skip`, within the size cap. */
export function terminalPage(
  all: readonly string[],
  lines = TERMINAL_READ_LINES,
  skip = 0,
): TerminalOutput {
  const end = Math.max(0, all.length - skip);
  let start = end;
  let size = 0;
  while (start > 0 && end - start < lines) {
    const next = all[start - 1].length + 1;
    if (start < end && size + next > TERMINAL_READ_CHARS) break;
    size += next;
    start -= 1;
  }
  return {
    // One line can be over the cap by itself; its end is the newest part.
    text: all.slice(start, end).join("\n").slice(-TERMINAL_READ_CHARS),
    totalLines: all.length,
    ...(start > 0 ? { olderSkip: all.length - start } : {}),
  };
}

export async function readTerminalOutput(
  id: string,
  options: { lines?: number; skip?: number } = {},
): Promise<TerminalOutput> {
  const terminal = terminals.get(id);
  if (!terminal) throw new Error("Terminal is not open");
  // Writes are parsed later; an empty one reports when the earlier are done.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SETTLE_MS);
    terminal.write("", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (terminals.get(id) !== terminal) throw new Error("Terminal is not open");
  return terminalPage(
    terminalLines(terminal.buffer.active),
    options.lines,
    options.skip,
  );
}
