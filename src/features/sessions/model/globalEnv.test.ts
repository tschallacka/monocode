import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import {
  agentEnv,
  globalEnvLoadFailed,
  globalEnvSnapshot,
  loadGlobalEnv,
  resetGlobalEnvForTests,
  saveGlobalEnv,
} from "./globalEnv";

afterEach(() => {
  resetGlobalEnvForTests();
  mocks.invoke.mockReset();
  vi.restoreAllMocks();
});

describe("global environment", () => {
  it("loads once, keeps only valid variables, and serves the snapshot", async () => {
    mocks.invoke.mockResolvedValue({ TOKEN: "a", "BAD NAME": "x" });
    expect(globalEnvSnapshot()).toBeNull();
    await expect(loadGlobalEnv()).resolves.toEqual({ TOKEN: "a" });
    await loadGlobalEnv();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(globalEnvSnapshot()).toEqual({ TOKEN: "a" });
  });

  it("reads a failed load as none, flags it, and retries next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.invoke.mockRejectedValueOnce(new Error("keychain denied"));
    await expect(loadGlobalEnv()).resolves.toEqual({});
    expect(globalEnvLoadFailed()).toBe(true);
    expect(globalEnvSnapshot()).toBeNull();

    mocks.invoke.mockResolvedValueOnce({ TOKEN: "a" });
    await expect(loadGlobalEnv()).resolves.toEqual({ TOKEN: "a" });
    expect(globalEnvLoadFailed()).toBe(false);
  });

  it("publishes a save only after the store accepted it", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("disk full"));
    await expect(saveGlobalEnv({ A: "1" })).rejects.toThrow("disk full");
    expect(globalEnvSnapshot()).toBeNull();

    mocks.invoke.mockResolvedValueOnce(undefined);
    await saveGlobalEnv({ A: "1" });
    expect(mocks.invoke).toHaveBeenLastCalledWith("global_env_set", {
      env: { A: "1" },
    });
    expect(globalEnvSnapshot()).toEqual({ A: "1" });
  });

  it("lets a session's own value replace a global one", () => {
    expect(agentEnv({ A: "global", B: "b" }, { A: "session" })).toEqual({
      A: "session",
      B: "b",
    });
    expect(agentEnv(null, undefined)).toEqual({});
  });
});
