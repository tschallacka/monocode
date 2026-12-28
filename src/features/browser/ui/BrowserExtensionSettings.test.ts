// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserExtensionSettings } from "./BrowserExtensionSettings";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let root: Root;
let container: HTMLElement;
const chrome = { id: "chrome", name: "Google Chrome", registered: false };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(async () => root.unmount()));

const render = () =>
  act(async () => root.render(createElement(BrowserExtensionSettings)));
const press = (name: string) =>
  act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === name)!
      .click(),
  );

it("writes nothing until asked, then says what is left to do", async () => {
  invoke.mockImplementation(async (command: string) => ({
    folder: command === "browser_extension_install" ? "/data/ext" : null,
    browsers: [
      { ...chrome, registered: command === "browser_extension_install" },
    ],
    connected: 0,
  }));
  await render();
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    "browser_extension_status",
  ]);
  expect(container.textContent).not.toContain("Load unpacked");
  await press("Set up");
  expect(container.textContent).toContain("registered with Google Chrome");
  expect(container.textContent).toContain("Load unpacked");
});

it("shows a connected browser and a failed setup", async () => {
  invoke.mockImplementation(async (command: string) => {
    if (command === "browser_extension_install") throw "No browser was found";
    return { folder: "/data/ext", browsers: [chrome], connected: 1 };
  });
  await render();
  expect(container.textContent).toContain("Connected to your browser");
  expect(container.textContent).not.toContain("Load unpacked");
  await press("Set up again");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "No browser was found",
  );
});
