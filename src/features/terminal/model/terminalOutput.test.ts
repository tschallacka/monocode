// @vitest-environment happy-dom
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, it } from "vitest";
import {
  readTerminalOutput,
  registerTerminalOutput,
  TERMINAL_READ_CHARS,
  terminalPage,
} from "./terminalOutput";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function open(id: string, cols = 40, rows = 6) {
  const terminal = new Terminal({ cols, rows, scrollback: 100 });
  const unregister = registerTerminalOutput(id, terminal);
  cleanups.push(unregister, () => terminal.dispose());
  return { terminal, unregister };
}

it("reads what was just written, as shown and without colors", async () => {
  const { terminal } = open("a");
  terminal.write("\x1b[31merror\x1b[0m: no such file\r\n");
  terminal.write("10%\r50%\r100%\r\n$ ");
  expect(await readTerminalOutput("a")).toEqual({
    text: "error: no such file\n100%\n$ ",
    totalLines: 3,
  });
});

it("joins a line the terminal wrapped, spaces included", async () => {
  const { terminal } = open("wrap", 10);
  terminal.write("one two   three four\r\nnext");
  expect((await readTerminalOutput("wrap")).text).toBe(
    "one two   three four\nnext",
  );
});

it("reads lines that scrolled out of view, newest first in pages", async () => {
  const { terminal } = open("scroll");
  terminal.write(
    Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\r\n"),
  );
  const newest = await readTerminalOutput("scroll", { lines: 2 });
  expect(newest).toEqual({
    text: "line 29\nline 30",
    totalLines: 30,
    olderSkip: 2,
  });
  const older = await readTerminalOutput("scroll", {
    lines: 2,
    skip: newest.olderSkip,
  });
  expect(older.text).toBe("line 27\nline 28");
  const first = await readTerminalOutput("scroll", { lines: 50, skip: 28 });
  expect(first).toEqual({ text: "line 1\nline 2", totalLines: 30 });
});

it("reads the screen of a full-screen program", async () => {
  const { terminal } = open("tui");
  terminal.write("$ top\r\n\x1b[?1049h\x1b[HCPU 12%");
  expect((await readTerminalOutput("tui")).text).toBe("CPU 12%");
});

it("stops at the size cap without losing its place", () => {
  const lines = Array.from({ length: 60 }, (_, index) =>
    `${index}`.padEnd(999, "."),
  );
  const page = terminalPage(lines, 60);
  expect(page.text.length).toBeLessThanOrEqual(TERMINAL_READ_CHARS);
  expect(page.text.startsWith("36.")).toBe(true);
  expect(page.olderSkip).toBe(24);
  const long = terminalPage(["old", `${"x".repeat(TERMINAL_READ_CHARS)}end`]);
  expect(long.text).toHaveLength(TERMINAL_READ_CHARS);
  expect(long.text.endsWith("end")).toBe(true);
  expect(long.olderSkip).toBe(1);
});

it("cannot read a closed terminal, or lose one that replaced it", async () => {
  const first = open("same");
  const second = open("same");
  second.terminal.write("new");
  first.unregister();
  expect((await readTerminalOutput("same")).text).toBe("new");
  second.unregister();
  await expect(readTerminalOutput("same")).rejects.toThrow("not open");
});
