/**
 * Reads a page and finds elements in it. Runs in the extension's own world on
 * the page, so the page cannot see or change it.
 */

/** Steps from the page into a shadow root or a same-origin frame. */
const INTO = " >>> ";
const HIDDEN_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "gridcell",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

export type Target = { ref?: string; selector?: string };
export type ElementRow = {
  ref: string;
  role: string;
  name: string;
  value?: string;
  state?: string;
  href?: string;
  offscreen?: boolean;
};

/** Elements belong to their own frame's globals, so `instanceof` fails there. */
function isElement(node: unknown): node is Element {
  return (node as Node | null)?.nodeType === 1;
}
function tag(element: Element): string {
  return element.tagName.toUpperCase();
}

function frameDocument(element: Element): Document | null {
  if (tag(element) !== "IFRAME" && tag(element) !== "FRAME") return null;
  try {
    return (element as HTMLIFrameElement).contentDocument;
  } catch {
    return null;
  }
}

function isUnique(root: Document | ShadowRoot, selector: string): boolean {
  try {
    return root.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

function ownSelector(element: Element): string {
  const name = CSS.escape(element.localName);
  const siblings = [...(element.parentNode?.children ?? [])].filter(
    (other) => other.localName === element.localName,
  );
  return siblings.length > 1
    ? `${name}:nth-of-type(${siblings.indexOf(element) + 1})`
    : name;
}

/** A path from the nearest element with an id of its own, as short as it can be. */
function pathWithin(root: Document | ShadowRoot, element: Element): string {
  const steps: string[] = [];
  let current: Element | null = element;
  while (current) {
    if (current.id) {
      const byId = `#${CSS.escape(current.id)}`;
      if (isUnique(root, byId)) {
        steps.unshift(byId);
        break;
      }
    }
    steps.unshift(ownSelector(current));
    current = current.parentElement;
  }
  return steps.join(" > ");
}

/** The element's CSS path, through every shadow root and frame above it. */
export function elementPath(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  while (current) {
    const root = current.getRootNode() as Document | ShadowRoot;
    parts.unshift(pathWithin(root, current));
    if ("host" in root) {
      current = root.host;
      continue;
    }
    try {
      current = (root as Document).defaultView?.frameElement ?? null;
    } catch {
      current = null;
    }
  }
  return parts.join(INTO);
}

export function findByPath(path: string, root: Document = document): Element {
  let scope: Document | ShadowRoot = root;
  let found: Element | null = null;
  for (const part of path.split(INTO.trim()).map((step) => step.trim())) {
    if (found) {
      const inside: Document | ShadowRoot | null =
        frameDocument(found) ?? found.shadowRoot;
      if (!inside)
        throw new Error(
          `Nothing can be reached inside ${describe(found)}. It may be a frame from another site.`,
        );
      scope = inside;
    }
    try {
      found = scope.querySelector(part);
    } catch {
      throw new Error(`"${part}" is not a valid CSS selector.`);
    }
    if (!found) throw new Error(`Nothing on the page matches "${part}".`);
  }
  return found!;
}

function describe(element: Element): string {
  const id = element.id ? `#${element.id}` : "";
  const classes = [...element.classList]
    .slice(0, 2)
    .map((name) => `.${name}`)
    .join("");
  return `<${element.localName}${id}${classes}>`;
}

function isVisible(element: Element): boolean {
  const view = element.ownerDocument.defaultView;
  const style = view?.getComputedStyle(element);
  if (!style || style.visibility === "hidden" || style.display === "none")
    return false;
  const box = element.getBoundingClientRect();
  return box.width > 0 && box.height > 0;
}

function squash(text: string | null | undefined, limit = 120): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

function isPassword(element: Element): boolean {
  return (
    tag(element) === "INPUT" &&
    ((element as HTMLInputElement).type === "password" ||
      /password|one-time-code|cc-/.test(
        element.getAttribute("autocomplete") ?? "",
      ))
  );
}

function refusePassword(element: Element) {
  if (
    tag(element) === "INPUT" &&
    (element as HTMLInputElement).type === "password"
  )
    throw new Error(
      "This is a password field. Ask the user to fill it in themselves.",
    );
}

function roleOf(element: Element): string {
  const role = element.getAttribute("role")?.trim().split(/\s+/)[0];
  if (role) return role;
  switch (tag(element)) {
    case "A":
      return element.hasAttribute("href") ? "link" : "";
    case "BUTTON":
    case "SUMMARY":
      return "button";
    case "SELECT":
      return "combobox";
    case "TEXTAREA":
      return "textbox";
    case "INPUT": {
      const type = (element as HTMLInputElement).type;
      if (type === "hidden") return "";
      if (type === "checkbox" || type === "radio") return type;
      if (["button", "submit", "reset", "image"].includes(type))
        return "button";
      return type === "range" ? "slider" : "textbox";
    }
    default:
      if (/^H[1-6]$/.test(tag(element))) return "heading";
      if ((element as HTMLElement).isContentEditable) {
        const parent = element.parentElement;
        return parent?.isContentEditable ? "" : "textbox";
      }
      return "";
  }
}

function nameOf(element: Element): string {
  const root = element.getRootNode() as Document | ShadowRoot;
  const labelled = element
    .getAttribute("aria-labelledby")
    ?.split(/\s+/)
    .map((id) => root.getElementById(id)?.textContent ?? "")
    .join(" ");
  const labels = (element as HTMLInputElement).labels;
  const input = tag(element) === "INPUT" ? (element as HTMLInputElement) : null;
  return (
    squash(labelled) ||
    squash(element.getAttribute("aria-label")) ||
    squash(labels && [...labels].map((label) => label.textContent).join(" ")) ||
    squash(
      input && ["button", "submit", "reset"].includes(input.type)
        ? input.value
        : "",
    ) ||
    squash(
      tag(element) === "SELECT" || tag(element) === "TEXTAREA"
        ? ""
        : (element as HTMLElement).innerText,
    ) ||
    squash(element.getAttribute("placeholder")) ||
    squash(element.getAttribute("title")) ||
    squash(element.querySelector("img[alt]")?.getAttribute("alt")) ||
    squash(element.getAttribute("name"))
  );
}

function valueOf(element: Element): string | undefined {
  if (isPassword(element))
    return (element as HTMLInputElement).value ? "(hidden)" : undefined;
  if (tag(element) === "SELECT")
    return squash(
      [...(element as HTMLSelectElement).selectedOptions]
        .map((option) => option.label)
        .join(", "),
    );
  if (tag(element) === "TEXTAREA" || roleOf(element) === "textbox")
    return squash((element as HTMLInputElement).value) || undefined;
  return undefined;
}

function stateOf(element: Element): string | undefined {
  const input = element as HTMLInputElement;
  const aria = (name: string) => element.getAttribute(`aria-${name}`);
  const states = [
    (input.disabled || aria("disabled") === "true") && "disabled",
    (input.checked || aria("checked") === "true") && "checked",
    aria("selected") === "true" && "selected",
    aria("expanded") === "true" && "expanded",
    aria("expanded") === "false" && "collapsed",
    input.required && "required",
    element.ownerDocument.activeElement === element && "focused",
  ].filter(Boolean);
  return states.length ? states.join(", ") : undefined;
}

/** Every element in reading order, into shadow roots and same-origin frames. */
function* walk(root: Document | ShadowRoot | Element): Generator<Element> {
  const children = isElement(root) ? [root] : [...root.children];
  for (const element of children) {
    if (HIDDEN_TAGS.has(tag(element))) continue;
    yield element;
    const inside = frameDocument(element) ?? element.shadowRoot;
    if (inside) yield* walk(inside);
    for (const child of [...element.children]) yield* walk(child);
  }
}

/** Where the element's top-left corner is in the page's own viewport. */
function frameOffset(element: Element): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let view = element.ownerDocument.defaultView;
  while (view && view !== window) {
    const frame: Element | null = view.frameElement;
    if (!frame) break;
    const box = frame.getBoundingClientRect();
    x += box.left + frame.clientLeft;
    y += box.top + frame.clientTop;
    view = frame.ownerDocument.defaultView;
  }
  return { x, y };
}

export class PageReader {
  private refs = new Map<string, WeakRef<Element>>();
  private names = new WeakMap<Element, string>();
  private next = 1;

  private refFor(element: Element): string {
    let ref = this.names.get(element);
    if (!ref) {
      ref = `e${this.next++}`;
      this.names.set(element, ref);
      this.refs.set(ref, new WeakRef(element));
    }
    return ref;
  }

  find({ ref, selector }: Target): Element {
    if (ref) {
      const element = this.refs.get(ref)?.deref();
      if (!element?.isConnected)
        throw new Error(
          `${ref} is no longer on the page. Read the page again for new refs.`,
        );
      return element;
    }
    if (selector) return findByPath(selector);
    throw new Error('Say which element with "ref" or "selector".');
  }

  /** The things on the page a person could use, and its headings. */
  elements({
    filter,
    selector,
    limit = 150,
  }: {
    filter?: string;
    selector?: string;
    limit?: number;
  }): { elements: ElementRow[]; more: number } {
    const wanted = filter?.toLowerCase();
    const rows: ElementRow[] = [];
    let more = 0;
    const root = selector ? findByPath(selector) : document;
    for (const element of walk(root)) {
      const role = roleOf(element);
      if (
        !role ||
        (role !== "heading" &&
          !INTERACTIVE_ROLES.has(role) &&
          !(element as HTMLElement).isContentEditable)
      )
        continue;
      if (!isVisible(element)) continue;
      const name = nameOf(element);
      const href =
        role === "link"
          ? squash(element.getAttribute("href"), 200) || undefined
          : undefined;
      if (
        wanted &&
        !`${role} ${name} ${href ?? ""}`.toLowerCase().includes(wanted)
      )
        continue;
      if (rows.length >= limit) {
        more += 1;
        continue;
      }
      const box = element.getBoundingClientRect();
      const { y } = frameOffset(element);
      const value = valueOf(element);
      const state = stateOf(element);
      rows.push({
        ref: this.refFor(element),
        role,
        name,
        ...(value ? { value } : {}),
        ...(state ? { state } : {}),
        ...(href ? { href } : {}),
        ...(box.bottom + y < 0 || box.top + y > innerHeight
          ? { offscreen: true }
          : {}),
      });
    }
    return { elements: rows, more };
  }

  text({ ref, selector }: Target): string {
    const root = ref || selector ? this.find({ ref, selector }) : document.body;
    if (!root) return "";
    const parts = [(root as HTMLElement).innerText ?? root.textContent ?? ""];
    // innerText stops at shadow roots and frames.
    for (const element of walk(root)) {
      const inside = frameDocument(element)?.body ?? element.shadowRoot;
      if (!inside || !isVisible(element)) continue;
      parts.push(
        isElement(inside)
          ? (inside as HTMLElement).innerText
          : [...inside.children]
              .filter((child) => !HIDDEN_TAGS.has(tag(child)))
              .map((child) => (child as HTMLElement).innerText ?? "")
              .join("\n"),
      );
    }
    return parts
      .join("\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  html(target: Target): string {
    const element =
      target.ref || target.selector
        ? this.find(target)
        : document.documentElement;
    return safeHtml(element);
  }

  /** Scrolls the element into view and says where to click it. */
  locate(target: Target): {
    x: number;
    y: number;
    width: number;
    height: number;
    element: string;
    covered?: string;
  } {
    const element = this.find(target);
    element.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: "instant",
    });
    if (!isVisible(element))
      throw new Error(`${describe(element)} is on the page but not visible.`);
    const box = element.getBoundingClientRect();
    const offset = frameOffset(element);
    const inside = {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
    };
    const root = element.getRootNode() as Document | ShadowRoot;
    const hit = root.elementFromPoint?.(inside.x, inside.y) ?? null;
    const reaches =
      !hit ||
      element.contains(hit) ||
      hit.contains(element) ||
      [...((element as HTMLInputElement).labels ?? [])].some((label) =>
        label.contains(hit),
      );
    return {
      x: inside.x + offset.x,
      y: inside.y + offset.y,
      width: box.width,
      height: box.height,
      element: describe(element),
      ...(reaches ? {} : { covered: describe(hit!) }),
    };
  }

  /** Checks the field that has the cursor, for typing that names none. */
  cursor() {
    let element = document.activeElement;
    for (;;) {
      const inside: Element | null | undefined =
        element?.shadowRoot?.activeElement ??
        (element as HTMLIFrameElement | null)?.contentDocument?.activeElement;
      if (!inside) break;
      element = inside;
    }
    if (element) refusePassword(element);
  }

  focus(target: Target & { clear?: boolean }): {
    element: string;
    /** Whether there is old text for a key press to remove. */
    selected: boolean;
  } {
    const element = this.find(target) as HTMLInputElement;
    refusePassword(element);
    element.scrollIntoView({ block: "center", behavior: "instant" });
    element.focus();
    const doc = element.ownerDocument;
    const root = element.getRootNode() as Document | ShadowRoot;
    if (root.activeElement !== element && !element.contains(root.activeElement))
      throw new Error(`${describe(element)} cannot be typed in.`);
    if (!target.clear) return { element: describe(element), selected: false };
    if (typeof element.select === "function") {
      element.select();
      return { element: describe(element), selected: !!element.value };
    }
    const range = doc.createRange();
    range.selectNodeContents(element);
    const selection = doc.defaultView?.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return { element: describe(element), selected: !!element.textContent };
  }

  select(target: Target & { value: string }): { selected: string } {
    const element = this.find(target);
    if (tag(element) !== "SELECT")
      throw new Error(
        `${describe(element)} is not a select. Click it and pick an option instead.`,
      );
    const select = element as HTMLSelectElement;
    const options = [...select.options];
    const wanted = target.value.trim().toLowerCase();
    const option =
      options.find((entry) => entry.value === target.value) ??
      options.find((entry) => entry.label.trim().toLowerCase() === wanted);
    if (!option)
      throw new Error(
        `No option "${target.value}". It has: ${options
          .slice(0, 40)
          .map((entry) => squash(entry.label, 60))
          .join(", ")}.`,
      );
    select.focus();
    // Through the element's own setter, which frameworks watch.
    option.selected = true;
    const EventType = element.ownerDocument.defaultView?.Event ?? Event;
    select.dispatchEvent(new EventType("input", { bubbles: true }));
    select.dispatchEvent(new EventType("change", { bubbles: true }));
    return { selected: option.label };
  }

  scroll(target: Target & { dx?: number; dy?: number }): {
    x: number;
    y: number;
    height: number;
    viewport: number;
  } {
    if (target.dx === undefined && target.dy === undefined)
      this.find(target).scrollIntoView({
        block: "center",
        behavior: "instant",
      });
    else {
      const by = { left: target.dx ?? 0, top: target.dy ?? 0 };
      const scroller =
        target.ref || target.selector ? this.find(target) : window;
      scroller.scrollBy({ ...by, behavior: "instant" });
    }
    return {
      x: Math.round(scrollX),
      y: Math.round(scrollY),
      height: document.documentElement.scrollHeight,
      viewport: innerHeight,
    };
  }

  present({ selector, text }: { selector?: string; text?: string }): boolean {
    if (selector) {
      try {
        if (!isVisible(findByPath(selector))) return false;
      } catch (error) {
        if (String(error).includes("not a valid")) throw error;
        return false;
      }
    }
    return !text || this.text({}).includes(text);
  }
}

/** Markup without scripts and without what was typed in password fields. */
export function safeHtml(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  for (const node of [...copy.querySelectorAll("script, style, noscript")])
    node.remove();
  for (const node of [copy, ...copy.querySelectorAll("input")])
    if (isPassword(node) || node.getAttribute("type") === "hidden")
      node.removeAttribute("value");
  return copy.outerHTML;
}

export type Picked = {
  path: string;
  html: string;
  text: string;
  selection: string;
  frameUrl?: string;
};

/** What the user right-clicked, described for a message. */
export function describePicked(element: Element, selection: string): Picked {
  let outer = false;
  try {
    outer = window.top !== window && !window.frameElement;
  } catch {
    outer = true;
  }
  return {
    path: elementPath(element),
    html: safeHtml(element),
    text: isPassword(element)
      ? ""
      : squash((element as HTMLElement).innerText ?? element.textContent, 200),
    selection,
    // A frame from another site hides the rest of the path.
    ...(outer ? { frameUrl: location.href } : {}),
  };
}
