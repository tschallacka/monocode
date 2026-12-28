import { describe, expect, it } from "vitest";
import {
  newSession,
  type Block,
  type Session,
} from "../../sessions/model/session";
import {
  applyBrowserChatUpdate,
  BrowserChatFeed,
  browserChatRows,
  type RecentSession,
} from "./browserChat";

function session(blocks: Block[], more: Partial<Session> = {}): Session {
  return {
    ...newSession("claude", "/work/shop"),
    title: "Shop",
    blocks,
    ...more,
  };
}
const user = (id: string): Block => ({ id, role: "user", text: id });
const reply = (id: string, text = id): Block => ({
  id,
  role: "assistant",
  text,
});

describe("browserChatRows", () => {
  const recent = (id: string, updatedAt: number): RecentSession => ({
    id,
    cwd: `/work/${id}`,
    harness: "claude",
    model: "m",
    title: id,
    updatedAt,
  });

  it("puts the last active chat first and counts a working one as active now", () => {
    const open = session([], { id: "old", title: "Renamed", busy: true });
    const rows = browserChatRows(
      [recent("new", 90), recent("mid", 50), recent("old", 10)],
      [open],
      100,
    );
    expect(rows.map((row) => row.id)).toEqual(["old", "new", "mid"]);
    expect(rows[0]).toMatchObject({
      title: "Renamed",
      busy: true,
      project: "old",
    });
  });

  it("says which chats wait for an answer", () => {
    const asking = session(
      [
        {
          id: "a",
          role: "assistant",
          text: "",
          approval: { requestId: 1 },
        },
      ],
      { id: "one", busy: true },
    );
    expect(browserChatRows([recent("one", 1)], [asking])[0].waiting).toBe(true);
    const answered = { ...asking, busy: false };
    expect(browserChatRows([recent("one", 1)], [answered])[0].waiting).toBe(
      false,
    );
  });
});

describe("BrowserChatFeed", () => {
  it("sends a chat once and then only what changed", () => {
    const feed = new BrowserChatFeed();
    const first = session([user("u1"), reply("a1", "He")]);
    const opened = feed.next(first)!;
    expect(opened).toMatchObject({ full: true, order: ["u1", "a1"] });
    expect(feed.next(first)).toBeUndefined();

    const streamed = {
      ...first,
      blocks: [first.blocks[0], reply("a1", "Hello")],
    };
    const update = feed.next(streamed)!;
    expect(update).toEqual({ blocks: [reply("a1", "Hello")] });

    const busy = feed.next({ ...streamed, busy: true })!;
    expect(busy.meta?.busy).toBe(true);
    expect(busy.blocks).toEqual([]);
  });

  it("rebuilds the same chat on the other side", () => {
    const feed = new BrowserChatFeed();
    let state = session([user("u1"), reply("a1", "H")]);
    let view = applyBrowserChatUpdate(undefined, feed.next(state)!);
    const kept = view!.blocks[0];
    for (const blocks of [
      [state.blocks[0], reply("a1", "Hi"), user("u2")],
      // An edited message takes its old answer with it.
      [state.blocks[0], user("u3")],
    ]) {
      state = { ...state, blocks };
      view = applyBrowserChatUpdate(view, feed.next(state)!);
      expect(view!.blocks).toEqual(blocks);
    }
    expect(view!.blocks[0]).toBe(kept);
  });

  it("ignores a change to a chat it never got", () => {
    expect(
      applyBrowserChatUpdate(undefined, { blocks: [reply("a")] }),
    ).toBeUndefined();
  });

  it("starts with the last turns and keeps them when new ones arrive", () => {
    const feed = new BrowserChatFeed(2);
    const blocks = ["1", "2", "3"].flatMap((n) => [
      user(`u${n}`),
      reply(`a${n}`),
    ]);
    const first = feed.next(session(blocks))!;
    expect(first.order).toEqual(["u2", "a2", "u3", "a3"]);
    expect(first.meta?.hasEarlier).toBe(true);
    expect(feed.next(session([...blocks, user("u4")]))!.order).toEqual([
      "u2",
      "a2",
      "u3",
      "a3",
      "u4",
    ]);
  });

  it("leaves out file contents, long output and images on disk", () => {
    const update = new BrowserChatFeed().next(
      session([
        {
          ...user("u"),
          attachments: [
            {
              id: "f",
              name: "a.png",
              mimeType: "image/png",
              kind: "image",
              size: 3,
              data: "AAAA",
              previewUrl: "blob:x",
            },
          ],
        },
        {
          id: "t",
          role: "tool",
          text: "",
          tool: { title: "Bash", detail: "x".repeat(50_000) },
        } as Block,
        {
          id: "i",
          role: "image",
          text: "",
          image: { path: "/tmp/a.png" },
        } as Block,
      ]),
    )!;
    const sent = JSON.stringify(update);
    expect(sent).not.toContain("AAAA");
    expect(sent).not.toContain("blob:x");
    expect(sent).not.toContain("/tmp/a.png");
    expect(sent.length).toBeLessThan(5_000);
    expect(update.blocks[1].tool).toMatchObject({
      title: "Bash",
      detailOmitted: true,
    });
  });
});
