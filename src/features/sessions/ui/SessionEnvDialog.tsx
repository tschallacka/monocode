import { useEffect, useState, type FormEvent } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { agentEnv, loadGlobalEnv, useGlobalEnv } from "../model/globalEnv";
import {
  sessionEnvFromRows,
  sessionEnvPrefix,
  type SessionEnv,
  type SessionEnvRow,
} from "../model/sessionEnv";
import { EnvVarsEditor, envEditorRows } from "./EnvVarsEditor";

export function SessionEnvDialog({
  initial,
  sessionTitle,
  command,
  running,
  onSave,
  onClose,
}: {
  initial?: SessionEnv;
  sessionTitle: string;
  /** The agent's command, shown after the variables in the preview. */
  command: string;
  /** Saving restarts the agent; say so before it happens. */
  running: boolean;
  onSave: (env: SessionEnv) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<SessionEnvRow[]>(() =>
    envEditorRows(initial),
  );
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState("");
  const globalEnv = useGlobalEnv();
  useEffect(() => {
    void loadGlobalEnv();
  }, []);
  const result = sessionEnvFromRows(rows);
  const prefix = result.env
    ? sessionEnvPrefix(agentEnv(globalEnv, result.env))
    : "";
  const inherited = Object.keys(globalEnv ?? {}).filter(
    (name) => !(result.env && name in result.env),
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (result.error !== undefined) {
      setError(result.error);
      return;
    }
    onSave(result.env);
  };

  return (
    <Modal
      title="Environment variables"
      description={sessionTitle}
      size="md"
      onClose={onClose}
    >
      <form onSubmit={submit} className="flex flex-col gap-3 p-4 text-[12px]">
        <EnvVarsEditor
          rows={rows}
          onRowsChange={(next) => {
            setRows(next);
            if (error) setError("");
          }}
          revealed={revealed}
          onRevealedChange={setRevealed}
          autoFocus
        />
        {inherited.length ? (
          <span className="text-[11px] text-content/45">
            Also from your global variables:{" "}
            <span className="font-mono text-content/60">
              {inherited.join(", ")}
            </span>
            . A variable here with the same name replaces the global one.
          </span>
        ) : null}
        {error ? (
          <span role="alert" className="text-[11px] text-red-400">
            {error}
          </span>
        ) : prefix ? (
          <code
            aria-label="Command preview"
            className={`block overflow-x-auto whitespace-pre rounded-md bg-content/5 px-2.5 py-2 font-mono text-[11px] text-content/70 ${
              revealed ? "" : "blur-[3px] hover:blur-none"
            }`}
          >
            {`${prefix} ${command}`}
          </code>
        ) : null}
        <span className="text-[11px] text-content/45">
          The agent starts with these variables, so its commands can use them.
          They are stored encrypted, with the key in the system keychain.
          {running
            ? " Saving stops the running agent; your next message resumes this conversation with them."
            : ""}
        </span>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 hover:bg-content/8 active:scale-[0.97]"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="rounded-md bg-accent px-3 py-1.5 font-medium text-white hover:brightness-110 active:scale-[0.97]"
          >
            {running ? "Save and restart" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
