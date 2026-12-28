import type { SharedTab } from "../../src/features/browser/model/browserLinks";
import { parseKey } from "./keys";
import { isPage } from "./messages";
import type { ElementRow, Target } from "./page";
import {
  clip,
  ControlledTab,
  exceptionText,
  sleep,
  type ExceptionDetails,
  type RemoteObject,
} from "./tab";

const MAX_TEXT = 100_000;
const DEFAULT_TEXT = 20_000;
/** Larger pictures are scaled down before a model sees them anyway. */
const MAX_WIDTH = 1_500;
const MAX_PAGE_HEIGHT = 8_000;
const MAX_WAIT_SECONDS = 25;

type Input = Record<string, unknown>;

/** What the commands need to know about the chat they act for. */
export type Access = {
  shared(): Promise<SharedTab[]>;
  /** The tab used or shared last. */
  current(): number | undefined;
  used(tabId: number): void;
  /** Opens a tab in the chat's window and shares it. */
  open(url: string): Promise<number>;
  opened(tabId: number): boolean;
  /** Set after the user pressed Cancel on the browser's debugging notice. */
  stopped(): boolean;
};

function text(input: Input, key: string): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`"${key}" must be text.`);
  return value;
}

function number(input: Input, key: string): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`"${key}" must be a number.`);
  return value;
}

function required(input: Input, key: string): string {
  const value = text(input, key);
  if (value === undefined) throw new Error(`Give "${key}".`);
  return value;
}

function target(input: Input): Target | undefined {
  const ref = text(input, "ref");
  const selector = text(input, "selector");
  return ref || selector
    ? { ...(ref ? { ref } : {}), ...(selector ? { selector } : {}) }
    : undefined;
}

export function pageUrl(raw: string): string {
  const url =
    /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[\w.-]+:\d+/.test(raw)
      ? raw
      : /^(localhost|127\.|\[::1\])|^[\w.-]+:\d+/.test(raw)
        ? `http://${raw}`
        : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`"${raw}" is not a web address.`);
  }
  if (!isPage(parsed.href))
    throw new Error("Only http and https pages can be opened.");
  return parsed.href;
}

function matching<T>(
  entries: readonly T[],
  input: Input,
  describe: (entry: T) => string,
): { entries: T[]; earlier: number } {
  const pattern = text(input, "pattern");
  let found = [...entries];
  if (pattern) {
    let expression: RegExp;
    try {
      expression = new RegExp(pattern, "i");
    } catch {
      throw new Error(`"${pattern}" is not a valid pattern.`);
    }
    found = found.filter((entry) => expression.test(describe(entry)));
  }
  const limit = Math.max(1, Math.min(number(input, "limit") ?? 50, 300));
  return {
    entries: found.slice(-limit),
    earlier: Math.max(0, found.length - limit),
  };
}

/** Carries out agents' commands, one at a time in each tab. */
export class Commands {
  private tabs = new Map<number, ControlledTab>();
  private queue = new Map<number, Promise<unknown>>();

  constructor(private readonly mac: () => boolean) {}

  tab(id: number): ControlledTab {
    let tab = this.tabs.get(id);
    if (!tab) {
      tab = new ControlledTab(id);
      this.tabs.set(id, tab);
    }
    return tab;
  }

  known(id: number): ControlledTab | undefined {
    return this.tabs.get(id);
  }

  forget(id: number) {
    this.tabs.delete(id);
    this.queue.delete(id);
  }

  async release(ids: Iterable<number>) {
    await Promise.all([...ids].map((id) => this.tabs.get(id)?.release()));
  }

  async run(action: string, input: Input, access: Access): Promise<unknown> {
    if (action === "browser.tabs") return { tabs: await access.shared() };
    if (access.stopped())
      throw new Error(
        "The user stopped browser control. Do not use the browser again until they ask for it.",
      );
    if (action === "browser.open") {
      const id = await access.open(pageUrl(required(input, "url")));
      const tab = this.tab(id);
      await tab.attach();
      return { tabId: id, ...(await tab.settle()) };
    }
    const shared = await access.shared();
    if (action === "browser.release") {
      await this.release(shared.map((tab) => tab.tabId));
      return {};
    }
    const id = number(input, "tabId") ?? access.current();
    if (id === undefined)
      throw new Error(
        "No tab is shared with this chat. Open one with browser.open, or ask the user to share theirs in the MonoCode side panel.",
      );
    if (!shared.some((tab) => tab.tabId === id))
      throw new Error(
        `Tab ${id} is not shared with this chat. browser.tabs lists the ones you may use.`,
      );
    access.used(id);
    const before = this.queue.get(id) ?? Promise.resolve();
    const work = before
      .catch(() => {})
      .then(() => this.act(action, input, this.tab(id), access));
    this.queue.set(id, work);
    return work;
  }

  private async act(
    action: string,
    input: Input,
    tab: ControlledTab,
    access: Access,
  ): Promise<unknown> {
    if (action === "browser.close") {
      if (!access.opened(tab.id))
        throw new Error("You can only close tabs you opened.");
      await tab.release();
      await chrome.tabs.remove(tab.id);
      return { closed: tab.id };
    }
    // From the first use on, so console and network have something to tell.
    await tab.attach();
    if (action !== "browser.dialog") tab.refuseDialog();
    switch (action) {
      case "browser.navigate":
        return this.navigate(input, tab);
      case "browser.read":
        return this.read(input, tab);
      case "browser.screenshot":
        return this.screenshot(input, tab);
      case "browser.click":
        return this.click(input, tab);
      case "browser.hover": {
        const spot = await this.spot(input, tab);
        await this.move(tab, spot);
        return { ...(spot.element ? { element: spot.element } : {}) };
      }
      case "browser.type":
        return this.type(input, tab);
      case "browser.key":
        // Enter may still send a form whose password the user filled in.
        if (parseKey(required(input, "key"), this.mac()).text?.trim())
          await tab.page("cursor");
        await this.press(tab, required(input, "key"));
        return this.after(tab);
      case "browser.select":
        return {
          ...(await tab.page<object>("select", {
            ...this.element(input),
            value: required(input, "value"),
          })),
          ...(await this.after(tab)),
        };
      case "browser.scroll": {
        const by = { dx: number(input, "dx"), dy: number(input, "dy") };
        const to = target(input);
        if (!to && by.dx === undefined && by.dy === undefined)
          throw new Error('Give "ref" or "selector", or "dy" and "dx".');
        return tab.page("scroll", { ...to, ...by });
      }
      case "browser.wait":
        return this.wait(input, tab);
      case "browser.eval":
        return this.evaluate(input, tab);
      case "browser.console":
        return matching(tab.console, input, (e) => `${e.level} ${e.text}`);
      case "browser.network":
        return matching(
          tab.network,
          input,
          (e) => `${e.method} ${e.url} ${e.status ?? ""} ${e.error ?? ""}`,
        );
      case "browser.dialog": {
        const dialog = tab.dialog;
        if (!dialog) throw new Error("No dialog is open.");
        await chrome.debugger.sendCommand(
          { tabId: tab.id },
          "Page.handleJavaScriptDialog",
          {
            accept: input.accept !== false,
            promptText: text(input, "text") ?? "",
          },
        );
        tab.dialog = undefined;
        return { answered: dialog, ...(await this.after(tab)) };
      }
      default:
        throw new Error(
          `This version of the extension does not know ${action}. Restart the browser to update it.`,
        );
    }
  }

  private element(input: Input): Target {
    const element = target(input);
    if (!element)
      throw new Error('Say which element with "ref" or "selector".');
    return element;
  }

  private async after(tab: ControlledTab) {
    const page = await tab.settle();
    return { ...page, ...(tab.dialog ? { dialog: tab.dialog } : {}) };
  }

  private async navigate(input: Input, tab: ControlledTab) {
    const to = text(input, "to");
    if (to === undefined)
      await chrome.tabs.update(tab.id, {
        url: pageUrl(required(input, "url")),
      });
    else if (to === "back") await chrome.tabs.goBack(tab.id);
    else if (to === "forward") await chrome.tabs.goForward(tab.id);
    else if (to === "reload") await chrome.tabs.reload(tab.id);
    else throw new Error('"to" is "back", "forward" or "reload".');
    return this.after(tab);
  }

  private async read(input: Input, tab: ControlledTab) {
    const mode = text(input, "mode") ?? "elements";
    const { url, title } = await chrome.tabs.get(tab.id);
    const page = { url, title };
    if (mode === "elements") {
      const limit = Math.max(1, Math.min(number(input, "limit") ?? 150, 1_000));
      const found = await tab.page<{ elements: ElementRow[]; more: number }>(
        "elements",
        {
          limit,
          filter: text(input, "filter"),
          selector: text(input, "selector"),
        },
      );
      return {
        ...page,
        elements: found.elements,
        ...(found.more ? { more: found.more } : {}),
      };
    }
    if (mode !== "text" && mode !== "html")
      throw new Error('"mode" is "elements", "text" or "html".');
    const limit = Math.max(
      1,
      Math.min(number(input, "maxChars") ?? DEFAULT_TEXT, MAX_TEXT),
    );
    const contents = await tab.page<string>(mode, target(input) ?? {});
    return { ...page, [mode]: clip(contents, limit) };
  }

  private async screenshot(input: Input, tab: ControlledTab) {
    // A tab in the background is not drawn, so there is nothing to capture.
    const info = await chrome.tabs.get(tab.id);
    const window = await chrome.windows.get(info.windowId);
    if (window.state === "minimized")
      await chrome.windows.update(info.windowId, { state: "normal" });
    if (!info.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(200);
    }
    const at = target(input);
    const spot = at
      ? await tab.page<{ x: number; y: number; width: number; height: number }>(
          "locate",
          at,
        )
      : undefined;
    const metrics = await tab.ask<{
      cssVisualViewport: {
        pageX: number;
        pageY: number;
        clientWidth: number;
        clientHeight: number;
      };
      cssContentSize: { width: number; height: number };
    }>("Page.getLayoutMetrics");
    const view = metrics.cssVisualViewport;
    const full = input.fullPage === true;
    const area = spot
      ? {
          x: view.pageX + spot.x - spot.width / 2,
          y: view.pageY + spot.y - spot.height / 2,
          width: spot.width,
          height: Math.min(spot.height, MAX_PAGE_HEIGHT),
        }
      : full
        ? {
            x: 0,
            y: 0,
            width: metrics.cssContentSize.width,
            height: Math.min(metrics.cssContentSize.height, MAX_PAGE_HEIGHT),
          }
        : {
            x: view.pageX,
            y: view.pageY,
            width: view.clientWidth,
            height: view.clientHeight,
          };
    const ratio = await this.pixelRatio(tab);
    const scale = Math.min(1, MAX_WIDTH / area.width);
    const shot = await tab.ask<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: full || !!spot,
      clip: { ...area, scale: scale / ratio },
    });
    return {
      image: shot.data,
      url: info.url,
      title: info.title,
      width: Math.round(area.width * scale),
      height: Math.round(area.height * scale),
      // Picture pixels are page pixels unless it says otherwise.
      ...(scale < 1 ? { scale: Number(scale.toFixed(4)) } : {}),
    };
  }

  private async pixelRatio(tab: ControlledTab): Promise<number> {
    const { result } = await tab.ask<{ result: RemoteObject }>(
      "Runtime.evaluate",
      { expression: "window.devicePixelRatio", returnByValue: true },
    );
    return Number(result.value) || 1;
  }

  private async spot(
    input: Input,
    tab: ControlledTab,
  ): Promise<{ x: number; y: number; element?: string; covered?: string }> {
    const at = target(input);
    if (at) return tab.page("locate", at);
    const x = number(input, "x");
    const y = number(input, "y");
    if (x === undefined || y === undefined)
      throw new Error('Give "ref" or "selector", or "x" and "y".');
    return { x, y };
  }

  private move(tab: ControlledTab, { x, y }: { x: number; y: number }) {
    return tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  private async click(input: Input, tab: ControlledTab) {
    const button = text(input, "button") ?? "left";
    if (!["left", "right", "middle"].includes(button))
      throw new Error('"button" is "left", "right" or "middle".');
    const count = Math.max(1, Math.min(number(input, "count") ?? 1, 3));
    const spot = await this.spot(input, tab);
    if (spot.covered)
      throw new Error(
        `${spot.element} is covered by ${spot.covered}. Close or move that first, or click a point with "x" and "y".`,
      );
    await this.move(tab, spot);
    for (let clickCount = 1; clickCount <= count; clickCount += 1)
      for (const type of ["mousePressed", "mouseReleased"]) {
        if (tab.dialog) break;
        await tab.send("Input.dispatchMouseEvent", {
          type,
          x: spot.x,
          y: spot.y,
          button,
          clickCount,
        });
      }
    return {
      ...(spot.element ? { clicked: spot.element } : {}),
      ...(await this.after(tab)),
    };
  }

  private async type(input: Input, tab: ControlledTab) {
    const value = required(input, "text");
    const at = target(input);
    const clear = input.clear === true;
    if (clear && !at)
      throw new Error('Say which field to clear with "ref" or "selector".');
    const field = at
      ? await tab.page<{ element: string; selected: boolean }>("focus", {
          ...at,
          clear,
        })
      : undefined;
    if (value && !at) await tab.page("cursor");
    if (value) await tab.send("Input.insertText", { text: value });
    else if (field?.selected) await this.press(tab, "Backspace");
    if (input.submit === true) await this.press(tab, "Enter");
    return {
      ...(field ? { typedIn: field.element } : {}),
      ...(await this.after(tab)),
    };
  }

  private async press(tab: ControlledTab, name: string) {
    const { text: typed, ...key } = parseKey(name, this.mac());
    await tab.send("Input.dispatchKeyEvent", {
      type: typed ? "keyDown" : "rawKeyDown",
      ...key,
      ...(typed ? { text: typed, unmodifiedText: typed } : {}),
    });
    if (!tab.dialog)
      await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }

  private async wait(input: Input, tab: ControlledTab) {
    const what = {
      selector: text(input, "selector"),
      text: text(input, "text"),
    };
    if (!what.selector && !what.text)
      throw new Error('Say what to wait for with "selector" or "text".');
    const gone = input.gone === true;
    const seconds = Math.max(
      0,
      Math.min(number(input, "timeoutSeconds") ?? 10, MAX_WAIT_SECONDS),
    );
    const until = Date.now() + seconds * 1_000;
    for (;;) {
      // Between two pages nothing answers; that is part of the waiting.
      const present = await tab
        .page<boolean>("present", what)
        .catch((error: Error) => {
          if (tab.dialog || /not a valid/.test(error.message)) throw error;
          return undefined;
        });
      if (present === !gone)
        return { found: !gone, ...(await this.after(tab)) };
      if (Date.now() >= until)
        throw new Error(
          `Still ${gone ? "there" : "not there"} after ${seconds} seconds.`,
        );
      await sleep(200);
    }
  }

  private async evaluate(input: Input, tab: ControlledTab) {
    const answer = await tab.send<{
      result: RemoteObject;
      exceptionDetails?: ExceptionDetails;
    }>("Runtime.evaluate", {
      expression: required(input, "expression"),
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      replMode: true,
    });
    if (!answer) return { dialog: tab.dialog };
    if (answer.exceptionDetails)
      throw new Error(clip(exceptionText(answer.exceptionDetails), 2_000));
    const { result } = answer;
    const value =
      result.unserializableValue ?? result.value ?? result.description;
    const written = JSON.stringify(value) ?? "";
    if (written.length > DEFAULT_TEXT)
      return { value: clip(written, DEFAULT_TEXT) };
    return { value: value ?? null };
  }
}
