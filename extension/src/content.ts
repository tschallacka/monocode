import { describePicked, PageReader, type Picked } from "./page";
import type { PageCall } from "./messages";

/**
 * Runs on every page. It remembers what was right-clicked, so the menu item
 * can say which element that was, and answers the background script's
 * questions about the page. It sends nothing by itself.
 */
const scope = globalThis as typeof globalThis & {
  __monocodeStop?: () => void;
};
// An update of the extension puts a new copy beside one that is cut off.
scope.__monocodeStop?.();

const reader = new PageReader();
let picked: Element | undefined;

const remember = (event: MouseEvent) => {
  const target = event.composedPath()[0] as Node | undefined;
  picked =
    target?.nodeType === 1
      ? (target as Element)
      : (target?.parentElement ?? undefined);
};

function pickedNow(selection: boolean): Picked | null {
  const current = getSelection();
  const around =
    selection && current?.rangeCount
      ? current.getRangeAt(0).commonAncestorContainer
      : undefined;
  const element =
    around?.nodeType === 1
      ? (around as Element)
      : (around?.parentElement ?? picked);
  return element?.isConnected
    ? describePicked(element, selection ? String(current ?? "") : "")
    : null;
}

const answer = (
  message: PageCall | { type: "picked"; selection: boolean } | undefined,
  _sender: unknown,
  reply: (value: unknown) => void,
) => {
  try {
    if (message?.type === "picked")
      reply({ ok: true, value: pickedNow(message.selection) });
    else if (message?.type === "page") {
      const call = reader[message.method] as (input: unknown) => unknown;
      reply({ ok: true, value: call.call(reader, message.args) });
    }
  } catch (error) {
    reply({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

document.addEventListener("contextmenu", remember, {
  capture: true,
  passive: true,
});
chrome.runtime.onMessage.addListener(answer);
scope.__monocodeStop = () => {
  document.removeEventListener("contextmenu", remember, { capture: true });
  try {
    chrome.runtime.onMessage.removeListener(answer);
  } catch {
    // The copy that added it no longer has an extension behind it.
  }
};
