import { useCallback, useEffect, useRef, useState } from "react";
import { databases, errorText } from "./databases";

/** One query at a time. A new one stops the one still running. */
export function useQuery<T>() {
  const [result, setResult] = useState<T>();
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const current = useRef<string | null>(null);

  const stop = useCallback(() => {
    if (current.current) void databases.stop(current.current).catch(() => {});
  }, []);

  const run = useCallback(
    async (start: (query: string) => Promise<T>) => {
      stop();
      const query = crypto.randomUUID();
      current.current = query;
      setRunning(true);
      setError("");
      try {
        const rows = await start(query);
        if (current.current === query) setResult(rows);
      } catch (reason) {
        if (current.current === query) setError(errorText(reason));
      } finally {
        if (current.current === query) {
          current.current = null;
          setRunning(false);
        }
      }
    },
    [stop],
  );

  useEffect(
    () => () => {
      stop();
      current.current = null;
    },
    [stop],
  );

  return { result, error, running, run, stop };
}
