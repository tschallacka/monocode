import { useState } from "react";
import { databases, errorText, useDatabases } from "../model/databases";
import type { DatabaseTabSource } from "../model/tab";
import { primaryButton, Problem } from "./fields";
import { QueryConsole } from "./QueryConsole";
import { TableView } from "./TableView";

/** A table's rows, or a connection's console. */
export function DatabaseTab({
  project,
  source,
  visible,
}: {
  project: string;
  source: DatabaseTabSource;
  visible: boolean;
}) {
  const { list, error } = useDatabases(project);
  const [connecting, setConnecting] = useState(false);
  const [problem, setProblem] = useState("");
  const connection = list?.find((one) => one.id === source.connection);
  if (!connection || !connection.connected) {
    const connect = async () => {
      setConnecting(true);
      setProblem("");
      try {
        await databases.connect(source.connection);
      } catch (reason) {
        setProblem(errorText(reason));
      } finally {
        setConnecting(false);
      }
    };
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        {!list && !error ? null : (
          <div className="flex max-w-md flex-col items-center gap-3">
            <p className="text-[13px] text-content/70">
              {error ??
                (connection
                  ? `${connection.name} is not connected.`
                  : "This database connection was removed.")}
            </p>
            {connection ? (
              <button
                type="button"
                className={primaryButton}
                disabled={connecting}
                onClick={() => void connect()}
              >
                {connecting ? "Connecting…" : "Connect"}
              </button>
            ) : null}
            {problem ? <Problem>{problem}</Problem> : null}
          </div>
        )}
      </div>
    );
  }
  return source.table !== undefined && source.schema !== undefined ? (
    <TableView
      connection={connection}
      schema={source.schema}
      table={source.table}
      visible={visible}
    />
  ) : (
    <QueryConsole connection={connection} visible={visible} />
  );
}
