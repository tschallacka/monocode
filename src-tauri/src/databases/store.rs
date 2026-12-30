//! The saved connections. Passwords are kept encrypted in the same file; the key
//! to them is in the system's keychain, so one keychain item covers them all.
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// MySQL and MariaDB.
    Mysql,
    Postgres,
    Sqlite,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tls {
    /// Encrypted when the server can, without checking its certificate.
    #[default]
    Prefer,
    /// Always encrypted, with a certificate the system trusts.
    Verify,
    Off,
}

/// The machine an SSH tunnel to the database goes through.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ssh {
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub key_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    pub name: String,
    pub kind: Kind,
    /// Seen from the SSH machine when there is one.
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    /// A unix socket, used instead of the host and port.
    #[serde(default)]
    pub socket: Option<String>,
    /// The database file of SQLite.
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub user: String,
    /// The schema (MySQL) or database (PostgreSQL) to start in.
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub tls: Tls,
    #[serde(default)]
    pub ssh: Option<Ssh>,
    /// The project it belongs to; absent for every project.
    #[serde(default)]
    pub project: Option<String>,
    /// Whether agents may query it while it is connected.
    #[serde(default = "yes")]
    pub agents: bool,
    /// Whether personal data is hidden in what they get.
    #[serde(default = "yes")]
    pub redact: bool,
}

fn yes() -> bool {
    true
}

fn tidy(value: &mut Option<String>) {
    *value = value
        .take()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
}

fn plain_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 255
        && !host.starts_with('-')
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-:".contains(&b))
}

impl Details {
    pub fn port(&self) -> u16 {
        self.port.unwrap_or(match self.kind {
            Kind::Postgres => 5432,
            _ => 3306,
        })
    }

    /// Whether both reach the same database in the same way.
    pub fn leads_to(&self, other: &Self) -> bool {
        let same = Self {
            name: other.name.clone(),
            project: other.project.clone(),
            agents: other.agents,
            redact: other.redact,
            ..self.clone()
        };
        same == *other
    }

    /// Trims what was filled in and refuses what cannot work.
    pub fn checked(mut self) -> Result<Self, String> {
        for value in [
            &mut self.socket,
            &mut self.file,
            &mut self.database,
            &mut self.project,
        ] {
            tidy(value);
        }
        self.name = self.name.trim().to_string();
        self.host = self.host.trim().trim_matches(['[', ']']).to_string();
        self.user = self.user.trim().to_string();
        if self.kind == Kind::Sqlite {
            let file = self.file.clone().ok_or("Choose the database file.")?;
            self.host.clear();
            self.user.clear();
            (self.port, self.socket, self.database, self.ssh) = (None, None, None, None);
            if self.name.is_empty() {
                self.name = Path::new(&file)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or(file);
            }
        } else {
            self.file = None;
            if self.socket.is_none() && self.host.is_empty() {
                self.host = "localhost".into();
            }
            if self.socket.is_none() && !plain_host(&self.host) {
                return Err("Enter the host as a name or an address, without a port.".into());
            }
            if self.port == Some(0) {
                return Err("Enter a valid port.".into());
            }
            if self.name.is_empty() {
                self.name = match &self.database {
                    Some(database) => database.clone(),
                    None => self.host.clone(),
                };
            }
        }
        if let Some(ssh) = &mut self.ssh {
            if self.socket.is_some() {
                return Err(
                    "A unix socket cannot be reached over SSH. Use a host and port.".into(),
                );
            }
            tidy(&mut ssh.user);
            tidy(&mut ssh.key_path);
            ssh.host = ssh.host.trim().trim_matches(['[', ']']).to_string();
            let user_ok = ssh
                .user
                .as_deref()
                .is_none_or(|user| crate::remote_ssh::validate_target(user, None).is_ok());
            if !plain_host(&ssh.host) || !user_ok || ssh.port == Some(0) {
                return Err("Enter the SSH host, user and port.".into());
            }
        }
        if self.name.len() > 200 {
            return Err("Choose a shorter name.".into());
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    #[serde(flatten)]
    pub details: Details,
    /// Whether the user connected it; remembered until they disconnect.
    #[serde(default)]
    pub connected: bool,
    /// The PhpStorm data source it was made from.
    #[serde(default)]
    pub phpstorm: Option<String>,
    #[serde(default)]
    secret: Option<String>,
}

/// What the windows get to see: everything but the password.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub id: String,
    #[serde(flatten)]
    pub details: Details,
    pub connected: bool,
    pub phpstorm: Option<String>,
    pub has_password: bool,
}

/// Encrypts passwords with a key only the keychain holds.
pub struct Vault {
    key: Mutex<Option<[u8; 32]>>,
    keychain: bool,
}

const SERVICE: &str = "MonoCode databases";

impl Vault {
    pub fn system() -> Self {
        Self {
            key: Mutex::new(None),
            keychain: true,
        }
    }

    #[cfg(test)]
    pub fn fixed(key: Option<[u8; 32]>) -> Self {
        Self {
            key: Mutex::new(key),
            keychain: false,
        }
    }

    /// `make` creates the key on first use. Without it a missing key is an
    /// error: a new one could not open what an older one closed.
    fn key(&self, make: bool) -> Result<LessSafeKey, String> {
        let mut held = self.key.lock().unwrap_or_else(PoisonError::into_inner);
        if held.is_none() && self.keychain {
            let entry = keyring::Entry::new(SERVICE, "key").map_err(|e| e.to_string())?;
            *held = Some(match entry.get_password() {
                Ok(text) => STANDARD
                    .decode(text.trim())
                    .ok()
                    .and_then(|bytes| bytes.try_into().ok())
                    .ok_or("The key to the saved passwords is damaged.")?,
                Err(keyring::Error::NoEntry) if make => {
                    let mut key = [0; 32];
                    SystemRandom::new()
                        .fill(&mut key)
                        .map_err(|_| "Could not make a key.")?;
                    entry
                        .set_password(&STANDARD.encode(key))
                        .map_err(|e| e.to_string())?;
                    key
                }
                Err(error) => return Err(error.to_string()),
            });
        }
        let key = held.ok_or("No keychain is available.")?;
        let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "Invalid key")?;
        Ok(LessSafeKey::new(key))
    }

    /// `id` is sealed in, so a password only opens for its own connection.
    fn seal(&self, id: &str, password: &str) -> Result<String, String> {
        let key = self.key(true)?;
        let mut nonce = [0; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "Could not encrypt the password.")?;
        let mut data = password.as_bytes().to_vec();
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(id.as_bytes()),
            &mut data,
        )
        .map_err(|_| "Could not encrypt the password.")?;
        Ok(STANDARD.encode([nonce.as_slice(), &data].concat()))
    }

    fn open(&self, id: &str, secret: &str) -> Result<String, String> {
        let damaged = || "The saved password cannot be read. Enter it again.".to_string();
        let bytes = STANDARD.decode(secret).map_err(|_| damaged())?;
        if bytes.len() < NONCE_LEN {
            return Err(damaged());
        }
        let (nonce, data) = bytes.split_at(NONCE_LEN);
        let mut data = data.to_vec();
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| damaged())?;
        let key = self
            .key(false)
            .map_err(|e| format!("The keychain did not give access to the saved password: {e}"))?;
        let plain = key
            .open_in_place(nonce, Aad::from(id.as_bytes()), &mut data)
            .map_err(|_| damaged())?;
        String::from_utf8(plain.to_vec()).map_err(|_| damaged())
    }
}

pub struct Store {
    path: PathBuf,
    vault: Vault,
    connections: Mutex<Vec<Connection>>,
    /// Passwords the keychain could not keep; gone when MonoCode quits.
    loose: Mutex<HashMap<String, String>>,
}

impl Store {
    pub fn load(path: PathBuf, vault: Vault) -> Self {
        let connections = std::fs::read(&path)
            .ok()
            .and_then(|bytes| {
                let parsed = serde_json::from_slice::<Vec<Connection>>(&bytes).ok();
                if parsed.is_none() {
                    // Kept for repair; the next save would replace it.
                    let _ = std::fs::rename(&path, path.with_extension("damaged.json"));
                }
                parsed
            })
            .unwrap_or_default();
        Self {
            path,
            vault,
            connections: Mutex::new(connections),
            loose: Mutex::default(),
        }
    }

    fn all(&self) -> MutexGuard<'_, Vec<Connection>> {
        self.connections
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn loose(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.loose.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn list(&self) -> Vec<Connection> {
        self.all().clone()
    }

    pub fn get(&self, id: &str) -> Result<Connection, String> {
        self.all()
            .iter()
            .find(|one| one.id == id)
            .cloned()
            .ok_or_else(|| "This connection no longer exists.".into())
    }

    pub fn view(&self, one: &Connection) -> View {
        View {
            id: one.id.clone(),
            details: one.details.clone(),
            connected: one.connected,
            phpstorm: one.phpstorm.clone(),
            has_password: one.secret.is_some() || self.loose().contains_key(&one.id),
        }
    }

    /// Adds a connection, or replaces the one with `id`. No `password` keeps
    /// the old one; an empty one removes it. Returns the id, and why the
    /// password will not outlive this run if the keychain refused it.
    pub fn put(
        &self,
        id: Option<String>,
        details: Details,
        password: Option<String>,
        phpstorm: Option<String>,
    ) -> Result<(String, Option<String>), String> {
        let details = details.checked()?;
        let old = match &id {
            Some(id) => Some(self.get(id)?),
            None => None,
        };
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut secret = old.as_ref().and_then(|old| old.secret.clone());
        let mut warning = None;
        if let Some(password) = password {
            secret = None;
            self.loose().remove(&id);
            if !password.is_empty() {
                match self.vault.seal(&id, &password) {
                    Ok(sealed) => secret = Some(sealed),
                    Err(error) => {
                        warning = Some(format!(
                            "The password is kept until MonoCode quits, because the keychain could not store it: {error}"
                        ));
                        self.loose().insert(id.clone(), password);
                    }
                }
            }
        }
        let connection = Connection {
            id: id.clone(),
            details,
            connected: old.as_ref().is_some_and(|old| old.connected),
            phpstorm: phpstorm.or(old.and_then(|old| old.phpstorm)),
            secret,
        };
        self.change(|all| match all.iter_mut().find(|one| one.id == id) {
            Some(one) => *one = connection,
            None => all.push(connection),
        })?;
        Ok((id, warning))
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        self.loose().remove(id);
        self.change(|all| all.retain(|one| one.id != id))
    }

    pub fn set_connected(&self, id: &str, connected: bool) -> Result<(), String> {
        self.change(|all| {
            for one in all.iter_mut().filter(|one| one.id == id) {
                one.connected = connected;
            }
        })
    }

    pub fn password(&self, one: &Connection) -> Result<Option<String>, String> {
        if let Some(password) = self.loose().get(&one.id) {
            return Ok(Some(password.clone()));
        }
        one.secret
            .as_deref()
            .map(|secret| self.vault.open(&one.id, secret))
            .transpose()
    }

    fn change(&self, action: impl FnOnce(&mut Vec<Connection>)) -> Result<(), String> {
        let mut all = self.all();
        let mut next = all.clone();
        action(&mut next);
        write_private(
            &self.path,
            &serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?,
        )?;
        *all = next;
        Ok(())
    }
}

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
    written.map_err(|e| format!("Could not save the connections: {e}"))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn details(name: &str, kind: Kind) -> Details {
        serde_json::from_value(serde_json::json!({"name": name, "kind": kind})).unwrap()
    }

    pub fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("monocode-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn passwords_are_encrypted_and_bound_to_their_connection() {
        let dir = scratch();
        let path = dir.join("databases.json");
        let store = Store::load(path.clone(), Vault::fixed(Some([7; 32])));
        let (id, warning) = store
            .put(
                None,
                details("shop", Kind::Mysql),
                Some("hunter2".into()),
                None,
            )
            .unwrap();
        assert!(warning.is_none());
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("hunter2"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let store = Store::load(path.clone(), Vault::fixed(Some([7; 32])));
        let one = store.get(&id).unwrap();
        assert_eq!(store.password(&one).unwrap().as_deref(), Some("hunter2"));
        let view = serde_json::to_string(&store.view(&one)).unwrap();
        assert!(view.contains("\"hasPassword\":true") && !view.contains("secret"));
        let moved = Connection {
            id: "other".into(),
            ..one.clone()
        };
        assert!(store.password(&moved).is_err());
        let other = Store::load(path, Vault::fixed(Some([8; 32])));
        assert!(other.password(&one).is_err());
        // Leaving the password out keeps it; an empty one takes it away.
        store
            .put(
                Some(id.clone()),
                details("renamed", Kind::Mysql),
                None,
                None,
            )
            .unwrap();
        let one = store.get(&id).unwrap();
        assert_eq!(one.details.name, "renamed");
        assert!(store.password(&one).unwrap().is_some());
        store
            .put(Some(id.clone()), one.details, Some(String::new()), None)
            .unwrap();
        let one = store.get(&id).unwrap();
        assert!(store.password(&one).unwrap().is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn without_a_keychain_a_password_lasts_until_the_app_quits() {
        let dir = scratch();
        let path = dir.join("databases.json");
        let store = Store::load(path.clone(), Vault::fixed(None));
        let (id, warning) = store
            .put(
                None,
                details("shop", Kind::Mysql),
                Some("hunter2".into()),
                None,
            )
            .unwrap();
        assert!(warning.unwrap().contains("until MonoCode quits"));
        let one = store.get(&id).unwrap();
        assert_eq!(store.password(&one).unwrap().as_deref(), Some("hunter2"));
        assert!(!std::fs::read_to_string(&path).unwrap().contains("hunter2"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_damaged_file_is_set_aside() {
        let dir = scratch();
        let path = dir.join("databases.json");
        std::fs::write(&path, "[{").unwrap();
        let store = Store::load(path, Vault::fixed(None));
        assert!(store.list().is_empty());
        assert!(dir.join("databases.damaged.json").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn details_are_tidied_and_checked() {
        let mut one = details(" ", Kind::Mysql);
        one.host = " [::1] ".into();
        one.database = Some(" shop ".into());
        let one = one.checked().unwrap();
        assert_eq!((one.host.as_str(), one.name.as_str()), ("::1", "shop"));
        assert_eq!(one.port(), 3306);
        assert!(one.agents && one.redact);
        for host in ["-oProxyCommand=x", "a b", "db;rm", "a/b"] {
            let mut bad = details("x", Kind::Postgres);
            bad.host = host.into();
            assert!(bad.checked().is_err(), "{host}");
            let mut bad = details("x", Kind::Postgres);
            bad.ssh = Some(Ssh {
                host: host.into(),
                user: None,
                port: None,
                key_path: None,
            });
            assert!(bad.checked().is_err(), "{host}");
        }
        assert!(details("x", Kind::Sqlite).checked().is_err());
    }

    #[test]
    fn a_new_name_still_leads_to_the_same_database() {
        let old = details("shop", Kind::Mysql);
        let mut new = Details {
            project: Some("/repo/shop".into()),
            agents: false,
            redact: false,
            ..details("renamed", Kind::Mysql)
        };
        assert!(old.leads_to(&new));
        new.user = "someone".into();
        assert!(!old.leads_to(&new));
    }
}
