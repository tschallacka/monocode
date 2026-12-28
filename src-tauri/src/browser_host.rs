//! The native messaging side of the browser extension. The browser starts this
//! executable with the extension's origin as its first argument; it carries
//! messages between the extension (framed on stdin and stdout) and the running
//! app (JSON lines over loopback). It holds no state and makes no decisions.
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Fixed by the `key` in extension/manifest.json, so the browser gives every
/// copy of the extension this ID and the native host can name it.
pub const EXTENSION_ID: &str = "lbheipgbchahjeohkcaohleppgdpaabp";
pub const HOST_NAME: &str = "com.monocode.browser";
/// Browsers drop a native host that sends more than 1 MiB in one message.
const MAX_TO_BROWSER: usize = 900_000;
/// Every character of a chunk may need a JSON escape, which doubles it.
const CHUNK: usize = 400_000;
const MAX_FROM_BROWSER: usize = 48 * 1024 * 1024;

/// Where the running app is reachable. Both tokens change on every start.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkFile {
    pub endpoint: String,
    /// Proves this process to the app.
    pub client_token: String,
    /// Proves the app to this process: another program may hold the port of
    /// an app that quit.
    pub server_token: String,
}

/// The app's data directory, found without a Tauri handle.
pub fn data_dir() -> Option<PathBuf> {
    let base = if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else if cfg!(target_os = "macos") {
        PathBuf::from(crate::dirs_home()?).join("Library/Application Support")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .or_else(|| Some(PathBuf::from(crate::dirs_home()?).join(".local/share")))?
    };
    Some(base.join("com.monocode.desktop"))
}

pub fn link_file() -> Option<PathBuf> {
    Some(data_dir()?.join("browser-link.json"))
}

/// Runs the relay when a browser started this process, before any window code.
pub fn maybe_run() -> Option<i32> {
    let origin = std::env::args().nth(1)?;
    if !origin.starts_with("chrome-extension://") {
        return None;
    }
    if origin.trim_end_matches('/') != format!("chrome-extension://{EXTENSION_ID}") {
        return Some(1);
    }
    Some(run())
}

enum Event {
    Browser(String),
    BrowserClosed,
    App(u64, String),
    AppClosed(u64),
}

fn run() -> i32 {
    let (tx, rx) = mpsc::channel();
    let from_browser = tx.clone();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        while let Some(message) = read_frame(&mut stdin) {
            if from_browser.send(Event::Browser(message)).is_err() {
                return;
            }
        }
        let _ = from_browser.send(Event::BrowserClosed);
    });
    let mut out = std::io::stdout().lock();
    let mut app: Option<TcpStream> = None;
    let mut generation = 0;
    let mut told_offline = false;
    loop {
        if app.is_none() {
            match connect() {
                Ok((stream, hello)) => {
                    generation += 1;
                    told_offline = false;
                    if send_to_browser(&mut out, &hello).is_err() {
                        return 0;
                    }
                    let Ok(reader) = stream.try_clone() else {
                        return 1;
                    };
                    relay_app(reader, generation, tx.clone());
                    app = Some(stream);
                }
                Err(_) if !told_offline => {
                    told_offline = true;
                    if send_to_browser(&mut out, &json!({"type":"offline"}).to_string()).is_err() {
                        return 0;
                    }
                }
                Err(_) => {}
            }
        }
        let event = if app.is_some() {
            match rx.recv() {
                Ok(event) => event,
                Err(_) => return 0,
            }
        } else {
            match rx.recv_timeout(Duration::from_secs(1)) {
                Ok(event) => event,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return 0,
            }
        };
        match event {
            Event::BrowserClosed => return 0,
            Event::Browser(message) => match app.as_mut() {
                Some(stream) => {
                    if writeln!(stream, "{}", one_line(&message)).is_err() {
                        app = None;
                    }
                }
                None => {
                    if is_launch(&message) {
                        launch_app();
                    }
                }
            },
            Event::App(from, line) if from == generation => {
                if send_to_browser(&mut out, &line).is_err() {
                    return 0;
                }
            }
            Event::AppClosed(from) if from == generation => app = None,
            Event::App(..) | Event::AppClosed(..) => {}
        }
    }
}

fn is_launch(message: &str) -> bool {
    serde_json::from_str::<Value>(message)
        .is_ok_and(|value| value.get("type").and_then(Value::as_str) == Some("launch"))
}

/// The app reads one message per line. JSON never needs a raw line break.
fn one_line(message: &str) -> String {
    message.replace(['\r', '\n'], " ")
}

fn connect() -> Result<(TcpStream, String), String> {
    let path = link_file().ok_or("No data directory")?;
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let link: LinkFile = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let address: SocketAddr = link.endpoint.parse().map_err(|_| "Invalid endpoint")?;
    if !address.ip().is_loopback() {
        return Err("The app link only uses localhost".into());
    }
    let mut stream =
        TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(|e| e.to_string())?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    writeln!(stream, "{}", json!({"token": link.client_token})).map_err(|e| e.to_string())?;
    // Byte by byte: a buffered reader could swallow what follows the greeting.
    let mut line = Vec::new();
    let mut byte = [0_u8; 1];
    while line.len() < 4096 {
        match stream.read(&mut byte) {
            Ok(1) if byte[0] == b'\n' => break,
            Ok(1) => line.push(byte[0]),
            _ => return Err("The app closed the link".into()),
        }
    }
    let mut hello: Value = serde_json::from_slice(&line).map_err(|e| e.to_string())?;
    if hello.get("token").and_then(Value::as_str) != Some(&link.server_token) {
        return Err("Another program answered on the app's port".into());
    }
    if let Some(object) = hello.as_object_mut() {
        object.remove("token");
    }
    let _ = stream.set_read_timeout(None);
    Ok((stream, hello.to_string()))
}

fn relay_app(stream: TcpStream, generation: u64, tx: mpsc::Sender<Event>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stream).lines() {
            let Ok(line) = line else { break };
            if tx.send(Event::App(generation, line)).is_err() {
                return;
            }
        }
        let _ = tx.send(Event::AppClosed(generation));
    });
}

fn read_frame(input: &mut impl Read) -> Option<String> {
    let mut length = [0_u8; 4];
    input.read_exact(&mut length).ok()?;
    let length = u32::from_ne_bytes(length) as usize;
    if length > MAX_FROM_BROWSER {
        return None;
    }
    let mut body = vec![0_u8; length];
    input.read_exact(&mut body).ok()?;
    String::from_utf8(body).ok()
}

fn write_frame(out: &mut impl Write, message: &str) -> std::io::Result<()> {
    out.write_all(&(message.len() as u32).to_ne_bytes())?;
    out.write_all(message.as_bytes())?;
    out.flush()
}

/// Sends a message whole, or in parts the extension puts back together.
fn send_to_browser(out: &mut impl Write, message: &str) -> std::io::Result<()> {
    if message.len() <= MAX_TO_BROWSER {
        return write_frame(out, message);
    }
    let parts = chunks(message, CHUNK);
    let id = uuid::Uuid::new_v4().to_string();
    for (index, part) in parts.iter().enumerate() {
        let chunk = json!({
            "type": "chunk", "id": id, "index": index, "count": parts.len(), "data": part
        });
        write_frame(out, &chunk.to_string())?;
    }
    Ok(())
}

fn chunks(text: &str, size: usize) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut rest = text;
    while rest.len() > size {
        let mut end = size;
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (part, tail) = rest.split_at(end);
        parts.push(part);
        rest = tail;
    }
    parts.push(rest);
    parts
}

/// Opens the app, once the user asked for it in the side panel.
fn launch_app() {
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let bundle = executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"));
    let mut command = match bundle.filter(|_| cfg!(target_os = "macos")) {
        Some(bundle) => {
            let mut command = Command::new("/usr/bin/open");
            command.arg("-a").arg(bundle);
            command
        }
        None => Command::new(crate::browser_setup::launch_path(executable)),
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The browser keeps its native hosts in a job that ends with them.
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        command.creation_flags(CREATE_BREAKAWAY_FROM_JOB);
    }
    let _ = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames(mut raw: &[u8]) -> Vec<Value> {
        let mut messages = Vec::new();
        while let Some(message) = read_frame(&mut raw) {
            assert!(message.len() <= 1024 * 1024);
            messages.push(serde_json::from_str(&message).unwrap());
        }
        messages
    }

    #[test]
    fn the_extension_id_belongs_to_the_manifest_key() {
        use base64::Engine;
        use sha2::Digest;
        let manifest: Value =
            serde_json::from_str(include_str!("../../extension/manifest.json")).unwrap();
        let key = base64::engine::general_purpose::STANDARD
            .decode(manifest["key"].as_str().unwrap())
            .unwrap();
        let id: String = sha2::Sha256::digest(key)[..16]
            .iter()
            .flat_map(|byte| [byte >> 4, byte & 15])
            .map(|nibble| (b'a' + nibble) as char)
            .collect();
        assert_eq!(id, EXTENSION_ID);
    }

    #[test]
    fn small_messages_travel_whole() {
        let mut out = Vec::new();
        send_to_browser(&mut out, r#"{"type":"offline"}"#).unwrap();
        assert_eq!(frames(&out), [json!({"type":"offline"})]);
    }

    #[test]
    fn large_messages_travel_in_parts_under_the_browser_limit() {
        // Quotes double when a part is encoded again, and é is two bytes.
        let message = json!({"text": "\"é".repeat(500_000)}).to_string();
        let mut out = Vec::new();
        send_to_browser(&mut out, &message).unwrap();
        let parts = frames(&out);
        assert!(parts.len() > 1);
        let whole: String = parts
            .iter()
            .map(|part| part["data"].as_str().unwrap())
            .collect();
        assert_eq!(whole, message);
        assert!(parts.iter().all(|part| part["count"] == parts.len()));
    }

    #[test]
    fn a_truncated_or_oversized_frame_ends_the_stream() {
        assert!(read_frame(&mut &[5, 0, 0, 0, b'a'][..]).is_none());
        assert!(read_frame(&mut &u32::MAX.to_ne_bytes()[..]).is_none());
    }

    #[test]
    fn only_a_launch_message_opens_the_app() {
        assert!(is_launch(r#"{"type":"launch"}"#));
        assert!(!is_launch(r#"{"type":"request","kind":"launch"}"#));
        assert_eq!(one_line("{\n}"), "{ }");
    }
}
