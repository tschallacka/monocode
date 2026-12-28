//! Installs the browser extension's files and tells Chromium browsers where
//! the native host is. Browsers only run an unpacked extension after the user
//! adds it on their extensions page, so this never finishes an install alone.
use std::path::{Component, Path, PathBuf};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::browser_host::{data_dir, EXTENSION_ID, HOST_NAME};

/// Written by scripts/build-extension.mjs, so it ships inside the app.
const PACKAGE: &str = "browser-extension.json";
/// Only the package's build id. Every start reads this one.
const PACKAGE_BUILD: &str = "browser-extension.build.json";

#[derive(Deserialize)]
struct Package {
    /// Relative path to base64 contents.
    files: std::collections::BTreeMap<String, String>,
}

struct Browser {
    id: &'static str,
    name: &'static str,
    /// The browser's data folder. It exists once the browser has run.
    folder: &'static str,
    /// Where Windows looks for native hosts instead.
    #[cfg_attr(not(windows), allow(dead_code))]
    registry: &'static str,
}

#[cfg(target_os = "macos")]
const FOLDERS: [&str; 7] = [
    "Google/Chrome",
    "Chromium",
    "BraveSoftware/Brave-Browser",
    "Microsoft Edge",
    "Vivaldi",
    "Arc/User Data",
    "com.operasoftware.Opera",
];
#[cfg(all(unix, not(target_os = "macos")))]
const FOLDERS: [&str; 7] = [
    "google-chrome",
    "chromium",
    "BraveSoftware/Brave-Browser",
    "microsoft-edge",
    "vivaldi",
    "",
    "opera",
];
#[cfg(windows)]
const FOLDERS: [&str; 7] = [
    "Google\\Chrome",
    "Chromium",
    "BraveSoftware\\Brave-Browser",
    "Microsoft\\Edge",
    "Vivaldi",
    "",
    "",
];

const BROWSERS: [Browser; 7] = [
    Browser {
        id: "chrome",
        name: "Google Chrome",
        folder: FOLDERS[0],
        registry: "Google\\Chrome",
    },
    Browser {
        id: "chromium",
        name: "Chromium",
        folder: FOLDERS[1],
        registry: "Chromium",
    },
    Browser {
        id: "brave",
        name: "Brave",
        folder: FOLDERS[2],
        registry: "BraveSoftware\\Brave-Browser",
    },
    Browser {
        id: "edge",
        name: "Microsoft Edge",
        folder: FOLDERS[3],
        registry: "Microsoft\\Edge",
    },
    Browser {
        id: "vivaldi",
        name: "Vivaldi",
        folder: FOLDERS[4],
        registry: "Vivaldi",
    },
    Browser {
        id: "arc",
        name: "Arc",
        folder: FOLDERS[5],
        registry: "",
    },
    Browser {
        id: "opera",
        name: "Opera",
        folder: FOLDERS[6],
        registry: "",
    },
];

fn browsers_root() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        Some(PathBuf::from(crate::dirs_home()?).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .or_else(|| Some(PathBuf::from(crate::dirs_home()?).join(".config")))
    }
}

impl Browser {
    fn folder(&self, root: &Path) -> Option<PathBuf> {
        (!self.folder.is_empty())
            .then(|| root.join(self.folder))
            .filter(|folder| folder.is_dir())
    }

    fn manifest(&self, root: &Path) -> Option<PathBuf> {
        Some(
            self.folder(root)?
                .join("NativeMessagingHosts")
                .join(format!("{HOST_NAME}.json")),
        )
    }
}

/// An AppImage runs from a mount that is gone after it quits; the file the
/// user starts stays.
pub fn launch_path(executable: PathBuf) -> PathBuf {
    std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|path| cfg!(target_os = "linux") && path.is_file())
        .unwrap_or(executable)
}

fn host_manifest(executable: &Path) -> Value {
    json!({
        "name": HOST_NAME,
        "description": "Connects the MonoCode browser extension to the MonoCode app",
        "path": executable.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
    })
}

fn host_executable() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map(launch_path)
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn register(root: &Path, executable: &Path) -> Result<usize, String> {
    let manifest = serde_json::to_vec_pretty(&host_manifest(executable)).unwrap_or_default();
    let mut count = 0;
    for path in BROWSERS.iter().filter_map(|browser| browser.manifest(root)) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, &manifest).map_err(|e| format!("{}: {e}", path.to_string_lossy()))?;
        count += 1;
    }
    Ok(count)
}

#[cfg(windows)]
fn register(root: &Path, executable: &Path) -> Result<usize, String> {
    let path = data_dir()
        .ok_or("No data directory")?
        .join(format!("{HOST_NAME}.json"));
    let manifest = serde_json::to_vec_pretty(&host_manifest(executable)).unwrap_or_default();
    std::fs::write(&path, manifest).map_err(|e| e.to_string())?;
    let mut count = 0;
    for browser in BROWSERS
        .iter()
        .filter(|browser| !browser.registry.is_empty() && browser.folder(root).is_some())
    {
        let mut command = std::process::Command::new("reg.exe");
        crate::hide_window_console(&mut command);
        let status = command
            .args(["add", &registry_key(browser), "/ve", "/t", "REG_SZ", "/d"])
            .arg(&path)
            .arg("/f")
            .stdout(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("Could not register with {}", browser.name));
        }
        count += 1;
    }
    Ok(count)
}

#[cfg(windows)]
fn registry_key(browser: &Browser) -> String {
    format!(
        "HKCU\\Software\\{}\\NativeMessagingHosts\\{HOST_NAME}",
        browser.registry
    )
}

#[cfg(not(windows))]
fn registered(browser: &Browser, root: &Path, executable: &Path) -> bool {
    browser
        .manifest(root)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .is_some_and(|manifest| manifest == host_manifest(executable))
}

#[cfg(windows)]
fn registered(browser: &Browser, _root: &Path, _executable: &Path) -> bool {
    let mut command = std::process::Command::new("reg.exe");
    crate::hide_window_console(&mut command);
    !browser.registry.is_empty()
        && command
            .args(["query", &registry_key(browser), "/ve"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
}

fn extension_folder() -> Option<PathBuf> {
    Some(data_dir()?.join("browser-extension"))
}

fn package(app: &AppHandle) -> Result<Package, String> {
    let asset = app
        .asset_resolver()
        .get(PACKAGE.into())
        .ok_or("This build of MonoCode has no browser extension. Run npm run build first.")?;
    serde_json::from_slice(&asset.bytes)
        .map_err(|e| format!("The bundled browser extension is damaged: {e}"))
}

fn build_id(raw: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(raw).ok()?;
    value.get("build")?.as_str().map(str::to_owned)
}

fn installed_build(folder: &Path) -> Option<String> {
    build_id(&std::fs::read(folder.join("build.json")).ok()?)
}

/// The folder stays in place: the browser remembers an unpacked extension by
/// its path. Files an older version left behind are removed.
fn unpack(package: &Package, folder: &Path) -> Result<(), String> {
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    for (name, contents) in &package.files {
        let relative = Path::new(name);
        if !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err("The bundled browser extension has an invalid file name".into());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(contents)
            .map_err(|e| e.to_string())?;
        let path = folder.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    }
    remove_stale(folder, folder, package);
    Ok(())
}

fn remove_stale(root: &Path, folder: &Path, package: &Package) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            remove_stale(root, &path, package);
            // Fails, as it should, while anything is left inside.
            let _ = std::fs::remove_dir(&path);
        } else if let Ok(relative) = path.strip_prefix(root) {
            let name = relative.to_string_lossy().replace('\\', "/");
            if !package.files.contains_key(&name) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

/// On start, brings an installed extension up to date with this app. Does
/// nothing for someone who never installed it.
pub fn refresh(app: &AppHandle) -> Option<String> {
    let folder = extension_folder()?;
    let installed = installed_build(&folder)?;
    // A development build must not take the browser from the installed app.
    if cfg!(debug_assertions) {
        return Some(installed);
    }
    let bundled = app
        .asset_resolver()
        .get(PACKAGE_BUILD.into())
        .and_then(|asset| build_id(&asset.bytes));
    let mut build = installed.clone();
    if let Some(bundled) = bundled.filter(|bundled| *bundled != installed) {
        match package(app).and_then(|package| unpack(&package, &folder)) {
            Ok(()) => build = bundled,
            Err(error) => eprintln!("monocode: update browser extension: {error}"),
        }
    }
    // The app may have moved, or a browser may be new since.
    if let (Some(root), Ok(executable)) = (browsers_root(), host_executable()) {
        if BROWSERS.iter().any(|browser| {
            browser.folder(&root).is_some() && !registered(browser, &root, &executable)
        }) {
            let _ = register(&root, &executable);
        }
    }
    Some(build)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserEntry {
    id: &'static str,
    name: &'static str,
    registered: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionStatus {
    /// Where the files are, once they were written.
    folder: Option<String>,
    browsers: Vec<BrowserEntry>,
    /// Browsers talking to this app at the moment.
    connected: usize,
}

#[tauri::command(async)]
pub fn browser_extension_status(app: AppHandle) -> Result<ExtensionStatus, String> {
    let folder = extension_folder().filter(|folder| installed_build(folder).is_some());
    let root = browsers_root().ok_or("No home directory")?;
    let executable = host_executable()?;
    Ok(ExtensionStatus {
        folder: folder.map(|folder| folder.to_string_lossy().into_owned()),
        browsers: BROWSERS
            .iter()
            .filter(|browser| browser.folder(&root).is_some())
            .map(|browser| BrowserEntry {
                id: browser.id,
                name: browser.name,
                registered: registered(browser, &root, &executable),
            })
            .collect(),
        connected: crate::browser_link::connected(&app),
    })
}

#[tauri::command(async)]
pub fn browser_extension_install(app: AppHandle) -> Result<ExtensionStatus, String> {
    let folder = extension_folder().ok_or("No data directory")?;
    unpack(&package(&app)?, &folder)?;
    let root = browsers_root().ok_or("No home directory")?;
    if register(&root, &host_executable()?)? == 0 {
        return Err("No Chrome, Edge, Brave or other Chromium browser was found. Open the browser once, then try again.".into());
    }
    browser_extension_status(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "monocode-browser-setup-{name}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn package(build: &str, files: &[(&str, &str)]) -> Package {
        let encode = |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
        let mut files: std::collections::BTreeMap<_, _> = files
            .iter()
            .map(|(name, text)| (name.to_string(), encode(text)))
            .collect();
        files.insert(
            "build.json".into(),
            encode(&json!({"build": build}).to_string()),
        );
        Package { files }
    }

    #[test]
    fn an_update_replaces_files_and_drops_old_ones() {
        let folder = scratch("update");
        unpack(
            &package("1", &[("a.js", "one"), ("assets/old.js", "old")]),
            &folder,
        )
        .unwrap();
        assert_eq!(installed_build(&folder).as_deref(), Some("1"));
        unpack(&package("2", &[("a.js", "two")]), &folder).unwrap();
        assert_eq!(installed_build(&folder).as_deref(), Some("2"));
        assert_eq!(std::fs::read_to_string(folder.join("a.js")).unwrap(), "two");
        assert!(!folder.join("assets").exists());
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn files_stay_inside_the_extension_folder() {
        let folder = scratch("escape");
        assert!(unpack(&package("1", &[("../outside.js", "no")]), &folder).is_err());
        assert!(!folder.parent().unwrap().join("outside.js").exists());
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(not(windows))]
    #[test]
    fn only_browsers_that_are_there_get_the_host() {
        let root = scratch("register");
        std::fs::create_dir_all(root.join(BROWSERS[0].folder)).unwrap();
        let executable = Path::new("/Applications/MonoCode.app/Contents/MacOS/monocode");
        assert!(!registered(&BROWSERS[0], &root, executable));
        assert_eq!(register(&root, executable).unwrap(), 1);
        assert!(registered(&BROWSERS[0], &root, executable));
        assert!(!registered(
            &BROWSERS[0],
            &root,
            Path::new("/moved/monocode")
        ));
        assert!(!root.join(BROWSERS[1].folder).exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
