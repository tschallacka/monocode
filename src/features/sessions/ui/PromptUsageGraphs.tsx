import { useState, type PointerEvent } from "react";
import { formatBytes, formatSpan } from "../model/commandStats";
import type { UsagePoint } from "../model/promptUsage";

type Measure = {
  label: string;
  hint: string;
  value: (point: UsagePoint) => number;
  format: (value: number) => string;
  /** The graph reaches at least this high, so idling does not look like work. */
  atLeast: number;
};

const MEASURES: Measure[] = [
  {
    label: "CPU",
    hint: "The agent and everything it started. 100% is one core kept busy.",
    value: (point) => point.cpuPercent,
    format: (value) => `${value.toFixed(value > 0 && value < 10 ? 1 : 0)}%`,
    atLeast: 100,
  },
  {
    label: "Memory",
    hint: "The agent and everything it started.",
    value: (point) => point.memoryBytes,
    format: formatBytes,
    atLeast: 256 * 1024 * 1024,
  },
  {
    label: "Processes",
    hint: "The agent and everything it started.",
    value: (point) => point.processes,
    format: String,
    atLeast: 4,
  },
  {
    label: "Disk",
    hint: "Read and written per second.",
    value: (point) => point.diskBytesPerSecond,
    format: (value) => `${formatBytes(value)}/s`,
    atLeast: 1024 * 1024,
  },
];

const HEIGHT = 28;

/** Where each point sits in the graph's own box, 100 wide. */
export function graphLine(
  points: readonly UsagePoint[],
  value: (point: UsagePoint) => number,
  atLeast: number,
): { x: number; y: number }[] {
  const start = points[0].at;
  const span = Math.max(1, points[points.length - 1].at - start);
  const top = Math.max(atLeast, ...points.map(value));
  return points.map((point) => ({
    x: ((point.at - start) / span) * 100,
    y: HEIGHT - (value(point) / top) * HEIGHT,
  }));
}

/**
 * What the running prompt uses, from its start until now: one small graph per
 * measure, each on its own scale. Pointing at one reads all of them at that
 * moment.
 */
export function PromptUsageGraphs({
  points,
  startedAt,
}: {
  /** At least two, oldest first. */
  points: readonly UsagePoint[];
  startedAt?: number;
}) {
  const [pointed, setPointed] = useState<number | null>(null);
  const first = points[0];
  const last = points[points.length - 1];
  const at =
    pointed == null
      ? -1
      : nearest(points, first.at + pointed * (last.at - first.at));
  const shown = points[at] ?? last;

  const point = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (!box.width) return;
    const x = (event.clientX - box.left) / box.width;
    setPointed(Math.min(1, Math.max(0, x)));
  };

  return (
    <div
      role="group"
      aria-label="What this prompt is using"
      data-prompt-usage
      className="grid max-w-[760px] grid-cols-[repeat(auto-fit,minmax(132px,1fr))] gap-x-3 gap-y-2 pt-1 pr-4 pb-1.5 pl-9 font-sans"
    >
      {MEASURES.map(({ label, hint, value, format, atLeast }) => {
        const line = graphLine(points, value, atLeast);
        const path = line
          .map(({ x, y }, index) => `${index ? "L" : "M"}${x} ${y}`)
          .join("");
        const mark = line[at] ?? line[line.length - 1];
        return (
          <div
            key={label}
            title={hint}
            onPointerMove={point}
            onPointerLeave={() => setPointed(null)}
            className="min-w-0"
          >
            <p className="flex min-w-0 items-baseline gap-1 text-[11px] text-content/45">
              <span className="shrink-0">{label}</span>
              <span className="shrink-0 font-medium tabular-nums text-content/80">
                {format(value(shown))}
              </span>
              <span className="ml-auto min-w-0 truncate tabular-nums">
                {at < 0
                  ? `peak ${format(Math.max(...points.map(value)))}`
                  : `at ${formatSpan(shown.at - (startedAt ?? first.at))}`}
              </span>
            </p>
            <svg
              aria-hidden
              viewBox={`0 0 100 ${HEIGHT}`}
              preserveAspectRatio="none"
              className="mt-1 block h-7 w-full overflow-visible text-accent"
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path
                d={`M0 ${HEIGHT}H100`}
                className="text-content/15"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={`${path}V${HEIGHT}H0Z`}
                fill="currentColor"
                fillOpacity={0.12}
                stroke="none"
              />
              <path
                d={path}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
              {at >= 0 ? (
                <path
                  d={`M${mark.x} 0V${HEIGHT}`}
                  className="text-content/35"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {/* A line without length, so the stretched box keeps it round. */}
              <path
                d={`M${mark.x} ${mark.y}h0.001`}
                strokeWidth={5}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          </div>
        );
      })}
    </div>
  );
}

function nearest(points: readonly UsagePoint[], at: number): number {
  let best = 0;
  points.forEach((point, index) => {
    if (Math.abs(point.at - at) < Math.abs(points[best].at - at)) best = index;
  });
  return best;
}
