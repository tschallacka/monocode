import { expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

const terminal = (id: string, process: string | null = null) => ({
  id,
  title: "shop",
  cwd: "/work/shop",
  process,
  selected: true,
});

function fixture(open = [terminal("t1", "vite")]) {
  const source = newSession("claude", "/work/shop", "claude:test");
  const terminals = vi.fn(() => open);
  const readTerminal = vi.fn(async () => ({ text: "ready", totalLines: 1 }));
  const host = {
    terminals,
    readTerminal,
    isMono: () => false,
  } as unknown as AgentAppHost;
  const call = (action: string, input: Record<string, unknown> = {}) =>
    handleAgentApp(source, "request", action, input, host);
  return { call, terminals, readTerminal };
}

it("lists the terminals of the session's own project", async () => {
  const { call, terminals } = fixture();
  expect(await call("terminals.list")).toEqual({
    cwd: "/work/shop",
    terminals: [terminal("t1", "vite")],
  });
  expect(terminals).toHaveBeenCalledWith("/work/shop");
  await expect(
    call("terminals.list", { project: "/work/other" }),
  ).rejects.toThrow("only for a Mono");
});

it("reads the only terminal without an ID, and one by ID", async () => {
  const { call, readTerminal } = fixture();
  expect(await call("terminals.read")).toEqual({
    ...terminal("t1", "vite"),
    text: "ready",
    totalLines: 1,
  });
  expect(readTerminal).toHaveBeenLastCalledWith("t1", { lines: 200, skip: 0 });
  await call("terminals.read", { terminalId: "t1", lines: 50, skip: 10 });
  expect(readTerminal).toHaveBeenLastCalledWith("t1", { lines: 50, skip: 10 });
});

it("asks which one when several are open", async () => {
  const { call, readTerminal } = fixture([
    terminal("t1", "vite"),
    terminal("t2"),
  ]);
  await expect(call("terminals.read")).rejects.toThrow(
    'Pass "terminalId" to choose one: t1 (vite), t2 (shop)',
  );
  expect(readTerminal).not.toHaveBeenCalled();
});

it("refuses terminals outside the project and bad ranges", async () => {
  const { call, readTerminal } = fixture();
  await expect(
    call("terminals.read", { terminalId: "foreign" }),
  ).rejects.toThrow("No terminal with that ID is open in this project");
  for (const input of [
    { lines: 0 },
    { lines: 2001 },
    { lines: 1.5 },
    { skip: -1 },
  ])
    await expect(call("terminals.read", input)).rejects.toThrow("must be");
  await expect(fixture([]).call("terminals.read")).rejects.toThrow(
    "No terminal is open",
  );
  expect(readTerminal).not.toHaveBeenCalled();
});
