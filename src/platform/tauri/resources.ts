import { invoke } from "@tauri-apps/api/core";

/** A process running under one of MonoCode's agents, or a `!command`. */
export type OwnedProcess = {
  pid: number;
  parent: number;
  /** Changes when the kernel reuses a pid, so it names one process for good. */
  identity: string;
  /** The harness child it runs under, or `bash:<id>` for a `!command`. */
  sessionId: string;
  cwd: string;
  command: string;
  cpuPercent: number;
  memoryBytes: number;
  /** The agent itself, or a `!command`'s own shell. */
  agent: boolean;
  startedAtMs?: number | null;
  cpuTimeMs?: number | null;
  threads?: number | null;
  diskReadBytes?: number | null;
  diskWrittenBytes?: number | null;
};

/** Everything running for the user on this computer. Empty outside macOS. */
export function listOwnedProcesses(): Promise<OwnedProcess[]> {
  return invoke<OwnedProcess[]>("resource_processes", { bash: true });
}
