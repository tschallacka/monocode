import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { SearchableSelect } from "../../../shared/ui/SearchableSelect";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  databases,
  DEFAULT_PORTS,
  errorText,
  KIND_LABELS,
  type DatabaseConnection,
  type DatabaseDetails,
  type DatabaseKind,
  type DatabaseTls,
} from "../model/databases";
import {
  CheckField,
  Field,
  primaryButton,
  Problem,
  quietButton,
  TextField,
} from "./fields";

const TLS_LABELS: Record<DatabaseTls, string> = {
  prefer: "When the server offers it",
  verify: "Always, and check the certificate",
  off: "Never",
};

function options<T extends string>(labels: Record<T, string>) {
  return (Object.keys(labels) as T[]).map((value) => ({
    value,
    label: labels[value],
  }));
}

function port(text: string): number | null {
  const value = Number(text);
  return text.trim() ? (Number.isInteger(value) ? value : NaN) : null;
}

/** Adds a connection, or changes the one passed in. */
export function ConnectionDialog({
  project,
  connection,
  onClose,
  onSaved,
}: {
  project: string;
  connection?: DatabaseConnection;
  onClose: () => void;
  /** After saving; `connected` tells whether it was connected too. */
  onSaved: (id: string, connected: boolean) => void;
}) {
  // A connection that was saved but would not connect is changed next time.
  const [id, setId] = useState(connection?.id ?? null);
  const [name, setName] = useState(connection?.name ?? "");
  const [kind, setKind] = useState<DatabaseKind>(connection?.kind ?? "mysql");
  const [host, setHost] = useState(connection?.host ?? "");
  const [portText, setPortText] = useState(String(connection?.port ?? ""));
  const [socket, setSocket] = useState(connection?.socket ?? "");
  const [file, setFile] = useState(connection?.file ?? "");
  const [user, setUser] = useState(connection?.user ?? "");
  const [password, setPassword] = useState<string>();
  const [database, setDatabase] = useState(connection?.database ?? "");
  const [tls, setTls] = useState<DatabaseTls>(connection?.tls ?? "prefer");
  const [tunnel, setTunnel] = useState(Boolean(connection?.ssh));
  const [ssh, setSsh] = useState({
    host: connection?.ssh?.host ?? "",
    user: connection?.ssh?.user ?? "",
    port: String(connection?.ssh?.port ?? ""),
    keyPath: connection?.ssh?.keyPath ?? "",
  });
  const [shared, setShared] = useState(
    connection ? !connection.project : false,
  );
  const [agents, setAgents] = useState(connection?.agents ?? true);
  const [redact, setRedact] = useState(connection?.redact ?? true);
  // Null when there is none; undefined until that is known.
  const [classifier, setClassifier] = useState<string | null>();
  useEffect(() => {
    databases.classifier().then(setClassifier, () => {});
  }, []);
  const [busy, setBusy] = useState<"save" | "connect" | null>(null);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const network = kind !== "sqlite";

  const submit = async (connect: boolean) => {
    if (busy) return;
    setError("");
    setWarning("");
    const details: DatabaseDetails = {
      name,
      kind,
      host,
      port: port(portText),
      socket: tunnel ? null : socket,
      file,
      user,
      database,
      tls,
      ssh: tunnel ? { ...ssh, port: port(ssh.port) } : null,
      project: shared ? null : (connection?.project ?? project),
      agents,
      redact,
    };
    const valid = (value: number | null | undefined) =>
      value == null || (Number.isInteger(value) && value > 0 && value < 65536);
    if (!valid(details.port) || !valid(details.ssh?.port)) {
      setError("Enter a port between 1 and 65535, or leave it empty.");
      return;
    }
    setBusy(connect ? "connect" : "save");
    try {
      const saved = await databases.save(id, details, password);
      setId(saved.id);
      setPassword(undefined);
      if (connect) await databases.connect(saved.id);
      onSaved(saved.id, connect);
      if (saved.warning) {
        setWarning(saved.warning);
        setBusy(null);
      } else onClose();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(null);
    }
  };

  const chooseFile = async () => {
    const picked = await open({
      title: "Choose a SQLite database",
      multiple: false,
      directory: false,
    });
    if (typeof picked === "string") setFile(picked);
  };

  return (
    <Modal
      title={connection ? "Change connection" : "New database connection"}
      size="md"
      fitViewport
      onClose={onClose}
    >
      <form
        className="flex flex-col gap-3 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(true);
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <Field label="Kind" group className="[&>div>button]:h-8">
            <SearchableSelect
              label="Kind"
              searchable={false}
              value={kind}
              options={options(KIND_LABELS)}
              onChange={(value) => setKind(value as DatabaseKind)}
            />
          </Field>
          <TextField
            label="Name"
            placeholder="Shop (local)"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        {network ? (
          <>
            <div className="grid grid-cols-[1fr_96px] gap-3">
              <TextField
                label={tunnel ? "Host, seen from the SSH machine" : "Host"}
                placeholder="localhost"
                value={host}
                disabled={!tunnel && Boolean(socket.trim())}
                onChange={(event) => setHost(event.target.value)}
              />
              <TextField
                label="Port"
                inputMode="numeric"
                placeholder={String(DEFAULT_PORTS[kind])}
                value={portText}
                disabled={!tunnel && Boolean(socket.trim())}
                onChange={(event) => setPortText(event.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <TextField
                label="User"
                value={user}
                onChange={(event) => setUser(event.target.value)}
              />
              <TextField
                label="Password"
                type="password"
                autoComplete="new-password"
                placeholder={
                  connection?.hasPassword && password === undefined
                    ? "Saved"
                    : ""
                }
                value={password ?? ""}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <TextField
                label={kind === "mysql" ? "Schema (optional)" : "Database"}
                placeholder={kind === "mysql" ? "" : "postgres"}
                value={database}
                onChange={(event) => setDatabase(event.target.value)}
              />
              {tunnel ? null : (
                <TextField
                  label="Unix socket, instead of a host"
                  placeholder={
                    kind === "mysql" ? "/tmp/mysql.sock" : "/var/run/postgresql"
                  }
                  value={socket}
                  onChange={(event) => setSocket(event.target.value)}
                />
              )}
            </div>
            <CheckField
              label="Connect through an SSH tunnel"
              checked={tunnel}
              onChange={(event) => setTunnel(event.target.checked)}
            />
            {tunnel ? (
              <div className="flex flex-col gap-3 rounded-lg border border-content/8 p-3">
                <div className="grid grid-cols-[1fr_96px] gap-3">
                  <TextField
                    label="SSH host, or a name from your SSH config"
                    value={ssh.host}
                    onChange={(event) =>
                      setSsh({ ...ssh, host: event.target.value })
                    }
                  />
                  <TextField
                    label="SSH port"
                    inputMode="numeric"
                    placeholder="22"
                    value={ssh.port}
                    onChange={(event) =>
                      setSsh({ ...ssh, port: event.target.value })
                    }
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <TextField
                    label="SSH user (optional)"
                    value={ssh.user}
                    onChange={(event) =>
                      setSsh({ ...ssh, user: event.target.value })
                    }
                  />
                  <TextField
                    label="Private key (optional)"
                    placeholder="~/.ssh/id_ed25519"
                    value={ssh.keyPath}
                    onChange={(event) =>
                      setSsh({ ...ssh, keyPath: event.target.value })
                    }
                  />
                </div>
                <p className="text-[11px] leading-4 text-content/45">
                  MonoCode uses the ssh of your system, with your config, keys
                  and agent. It asks for a password or passphrase when ssh does.
                </p>
              </div>
            ) : socket.trim() ? null : (
              <Field
                label="Encryption (TLS)"
                group
                className="[&>div>button]:h-8"
              >
                <SearchableSelect
                  label="Encryption"
                  searchable={false}
                  value={tls}
                  options={options(TLS_LABELS)}
                  onChange={(value) => setTls(value as DatabaseTls)}
                />
              </Field>
            )}
          </>
        ) : (
          <div className="flex items-end gap-2">
            <TextField
              label="Database file"
              wrap="flex-1"
              value={file}
              onChange={(event) => setFile(event.target.value)}
            />
            <SecondaryButton onClick={() => void chooseFile()}>
              Choose…
            </SecondaryButton>
          </div>
        )}
        <div className="flex flex-col gap-1.5 border-t border-content/8 pt-3">
          <CheckField
            label="Agents may query it while it is connected"
            hint="They can only read. What a query returns goes to the agent's provider."
            checked={agents}
            onChange={(event) => setAgents(event.target.checked)}
          />
          <CheckField
            label="Hide personal data from agents"
            hint={
              classifier === null
                ? "Email, address, phone, postal code and other personal columns are replaced. The classifier Laya was not found on this computer, so text it should judge is replaced too."
                : `Email, address, phone, postal code and other personal columns are replaced. Laya judges the rest on this computer${classifier ? `, from ${classifier}` : ""}.`
            }
            checked={agents && redact}
            disabled={!agents}
            onChange={(event) => setRedact(event.target.checked)}
          />
          <CheckField
            label="Show it in every project"
            checked={shared}
            onChange={(event) => setShared(event.target.checked)}
          />
        </div>
        {error ? <Problem>{error}</Problem> : null}
        {warning ? (
          <p role="status" className="text-[12px] text-content/70">
            {warning}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className={quietButton} onClick={onClose}>
            {warning ? "Close" : "Cancel"}
          </button>
          <button
            type="button"
            className={quietButton}
            disabled={busy !== null}
            onClick={() => void submit(false)}
          >
            {busy === "save" ? "Saving…" : "Save"}
          </button>
          <button
            type="submit"
            className={primaryButton}
            disabled={busy !== null}
          >
            {busy === "connect" ? "Connecting…" : "Save and connect"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
