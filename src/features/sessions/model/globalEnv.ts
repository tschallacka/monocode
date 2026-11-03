import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { sessionEnv, type SessionEnv } from "./sessionEnv";

/**
 * Variables every agent starts with, under each session's own. Loaded once and
 * kept here; a failed load reads as none so a turn is never held up by it.
 */
let snapshot: SessionEnv | null = null;
let loading: Promise<SessionEnv> | null = null;
let failed = false;
const listeners = new Set<() => void>();

function publish(next: SessionEnv) {
  snapshot = next;
  for (const listener of listeners) listener();
}

/** Null until the first load has finished. */
export function globalEnvSnapshot(): SessionEnv | null {
  return snapshot;
}

export function loadGlobalEnv(): Promise<SessionEnv> {
  if (snapshot) return Promise.resolve(snapshot);
  loading ??= invoke<unknown>("global_env_get").then(
    (value) => {
      const env = sessionEnv(value);
      failed = false;
      publish(env);
      return env;
    },
    (error: unknown) => {
      console.error("Global environment variables not loaded:", error);
      failed = true;
      loading = null;
      return {};
    },
  );
  return loading;
}

/** The last load could not read them; a save now would replace them unseen. */
export function globalEnvLoadFailed(): boolean {
  return failed;
}

export async function saveGlobalEnv(env: SessionEnv): Promise<void> {
  const next = sessionEnv(env);
  await invoke("global_env_set", { env: next });
  publish(next);
}

export function subscribeGlobalEnv(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useGlobalEnv(): SessionEnv | null {
  return useSyncExternalStore(subscribeGlobalEnv, globalEnvSnapshot, () => null);
}

/** A session's own value wins over a global one of the same name. */
export function agentEnv(
  global: SessionEnv | null | undefined,
  session: SessionEnv | undefined,
): SessionEnv {
  return { ...(global ?? {}), ...(session ?? {}) };
}

export function resetGlobalEnvForTests(): void {
  snapshot = null;
  loading = null;
  failed = false;
  listeners.clear();
}
