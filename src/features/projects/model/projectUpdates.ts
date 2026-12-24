import { useSyncExternalStore } from "react";
import { pathKey } from "../../../shared/lib/paths";

const KEY = "monocode.projectUpdates.v1";

export type UnreadReplies = {
  /** The project's `pathKey`. */
  project: string;
  count: number;
};

export type ProjectUpdates = {
  /** When an agent last replied or asked something, by project `pathKey`. */
  updatedAt: Readonly<Record<string, number>>;
  /** Replies that finished while their session was not open, by session id. */
  unread: Readonly<Record<string, UnreadReplies>>;
};

const NONE: ProjectUpdates = { updatedAt: {}, unread: {} };

const listeners = new Set<() => void>();
let cached = NONE;
let cachedRaw: string | null = null;

function readRaw(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return cachedRaw;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parse(raw: string | null): ProjectUpdates {
  if (!raw) return NONE;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return NONE;
    const updatedAt: Record<string, number> = {};
    for (const [key, at] of Object.entries(
      isRecord(parsed.updatedAt) ? parsed.updatedAt : {},
    ))
      if (typeof at === "number" && Number.isFinite(at)) updatedAt[key] = at;
    const unread: Record<string, UnreadReplies> = {};
    for (const [id, entry] of Object.entries(
      isRecord(parsed.unread) ? parsed.unread : {},
    )) {
      if (!isRecord(entry) || typeof entry.project !== "string") continue;
      if (typeof entry.count !== "number" || !(entry.count > 0)) continue;
      unread[id] = { project: entry.project, count: Math.floor(entry.count) };
    }
    return { updatedAt, unread };
  } catch {
    return NONE;
  }
}

/** The same object until something changes, in this window or another. */
export function loadProjectUpdates(): ProjectUpdates {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cached = parse(raw);
  }
  return cached;
}

function change(next: ProjectUpdates): void {
  if (next === loadProjectUpdates()) return;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // private mode / quota: it still holds for this window
  }
  cachedRaw = readRaw();
  cached = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useProjectUpdates(): ProjectUpdates {
  return useSyncExternalStore(subscribe, loadProjectUpdates, () => NONE);
}

export function noteProjectUpdate(path: string, at = Date.now()): void {
  if (!path || path === "~") return;
  const current = loadProjectUpdates();
  const key = pathKey(path);
  if ((current.updatedAt[key] ?? 0) >= at) return;
  change({ ...current, updatedAt: { ...current.updatedAt, [key]: at } });
}

/** Gives projects a time to start from, without touching ones that have it. */
export function seedProjectUpdates(times: ReadonlyMap<string, number>): void {
  const current = loadProjectUpdates();
  const missing = [...times].flatMap(([path, at]) => {
    const key = pathKey(path);
    return key in current.updatedAt ? [] : [[key, at] as const];
  });
  if (!missing.length) return;
  change({
    ...current,
    updatedAt: { ...current.updatedAt, ...Object.fromEntries(missing) },
  });
}

export function noteUnreadReply(sessionId: string, path: string): void {
  if (!path || path === "~") return;
  const current = loadProjectUpdates();
  const count = (current.unread[sessionId]?.count ?? 0) + 1;
  change({
    ...current,
    unread: {
      ...current.unread,
      [sessionId]: { project: pathKey(path), count },
    },
  });
}

function dropUnread(
  current: ProjectUpdates,
  drop: (sessionId: string, entry: UnreadReplies) => boolean,
): ProjectUpdates {
  const all = Object.entries(current.unread);
  const kept = all.filter(([id, entry]) => !drop(id, entry));
  return kept.length === all.length
    ? current
    : { ...current, unread: Object.fromEntries(kept) };
}

export function markSessionRead(sessionId: string): void {
  change(dropUnread(loadProjectUpdates(), (id) => id === sessionId));
}

export function markProjectRead(path: string): void {
  const key = pathKey(path);
  change(dropUnread(loadProjectUpdates(), (_, entry) => entry.project === key));
}

export function forgetProjectUpdates(path: string): void {
  markProjectRead(path);
  const current = loadProjectUpdates();
  const { [pathKey(path)]: gone, ...updatedAt } = current.updatedAt;
  if (gone !== undefined) change({ ...current, updatedAt });
}

export function rebaseProjectUpdates(from: string, to: string): void {
  const oldKey = pathKey(from);
  const newKey = pathKey(to);
  if (oldKey === newKey) return;
  const current = loadProjectUpdates();
  const updatedAt: Record<string, number> = { ...current.updatedAt };
  const at = updatedAt[oldKey];
  delete updatedAt[oldKey];
  if (at !== undefined)
    updatedAt[newKey] = Math.max(at, updatedAt[newKey] ?? 0);
  change({
    updatedAt,
    unread: Object.fromEntries(
      Object.entries(current.unread).map(([id, entry]) => [
        id,
        entry.project === oldKey ? { ...entry, project: newKey } : entry,
      ]),
    ),
  });
}

/** Unread replies per project, by `pathKey`. */
export function unreadByProject({
  unread,
}: ProjectUpdates): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { project, count } of Object.values(unread))
    counts.set(project, (counts.get(project) ?? 0) + count);
  return counts;
}

/** Latest update first. A project without one goes by when it was opened. */
export function byLatestUpdate<T extends { path: string; openedAt: number }>(
  projects: readonly T[],
  updatedAt: ProjectUpdates["updatedAt"],
): T[] {
  const at = (item: T) => updatedAt[pathKey(item.path)] ?? item.openedAt;
  return [...projects].sort((a, b) => at(b) - at(a));
}
