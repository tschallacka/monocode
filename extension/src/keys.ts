/** Turns a name such as "Mod+Shift+k" into what the debugger types. */
export type KeyPress = {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  /** Editing shortcuts a Mac handles in the app and not in the page. */
  commands?: string[];
};

const NAMED: Record<string, [key: string, code: number, text?: string]> = {
  enter: ["Enter", 13, "\r"],
  tab: ["Tab", 9],
  escape: ["Escape", 27],
  esc: ["Escape", 27],
  backspace: ["Backspace", 8],
  delete: ["Delete", 46],
  space: [" ", 32, " "],
  arrowup: ["ArrowUp", 38],
  arrowdown: ["ArrowDown", 40],
  arrowleft: ["ArrowLeft", 37],
  arrowright: ["ArrowRight", 39],
  up: ["ArrowUp", 38],
  down: ["ArrowDown", 40],
  left: ["ArrowLeft", 37],
  right: ["ArrowRight", 39],
  home: ["Home", 36],
  end: ["End", 35],
  pageup: ["PageUp", 33],
  pagedown: ["PageDown", 34],
};

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const MODIFIERS: Record<string, number> = {
  alt: ALT,
  option: ALT,
  ctrl: CTRL,
  control: CTRL,
  cmd: META,
  command: META,
  meta: META,
  shift: SHIFT,
};

const MAC_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  v: "paste",
  x: "cut",
  z: "undo",
};

export function parseKey(name: string, mac: boolean): KeyPress {
  // "+" itself is a key too: "+" and "Shift++".
  const parts = name === "+" ? ["+"] : name.split(/\+(?!$)/);
  const last = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) {
    const modifier = part.trim().toLowerCase();
    const bit = modifier === "mod" ? (mac ? META : CTRL) : MODIFIERS[modifier];
    if (!bit) throw new Error(`"${part}" is not a modifier key.`);
    modifiers |= bit;
  }
  const named = NAMED[last.trim().toLowerCase()];
  const shortcut = modifiers & (CTRL | META | ALT);
  if (named) {
    const [key, code, text] = named;
    return {
      key,
      code: key === " " ? "Space" : key,
      windowsVirtualKeyCode: code,
      modifiers,
      ...(text && !shortcut ? { text } : {}),
    };
  }
  const functionKey = /^f([1-9]|1[0-2])$/i.exec(last);
  if (functionKey)
    return {
      key: last.toUpperCase(),
      code: last.toUpperCase(),
      windowsVirtualKeyCode: 111 + Number(functionKey[1]),
      modifiers,
    };
  if ([...last].length !== 1)
    throw new Error(
      `"${name}" is not a key. Use a name such as Enter, Escape, ArrowDown, a or Mod+a.`,
    );
  const letter = /[a-z]/i.test(last);
  const digit = /[0-9]/.test(last);
  const key = modifiers & SHIFT && letter ? last.toUpperCase() : last;
  const command =
    mac && modifiers === META ? MAC_COMMANDS[last.toLowerCase()] : "";
  return {
    key,
    code: letter ? `Key${last.toUpperCase()}` : digit ? `Digit${last}` : "",
    windowsVirtualKeyCode:
      letter || digit ? last.toUpperCase().charCodeAt(0) : 0,
    modifiers,
    ...(shortcut ? {} : { text: key }),
    ...(command ? { commands: [command] } : {}),
  };
}
