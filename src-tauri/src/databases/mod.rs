//! Database connections: browsing them in the app and querying them as an agent.
//! Everything here only reads. `Databases::run` is the one way to a database;
//! it checks each statement first (`sql`), and the drivers then run it in a
//! read-only transaction.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::remote_ssh::{validate_target, SshTarget, Tunnel, TunnelError};
use crate::ssh_askpass::Askpass;
use client::{Cancel, Cell, Client, Failure, Limits, Rows, Target};
use laya::Laya;
use store::{Connection, Details, Kind, Store, Vault, View};

mod client;
mod laya;
mod mysql;
mod phpstorm;
mod postgres;
mod privacy;
mod schema;
mod sql;
mod sqlite;
mod store;

/// An unused connection is closed after this long, and later its tunnel.
const IDLE: Duration = Duration::from_secs(5 * 60);
const TUNNEL_IDLE: Duration = Duration::from_secs(15 * 60);
/// A connection that rested this long is tried before it is used.
const FRESH: Duration = Duration::from_secs(30);
/// An agent's CLI waits 40 seconds, so a query and its check end before that.
const ANSWER: Duration = Duration::from_secs(36);

const CHANGED: &str = "monocode-databases-changed";
const PROMPT: &str = "monocode-databases-prompt";

/// Asks the user something for OpenSSH, or answers None at once for an agent.
type Asker = Arc<dyn Fn(String, bool) -> Option<String> + Send + Sync>;

/// The live side of one saved connection.
struct Link {
    tunnel: Mutex<Option<Tunnel>>,
    idle: Mutex<Vec<(Instant, Box<dyn Client>)>>,
    used: Mutex<Instant>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Databases {
    store: Store,
    laya: Laya,
    links: Mutex<HashMap<String, Arc<Link>>>,
    /// Running queries by the id their window gave them.
    running: Mutex<HashMap<String, Running>>,
    prompts: Mutex<HashMap<String, mpsc::Sender<Option<String>>>>,
}

#[derive(Clone)]
struct Running {
    cancel: Cancel,
    stopped: Arc<AtomicBool>,
}

impl Running {
    fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        (self.cancel)();
    }
}

impl Databases {
    fn new(store: Store, laya: Laya) -> Self {
        Self {
            store,
            laya,
            links: Mutex::default(),
            running: Mutex::default(),
            prompts: Mutex::default(),
        }
    }

    fn link(&self, id: &str) -> Arc<Link> {
        lock(&self.links)
            .entry(id.to_string())
            .or_insert_with(|| {
                Arc::new(Link {
                    tunnel: Mutex::default(),
                    idle: Mutex::default(),
                    used: Mutex::new(Instant::now()),
                })
            })
            .clone()
    }

    /// Closes what is open; a query still running keeps its own until it ends.
    fn unlink(&self, id: &str) {
        let link = lock(&self.links).remove(id);
        drop(link);
    }

    fn tunnel(
        &self,
        one: &Connection,
        link: &Link,
        ask: Option<&Asker>,
    ) -> Result<Option<u16>, String> {
        let Some(ssh) = &one.details.ssh else {
            return Ok(None);
        };
        // Held while connecting, so two queries never open two tunnels.
        let mut held = lock(&link.tunnel);
        if let Some(tunnel) = held.as_mut() {
            if tunnel.alive() {
                return Ok(Some(tunnel.port));
            }
        }
        *held = None;
        let name = match &ssh.user {
            Some(user) => format!("{user}@{}", ssh.host),
            None => ssh.host.clone(),
        };
        let target = SshTarget {
            target: validate_target(&name, ssh.port)?,
            port: ssh.port,
            remote_port: 0,
        };
        let host = &one.details.host;
        let destination = if host.contains(':') {
            format!("[{host}]:{}", one.details.port())
        } else {
            format!("{host}:{}", one.details.port())
        };
        let askpass = ask
            .cloned()
            .map(|ask| Askpass::start(move |message, confirm| ask(message, confirm)))
            .transpose()?;
        let tunnel = Tunnel::forward(
            &target,
            &destination,
            ssh.key_path.as_deref(),
            askpass.as_ref(),
        )
        .map_err(|error| match error {
            TunnelError::Ended(reason) => format!("The SSH connection to {name} failed: {reason}"),
            TunnelError::TimedOut => format!("The SSH connection to {name} timed out."),
            TunnelError::Cancelled => "Stopped.".into(),
            TunnelError::Other(error) => error,
        })?;
        let port = tunnel.port;
        *held = Some(tunnel);
        Ok(Some(port))
    }

    fn open(
        &self,
        one: &Connection,
        link: &Link,
        ask: Option<&Asker>,
    ) -> Result<Box<dyn Client>, String> {
        let password = self.store.password(one)?;
        client::open(&Target {
            details: one.details.clone(),
            password,
            tunnel_port: self.tunnel(one, link, ask)?,
        })
    }

    /// A resting connection that still works, if there is one.
    fn rested(&self, link: &Link) -> Option<Box<dyn Client>> {
        loop {
            let (since, mut client) = lock(&link.idle).pop()?;
            let limits = Limits {
                rows: 1,
                time: Duration::from_secs(5),
                cell: 16,
            };
            if since.elapsed() < FRESH || client.run(None, "SELECT 1", &limits).is_ok() {
                return Some(client);
            }
        }
    }

    fn connect(&self, id: &str, ask: Option<&Asker>) -> Result<String, String> {
        let one = self.store.get(id)?;
        let link = self.link(id);
        let client = match self.open(&one, &link, ask) {
            Ok(client) => client,
            Err(error) => {
                self.unlink(id);
                return Err(error);
            }
        };
        let version = client.version().to_string();
        lock(&link.idle).push((Instant::now(), client));
        self.store.set_connected(id, true)?;
        Ok(version)
    }

    /// The only way to a database. `query` lets a window stop it.
    fn run(
        &self,
        id: &str,
        schema: Option<&str>,
        sql: &str,
        limits: &Limits,
        query: Option<&str>,
        ask: Option<&Asker>,
    ) -> Result<Rows, String> {
        let one = self.store.get(id)?;
        if !one.connected {
            return Err(format!("{} is not connected.", one.details.name));
        }
        let sql = sql::check(one.details.kind, sql)?;
        let link = self.link(id);
        *lock(&link.used) = Instant::now();
        let mut client = match self.rested(&link) {
            Some(client) => client,
            None => self.open(&one, &link, ask)?,
        };
        let running = Running {
            cancel: client.canceller(),
            stopped: Arc::default(),
        };
        if let Some(query) = query {
            lock(&self.running).insert(query.to_string(), running.clone());
        }
        // The databases watch the time themselves; this is for those that do
        // not, and for a server that no longer answers.
        let (done, waiting) = mpsc::channel::<()>();
        let (late, time) = (running.clone(), limits.time + Duration::from_secs(2));
        std::thread::spawn(move || {
            if waiting.recv_timeout(time) == Err(mpsc::RecvTimeoutError::Timeout) {
                late.stop();
            }
        });
        let result = client.run(schema, &sql, limits);
        drop(done);
        if let Some(query) = query {
            lock(&self.running).remove(query);
        }
        *lock(&link.used) = Instant::now();
        // Stopping can arrive after the query, and would then hit the next one.
        let stopped = running.stopped.load(Ordering::Relaxed);
        if !stopped && !client.spent() && !matches!(result, Err(Failure::Lost(_))) {
            lock(&link.idle).push((Instant::now(), client));
        }
        match result {
            Err(_) if stopped => Err("The query was stopped.".into()),
            result => result.map_err(Failure::text),
        }
    }

    fn tidy(&self) {
        self.laya.tidy();
        for link in lock(&self.links).values() {
            let mut idle = lock(&link.idle);
            idle.retain(|(since, _)| since.elapsed() < IDLE);
            if idle.is_empty() && lock(&link.used).elapsed() > TUNNEL_IDLE {
                // A tunnel being made is in use.
                if let Ok(mut tunnel) = link.tunnel.try_lock() {
                    *tunnel = None;
                }
            }
        }
    }

    pub fn shutdown(&self) {
        self.laya.stop();
        lock(&self.links).clear();
    }

    fn visible(&self, cwd: &str) -> Vec<Connection> {
        let places = places(cwd);
        self.store
            .list()
            .into_iter()
            .filter(|one| belongs(one.details.project.as_deref(), &places))
            .collect()
    }
}

fn canonical(path: &str) -> PathBuf {
    let path = crate::fs::expand_home(path);
    path.canonicalize().unwrap_or(path)
}

/// A folder, and the checkout it is a git worktree of.
fn places(cwd: &str) -> Vec<PathBuf> {
    let cwd = canonical(cwd);
    let main = cwd
        .ancestors()
        .find_map(|folder| {
            let git = folder.join(".git");
            git.exists().then_some(git)
        })
        .filter(|git| git.is_file())
        .and_then(|git| std::fs::read_to_string(git).ok())
        .and_then(|text| {
            let folder = text
                .trim()
                .strip_prefix("gitdir:")?
                .trim()
                .replace('\\', "/");
            let (main, _) = folder.split_once("/.git/worktrees/")?;
            Some(canonical(main))
        });
    std::iter::once(cwd).chain(main).collect()
}

fn belongs(project: Option<&str>, places: &[PathBuf]) -> bool {
    let Some(project) = project else {
        return true;
    };
    let project = canonical(project);
    places.iter().any(|place| {
        if cfg!(windows) {
            let lower = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
            lower(place).starts_with(lower(&project))
        } else {
            place.starts_with(&project)
        }
    })
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    let folder = app.path().app_data_dir().map_err(|e| e.to_string())?;
    app.manage(Databases::new(
        Store::load(folder.join("databases.json"), Vault::system()),
        Laya::new(laya::find),
    ));
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(60));
        app.state::<Databases>().tidy();
    });
    Ok(())
}

/// Shows OpenSSH's questions in the window that is connecting.
fn asker(window: &WebviewWindow) -> Asker {
    let window = window.clone();
    Arc::new(move |message, confirm| {
        let id = uuid::Uuid::new_v4().to_string();
        let (reply, answer) = mpsc::channel();
        let state = window.state::<Databases>();
        lock(&state.prompts).insert(id.clone(), reply);
        let prompt = json!({"id": id, "message": message, "confirm": confirm});
        let shown = window.emit_to(window.label(), PROMPT, prompt).is_ok();
        let answer = shown
            .then(|| answer.recv_timeout(Duration::from_secs(120)).ok())
            .flatten()
            .flatten();
        lock(&state.prompts).remove(&id);
        let _ = window.emit_to(window.label(), PROMPT, json!({"id": id, "done": true}));
        answer
    })
}

async fn blocking<T: Send + 'static>(
    app: AppHandle,
    action: impl FnOnce(&Databases) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || action(&app.state::<Databases>()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn databases_list(app: AppHandle, project: String) -> Result<Vec<View>, String> {
    blocking(app, move |state| {
        Ok(state
            .visible(&project)
            .iter()
            .map(|one| state.store.view(one))
            .collect())
    })
    .await
}

/// Where the classifier for personal data is, or None when there is none.
#[tauri::command]
pub async fn databases_classifier(app: AppHandle) -> Result<Option<String>, String> {
    blocking(app, |_| Ok(laya::find().map(|program| program.shown))).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    id: String,
    name: String,
    warning: Option<String>,
}

#[tauri::command]
pub async fn databases_save(
    app: AppHandle,
    id: Option<String>,
    details: Details,
    password: Option<String>,
) -> Result<Saved, String> {
    let saved = blocking(app.clone(), move |state| {
        let old = id.as_deref().and_then(|id| state.store.get(id).ok());
        let entered = password.is_some();
        let (id, warning) = state.store.put(id, details, password, None)?;
        let one = state.store.get(&id)?;
        // A new name or another project leaves what is open as it is.
        if entered || old.is_none_or(|old| !old.details.leads_to(&one.details)) {
            state.unlink(&id);
        }
        let name = one.details.name;
        Ok(Saved { id, name, warning })
    })
    .await?;
    let _ = app.emit(CHANGED, ());
    Ok(saved)
}

#[tauri::command]
pub async fn databases_remove(app: AppHandle, id: String) -> Result<(), String> {
    blocking(app.clone(), move |state| {
        state.store.remove(&id)?;
        state.unlink(&id);
        Ok(())
    })
    .await?;
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command]
pub async fn databases_connect(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
) -> Result<String, String> {
    let ask = asker(&window);
    let version = blocking(app.clone(), move |state| state.connect(&id, Some(&ask))).await?;
    let _ = app.emit(CHANGED, ());
    Ok(version)
}

#[tauri::command]
pub async fn databases_disconnect(app: AppHandle, id: String) -> Result<(), String> {
    blocking(app.clone(), move |state| {
        state.store.set_connected(&id, false)?;
        state.unlink(&id);
        Ok(())
    })
    .await?;
    let _ = app.emit(CHANGED, ());
    Ok(())
}

#[tauri::command]
pub fn databases_answer(
    state: State<'_, Databases>,
    id: String,
    answer: Option<String>,
) -> Result<(), String> {
    if answer
        .as_ref()
        .is_some_and(|text| text.len() > 8192 || text.contains(['\n', '\r', '\0']))
    {
        return Err("This answer cannot be used.".into());
    }
    if let Some(reply) = lock(&state.prompts).remove(&id) {
        let _ = reply.send(answer);
    }
    Ok(())
}

/// For the lists: enough names for any schema a person can still look through.
const CATALOG: Limits = Limits {
    rows: 20_000,
    time: Duration::from_secs(30),
    cell: 100_000,
};

fn catalog<T>(
    state: &Databases,
    id: &str,
    ask: Option<&Asker>,
    find: impl FnOnce(Kind, &mut dyn FnMut(&str) -> Result<Rows, String>) -> Result<T, String>,
) -> Result<T, String> {
    let kind = state.store.get(id)?.details.kind;
    find(kind, &mut |sql| {
        state.run(id, None, sql, &CATALOG, None, ask)
    })
}

#[tauri::command]
pub async fn databases_schemas(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
) -> Result<Vec<schema::Schema>, String> {
    let ask = asker(&window);
    blocking(app, move |state| {
        catalog(state, &id, Some(&ask), schema::schemas)
    })
    .await
}

#[tauri::command]
pub async fn databases_tables(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    schema: String,
) -> Result<Vec<schema::Table>, String> {
    let ask = asker(&window);
    blocking(app, move |state| {
        catalog(state, &id, Some(&ask), |kind, run| {
            schema::tables(kind, &schema, run)
        })
    })
    .await
}

#[tauri::command]
pub async fn databases_table(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    schema: String,
    table: String,
) -> Result<schema::TableDetail, String> {
    let ask = asker(&window);
    blocking(app, move |state| {
        catalog(state, &id, Some(&ask), |kind, run| {
            schema::table(kind, &schema, &table, run)
        })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    rows: Rows,
    millis: u64,
    sql: String,
}

fn page(
    state: &Databases,
    id: &str,
    schema: Option<&str>,
    sql: String,
    rows: usize,
    query: &str,
    ask: &Asker,
) -> Result<Page, String> {
    let limits = Limits {
        rows: rows.clamp(1, 5_000),
        time: Duration::from_secs(50),
        cell: 4_000,
    };
    let started = Instant::now();
    let rows = state.run(id, schema, &sql, &limits, Some(query), Some(ask))?;
    Ok(Page {
        rows,
        millis: started.elapsed().as_millis() as u64,
        sql,
    })
}

/// One page of a table. `filter` and `order` are SQL the user typed.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Browse {
    schema: String,
    table: String,
    #[serde(default)]
    filter: String,
    #[serde(default)]
    order: String,
    #[serde(default)]
    offset: u64,
    limit: usize,
    /// Counts the rows instead.
    #[serde(default)]
    count: bool,
}

impl Browse {
    fn sql(&self, kind: Kind) -> String {
        let mut sql = format!(
            "SELECT {} FROM {}.{}",
            if self.count { "COUNT(*)" } else { "*" },
            sql::name(kind, &self.schema),
            sql::name(kind, &self.table)
        );
        // On lines of their own, so a comment at their end stays theirs.
        if !self.filter.trim().is_empty() {
            sql += &format!("\nWHERE ({}\n)", self.filter.trim());
        }
        if self.count {
            return sql;
        }
        if !self.order.trim().is_empty() {
            sql += &format!("\nORDER BY {}", self.order.trim());
        }
        // One more than shown tells whether there is a next page.
        sql += &format!("\nLIMIT {} OFFSET {}", self.limit + 1, self.offset);
        sql
    }
}

#[tauri::command]
pub async fn databases_browse(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    browse: Browse,
    query: String,
) -> Result<Page, String> {
    let ask = asker(&window);
    blocking(app, move |state| {
        let sql = browse.sql(state.store.get(&id)?.details.kind);
        let schema = Some(browse.schema.as_str());
        page(state, &id, schema, sql, browse.limit, &query, &ask)
    })
    .await
}

#[tauri::command]
pub async fn databases_query(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    schema: Option<String>,
    sql: String,
    limit: usize,
    query: String,
) -> Result<Page, String> {
    let ask = asker(&window);
    blocking(app, move |state| {
        page(state, &id, schema.as_deref(), sql, limit, &query, &ask)
    })
    .await
}

#[tauri::command]
pub async fn databases_stop(app: AppHandle, query: String) -> Result<(), String> {
    blocking(app, move |state| {
        let running = lock(&state.running).get(&query).cloned();
        if let Some(running) = running {
            running.stop();
        }
        Ok(())
    })
    .await
}

/// A PhpStorm data source, as the import list shows it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Importable {
    id: String,
    name: String,
    details: Option<Details>,
    problem: Option<String>,
    /// Already here from an earlier import.
    imported: bool,
}

fn phpstorm_sources(project: &str) -> Vec<phpstorm::Source> {
    let folders = phpstorm::ide_folders();
    let mut found: Vec<phpstorm::Source> = Vec::new();
    for place in places(project) {
        for source in phpstorm::sources(&place, &folders) {
            if !found.iter().any(|one| one.id == source.id) {
                found.push(source);
            }
        }
    }
    found
}

#[tauri::command]
pub async fn databases_phpstorm(
    app: AppHandle,
    project: String,
) -> Result<Vec<Importable>, String> {
    blocking(app, move |state| {
        let known = state.visible(&project);
        Ok(phpstorm_sources(&project)
            .into_iter()
            .map(|source| Importable {
                imported: known
                    .iter()
                    .any(|one| one.phpstorm.as_ref() == Some(&source.id)),
                id: source.id,
                name: source.name,
                problem: source.details.as_ref().err().cloned(),
                details: source.details.ok(),
            })
            .collect())
    })
    .await
}

/// Copies the chosen data sources. With `passwords` the keychain is asked for
/// each of theirs, which the system lets the user allow or refuse.
#[tauri::command]
pub async fn databases_import(
    app: AppHandle,
    project: String,
    ids: Vec<String>,
    passwords: bool,
) -> Result<Vec<Saved>, String> {
    let saved = blocking(app.clone(), move |state| {
        let known = state.visible(&project);
        let mut saved = Vec::new();
        for source in phpstorm_sources(&project) {
            let (true, Ok(mut details)) = (ids.contains(&source.id), source.details) else {
                continue;
            };
            let old = known
                .iter()
                .find(|one| one.phpstorm.as_ref() == Some(&source.id));
            details.project = Some(project.clone());
            if let Some(old) = old {
                details.project = old.details.project.clone();
                details.agents = old.details.agents;
                details.redact = old.details.redact;
            }
            let mut trouble = None;
            let password = match source.password {
                None if passwords && details.kind != Kind::Sqlite => {
                    phpstorm::stored_password(&source.id, &details.user).unwrap_or_else(|error| {
                        trouble = Some(format!("Its password was not copied: {error}"));
                        None
                    })
                }
                password => password,
            };
            let (id, warning) = state.store.put(
                old.map(|one| one.id.clone()),
                details,
                password,
                Some(source.id),
            )?;
            state.unlink(&id);
            saved.push(Saved {
                name: source.name,
                id,
                warning: trouble.or(warning),
            });
        }
        Ok(saved)
    })
    .await?;
    let _ = app.emit(CHANGED, ());
    Ok(saved)
}

/// What agents may do; `cwd` is where the asking session works.
pub fn agent_request(
    app: &AppHandle,
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    agent_answer(&app.state::<Databases>(), cwd, action, input)
}

fn agent_answer(
    state: &Databases,
    cwd: &str,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let open: Vec<Connection> = state
        .visible(cwd)
        .into_iter()
        .filter(|one| one.connected && one.details.agents)
        .collect();
    if action == "databases.list" {
        return Ok(json!({
            "databases": open.iter().map(|one| json!({
                "id": one.id,
                "name": one.details.name,
                "kind": one.details.kind,
                "schema": one.details.database,
            })).collect::<Vec<_>>()
        }));
    }
    let text = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    let number = |key: &str, default: u64, most: u64| {
        input
            .get(key)
            .and_then(Value::as_u64)
            .map_or(default, |value| value.clamp(1, most))
    };
    let one = pick(&open, text("database"))?;
    let (id, kind) = (one.id.as_str(), one.details.kind);
    let schema = text("schema")
        .or(one
            .details
            .database
            .as_deref()
            .filter(|_| kind == Kind::Mysql))
        .or(match kind {
            Kind::Mysql => None,
            Kind::Postgres => Some("public"),
            Kind::Sqlite => Some("main"),
        });
    match action {
        "databases.schema" => {
            if one.details.redact {
                // A query usually follows, and loading takes some seconds.
                let _ = state.laya.warm();
            }
            let detail = match (schema, text("table")) {
                (Some(schema), Some(table)) => {
                    let detail = catalog(state, id, None, |kind, run| {
                        schema::table(kind, schema, table, run)
                    })?;
                    json!({"schema": schema, "table": table, "detail": detail})
                }
                (Some(schema), None) => {
                    let tables = catalog(state, id, None, |kind, run| {
                        schema::tables(kind, schema, run)
                    })?;
                    let names = catalog(state, id, None, schema::schemas)?;
                    let part = text("match").map(str::to_lowercase);
                    json!({
                        "schema": schema,
                        "tables": tables.into_iter()
                            .filter(|table| part.as_ref().is_none_or(|part| {
                                table.name.to_lowercase().contains(part)
                            }))
                            .collect::<Vec<_>>(),
                        "otherSchemas": names.iter()
                            .filter(|one| !one.system && one.name != schema)
                            .map(|one| &one.name)
                            .collect::<Vec<_>>(),
                    })
                }
                (None, _) => {
                    let names = catalog(state, id, None, schema::schemas)?;
                    json!({"schemas": names, "note": "Pass one as \"schema\"."})
                }
            };
            Ok(detail)
        }
        "databases.query" => {
            let sql = text("sql").ok_or("Pass the query as \"sql\".")?;
            let limits = Limits {
                rows: number("limit", 100, 1_000) as usize,
                time: Duration::from_secs(number("timeoutSeconds", 15, 25)),
                cell: number("maxChars", 1_000, 20_000) as usize,
            };
            let started = Instant::now();
            if !one.details.redact {
                let rows = state.run(id, schema, sql, &limits, None, None)?;
                return Ok(for_agent(&one.details.name, rows, started.elapsed()));
            }
            // It loads while the query runs. What went wrong shows when needed.
            let _ = state.laya.warm();
            let mut rows = state
                .run(id, schema, sql, &limits, None, None)
                .map_err(|error| privacy::redact_error(sql, &error))?;
            let time = started.elapsed();
            let report = privacy::redact(kind, sql, &mut rows, |samples| {
                state.laya.judge(samples, started + ANSWER)
            });
            let mut answer = for_agent(&one.details.name, rows, time);
            if let Some(note) = privacy_note(&report) {
                answer["note"] = note.into();
            }
            Ok(answer)
        }
        _ => Err(format!("Unknown action: {action}")),
    }
}

fn pick<'a>(open: &'a [Connection], wanted: Option<&str>) -> Result<&'a Connection, String> {
    let names = || {
        open.iter()
            .map(|one| one.details.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };
    if open.is_empty() {
        return Err("No database is connected for this project. The user can connect one in MonoCode's Database panel, and allow agents to query it.".into());
    }
    let Some(wanted) = wanted else {
        return match open {
            [one] => Ok(one),
            _ => Err(format!("Choose one with \"database\": {}.", names())),
        };
    };
    if let Some(one) = open.iter().find(|one| one.id == wanted) {
        return Ok(one);
    }
    let mut matching = open
        .iter()
        .filter(|one| one.details.name.eq_ignore_ascii_case(wanted));
    match (matching.next(), matching.next()) {
        (Some(one), None) => Ok(one),
        (Some(_), Some(_)) => Err(format!(
            "Several databases are called {wanted}. Pass the id from databases.list."
        )),
        _ => Err(format!(
            "{wanted} is not a connected database agents may query. These are: {}.",
            names()
        )),
    }
}

/// Agents get at most this many characters of rows at once.
const AGENT_CHARS: usize = 200_000;

/// Tells an agent what it does not get to see.
fn privacy_note(report: &privacy::Report) -> Option<String> {
    let mut note = Vec::new();
    if !report.hidden.is_empty() {
        note.push(format!(
            "These columns hold personal data, which was replaced: {}.",
            report.hidden.join(", ")
        ));
    }
    if let Some(problem) = &report.problem {
        note.push(format!(
            "These could not be checked for personal data and were replaced to be safe: {}. {problem}",
            report.unjudged.join(", ")
        ));
    }
    if note.is_empty() {
        return None;
    }
    note.push(
        "The user chose to keep personal data from you. Don't try to get it another way; counts, ids and conditions still work.".into(),
    );
    Some(note.join(" "))
}

fn for_agent(name: &str, rows: Rows, time: Duration) -> Value {
    let mut size = 0;
    let mut more = rows.more;
    let mut shown = Vec::new();
    for row in rows.rows {
        let row: Vec<Value> = row
            .into_iter()
            .map(|cell| match cell {
                Cell::Null => Value::Null,
                Cell::Text(text) => Value::String(text),
                Cell::Cut { text, length } => {
                    Value::String(format!("{text}… (cut, {length} characters)"))
                }
            })
            .collect();
        size += row
            .iter()
            .map(|cell| cell.as_str().map_or(4, str::len) + 3)
            .sum::<usize>();
        if size > AGENT_CHARS && !shown.is_empty() {
            more = true;
            break;
        }
        shown.push(row);
    }
    json!({
        "database": name,
        "columns": rows.columns.iter().map(|column| &column.name).collect::<Vec<_>>(),
        "rows": shown,
        "moreRows": more,
        "milliseconds": time.as_millis() as u64,
    })
}

#[cfg(test)]
mod tests;
