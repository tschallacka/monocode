import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Gauge } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import {
  commandStats,
  formatBytes,
  formatSpan,
  processLabel,
  type CommandStats,
} from "../model/commandStats";
import { TranscriptVisibility } from "./transcriptVisibility";
import { ToolDetailSession } from "./useToolDetail";

type Props = {
  /** The row's block, so a command keeps its numbers when its row remounts. */
  id: string;
  command: string;
  running: boolean;
  /** A `!command` the user ran, rather than one of the agent's. */
  bash?: boolean;
};

/**
 * The gauge on a command's row: what it is running and what that costs, live
 * while it runs and as last measured once it is done. Commands from before this
 * window opened were never measured, so they show nothing.
 */
export function CommandStatsButton({ id, command, running, bash }: Props) {
  const sessionId = useContext(ToolDetailSession);
  // A hidden transcript stops hearing that its commands ended.
  const visible = useContext(TranscriptVisibility);
  const key = `${sessionId ?? ""}\0${id}`;
  const current = () => commandStats.get(key);
  const stats = useSyncExternalStore(commandStats.subscribe, current, current);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const findable = bash || !!sessionId;

  useEffect(() => {
    if (!running || !visible || !findable) return;
    return commandStats.watch(key, { command, sessionId, bash });
  }, [running, visible, findable, key, command, sessionId, bash]);
  useEffect(() => {
    if (!running && visible) commandStats.finish(key);
  }, [running, visible, key]);
  useEffect(() => {
    if (open && running) return commandStats.focus();
  }, [open, running]);

  if (!stats) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Process stats for ${command}`}
        title="Process stats"
        onClick={() => setOpen((value) => !value)}
        className={`-m-1 shrink-0 rounded p-1 transition-colors duration-200 hover:bg-content/8 hover:text-content/80 ${
          open ? "bg-content/8 text-content/80" : "text-content/35"
        }`}
      >
        <Gauge className="size-3.5" strokeWidth={1.75} />
      </button>
      {open && visible ? (
        <Popover
          anchor={button}
          align="end"
          width={480}
          maxHeight={440}
          role="dialog"
          aria-label="Process stats"
          onDismiss={() => setOpen(false)}
          className="overflow-y-auto overscroll-contain p-3 font-sans text-[12px]"
        >
          <CommandStatsPanel command={command} stats={stats} />
        </Popover>
      ) : null}
    </>
  );
}

function useNow(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

export function CommandStatsPanel({
  command,
  stats,
}: {
  command: string;
  stats: CommandStats;
}) {
  const live = stats.endedAt == null;
  const now = useNow(live);
  const runtime = formatSpan((stats.endedAt ?? now) - stats.startedAt);
  const cpu = (percent: number) => `${percent.toFixed(percent < 10 ? 1 : 0)}%`;
  const figures: [label: string, value: string, detail?: string][] = [
    ["Runtime", stats.endUnseen ? `Over ${runtime}` : runtime],
  ];
  if (stats.measured) {
    figures.push(
      live
        ? ["CPU", cpu(stats.cpuPercent), `peak ${cpu(stats.peakCpuPercent)}`]
        : ["Peak CPU", cpu(stats.peakCpuPercent)],
      live
        ? [
            "Memory",
            formatBytes(stats.memoryBytes),
            `peak ${formatBytes(stats.peakMemoryBytes)}`,
          ]
        : ["Peak memory", formatBytes(stats.peakMemoryBytes)],
      ["CPU time", formatSpan(stats.cpuTimeMs)],
      live
        ? [
            "Processes",
            String(stats.processes.length),
            `${stats.threads} threads`,
          ]
        : ["Processes", String(stats.processCount)],
      [
        "Disk",
        `${formatBytes(stats.diskReadBytes)} read`,
        `${formatBytes(stats.diskWrittenBytes)} written`,
      ],
    );
  }
  return (
    <>
      <p
        title={command}
        className="line-clamp-2 break-words font-mono text-[12px] text-content/80"
      >
        {command}
      </p>
      <dl className="mt-3 grid grid-cols-3 gap-x-3 gap-y-2.5">
        {figures.map(([label, value, detail]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[11px] text-content/45">{label}</dt>
            <dd className="truncate font-medium tabular-nums text-content/90">
              {value}
            </dd>
            {detail ? (
              <dd className="truncate text-[11px] tabular-nums text-content/45">
                {detail}
              </dd>
            ) : null}
          </div>
        ))}
      </dl>
      {stats.error ? (
        <p role="alert" className="mt-3 text-red-500 dark:text-red-400">
          Couldn't read process usage: {stats.error}
        </p>
      ) : null}
      {stats.measured ? (
        <>
          <p className="mt-3 border-t border-content/10 pt-2.5 text-[11px] text-content/45">
            {live ? "Running now" : "Last seen running"}
          </p>
          <ul className="mt-1 flex flex-col">
            {stats.processes.map((process) => (
              <li
                key={process.identity}
                data-process={process.pid}
                style={{ paddingLeft: Math.min(process.depth, 6) * 12 }}
                className="flex min-w-0 items-baseline gap-2 py-0.5"
              >
                <span
                  title={process.command}
                  className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-content/75"
                >
                  {processLabel(process.command)}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-content/45">
                  {cpu(process.cpuPercent)} · {formatBytes(process.memoryBytes)}
                  {live && process.startedAtMs != null
                    ? ` · ${formatSpan(now - process.startedAtMs)}`
                    : ""}{" "}
                  · PID {process.pid}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="mt-3 leading-relaxed text-content/50">
          {live
            ? "Looking for its process on this computer…"
            : "It ended before its process could be measured."}
        </p>
      )}
    </>
  );
}
