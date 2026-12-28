# Browser extension

The MonoCode extension opens a chat from the app in your browser's side panel, next to the page you are on. It is the same chat: what you send there appears in MonoCode, and the reply streams to both. The chat's agent can also read and use the pages you share with it.

It works in Chrome, Edge, Brave and other Chromium browsers, on the computer MonoCode runs on.

## Set it up

1. In MonoCode, open **Settings > Connections > Browser extension** and click **Set up**. This writes the extension's files and registers MonoCode with the browsers it finds.
2. Open `chrome://extensions` in the browser and turn on **Developer mode**. Leave it on: without it the browser switches the extension off.
3. Drag the **browser-extension** folder onto that page, or click **Load unpacked** and choose it. Settings shows where the folder is.
4. Pin the MonoCode icon to the toolbar and click it.

When MonoCode is updated, it updates the extension's files and the extension reloads itself.

## Continue a chat

The first time you open the panel in a browser window, choose a chat. They are listed with the last active first, across all projects. The window keeps its chat until you choose another one or close the browser.

From the panel you can send messages, stop the agent, approve or deny requests, answer questions and load earlier messages. Attach files and start new chats in MonoCode itself.

## Send something from the page

Right-click a selection or an element and choose **Send selection to MonoCode chat** or **Send element to MonoCode chat**. It appears above the message box, and goes along with your next message as the page's address, the path to the element, and its text or HTML.

## Let the agent use a page

The agent can only use tabs that are shared with its chat. The tab you are on is shared when you send a message, unless you switch it off above the message box. Right-clicking something shares its tab too. A tab stays shared until you switch it off, close it or choose another chat. The agent can open tabs of its own, and use those.

In a shared tab it can read the page, click, type, choose options, scroll, run JavaScript, take screenshots, and see console messages and network requests. It does this through the browser's debugging interface, so the browser shows a notice while the agent is using a tab. The notice goes away shortly after the agent's turn. Click **Cancel** in it to stop the agent; your next message from the panel allows it again.

The agent acts with your own sign-ins on the pages you share. Some limits always apply:

- Only `http` and `https` pages. Browser pages such as `chrome://settings`, and the extension stores, are out of reach.
- The page reader hides the values of password fields, and the agent's typing command refuses them. JavaScript the agent runs in a shared page can read anything that page can.
- Each action is a command the agent runs, so the chat's permission mode decides whether it asks you first.
- Frames from another site inside a page cannot be read or clicked by element.

A page can contain text meant to mislead an agent. MonoCode tells the agent to treat what a page says as information and to ask you before it buys, publishes, sends or deletes something, but that is an instruction and not a barrier. Share only the tabs a chat needs.

## How it connects

The browser starts MonoCode as a small helper, which passes messages between the extension and the running app on this computer. The app accepts only connections that know a key it writes, for each run, to a file only you can read. Nothing goes through a server.

Agents use `app browser.*` commands for this. They need no `/operator`, but work only during a turn of a chat that is open in a browser. See [agent access](agent-access.md).

## Work on the extension

The source is in [extension/](../extension). `npm run build` includes it; `npm run build:extension` builds only the extension, into `build/browser-extension/`.

`npm run test:extension` runs it in a real browser with the native helper from `cargo build`, against a stand-in for the app.

Return to the [README](../README.md) for a quick start.
