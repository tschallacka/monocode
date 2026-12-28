// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { Chunks } from "./appLink";
import { pageUrl } from "./commands";
import { parseKey } from "./keys";
import { elementPath, findByPath, safeHtml } from "./page";
import { ago, matches } from "./panel/rows";

describe("element paths", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="app"><ul><li>a</li><li><a class="x">b</a></li></ul></div>
      <p id="twice"></p><p id="twice"><i>c</i></p>
      <div id="host"></div>`;
  });

  it("starts at the nearest id that is the only one", () => {
    const link = document.querySelector("a")!;
    expect(elementPath(link)).toBe("#app > ul > li:nth-of-type(2) > a");
    const italic = document.querySelector("i")!;
    expect(elementPath(italic)).toBe("html > body > p:nth-of-type(2) > i");
    for (const element of [link, italic])
      expect(findByPath(elementPath(element))).toBe(element);
  });

  it("goes through a shadow root and back", () => {
    const root = document
      .querySelector("#host")!
      .attachShadow({ mode: "open" });
    root.innerHTML = "<section><button>deep</button></section>";
    const button = root.querySelector("button")!;
    expect(elementPath(button)).toBe("#host >>> section > button");
    expect(findByPath("#host >>> button")).toBe(button);
  });

  it("says what is wrong with a path", () => {
    expect(() => findByPath("#nope")).toThrow(/Nothing on the page matches/);
    expect(() => findByPath("#app >>> b")).toThrow(/Nothing can be reached/);
  });

  it("keeps scripts and secrets out of the markup", () => {
    document.body.innerHTML = `<form><script>x()</script>
      <input type="password" value="secret"><input type="hidden" value="csrf">
      <input name="q" value="shoes"></form>`;
    const html = safeHtml(document.querySelector("form")!);
    expect(html).toContain("shoes");
    for (const hidden of ["x()", "secret", "csrf"])
      expect(html).not.toContain(hidden);
  });
});

describe("keys", () => {
  it("types letters and names", () => {
    expect(parseKey("a", true)).toMatchObject({
      key: "a",
      code: "KeyA",
      text: "a",
    });
    expect(parseKey("Shift+a", true)).toMatchObject({ key: "A", text: "A" });
    expect(parseKey("Enter", true)).toMatchObject({ key: "Enter", text: "\r" });
    expect(parseKey("+", true)).toMatchObject({ key: "+" });
    expect(parseKey("F5", true)).toMatchObject({ windowsVirtualKeyCode: 116 });
  });

  it("uses the platform's own shortcut key", () => {
    expect(parseKey("Mod+a", true)).toMatchObject({
      modifiers: 4,
      commands: ["selectAll"],
    });
    const elsewhere = parseKey("Mod+a", false);
    expect(elsewhere.modifiers).toBe(2);
    expect(elsewhere.commands).toBeUndefined();
    expect(elsewhere.text).toBeUndefined();
  });

  it("refuses what is not a key", () => {
    expect(() => parseKey("Entre", true)).toThrow(/not a key/);
    expect(() => parseKey("Hyper+a", true)).toThrow(/not a modifier/);
  });
});

describe("addresses", () => {
  it("fills in the scheme", () => {
    expect(pageUrl("example.com/a")).toBe("https://example.com/a");
    expect(pageUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(pageUrl("http://a.test")).toBe("http://a.test/");
  });

  it("opens web pages and nothing else", () => {
    for (const url of [
      "file:///etc/hosts",
      "javascript:alert(1)",
      "chrome://settings",
      "data:text/html,x",
    ])
      expect(() => pageUrl(url)).toThrow(/Only http/);
  });
});

it("puts a message in parts back together", () => {
  const chunks = new Chunks();
  const part = (id: string, index: number, data: string) => ({
    id,
    index,
    count: 2,
    data,
  });
  expect(chunks.add(part("a", 0, '{"x":'))).toBeUndefined();
  expect(chunks.add(part("b", 0, "other"))).toBeUndefined();
  expect(chunks.add(part("a", 1, "1}"))).toBe('{"x":1}');
});

it("finds chats by any words and says how long ago", () => {
  const row = {
    id: "1",
    title: "Fix the checkout",
    project: "shop",
    cwd: "/shop",
    harness: "claude" as const,
    updatedAt: 0,
    busy: false,
    waiting: false,
  };
  expect(matches(row, "shop CHECK")).toBe(true);
  expect(matches(row, "shop notes")).toBe(false);
  expect(matches(row, "")).toBe(true);
  const minute = 60_000;
  expect(
    [0, 5, 60 * 3, 60 * 50, 60 * 24 * 20].map((m) => ago(0, m * minute)),
  ).toEqual(["now", "5m", "3h", "2d", "2w"]);
});
