import { useEffect, useState } from "react";
import { IS_MAC } from "../../../platform/tauri/platform";
import { Modal } from "../../../shared/ui/Modal";
import {
  connectionAddress,
  databases,
  errorText,
  KIND_LABELS,
  type DatabaseSaved,
  type PhpstormSource,
} from "../model/databases";
import { CheckField, primaryButton, Problem, quietButton } from "./fields";

/** Copies data sources of the project's PhpStorm settings, which stay as is. */
export function PhpstormDialog({
  project,
  onClose,
  onImported,
}: {
  project: string;
  onClose: () => void;
  onImported: (saved: DatabaseSaved[]) => void;
}) {
  const [sources, setSources] = useState<PhpstormSource[]>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [passwords, setPasswords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<DatabaseSaved[]>();

  useEffect(() => {
    let gone = false;
    databases.phpstorm(project).then(
      (found) => {
        if (gone) return;
        setSources(found);
        setChosen(
          new Set(
            found
              .filter((one) => one.details && !one.imported)
              .map((one) => one.id),
          ),
        );
      },
      (reason: unknown) => {
        if (!gone) setError(errorText(reason));
      },
    );
    return () => {
      gone = true;
    };
  }, [project]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await databases.import(project, [...chosen], passwords);
      onImported(result);
      if (result.some((one) => one.warning)) setSaved(result);
      else onClose();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const usable = sources?.filter((one) => one.details) ?? [];
  return (
    <Modal title="Import from PhpStorm" size="md" fitViewport onClose={onClose}>
      {saved ? (
        <div className="flex flex-col gap-3 p-4">
          <p className="text-[12px] text-content/85">
            Imported {saved.length}{" "}
            {saved.length === 1 ? "connection" : "connections"}. Not everything
            came along:
          </p>
          <ul className="flex flex-col gap-2 text-[12px]">
            {saved
              .filter((one) => one.warning)
              .map((one) => (
                <li key={one.id}>
                  <span className="font-medium">{one.name}</span>
                  <span className="block break-words text-content/60">
                    {one.warning}
                  </span>
                </li>
              ))}
          </ul>
          <div className="flex justify-end">
            <button type="button" className={primaryButton} onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {!sources && !error ? (
            <p className="text-[12px] text-content/50">
              Reading the project's PhpStorm settings…
            </p>
          ) : null}
          {sources && !sources.length ? (
            <p className="text-[12px] leading-relaxed text-content/60">
              This project has no PhpStorm data sources. MonoCode looks in{" "}
              <span className="font-mono">.idea/dataSources.xml</span> in the
              project folder.
            </p>
          ) : null}
          {sources?.length ? (
            <ul className="flex max-h-[46vh] flex-col gap-1 overflow-y-auto overscroll-contain">
              {sources.map((source) => (
                <li
                  key={source.id}
                  className="rounded-md px-2 py-1.5 hover:bg-content/3"
                >
                  <CheckField
                    label={source.name}
                    hint={
                      source.details
                        ? [
                            KIND_LABELS[source.details.kind],
                            connectionAddress(source.details),
                            source.imported
                              ? "already imported, will be updated"
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : (source.problem ?? "")
                    }
                    disabled={!source.details}
                    checked={chosen.has(source.id)}
                    onChange={(event) => {
                      const next = new Set(chosen);
                      if (event.target.checked) next.add(source.id);
                      else next.delete(source.id);
                      setChosen(next);
                    }}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {usable.length ? (
            <div className="border-t border-content/8 pt-3">
              {IS_MAC ? (
                <CheckField
                  label="Also copy the passwords PhpStorm saved"
                  hint="macOS asks for your permission for each password. Without this, fill them in later."
                  checked={passwords}
                  onChange={(event) => setPasswords(event.target.checked)}
                />
              ) : (
                <p className="text-[11px] leading-4 text-content/45">
                  PhpStorm keeps passwords where MonoCode cannot read them on
                  this system. Fill them in after importing.
                </p>
              )}
            </div>
          ) : null}
          {error ? <Problem>{error}</Problem> : null}
          <div className="flex justify-end gap-2">
            <button type="button" className={quietButton} onClick={onClose}>
              Cancel
            </button>
            {usable.length ? (
              <button
                type="submit"
                className={primaryButton}
                disabled={busy || !chosen.size}
              >
                {busy ? "Importing…" : `Import ${chosen.size || ""}`.trim()}
              </button>
            ) : null}
          </div>
        </form>
      )}
    </Modal>
  );
}
