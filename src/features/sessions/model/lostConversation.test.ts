import { expect, it } from "vitest";
import {
  heldLostConversationNote,
  holdLostConversationNote,
  lostConversationNote,
  lostConversationNoteDelivered,
  lostConversationStatus,
} from "./lostConversation";

const history = {
  dir: "/data/history/s1",
  conversation: { path: "/data/history/s1/conversation.md", lines: 420 },
  toolOutput: { path: "/data/history/s1/tool-output.md", lines: 9000 },
};

it("points the agent at the saved files and says how large they are", () => {
  const note = lostConversationNote("claude", history);
  expect(note).toMatch(/^<monocode_history>\n[\s\S]+\n<\/monocode_history>$/);
  expect(note).toContain("/data/history/s1/conversation.md (420 lines)");
  expect(note).toContain("/data/history/s1/tool-output.md (9000 lines)");
  expect(note).toContain("read it back before you answer");
  expect(note).toContain("How much you read is up to you");
  expect(lostConversationStatus("claude", history)).toContain(
    "can read the earlier messages back",
  );
});

it("does not mention an output file that was not written", () => {
  const note = lostConversationNote("claude", { ...history, toolOutput: null });
  expect(note).toContain("conversation.md");
  expect(note).not.toContain("T numbers");
});

it("promises no history when none could be written", () => {
  const note = lostConversationNote("claude", null);
  expect(note).not.toContain("lines)");
  expect(note).toContain("could not provide a copy");
  expect(lostConversationStatus("claude", null)).toContain(
    "does not know the earlier messages",
  );
});

it("holds a note for its own session until a message carried it", () => {
  holdLostConversationNote("s1", "note");
  expect(heldLostConversationNote("s1")).toBe("note");
  expect(heldLostConversationNote("s2")).toBeUndefined();
  lostConversationNoteDelivered("s1");
  expect(heldLostConversationNote("s1")).toBeUndefined();
});
