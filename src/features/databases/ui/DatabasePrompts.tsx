import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useEffect, useState } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { databases } from "../model/databases";
import { primaryButton, quietButton, textField } from "./fields";

type Prompt = { id: string; message: string; confirm: boolean };
type PromptEvent = Prompt | { id: string; done: true };

/** Shows what OpenSSH asks while a tunnel to a database is being made. */
export function DatabasePrompts() {
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  useEffect(() => {
    const listening = getCurrentWebviewWindow().listen<PromptEvent>(
      "monocode-databases-prompt",
      ({ payload }) =>
        setPrompts((all) =>
          "done" in payload
            ? all.filter((one) => one.id !== payload.id)
            : [...all, payload],
        ),
    );
    return () => {
      void listening.then((stop) => stop());
    };
  }, []);
  const prompt = prompts[0];
  if (!prompt) return null;
  return (
    <PromptDialog
      key={prompt.id}
      prompt={prompt}
      onAnswer={(answer) => {
        setPrompts((all) => all.filter((one) => one.id !== prompt.id));
        void databases.answer(prompt.id, answer).catch(() => {});
      }}
    />
  );
}

function PromptDialog({
  prompt,
  onAnswer,
}: {
  prompt: Prompt;
  onAnswer: (answer: string | null) => void;
}) {
  const [answer, setAnswer] = useState("");
  return (
    <Modal
      title="SSH tunnel to a database"
      size="sm"
      onClose={() => onAnswer(null)}
    >
      <form
        className="flex flex-col gap-3 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          onAnswer(prompt.confirm ? "yes" : answer);
        }}
      >
        <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-content/70">
          {prompt.message}
        </p>
        {prompt.confirm ? null : (
          <input
            autoFocus
            type="password"
            aria-label="SSH password or passphrase"
            autoComplete="off"
            className={textField}
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
          />
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className={quietButton}
            onClick={() => onAnswer(prompt.confirm ? "no" : null)}
          >
            {prompt.confirm ? "Reject" : "Cancel"}
          </button>
          <button type="submit" className={primaryButton}>
            {prompt.confirm ? "Trust host and continue" : "Continue"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
