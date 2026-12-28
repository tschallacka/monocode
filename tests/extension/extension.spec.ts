import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeApp } from "./fakeApp";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXTENSION = path.join(ROOT, "build", "browser-extension");
const HOST =
  process.env.MONOCODE_BIN ?? path.join(ROOT, "target", "debug", "monocode");
const ID = "lbheipgbchahjeohkcaohleppgdpaabp";
const SHOTS = process.env.EXTENSION_SHOTS;

const PAGE = `<!doctype html><title>Checkout</title>
<style>body{font:16px sans-serif;padding:24px} .cover{position:fixed;inset:0;background:#0003}</style>
<main id="main">
  <h1>Your basket</h1>
  <p class="intro">Two items, <b>ready</b> to ship.</p>
  <form><label>Email <input name="email" value="old@example.com"></label>
  <label>Secret <input type="password" name="pw" value="hunter2"></label>
  <label>Country <select name="country"><option value="nl">Netherlands</option><option value="be">Belgium</option></select></label>
  <button type="button" id="pay" onclick="document.title='Paid';console.log('paid',{by:'card'});this.insertAdjacentHTML('afterend','<p id=done>Thank you</p>')">Pay now</button>
  <button type="button" id="ask" onclick="window.answer=confirm('Really?')">Remove</button>
  </form>
  <a href="/next">Next page</a>
  <div id="host"></div><iframe srcdoc="<button id=inner onclick='parent.framed=1'>In the frame</button>"></iframe>
  <div style="height:3000px"></div><footer>The end</footer>
</main>
<script>const r=document.getElementById('host').attachShadow({mode:'open'});r.innerHTML='<button class=deep>Deep button</button>';
r.querySelector('button').onclick=()=>{window.deep=true};fetch('/api/basket')</script>`;

let home: string;
let web: Server;
let origin: string;
let app: FakeApp;
let context: BrowserContext;
let worker: Worker;
let page: Page;
let panel: Page;

test.skip(
  !existsSync(HOST) || !existsSync(EXTENSION),
  "needs `npm run build:extension` and `cargo build`",
);

test.beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "monocode-extension-"));
  const profile = path.join(home, "profile");
  const data =
    process.platform === "darwin"
      ? path.join(home, "Library/Application Support/com.monocode.desktop")
      : path.join(home, ".local/share/com.monocode.desktop");
  const hosts = path.join(profile, "NativeMessagingHosts");
  mkdirSync(hosts, { recursive: true });
  writeFileSync(
    path.join(hosts, "com.monocode.browser.json"),
    JSON.stringify({
      name: "com.monocode.browser",
      description: "test",
      path: HOST,
      type: "stdio",
      allowed_origins: [`chrome-extension://${ID}/`],
    }),
  );
  const { build } = JSON.parse(
    readFileSync(path.join(EXTENSION, "build.json"), "utf8"),
  );
  app = new FakeApp(data, build);
  await app.start();
  web = createServer((request, response) => {
    if (request.url === "/api/basket") {
      response.writeHead(503).end("{}");
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      request.url === "/next"
        ? "<title>Next</title><h1>The next page</h1>"
        : PAGE,
    );
  });
  await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(web.address() as { port: number }).port}`;
  context = await chromium.launchPersistentContext(profile, {
    // The full browser, since the headless shell runs no extensions.
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH, args: [] }
      : { channel: "chromium" }),
    headless: true,
    colorScheme: "dark",
    env: { ...process.env, HOME: home, XDG_DATA_HOME: "" } as Record<
      string,
      string
    >,
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
    ],
  });
  worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  page = context.pages()[0] ?? (await context.newPage());
  await page.goto(origin);
});

test.afterEach(async () => {
  await context?.close();
  web?.close();
  await app?.stop();
  rmSync(home, { recursive: true, force: true });
});

/** The side panel's page. It works the same in a tab, which tests can reach. */
async function openPanel() {
  panel = await context.newPage();
  panel.on("pageerror", (error) => console.log("panel:", error.message));
  await panel.setViewportSize({ width: 400, height: 760 });
  await panel.goto(`chrome-extension://${ID}/browser-panel.html`);
}

async function shot(name: string, target = panel) {
  if (SHOTS) await target.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** Shares the shop page through the background script, as the panel does. */
async function shareShop(): Promise<number> {
  const tabId = await worker.evaluate(async (url) => {
    const tabs = await (
      globalThis as never as { chrome: typeof chrome }
    ).chrome.tabs.query({});
    return tabs.find((tab) => tab.url?.startsWith(url))!.id!;
  }, origin);
  await panel.evaluate(async (id) => {
    const { id: windowId } = await chrome.windows.getCurrent();
    const port = chrome.runtime.connect({ name: `panel:${windowId}` });
    port.postMessage({ type: "share", tabId: id, on: true });
  }, tabId);
  await expect
    .poll(() => app.links[0]?.tabs.map((tab) => tab.tabId))
    .toEqual([tabId]);
  return tabId;
}

async function chooseChat() {
  const chat = app.addChat("Fix the checkout", "/work/shop");
  app.addChat("Write release notes", "/work/site");
  await openPanel();
  await panel.locator(`[data-chat-row="${chat.id}"]`).click();
  await expect(panel.getByLabel("Message", { exact: true })).toBeVisible();
  await expect.poll(() => app.links[0]?.sessionId).toBe(chat.id);
  return chat.id;
}

test("asks which chat, last active first, and continues it live", async () => {
  const id = await (async () => {
    const chat = app.addChat("Fix the checkout", "/work/shop");
    app.addChat("Write release notes", "/work/site");
    app.update(chat.id, (session) => ({
      ...session,
      blocks: [
        { id: "u1", role: "user", text: "Why is the total wrong?" },
        {
          id: "a1",
          role: "assistant",
          text: "VAT is added twice in `Totals.php`:\n\n```php\n$total = $sum * 1.21;\n```",
        },
      ],
    }));
    return chat.id;
  })();
  await openPanel();
  const rows = panel.locator("[data-chat-row]");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Fix the checkout");
  await expect(rows.first()).toContainText("feature/checkout");
  await shot("1-picker");
  await panel.getByRole("searchbox").fill("site notes");
  await expect(rows).toHaveCount(1);
  await panel.getByRole("searchbox").fill("");
  await rows.first().click();

  await expect(panel.getByText("VAT is added twice")).toBeVisible();
  await panel.getByLabel("Message", { exact: true }).fill("Fix it");
  await panel.keyboard.press("Enter");
  await expect
    .poll(() => app.requests.find((r) => r.kind === "submit"))
    .toMatchObject({ sessionId: id, payload: { text: "Fix it" } });
  await expect(panel.getByLabel("Message", { exact: true })).toHaveValue("");

  app.update(id, (session) => ({
    ...session,
    busy: true,
    blocks: [
      ...session.blocks,
      { id: "u2", role: "user", text: "Fix it", startedAt: Date.now() },
      {
        id: "t1",
        role: "approval",
        text: "Run php bin/magento cache:clean",
        approval: { requestId: 7 },
      } as never,
    ],
  }));
  await expect(panel.getByText("Working").first()).toBeVisible();
  await shot("2-chat");
  await panel
    .getByRole("button", { name: /^(allow|approve|yes)/i })
    .first()
    .click();
  await expect
    .poll(() => app.requests.find((r) => r.kind === "approval")?.payload)
    .toEqual({ requestId: 7, decision: "allow" });
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await expect
    .poll(() => app.requests.some((r) => r.kind === "stop"))
    .toBe(true);

  // The app restarts: the panel finds it again and asks for the chat anew.
  await app.stop();
  await expect(panel.getByText("MonoCode is not running.")).toBeVisible();
  await shot("3-offline");
  app.requests = [];
  await app.start();
  await expect
    .poll(() => app.requests.some((r) => r.kind === "open"))
    .toBe(true);
  await expect(panel.getByText("MonoCode is not running.")).toHaveCount(0);
  await expect(panel.getByText("VAT is added twice")).toBeVisible();
});

test("reloads itself once after MonoCode was updated, and keeps its chat", async () => {
  const id = await chooseChat();
  const tabId = await shareShop();
  // Without it the browser refuses to load an unpacked extension again.
  const settings = await context.newPage();
  await settings.goto("chrome://extensions");
  await settings.evaluate(() =>
    (
      chrome as unknown as {
        developerPrivate: {
          updateProfileConfiguration(change: object): Promise<void>;
        };
      }
    ).developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }),
  );
  await app.stop();
  app.hellos = 0;
  app.build = "a newer build";
  await app.start();
  // Once as the old version, once as the reloaded one. The files here did not
  // change, so a third time would mean it keeps reloading.
  await expect.poll(() => app.hellos, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => app.links[0]?.sessionId).toBe(id);
  expect(app.links[0].tabs.map((tab) => tab.tabId)).toEqual([tabId]);
  expect(
    (await app.command(id, "browser.read", { mode: "text" })).text,
  ).toMatch(/Your basket/);
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  expect(app.hellos).toBe(2);
});

test("brings a right-clicked element and a selection into the message", async () => {
  await chooseChat();
  // The browser's own menu is out of a test's reach; its click is not.
  const click = (menuItemId: string, selectionText?: string) =>
    worker.evaluate(
      async ([item, text, url]) => {
        const tab = (await chrome.tabs.query({})).find((entry) =>
          entry.url?.startsWith(url!),
        )!;
        (
          chrome.contextMenus.onClicked as unknown as {
            dispatch(...args: unknown[]): void;
          }
        ).dispatch({ menuItemId: item, frameId: 0, selectionText: text }, tab);
      },
      [menuItemId, selectionText, origin],
    );
  await page.bringToFront();
  await page.locator("#pay").click({ button: "right" });
  await click("element");
  await expect(panel.locator('[data-page-context="element"]')).toContainText(
    "#pay",
  );
  await page.locator(".intro b").selectText();
  await click("selection", "ready");
  await expect(panel.locator('[data-page-context="selection"]')).toContainText(
    "ready",
  );
  await panel.bringToFront();
  await panel.getByLabel("Message", { exact: true }).fill("Make this green");
  await shot("4-context");
  await panel.keyboard.press("Enter");
  await expect
    .poll(() => app.requests.some((r) => r.kind === "submit"))
    .toBe(true);
  const { text } = app.requests.find((r) => r.kind === "submit")!.payload as {
    text: string;
  };
  expect(text).toMatch(/^Make this green\n\nElement on Checkout, http:\/\/127/);
  expect(text).toContain("`#pay`");
  expect(text).toContain("Pay now</button>");
  expect(text).toContain("`#main > p > b`");
  expect(text).toMatch(/Selected on Checkout[\s\S]*```text\nready\n```/);
  await expect(panel.locator("[data-page-context]")).toHaveCount(0);
});

test("lets the agent read and use shared pages, and only those", async () => {
  const id = await chooseChat();
  await expect(app.command(id, "browser.read")).rejects.toThrow(
    /No tab is shared/,
  );
  const tabId = await shareShop();
  const run = (action: string, input: object = {}) =>
    app.command(id, `browser.${action}`, input);

  await expect(run("read", { tabId: tabId + 999 })).rejects.toThrow(
    /not shared/,
  );
  await expect(run("open", { url: "file:///etc/hosts" })).rejects.toThrow(
    /http/,
  );

  const { elements } = (await run("read")) as {
    elements: { ref: string; role: string; name: string; value?: string }[];
  };
  const named = (name: string) =>
    elements.find((e) => e.name.startsWith(name))!;
  expect(named("Pay now").role).toBe("button");
  expect(named("Email").value).toBe("old@example.com");
  expect(named("Secret").value).toBe("(hidden)");
  expect(JSON.stringify(await run("read", { mode: "html" }))).not.toContain(
    "hunter2",
  );
  expect((await run("read", { mode: "text" })).text).toContain("Deep button");

  await run("type", {
    ref: named("Email").ref,
    text: "new@example.com",
    clear: true,
  });
  await expect(page.locator("[name=email]")).toHaveValue("new@example.com");
  await run("type", { ref: named("Email").ref, text: "", clear: true });
  await expect(page.locator("[name=email]")).toHaveValue("");
  await run("type", { ref: named("Email").ref, text: "ab" });
  await run("key", { key: "Backspace" });
  await run("key", { key: "Shift+c" });
  await expect(page.locator("[name=email]")).toHaveValue("aC");
  await expect(
    run("type", { selector: "[name=pw]", text: "guess" }),
  ).rejects.toThrow(/password/);
  await run("click", { selector: "[name=pw]" });
  await expect(run("type", { text: "guess" })).rejects.toThrow(/password/);
  await expect(run("key", { key: "x" })).rejects.toThrow(/password/);
  await expect(page.locator("[name=pw]")).toHaveValue("hunter2");
  expect(
    await run("select", { selector: "select", value: "Belgium" }),
  ).toMatchObject({
    selected: "Belgium",
  });
  await expect(page.locator("select")).toHaveValue("be");

  expect(await run("click", { ref: named("Pay now").ref })).toMatchObject({
    title: "Paid",
  });
  expect(await run("wait", { text: "Thank you" })).toMatchObject({
    found: true,
  });
  await run("click", { ref: named("Deep button").ref });
  await run("click", { selector: "iframe >>> #inner" });
  expect(
    await run("eval", { expression: "[window.deep, window.framed]" }),
  ).toEqual({
    value: [true, 1],
  });
  expect(
    await run("eval", {
      expression: "await fetch('/next').then(r => r.status)",
    }),
  ).toEqual({ value: 200 });
  await expect(run("eval", { expression: "nope()" })).rejects.toThrow(
    /nope is not/,
  );
  expect((await run("console", { pattern: "paid" })).entries[0].text).toBe(
    "paid Object",
  );
  expect((await run("network", { pattern: "/next" })).entries[0]).toMatchObject(
    {
      method: "GET",
      status: 200,
    },
  );

  // A dialog is answered instead of leaving the agent waiting. Playwright
  // closes them by itself unless somebody listens.
  page.on("dialog", () => {});
  expect(await run("click", { ref: named("Remove").ref })).toMatchObject({
    dialog: { type: "confirm", message: "Really?" },
  });
  await expect(run("read")).rejects.toThrow(/dialog/);
  await run("dialog", { accept: true });
  expect(await run("eval", { expression: "answer" })).toEqual({ value: true });

  await page.evaluate(() => {
    const cover = document.createElement("div");
    cover.className = "cover";
    document.body.append(cover);
  });
  await expect(run("click", { selector: "#pay" })).rejects.toThrow(
    /covered by <div.cover>/,
  );
  await page.evaluate(() => document.querySelector(".cover")!.remove());

  const view = await run("screenshot");
  const png = Buffer.from(view.image, "base64");
  // Width and height sit at fixed places in a PNG's first chunk.
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
    view.width,
    view.height,
  ]);
  const part = await run("screenshot", { selector: "#pay" });
  expect(part.height).toBeLessThan(80);
  if (SHOTS) {
    writeFileSync(path.join(SHOTS, "5-page.png"), png);
    writeFileSync(
      path.join(SHOTS, "6-element.png"),
      Buffer.from(part.image, "base64"),
    );
  }
  expect((await run("scroll", { dy: 500 })).y).toBeGreaterThan(300);

  await run("click", { selector: "a[href='/next']" });
  expect((await run("read", { mode: "text" })).text).toBe("The next page");
  expect((await run("navigate", { to: "back" })).title).toBe("Checkout");
  await expect(run("close")).rejects.toThrow(/tabs you opened/);

  const opened = await run("open", { url: `${origin}/next` });
  expect(opened.title).toBe("Next");
  expect((await run("tabs")).tabs).toHaveLength(2);
  await run("close", { tabId: opened.tabId });
  await expect.poll(() => app.links[0].tabs.length).toBe(1);

  // The browser's debugging notice goes away once the turn is over. Only the
  // extension's own connection to the tab counts, not Playwright's.
  const attached = () =>
    worker.evaluate(
      (id) =>
        chrome.debugger
          .sendCommand({ tabId: id }, "Runtime.evaluate", { expression: "1" })
          .then(
            () => true,
            () => false,
          ),
      tabId,
    );
  const before = await attached();
  app.update(id, (session) => ({ ...session, busy: true }));
  app.update(id, (session) => ({ ...session, busy: false }));
  expect(before).toBe(true);
  await expect.poll(attached, { timeout: 8_000 }).toBe(false);
  expect((await run("tabs")).tabs).toHaveLength(1);

  // Taking the tab out ends the access at once.
  await panel.bringToFront();
  await panel.getByRole("switch", { name: "Checkout" }).click();
  await expect(run("read", { tabId })).rejects.toThrow(/not shared/);
});
