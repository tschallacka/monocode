/** The parts of the extension API this extension uses. */
declare const __EXTENSION_BUILD__: string;

declare namespace chrome {
  type Listener<A extends unknown[]> = {
    addListener(callback: (...args: A) => unknown): void;
    removeListener(callback: (...args: A) => unknown): void;
  };

  namespace runtime {
    type Port = {
      name: string;
      postMessage(message: unknown): void;
      disconnect(): void;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      onMessage: Listener<[any]>;
      onDisconnect: Listener<[Port]>;
    };
    const id: string;
    const lastError: { message?: string } | undefined;
    function getURL(path: string): string;
    function reload(): void;
    function connect(info: { name: string }): Port;
    function connectNative(host: string): Port;
    const onConnect: Listener<[Port]>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onMessage: Listener<[any, unknown, (value: unknown) => void]>;
    const onInstalled: Listener<[{ reason: string }]>;
    const onStartup: Listener<[]>;
  }

  namespace tabs {
    type Tab = {
      id?: number;
      windowId: number;
      active: boolean;
      title?: string;
      url?: string;
      status?: "loading" | "complete" | "unloaded";
    };
    function get(tabId: number): Promise<Tab>;
    function query(info: {
      active?: boolean;
      windowId?: number;
    }): Promise<Tab[]>;
    function create(info: {
      url: string;
      windowId?: number;
      active?: boolean;
    }): Promise<Tab>;
    function update(
      tabId: number,
      info: { url?: string; active?: boolean },
    ): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function goBack(tabId: number): Promise<void>;
    function goForward(tabId: number): Promise<void>;
    function reload(tabId: number): Promise<void>;
    function sendMessage(
      tabId: number,
      message: unknown,
      options?: { frameId?: number },
    ): Promise<unknown>;
    const onUpdated: Listener<
      [number, { status?: string; title?: string; url?: string }, Tab]
    >;
    const onActivated: Listener<[{ tabId: number; windowId: number }]>;
    const onRemoved: Listener<[number]>;
  }

  namespace windows {
    function getCurrent(): Promise<{ id: number }>;
    function get(windowId: number): Promise<{ id: number; state?: string }>;
    function update(
      windowId: number,
      info: { state?: string; focused?: boolean },
    ): Promise<unknown>;
    const onRemoved: Listener<[number]>;
  }

  namespace storage {
    type Area = {
      get(key: string): Promise<Record<string, unknown>>;
      set(values: Record<string, unknown>): Promise<void>;
      remove(key: string): Promise<void>;
    };
    const session: Area;
    const local: Area;
  }

  namespace scripting {
    function executeScript(injection: {
      target: { tabId: number; allFrames?: boolean };
      files: string[];
    }): Promise<unknown>;
  }

  namespace sidePanel {
    function open(options: { windowId: number }): Promise<void>;
    function setPanelBehavior(options: {
      openPanelOnActionClick: boolean;
    }): Promise<void>;
  }

  namespace contextMenus {
    type Info = {
      menuItemId: string | number;
      frameId?: number;
      frameUrl?: string;
      pageUrl?: string;
      selectionText?: string;
    };
    function create(
      item: {
        id: string;
        title: string;
        contexts: string[];
        documentUrlPatterns?: string[];
      },
      done?: () => void,
    ): void;
    function removeAll(): Promise<void>;
    const onClicked: Listener<[Info, tabs.Tab | undefined]>;
  }
}

// On its own: once a namespace names an export, it exports nothing else.
declare namespace chrome {
  namespace debugging {
    type Target = { tabId?: number };
    function attach(target: Target, version: string): Promise<void>;
    function detach(target: Target): Promise<void>;
    function sendCommand(
      target: Target,
      method: string,
      params?: object,
    ): Promise<unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onEvent: Listener<[Target, string, any]>;
    const onDetach: Listener<[Target, string]>;
  }
  // `debugger` is a keyword, so it can only be named on the way out.
  export { debugging as debugger };
}
