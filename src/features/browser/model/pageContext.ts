/**
 * Something picked on a page with the browser's right-click menu, on its way
 * into a message. It becomes plain text the reader can see in the chat.
 */
export type PageContext = {
  id: string;
  kind: "selection" | "element";
  tabId?: number;
  url: string;
  title: string;
  /** CSS path of the element, or of the one around the selection. */
  path?: string;
  /** The selected text, or the element's own. */
  text?: string;
  html?: string;
  /** The frame it was in, when that is not the page itself. */
  frameUrl?: string;
};

const MAX_TEXT = 20_000;
const MAX_HTML = 6_000;

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function oneLine(text: string, limit: number): string {
  return clip(text.replace(/\s+/g, " ").trim(), limit);
}

/** Fenced so that nothing inside can close the block early. */
function fenced(text: string, language = ""): string {
  const longest = Math.max(
    2,
    ...[...text.matchAll(/`+/g)].map((run) => run[0].length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function inlineCode(text: string): string {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

function where(context: PageContext): string {
  const title = oneLine(context.title, 120).replace(/[[\]]/g, "");
  const tab =
    context.tabId === undefined ? "" : ` (browser tab ${context.tabId})`;
  const frame = context.frameUrl ? `, in the frame ${context.frameUrl}` : "";
  return `${title || "a page"}, ${context.url}${tab}${frame}`;
}

export function formatPageContext(context: PageContext): string {
  const parts =
    context.kind === "selection"
      ? [`Selected on ${where(context)}:`]
      : [`Element on ${where(context)}:`];
  if (context.path) parts.push(inlineCode(oneLine(context.path, 1_000)));
  if (context.kind === "selection")
    parts.push(fenced(clip(context.text ?? "", MAX_TEXT), "text"));
  else if (context.html)
    parts.push(fenced(clip(context.html, MAX_HTML), "html"));
  return parts.join("\n\n");
}

/** The message as it is sent: what was typed, then what was picked. */
export function messageWithContext(
  text: string,
  contexts: readonly PageContext[],
): string {
  return [text.trim(), ...contexts.map(formatPageContext)]
    .filter(Boolean)
    .join("\n\n");
}

/** A short name for the chip above the composer. */
export function pageContextLabel(context: PageContext): string {
  if (context.kind === "selection")
    return `“${oneLine(context.text ?? "", 60)}”`;
  const last = context.path?.split(" > ").pop() ?? "element";
  const text = oneLine(context.text ?? "", 40);
  return text ? `${last} · ${text}` : last;
}
