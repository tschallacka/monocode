import { useEffect } from "react";
import {
  sessionWorking,
  type Session,
} from "../../features/sessions/model/session";
import { promptUsage } from "../../features/sessions/model/promptUsage";
import { useFoldWork } from "../../features/settings/model/displayPrefs";

/**
 * Records what each running prompt uses while the transcript shows graphs of
 * it, which it does when work is folded.
 */
export function usePromptUsage(sessions: readonly Session[]) {
  const wanted = useFoldWork();
  const running = wanted
    ? sessions
        .filter(sessionWorking)
        .map((session) => session.id)
        .sort()
        .join("\n")
    : "";
  useEffect(() => {
    promptUsage.follow(running ? running.split("\n") : []);
  }, [running]);
  useEffect(() => () => promptUsage.follow([]), []);
}
