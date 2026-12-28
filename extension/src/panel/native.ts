import { client } from "./client";

/**
 * The app's transcript asks its native side for a few things. An extension
 * page has no native side, so this stands in: it answers what makes sense in a
 * browser and refuses the rest. Import it before anything from the app.
 */
async function invoke(
  command: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  switch (command) {
    case "session_tool_detail":
      return client.request("toolDetail", args.sessionId as string, {
        blockId: args.blockId,
        ...(args.stepId ? { stepId: args.stepId } : {}),
      });
    case "plugin:opener|open_url": {
      const url = String(args.url);
      if (/^https?:\/\//.test(url)) await chrome.tabs.create({ url });
      return null;
    }
    case "plugin:event|listen":
      return 0;
    default:
      throw new Error("This is only available in MonoCode itself.");
  }
}

Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => {},
    convertFileSrc: () => "",
    metadata: {
      currentWindow: { label: "browser-panel" },
      currentWebview: { label: "browser-panel", windowLabel: "browser-panel" },
    },
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
});
