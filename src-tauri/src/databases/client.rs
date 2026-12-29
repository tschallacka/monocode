//! What the three drivers have in common.
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use super::store::{Details, Kind};

/// Where to connect: the details, with a tunnel's own end already filled in.
pub struct Target {
    pub details: Details,
    pub password: Option<String>,
    /// The local end of an SSH tunnel.
    pub tunnel_port: Option<u16>,
}

impl Target {
    pub fn address(&self) -> (String, u16) {
        match self.tunnel_port {
            Some(port) => ("127.0.0.1".into(), port),
            None => (self.details.host.clone(), self.details.port()),
        }
    }
}

#[derive(Debug)]
pub enum Failure {
    /// The connection is gone; another one may work.
    Lost(String),
    /// The database refused the query.
    Refused(String),
}

impl Failure {
    pub fn text(self) -> String {
        match self {
            Self::Lost(text) | Self::Refused(text) => text,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub rows: usize,
    pub time: Duration,
    /// Longer values are cut off at this many characters.
    pub cell: usize,
}

/// All text of one result together. A page shows far less.
const RESULT_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub numeric: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Cell {
    Null,
    Text(String),
    /// A value cut off at the limit, with the length it has in the database.
    Cut {
        text: String,
        length: usize,
    },
}

impl Cell {
    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Null => None,
            Self::Text(text) | Self::Cut { text, .. } => Some(text),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rows {
    pub columns: Vec<Column>,
    pub rows: Vec<Vec<Cell>>,
    /// There were more rows than asked for.
    pub more: bool,
    #[serde(skip)]
    bytes: usize,
}

impl Rows {
    pub fn new(columns: Vec<Column>) -> Self {
        Self {
            columns,
            ..Self::default()
        }
    }

    /// Adds a row, or notes that there are more and answers false.
    pub fn push(&mut self, row: Vec<Cell>, limits: &Limits) -> bool {
        if self.rows.len() >= limits.rows || self.bytes >= RESULT_BYTES {
            self.more = true;
            return false;
        }
        self.bytes += row
            .iter()
            .map(|cell| cell.text().map_or(4, str::len))
            .sum::<usize>();
        self.rows.push(row);
        true
    }

    /// The first column as text, for lists of names.
    pub fn cell(&self, row: usize, column: usize) -> Option<&str> {
        self.rows.get(row)?.get(column)?.text()
    }
}

pub fn text_cell(text: String, limits: &Limits) -> Cell {
    if text.len() <= limits.cell {
        return Cell::Text(text);
    }
    match text.char_indices().nth(limits.cell) {
        None => Cell::Text(text),
        Some((at, _)) => Cell::Cut {
            length: text.chars().count(),
            text: text[..at].to_string(),
        },
    }
}

/// Bytes that read as text are shown as text, others in hexadecimal.
pub fn bytes_cell(bytes: &[u8], limits: &Limits) -> Cell {
    if let Ok(text) = std::str::from_utf8(bytes) {
        if !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        {
            return text_cell(text.to_string(), limits);
        }
    }
    let shown = &bytes[..bytes.len().min(limits.cell / 2)];
    let mut hex = String::with_capacity(shown.len() * 2 + 2);
    hex.push_str("0x");
    for byte in shown {
        hex.push_str(&format!("{byte:02x}"));
    }
    if shown.len() == bytes.len() {
        Cell::Text(hex)
    } else {
        Cell::Cut {
            text: hex,
            length: bytes.len(),
        }
    }
}

pub type Cancel = Arc<dyn Fn() + Send + Sync>;

pub trait Client: Send {
    fn version(&self) -> &str;
    /// Runs one checked statement in a read-only transaction of its own.
    fn run(&mut self, schema: Option<&str>, sql: &str, limits: &Limits) -> Result<Rows, Failure>;
    /// Ends the running query, from another thread.
    fn canceller(&self) -> Cancel;
    /// Whether the connection should not be used again.
    fn spent(&self) -> bool {
        false
    }
}

pub fn open(target: &Target) -> Result<Box<dyn Client>, String> {
    Ok(match target.details.kind {
        Kind::Mysql => Box::new(super::mysql::MysqlClient::open(target)?),
        Kind::Postgres => Box::new(super::postgres::PostgresClient::open(target)?),
        Kind::Sqlite => Box::new(super::sqlite::SqliteClient::open(target)?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        rows: 2,
        time: Duration::from_secs(1),
        cell: 6,
    };

    #[test]
    fn long_values_are_cut_and_bytes_shown_in_hex() {
        assert_eq!(
            text_cell("héllo!".into(), &LIMITS),
            Cell::Text("héllo!".into())
        );
        assert_eq!(
            text_cell("héllo!!".into(), &LIMITS),
            Cell::Cut {
                text: "héllo!".into(),
                length: 7
            }
        );
        assert_eq!(bytes_cell(b"ab\n", &LIMITS), Cell::Text("ab\n".into()));
        assert_eq!(bytes_cell(&[0, 255], &LIMITS), Cell::Text("0x00ff".into()));
        assert_eq!(
            bytes_cell(&[0, 1, 2, 3], &LIMITS),
            Cell::Cut {
                text: "0x000102".into(),
                length: 4
            }
        );
    }

    #[test]
    fn rows_stop_at_the_limit() {
        let mut rows = Rows::new(Vec::new());
        assert!(rows.push(vec![Cell::Null], &LIMITS));
        assert!(rows.push(vec![Cell::Null], &LIMITS));
        assert!(!rows.push(vec![Cell::Null], &LIMITS));
        assert!(rows.more);
        assert_eq!(rows.rows.len(), 2);
    }
}
