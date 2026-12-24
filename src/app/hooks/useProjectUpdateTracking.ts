import { useEffect, useRef } from "react";
import {
  loadProjectUpdates,
  markSessionRead,
  noteProjectUpdate,
  noteUnreadReply,
  seedProjectUpdates,
} from "../../features/projects/model/projectUpdates";
import {
  isLocalProject,
  looksLikeProject,
  type RecentProject,
} from "../../features/projects/model/recents";
import { listSessionsByProject } from "../../features/sessions/data/sessionStore";
import { isLiveAgentSession } from "../../features/sessions/model/liveAgents";
import type { Session } from "../../features/sessions/model/session";
import { pathKey } from "../../shared/lib/paths";

/**
 * Notes when an agent replies or asks something in a project, and which
 * replies finished while their session was not open.
 */
export function useProjectUpdateTracking({
  sessions,
  busySessionIds,
  waitingSessionIds,
  activeSessionId,
  shownSessionId,
  ownedElsewhereIds,
  recents,
}: {
  sessions: readonly Session[];
  busySessionIds: ReadonlySet<string>;
  /** Sessions with an approval or a question open. */
  waitingSessionIds: ReadonlySet<string>;
  activeSessionId?: string;
  /** On screen beside the active one. */
  shownSessionId?: string;
  /** Monos' and Claude Projects' sessions, which have rows of their own. */
  ownedElsewhereIds: ReadonlySet<string>;
  recents: readonly RecentProject[];
}) {
  const latest = useRef({ sessions, ownedElsewhereIds });
  latest.current = { sessions, ownedElsewhereIds };
  const previous = useRef({ busySessionIds, waitingSessionIds });

  useEffect(() => {
    const { sessions, ownedElsewhereIds } = latest.current;
    const before = previous.current;
    previous.current = { busySessionIds, waitingSessionIds };
    const tracked = (id: string) => {
      const session = sessions.find((entry) => entry.id === id);
      return session &&
        !session.ephemeral &&
        isLiveAgentSession(session) &&
        !ownedElsewhereIds.has(id)
        ? session
        : undefined;
    };
    for (const id of before.busySessionIds) {
      if (busySessionIds.has(id)) continue;
      const session = tracked(id);
      if (!session) continue;
      noteProjectUpdate(session.cwd);
      // A hidden session has no row to open and read it from.
      if (
        id !== activeSessionId &&
        id !== shownSessionId &&
        !session.sidebarHidden
      )
        noteUnreadReply(id, session.cwd);
    }
    for (const id of waitingSessionIds) {
      if (before.waitingSessionIds.has(id)) continue;
      const session = tracked(id);
      if (session) noteProjectUpdate(session.cwd);
    }
    if (activeSessionId) markSessionRead(activeSessionId);
    if (shownSessionId) markSessionRead(shownSessionId);
  }, [busySessionIds, waitingSessionIds, activeSessionId, shownSessionId]);

  // Projects from before this was recorded start from their saved sessions.
  useEffect(() => {
    const { updatedAt } = loadProjectUpdates();
    const unknown = recents.filter(
      ({ path }) => looksLikeProject(path) && !(pathKey(path) in updatedAt),
    );
    if (!unknown.length) return;
    let active = true;
    void Promise.all(
      unknown.map(async ({ path, openedAt }) => {
        // Sessions on another machine are not in this one's history.
        const rows = isLocalProject(path)
          ? await listSessionsByProject(path).catch(() => null)
          : [];
        if (!rows) return [];
        const times = rows
          .filter(
            (row) =>
              !row.sidebarHidden &&
              !latest.current.ownedElsewhereIds.has(row.id),
          )
          .map((row) => row.updatedAt);
        return [[path, times.length ? Math.max(...times) : openedAt] as const];
      }),
    ).then((entries) => {
      if (active) seedProjectUpdates(new Map(entries.flat()));
    });
    return () => {
      active = false;
    };
  }, [recents]);
}
