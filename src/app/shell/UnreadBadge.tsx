import { unreadBadge, unreadLabel } from "./MonoRailSection";

/** Replies not read yet, on a project's or a session's row. */
export function UnreadBadge({
  count,
  className = "",
}: {
  count: number;
  className?: string;
}) {
  return (
    <span
      role="img"
      title={unreadLabel(count)}
      aria-label={unreadLabel(count)}
      data-unread={count}
      className={`grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-accent px-1 text-[10px] font-medium tabular-nums leading-none text-white ${className}`}
    >
      {unreadBadge(count)}
    </span>
  );
}
