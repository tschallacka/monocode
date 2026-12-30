//! Reads the data sources of PhpStorm and the other JetBrains IDEs. Their files
//! are only ever read. Passwords are not in them, but in the system's keychain.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use roxmltree::{Document, Node};

use super::store::{Details, Kind, Ssh, Tls};

pub struct Source {
    pub id: String,
    pub name: String,
    /// What to connect to, or why MonoCode cannot.
    pub details: Result<Details, String>,
    /// From the address itself, where some tools put it.
    pub password: Option<String>,
}

/// The settings folders of the installed IDEs, the newest version first.
pub fn ide_folders() -> Vec<PathBuf> {
    let home = crate::fs::expand_home("~");
    let base = if cfg!(target_os = "macos") {
        home.join("Library/Application Support/JetBrains")
    } else if cfg!(windows) {
        match std::env::var_os("APPDATA") {
            Some(folder) => PathBuf::from(folder).join("JetBrains"),
            None => return Vec::new(),
        }
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("JetBrains")
    };
    let mut folders: Vec<PathBuf> = std::fs::read_dir(base)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.join("options").is_dir())
        .collect();
    // PhpStorm before its siblings, for data sources they share.
    folders.sort_by_key(|path| {
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        std::cmp::Reverse((name.starts_with("PhpStorm"), name))
    });
    folders
}

fn read(path: &Path) -> Option<String> {
    let small = std::fs::metadata(path).ok()?.len() < 5 * 1024 * 1024;
    small.then(|| std::fs::read_to_string(path).ok()).flatten()
}

fn child<'a>(node: Node<'a, '_>, tag: &str) -> Option<&'a str> {
    node.children()
        .find(|child| child.has_tag_name(tag))
        .and_then(|child| child.text())
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// Every data source of `project`, then those the IDEs offer everywhere.
pub fn sources(project: &Path, ide_folders: &[PathBuf]) -> Vec<Source> {
    let idea = project.join(".idea");
    let options: Vec<PathBuf> = ide_folders
        .iter()
        .map(|folder| folder.join("options"))
        .collect();
    let folders: Vec<&PathBuf> = std::iter::once(&idea).chain(&options).collect();
    let mut machines = HashMap::new();
    for folder in &folders {
        if let Some(text) = read(&folder.join("sshConfigs.xml")) {
            ssh_configs(&text, &mut machines);
        }
    }
    let mut found: Vec<Source> = Vec::new();
    for folder in folders {
        let Some(main) = read(&folder.join("dataSources.xml")) else {
            continue;
        };
        let local = read(&folder.join("dataSources.local.xml")).unwrap_or_default();
        for source in data_sources(&main, &local, &machines, project) {
            if !found.iter().any(|one| one.id == source.id) {
                found.push(source);
            }
        }
    }
    found
}

fn ssh_configs(text: &str, machines: &mut HashMap<String, Ssh>) {
    let Ok(document) = Document::parse(text) else {
        return;
    };
    for node in document
        .descendants()
        .filter(|node| node.has_tag_name("sshConfig"))
    {
        let value = |name| node.attribute(name).filter(|text: &&str| !text.is_empty());
        if let (Some(id), Some(host)) = (value("id"), value("host")) {
            machines.entry(id.to_string()).or_insert_with(|| Ssh {
                host: host.to_string(),
                user: value("username").map(str::to_string),
                port: value("port").and_then(|port| port.parse().ok()),
                key_path: value("keyPath").map(|path| path.replace("$USER_HOME$", "~")),
            });
        }
    }
}

fn data_sources(
    main: &str,
    local: &str,
    machines: &HashMap<String, Ssh>,
    project: &Path,
) -> Vec<Source> {
    let Ok(document) = Document::parse(main) else {
        return Vec::new();
    };
    let local = Document::parse(local).ok();
    let is_source = |node: &Node| node.has_tag_name("data-source");
    document
        .descendants()
        .filter(is_source)
        .filter_map(|node| {
            let id = node.attribute("uuid")?.to_string();
            let name = node.attribute("name").unwrap_or("Database").to_string();
            let own = local.as_ref().and_then(|document| {
                document
                    .descendants()
                    .filter(is_source)
                    .find(|one| one.attribute("uuid") == Some(&id))
            });
            let mut password = None;
            let details = (|| {
                let url = child(node, "jdbc-url").ok_or("It has no address.")?;
                let (mut details, secret) = address(url, project)?;
                password = secret;
                details.name = name.clone();
                if let Some(user) = own.and_then(|own| child(own, "user-name")) {
                    details.user = user.to_string();
                }
                let ssh = own
                    .and_then(|own| {
                        own.children()
                            .find(|child| child.has_tag_name("ssh-properties"))
                    })
                    .filter(|ssh| child(*ssh, "enabled") == Some("true"));
                if let Some(ssh) = ssh {
                    details.ssh = Some(
                        child(ssh, "ssh-config-id")
                            .and_then(|id| machines.get(id))
                            .cloned()
                            .ok_or("Its SSH configuration was not found.")?,
                    );
                }
                details.checked()
            })();
            Some(Source {
                id,
                name,
                details,
                password,
            })
        })
        .collect()
}

/// Splits a JDBC address, and takes out a password written in it.
fn address(jdbc: &str, project: &Path) -> Result<(Details, Option<String>), String> {
    let rest = jdbc
        .strip_prefix("jdbc:")
        .ok_or("Its address is not known.")?;
    let (scheme, rest) = rest.split_once(':').ok_or("Its address is not known.")?;
    let kind = match scheme {
        "mysql" | "mariadb" => Kind::Mysql,
        "postgresql" => Kind::Postgres,
        "sqlite" => Kind::Sqlite,
        other => return Err(format!("MonoCode cannot open {other} databases.")),
    };
    let (place, query) = rest.split_once('?').unwrap_or((rest, ""));
    let mut details = Details {
        name: String::new(),
        kind,
        host: String::new(),
        port: None,
        socket: None,
        file: None,
        user: String::new(),
        database: None,
        tls: Tls::Prefer,
        ssh: None,
        project: None,
        agents: true,
        redact: true,
    };
    if kind == Kind::Sqlite {
        let file = place.strip_prefix("file:").unwrap_or(place);
        if file.is_empty() || file.starts_with(':') {
            return Err("It is a database in memory.".into());
        }
        let file = file
            .replace("$PROJECT_DIR$", &project.to_string_lossy())
            .replace("$USER_HOME$", "~");
        let relative = Path::new(&file).is_relative() && !file.starts_with('~');
        details.file = Some(if relative {
            project.join(&file).to_string_lossy().into_owned()
        } else {
            file
        });
        return Ok((details, None));
    }
    let mut password = None;
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        let value = value.into_owned();
        match key.to_ascii_lowercase().as_str() {
            "user" => details.user = value,
            "password" => password = Some(value).filter(|text| !text.is_empty()),
            "localsocket" | "junixsocket.file" | "unixsocketfile" | "unixsocket" => {
                details.socket = Some(value)
            }
            "usessl" if value.eq_ignore_ascii_case("false") => details.tls = Tls::Off,
            "sslmode" => match value.to_ascii_lowercase().replace('_', "-").as_str() {
                "disabled" | "disable" => details.tls = Tls::Off,
                "verify-ca" | "verify-full" | "verify-identity" => details.tls = Tls::Verify,
                _ => {}
            },
            _ => {}
        }
    }
    let decode = |text: &str| {
        let pair = format!("x={}", text.replace('+', "%2B"));
        url::form_urlencoded::parse(pair.as_bytes())
            .next()
            .map(|(_, value)| value.into_owned())
            .filter(|value| !value.is_empty())
    };
    let Some(place) = place.strip_prefix("//") else {
        // jdbc:postgresql:name is that database on this machine.
        if kind == Kind::Postgres && !place.contains(['/', ':']) {
            details.database = decode(place);
            return Ok((details, password));
        }
        return Err("Its address is not known.".into());
    };
    let (server, database) = place.split_once('/').unwrap_or((place, ""));
    details.database = decode(database);
    if server.contains(['(', ',']) {
        return Err("It uses several servers.".into());
    }
    let server = match server.rsplit_once('@') {
        Some((login, server)) => {
            let (user, secret) = login.split_once(':').unwrap_or((login, ""));
            details.user = decode(user).unwrap_or_default();
            password = decode(secret).or(password);
            server
        }
        None => server,
    };
    let (host, port) = match server.rsplit_once(':') {
        // The last colon of a bare IPv6 address is not before a port.
        Some((host, port)) if !host.contains(':') || host.ends_with(']') => (
            host,
            Some(
                port.parse::<u16>()
                    .map_err(|_| "Its port is not a number.")?,
            ),
        ),
        _ => (server, None),
    };
    details.host = host.to_string();
    details.port = port;
    Ok((details, password))
}

/// Asks the keychain for the password an IDE stored. The system asks the user
/// for permission first. Only macOS keeps them where another app can ask.
pub fn stored_password(id: &str, user: &str) -> Result<Option<String>, String> {
    if !cfg!(target_os = "macos") {
        return Ok(None);
    }
    let entry = keyring::Entry::new(&format!("IntelliJ Platform DB — {id}"), user)
        .map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::store::tests::scratch;
    use super::*;

    fn parsed(url: &str) -> (Details, Option<String>) {
        address(url, Path::new("/work/shop")).unwrap_or_else(|e| panic!("{url}: {e}"))
    }

    #[test]
    fn jdbc_addresses_become_details() {
        let (one, _) = parsed("jdbc:mysql://db.example.com:3307/shop%2Dtest?useSSL=false");
        assert_eq!(
            (one.kind, one.host.as_str(), one.port, one.tls),
            (Kind::Mysql, "db.example.com", Some(3307), Tls::Off)
        );
        assert_eq!(one.database.as_deref(), Some("shop-test"));
        let (one, _) = parsed(
            "jdbc:mysql:///shop?junixsocket.file=/run/mysql%2080.sock&socketFactory=org.newsclub.X",
        );
        assert_eq!(one.socket.as_deref(), Some("/run/mysql 80.sock"));
        assert_eq!(one.database.as_deref(), Some("shop"));
        let (one, password) =
            parsed("jdbc:mariadb://?localSocket=/tmp/m.sock&user=me&password=p%26w");
        assert_eq!(
            (one.user.as_str(), password.as_deref()),
            ("me", Some("p&w"))
        );
        let (one, _) = parsed("jdbc:postgresql://[::1]:5433/app?sslmode=verify-full");
        let one = one.checked().unwrap();
        assert_eq!(
            (one.host.as_str(), one.port, one.tls),
            ("::1", Some(5433), Tls::Verify)
        );
        assert_eq!(
            parsed("jdbc:postgresql:app").0.database.as_deref(),
            Some("app")
        );
        assert_eq!(
            parsed("jdbc:sqlite:$PROJECT_DIR$/var/a.db")
                .0
                .file
                .as_deref(),
            Some("/work/shop/var/a.db")
        );
        assert_eq!(
            parsed("jdbc:sqlite:b.db").0.file.as_deref(),
            Some("/work/shop/b.db")
        );
        for url in [
            "jdbc:oracle:thin:@x",
            "jdbc:sqlite::memory:",
            "jdbc:mysql://a,b/x",
            "mysql://x",
            "jdbc:mysql:loadbalance://a/x",
        ] {
            assert!(address(url, Path::new("/")).is_err(), "{url}");
        }
    }

    #[test]
    fn joins_the_shared_the_private_and_the_ssh_file() {
        let root = scratch();
        let idea = root.join("shop/.idea");
        let options = root.join("PhpStorm2026.3/options");
        std::fs::create_dir_all(&idea).unwrap();
        std::fs::create_dir_all(&options).unwrap();
        std::fs::write(
            idea.join("dataSources.xml"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<project version="4"><component name="DataSourceManagerImpl" format="xml" multifile-model="true">
  <data-source source="LOCAL" name="shop" uuid="a"><driver-ref>mysql.8</driver-ref>
    <jdbc-url>jdbc:mysql:///shop?junixsocket.file=/run/m.sock&amp;socketFactory=x</jdbc-url></data-source>
  <data-source source="LOCAL" name="live" read-only="true" uuid="b">
    <jdbc-url>jdbc:mysql://localhost:3306/shop_live</jdbc-url></data-source>
  <data-source source="LOCAL" name="lost" uuid="c"><jdbc-url>jdbc:mysql://localhost/x</jdbc-url></data-source>
  <data-source source="LOCAL" name="cache" uuid="d"><jdbc-url>jdbc:redis://localhost/0</jdbc-url></data-source>
</component></project>"#,
        )
        .unwrap();
        std::fs::write(
            idea.join("dataSources.local.xml"),
            r#"<project version="4"><component name="dataSourceStorageLocal">
  <data-source name="shop" uuid="a"><secret-storage>master_key</secret-storage><user-name>root</user-name></data-source>
  <data-source name="live" uuid="b"><user-name>app</user-name>
    <ssh-properties><enabled>true</enabled><ssh-config-id>s1</ssh-config-id></ssh-properties></data-source>
  <data-source name="lost" uuid="c"><ssh-properties><enabled>true</enabled><ssh-config-id>gone</ssh-config-id></ssh-properties></data-source>
</component></project>"#,
        )
        .unwrap();
        std::fs::write(
            options.join("sshConfigs.xml"),
            r#"<application><component name="SshConfigs"><configs>
  <sshConfig host="live.example.com" id="s1" keyPath="$USER_HOME$/.ssh/id_x" port="2222" username="deploy" useOpenSSHConfig="true"/>
</configs></component></application>"#,
        )
        .unwrap();
        let found = sources(&root.join("shop"), &[root.join("PhpStorm2026.3")]);
        let names: Vec<_> = found.iter().map(|one| one.name.as_str()).collect();
        assert_eq!(names, ["shop", "live", "lost", "cache"]);
        let shop = found[0].details.as_ref().unwrap();
        assert_eq!(
            (shop.user.as_str(), shop.socket.as_deref()),
            ("root", Some("/run/m.sock"))
        );
        assert!(shop.ssh.is_none());
        let live = found[1].details.as_ref().unwrap();
        assert_eq!(
            live.ssh,
            Some(Ssh {
                host: "live.example.com".into(),
                user: Some("deploy".into()),
                port: Some(2222),
                key_path: Some("~/.ssh/id_x".into()),
            })
        );
        assert!(found[2].details.as_ref().unwrap_err().contains("SSH"));
        assert!(found[3].details.as_ref().unwrap_err().contains("redis"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
