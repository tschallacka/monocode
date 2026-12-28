import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { copyText } from "../../../platform/tauri/clipboard";
import { revealPath } from "../../../platform/tauri/fs";
import { IS_MAC } from "../../../platform/tauri/platform";

type ExtensionStatus = {
  folder: string | null;
  browsers: { id: string; name: string; registered: boolean }[];
  connected: number;
};

const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";
const EXTENSIONS_PAGE = "chrome://extensions";

/**
 * Sets up the browser extension. The app can write the files and register
 * itself with the browser; adding the extension is the user's own step there.
 */
export function BrowserExtensionSettings() {
  const [status, setStatus] = useState<ExtensionStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<"page" | "folder">();

  const load = useCallback(
    () =>
      invoke<ExtensionStatus>("browser_extension_status").then(
        setStatus,
        () => {},
      ),
    [],
  );
  useEffect(() => {
    void load();
    // Notices the browser connecting while the steps are being followed.
    const timer = setInterval(() => void load(), 3_000);
    return () => clearInterval(timer);
  }, [load]);

  const install = async () => {
    setBusy(true);
    setError("");
    try {
      setStatus(await invoke<ExtensionStatus>("browser_extension_install"));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  const copy = (what: "page" | "folder", text: string) =>
    void copyText(text).then(
      () => setCopied(what),
      (reason) => setError(String(reason)),
    );

  const folder = status?.folder;
  const names = status?.browsers
    .filter((browser) => browser.registered)
    .map((browser) => browser.name);
  return (
    <div data-setting-id="browser-extension" className="flex flex-col gap-5">
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-content">
            Browser extension
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/45">
            Continue a chat in your browser's side panel, send it a selection or
            an element with a right-click, and let the agent use the pages you
            share. For Chrome, Edge, Brave and other Chromium browsers.
          </p>
        </div>
        <button
          type="button"
          className={`${button} shrink-0`}
          disabled={busy || !status}
          onClick={() => void install()}
        >
          {folder ? "Set up again" : "Set up"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-[12px] text-red-400">
          {error}
        </p>
      ) : null}
      {folder ? (
        <div className="overflow-hidden rounded-xl border border-stroke px-4 py-4 text-[12px] leading-relaxed text-content/60">
          <p className="text-[13px] font-medium text-content">
            {status.connected
              ? "Connected to your browser"
              : "Add it to your browser"}
          </p>
          {names?.length ? (
            <p className="mt-1">
              MonoCode is registered with {names.join(", ")}.
            </p>
          ) : null}
          {status.connected ? (
            <p className="mt-1">
              Click the MonoCode icon in the browser's toolbar to open a chat
              beside the page. Updates of MonoCode update the extension too, as
              long as the browser's Developer mode stays on.
            </p>
          ) : (
            <ol className="mt-3 flex list-decimal flex-col gap-3 pl-5">
              <Step
                action={copied === "page" ? "Copied" : "Copy address"}
                onAction={() => copy("page", EXTENSIONS_PAGE)}
              >
                Open <code>{EXTENSIONS_PAGE}</code> in the browser and turn on{" "}
                <b>Developer mode</b>, at the top right. Leave it on: without it
                the browser switches the extension off.
              </Step>
              <Step
                action={IS_MAC ? "Show in Finder" : "Show folder"}
                onAction={() =>
                  void revealPath(folder).catch((reason) =>
                    setError(String(reason)),
                  )
                }
              >
                Drag the <b>browser-extension</b> folder onto that page.
              </Step>
              <Step
                action={copied === "folder" ? "Copied" : "Copy path"}
                onAction={() => copy("folder", folder)}
              >
                Or click <b>Load unpacked</b> and choose the folder
                {IS_MAC ? " (⇧⌘G, then paste its path)" : ""}.
              </Step>
            </ol>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Step({
  action,
  onAction,
  children,
}: {
  action: string;
  onAction: () => void;
  children: ReactNode;
}) {
  return (
    <li>
      <div className="flex items-center justify-between gap-4">
        <span className="min-w-0">{children}</span>
        <button
          type="button"
          className="shrink-0 rounded-md bg-selection px-2.5 py-1 text-[12px] font-medium text-content hover:bg-selection-hover"
          onClick={onAction}
        >
          {action}
        </button>
      </div>
    </li>
  );
}
