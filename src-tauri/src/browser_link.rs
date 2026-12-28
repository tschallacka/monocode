//! The running app's side of the browser extension. The extension's relay
//! (browser_host) connects here; workspace windows answer what it asks about
//! chats, and agent calls to `monocode app browser.*` are carried out by the
//! browser whose side panel is linked to the calling chat.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::browser_host::{link_file, LinkFile};
use crate::window::{is_workspace_window, workspace_windows};

const REQUEST_EVENT: &str = "monocode-browser-request";
const LINKS_EVENT: &str = "monocode-browser-links";
const MAX_CLIENTS: usize = 8;
const MAX_REQUESTS: usize = 64;
const MAX_LINE: u64 = 48 * 1024 * 1024;
/// Shorter than the CLI's own wait, so the agent reads this error.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(33);
const SCREENSHOT_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedTab {
    tab_id: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
}

/// One browser window whose side panel shows a chat.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    session_id: String,
    #[serde(default)]
    tabs: Vec<SharedTab>,
}

struct Client {
    tx: mpsc::Sender<String>,
    links: Vec<Link>,
}

/// A question from the extension, waiting for a workspace window.
struct Request {
    client: u64,
    external_id: Value,
    window: String,
}

/// An agent's command, waiting for the browser.
struct Command {
    client: u64,
    reply: mpsc::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct Inner {
    next_client: u64,
    clients: BTreeMap<u64, Client>,
    hosted: HashMap<String, HashSet<String>>,
    requests: HashMap<String, Request>,
    commands: HashMap<String, Command>,
}

impl Inner {
    fn add_client(&mut self, tx: mpsc::Sender<String>) -> Option<u64> {
        if self.clients.len() >= MAX_CLIENTS {
            return None;
        }
        self.next_client += 1;
        self.clients.insert(
            self.next_client,
            Client {
                tx,
                links: Vec::new(),
            },
        );
        Some(self.next_client)
    }

    fn remove_client(&mut self, id: u64) {
        self.clients.remove(&id);
        self.requests.retain(|_, request| request.client != id);
        self.commands.retain(|_, command| {
            if command.client != id {
                return true;
            }
            let _ = command.reply.send(Err("The browser disconnected.".into()));
            false
        });
    }

    fn send(&self, client: u64, message: &Value) {
        if let Some(client) = self.clients.get(&client) {
            let _ = client.tx.send(message.to_string());
        }
    }

    /// Every linked chat with the tabs its agent may use.
    fn links(&self) -> BTreeMap<String, Vec<SharedTab>> {
        let mut links: BTreeMap<String, Vec<SharedTab>> = BTreeMap::new();
        for link in self.clients.values().flat_map(|client| &client.links) {
            links
                .entry(link.session_id.clone())
                .or_default()
                .extend(link.tabs.iter().cloned());
        }
        links
    }

    /// The browser to act in, preferring one with a tab shared with the chat.
    fn client_for(&self, session: &str) -> Option<u64> {
        let linked = |tabs: bool| {
            self.clients.iter().rev().find(|(_, client)| {
                client
                    .links
                    .iter()
                    .any(|link| link.session_id == session && (!tabs || !link.tabs.is_empty()))
            })
        };
        linked(true).or_else(|| linked(false)).map(|(id, _)| *id)
    }

    fn host_of(&self, session: &str) -> Option<&str> {
        self.hosted
            .iter()
            .find(|(_, sessions)| sessions.contains(session))
            .map(|(label, _)| label.as_str())
    }
}

pub struct BrowserLink {
    build: Option<String>,
    inner: Mutex<Inner>,
}

fn token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    app.manage(BrowserLink {
        build: crate::browser_setup::refresh(app),
        inner: Mutex::new(Inner::default()),
    });
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let link = LinkFile {
        endpoint: listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .to_string(),
        client_token: token(),
        server_token: token(),
    };
    let path = link_file().ok_or("No data directory")?;
    write_private(&path, &serde_json::to_vec(&link).unwrap_or_default())?;
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            let link = link.clone();
            std::thread::spawn(move || serve(stream, &app, &link));
        }
    });
    Ok(())
}

/// The file holds a credential, so it is never readable by other users, not
/// even for the moment between creating it and setting its mode.
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options
        .open(&temporary)
        .and_then(|mut file| file.write_all(bytes))
        .and_then(|()| std::fs::rename(&temporary, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct Hello {
    token: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Incoming {
    /// Something a workspace window answers.
    #[serde(rename_all = "camelCase")]
    Request {
        id: Value,
        kind: String,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    Links {
        links: Vec<Link>,
    },
    /// The outcome of an agent's command.
    Result {
        id: String,
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default)]
        error: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

fn serve(stream: TcpStream, app: &AppHandle, link: &LinkFile) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let Ok(mut writer) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(stream);
    // Unauthenticated input stays small and gets no answer.
    let mut line = String::new();
    if reader.by_ref().take(4096).read_line(&mut line).is_err() {
        return;
    }
    if serde_json::from_str::<Hello>(&line)
        .ok()
        .is_none_or(|hello| hello.token != link.client_token)
    {
        return;
    }
    let _ = reader.get_ref().set_read_timeout(None);
    let state = app.state::<BrowserLink>();
    let (tx, rx) = mpsc::channel::<String>();
    let hello = json!({
        "type": "hello",
        "token": link.server_token,
        "version": env!("CARGO_PKG_VERSION"),
        "build": state.build,
    });
    if writeln!(writer, "{hello}").is_err() {
        return;
    }
    let Some(client) = state
        .inner
        .lock()
        .ok()
        .and_then(|mut inner| inner.add_client(tx))
    else {
        return;
    };
    // Ends when the client is removed, which drops the only sender.
    std::thread::spawn(move || {
        for message in rx {
            if writeln!(writer, "{message}").is_err() {
                break;
            }
        }
        let _ = writer.shutdown(std::net::Shutdown::Both);
    });
    loop {
        line.clear();
        match reader.by_ref().take(MAX_LINE).read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if !line.ends_with('\n') => break,
            Ok(_) => {}
        }
        if let Ok(message) = serde_json::from_str::<Incoming>(&line) {
            receive(app, client, message);
        }
    }
    if let Ok(mut inner) = state.inner.lock() {
        inner.remove_client(client);
    }
    announce(app);
}

fn receive(app: &AppHandle, client: u64, message: Incoming) {
    let state = app.state::<BrowserLink>();
    match message {
        Incoming::Request {
            id,
            kind,
            session_id,
            payload,
        } => {
            if let Err(error) = ask(app, client, id.clone(), &kind, session_id, payload) {
                if let Ok(inner) = state.inner.lock() {
                    inner.send(
                        client,
                        &json!({"type": "reply", "id": id, "ok": false, "error": error}),
                    );
                }
            }
        }
        Incoming::Links { links } => {
            if let Ok(mut inner) = state.inner.lock() {
                if let Some(client) = inner.clients.get_mut(&client) {
                    client.links = links;
                }
            }
            announce(app);
        }
        Incoming::Result {
            id,
            ok,
            result,
            error,
        } => {
            let Ok(mut inner) = state.inner.lock() else {
                return;
            };
            // Only the browser a command went to may answer it.
            if inner
                .commands
                .get(&id)
                .is_none_or(|command| command.client != client)
            {
                return;
            }
            if let Some(command) = inner.commands.remove(&id) {
                let _ = command.reply.send(if ok {
                    Ok(result)
                } else {
                    Err(error.unwrap_or_else(|| "The browser could not do that.".into()))
                });
            }
        }
        Incoming::Unknown => {}
    }
}

/// Hands a question to the window that holds the chat, or to the one in use.
fn ask(
    app: &AppHandle,
    client: u64,
    external_id: Value,
    kind: &str,
    session_id: Option<String>,
    payload: Value,
) -> Result<(), String> {
    let state = app.state::<BrowserLink>();
    let windows = workspace_windows(app);
    let host = session_id.as_deref().and_then(|session| {
        state
            .inner
            .lock()
            .ok()
            .and_then(|inner| inner.host_of(session).map(str::to_owned))
    });
    let window = windows
        .iter()
        .find(|window| Some(window.label()) == host.as_deref())
        .or_else(|| {
            windows
                .iter()
                .find(|window| window.is_focused().unwrap_or(false))
        })
        .or(windows.first())
        .ok_or("Open a MonoCode window first.")?;
    if kind == "reveal" {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let id = uuid::Uuid::new_v4().to_string();
    {
        let mut inner = state.inner.lock().map_err(|_| "The link is unavailable")?;
        if inner.requests.len() >= MAX_REQUESTS {
            return Err("MonoCode is busy. Try again in a moment.".into());
        }
        inner.requests.insert(
            id.clone(),
            Request {
                client,
                external_id,
                window: window.label().to_owned(),
            },
        );
    }
    let sent = app.emit_to(
        window.label(),
        REQUEST_EVENT,
        json!({"id": id, "kind": kind, "sessionId": session_id, "payload": payload}),
    );
    // A window that never answers must not hold a place forever.
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        if let Ok(mut inner) = app.state::<BrowserLink>().inner.lock() {
            if let Some(request) = inner.requests.remove(&id) {
                inner.send(
                    request.client,
                    &json!({
                        "type": "reply", "id": request.external_id, "ok": false,
                        "error": "MonoCode did not answer. Try again."
                    }),
                );
            }
        }
    });
    sent.map_err(|_| "MonoCode's window is unavailable.".into())
}

fn announce(app: &AppHandle) {
    let links = {
        let state = app.state::<BrowserLink>();
        let Ok(inner) = state.inner.lock() else {
            return;
        };
        inner.links()
    };
    let _ = app.emit(LINKS_EVENT, links);
}

/// Runs one agent command in the browser linked to `session`. The caller has
/// checked that this chat has a turn running.
pub fn command(
    app: &AppHandle,
    session: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let state = app
        .try_state::<BrowserLink>()
        .ok_or("The browser link is unavailable")?;
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::channel();
    {
        let mut inner = state.inner.lock().map_err(|_| "The link is unavailable")?;
        let client = inner.client_for(session).ok_or(NOT_LINKED)?;
        inner
            .commands
            .insert(id.clone(), Command { client, reply: tx });
        inner.send(
            client,
            &json!({
                "type": "command", "id": id, "sessionId": session, "action": action, "input": input
            }),
        );
    }
    let answer = rx
        .recv_timeout(COMMAND_TIMEOUT)
        .unwrap_or_else(|_| Err("The browser did not answer in time. The page may still be working: look at it with browser.read or browser.screenshot before repeating the action.".into()));
    if let Ok(mut inner) = state.inner.lock() {
        inner.commands.remove(&id);
    }
    save_image(answer?)
}

pub const NOT_LINKED: &str = "This chat is not open in the browser. Ask the user to open the MonoCode side panel in their browser and choose this chat.";

/// Pictures go to a file: an agent opens an image from disk, and base64 in a
/// command's output would only cost it context.
fn save_image(mut result: Value) -> Result<Value, String> {
    let Some(object) = result.as_object_mut() else {
        return Ok(result);
    };
    let Some(image) = object.remove("image") else {
        return Ok(result);
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(image.as_str().unwrap_or_default())
        .map_err(|_| "The browser sent an unreadable screenshot")?;
    let folder = screenshot_folder()?;
    let path = folder.join(format!("page-{}.png", uuid::Uuid::new_v4().simple()));
    write_private(&path, &bytes)?;
    object.insert("path".into(), json!(path.to_string_lossy()));
    Ok(result)
}

fn screenshot_folder() -> Result<PathBuf, String> {
    let folder = std::env::temp_dir().join("monocode-browser");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let now = SystemTime::now();
    for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|time| {
                now.duration_since(time)
                    .is_ok_and(|age| age > SCREENSHOT_LIFETIME)
            });
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(folder)
}

pub fn window_closed(app: &AppHandle, label: &str) {
    if let Ok(mut inner) = app.state::<BrowserLink>().inner.lock() {
        inner.hosted.remove(label);
        inner.requests.retain(|_, request| request.window != label);
    }
}

fn workspace(window: &WebviewWindow) -> Result<(), String> {
    if is_workspace_window(window.label()) {
        Ok(())
    } else {
        Err("This action belongs to a workspace.".into())
    }
}

/// How many browsers are connected right now.
pub fn connected(app: &AppHandle) -> usize {
    app.try_state::<BrowserLink>()
        .and_then(|state| state.inner.lock().ok().map(|inner| inner.clients.len()))
        .unwrap_or(0)
}

#[tauri::command]
pub fn browser_link_state(
    link: State<'_, BrowserLink>,
) -> Result<BTreeMap<String, Vec<SharedTab>>, String> {
    Ok(link
        .inner
        .lock()
        .map_err(|_| "The link is unavailable")?
        .links())
}

/// A window reports the chats it has open, so requests reach the right one.
#[tauri::command]
pub fn browser_link_hosted(
    window: WebviewWindow,
    link: State<'_, BrowserLink>,
    session_ids: HashSet<String>,
) -> Result<(), String> {
    workspace(&window)?;
    link.inner
        .lock()
        .map_err(|_| "The link is unavailable")?
        .hosted
        .insert(window.label().to_owned(), session_ids);
    Ok(())
}

#[tauri::command]
pub fn browser_link_reply(
    window: WebviewWindow,
    link: State<'_, BrowserLink>,
    id: String,
    result: Value,
    error: Option<String>,
) -> Result<(), String> {
    let mut inner = link.inner.lock().map_err(|_| "The link is unavailable")?;
    if inner
        .requests
        .get(&id)
        .is_none_or(|request| request.window != window.label())
    {
        return Ok(());
    }
    if let Some(request) = inner.requests.remove(&id) {
        inner.send(
            request.client,
            &json!({
                "type": "reply", "id": request.external_id, "ok": error.is_none(),
                "result": result, "error": error
            }),
        );
    }
    Ok(())
}

/// Sends a chat's changes to every browser window that shows it.
#[tauri::command]
pub fn browser_link_publish(
    window: WebviewWindow,
    link: State<'_, BrowserLink>,
    session_id: String,
    update: Value,
) -> Result<(), String> {
    workspace(&window)?;
    let inner = link.inner.lock().map_err(|_| "The link is unavailable")?;
    let message = json!({"type": "chat", "sessionId": session_id, "update": update}).to_string();
    for client in inner.clients.values() {
        if client
            .links
            .iter()
            .any(|link| link.session_id == session_id)
        {
            let _ = client.tx.send(message.clone());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(session: &str, tabs: &[i64]) -> Link {
        Link {
            session_id: session.into(),
            tabs: tabs
                .iter()
                .map(|id| SharedTab {
                    tab_id: *id,
                    title: format!("Tab {id}"),
                    url: "https://example.com".into(),
                })
                .collect(),
        }
    }

    fn client(inner: &mut Inner, links: Vec<Link>) -> (u64, mpsc::Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let id = inner.add_client(tx).unwrap();
        inner.clients.get_mut(&id).unwrap().links = links;
        (id, rx)
    }

    #[test]
    fn commands_go_to_a_browser_with_a_shared_tab() {
        let mut inner = Inner::default();
        let (with_tab, _a) = client(&mut inner, vec![link("one", &[7])]);
        let (without, _b) = client(&mut inner, vec![link("one", &[]), link("two", &[])]);
        assert_eq!(inner.client_for("one"), Some(with_tab));
        assert_eq!(inner.client_for("two"), Some(without));
        assert_eq!(inner.client_for("three"), None);
    }

    #[test]
    fn links_join_the_tabs_of_every_window() {
        let mut inner = Inner::default();
        let (_, _a) = client(&mut inner, vec![link("one", &[1]), link("one", &[2])]);
        let (_, _b) = client(&mut inner, vec![link("one", &[3])]);
        let ids: Vec<i64> = inner.links()["one"].iter().map(|tab| tab.tab_id).collect();
        assert_eq!(ids, [1, 2, 3]);
    }

    #[test]
    fn a_lost_browser_fails_its_commands_and_drops_its_questions() {
        let mut inner = Inner::default();
        let (gone, _a) = client(&mut inner, vec![link("one", &[1])]);
        let (stays, _b) = client(&mut inner, vec![]);
        let (reply, answer) = mpsc::channel();
        inner.commands.insert(
            "c".into(),
            Command {
                client: gone,
                reply,
            },
        );
        for (id, client) in [("a", gone), ("b", stays)] {
            inner.requests.insert(
                id.into(),
                Request {
                    client,
                    external_id: json!(1),
                    window: "main".into(),
                },
            );
        }
        inner.remove_client(gone);
        assert!(answer.recv().unwrap().is_err());
        assert!(inner.commands.is_empty());
        assert_eq!(inner.requests.keys().collect::<Vec<_>>(), ["b"]);
        assert!(inner.links().is_empty());
    }

    #[test]
    fn the_number_of_browsers_is_limited() {
        let mut inner = Inner::default();
        for _ in 0..MAX_CLIENTS {
            assert!(inner.add_client(mpsc::channel().0).is_some());
        }
        assert!(inner.add_client(mpsc::channel().0).is_none());
    }

    #[test]
    fn messages_from_the_extension_parse() {
        let parse = |value: Value| serde_json::from_value::<Incoming>(value).unwrap();
        assert!(matches!(
            parse(json!({"type":"request","id":1,"kind":"open","sessionId":"s"})),
            Incoming::Request { session_id: Some(session), .. } if session == "s"
        ));
        assert!(matches!(
            parse(json!({"type":"links","links":[{"sessionId":"s","tabs":[{"tabId":4}]}]})),
            Incoming::Links { links } if links[0].tabs[0].tab_id == 4
        ));
        assert!(matches!(
            parse(json!({"type":"result","id":"x","ok":false,"error":"no"})),
            Incoming::Result { ok: false, .. }
        ));
        assert!(matches!(parse(json!({"type":"later"})), Incoming::Unknown));
    }

    #[test]
    fn a_screenshot_becomes_a_private_file() {
        use base64::Engine;
        let image = base64::engine::general_purpose::STANDARD.encode(b"png");
        let saved = save_image(json!({"image": image, "width": 3})).unwrap();
        assert!(saved.get("image").is_none());
        assert_eq!(saved["width"], 3);
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"png");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_file(path).unwrap();
        assert_eq!(
            save_image(json!({"text":"a"})).unwrap(),
            json!({"text":"a"})
        );
    }
}
