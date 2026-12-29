use std::sync::Arc;
use std::time::{Duration, Instant};

use rusqlite::types::ValueRef;
use rusqlite::{Connection, ErrorCode, OpenFlags};

use super::client::{
    bytes_cell, text_cell, Cancel, Cell, Client, Column, Failure, Limits, Rows, Target,
};

pub struct SqliteClient {
    conn: Connection,
    version: String,
}

fn failure(error: rusqlite::Error) -> Failure {
    Failure::Refused(match error.sqlite_error_code() {
        Some(ErrorCode::OperationInterrupted) => "The query was stopped.".into(),
        _ => error.to_string(),
    })
}

impl SqliteClient {
    pub fn open(target: &Target) -> Result<Self, String> {
        let file = target.details.file.clone().unwrap_or_default();
        let path = crate::fs::expand_home(&file);
        if !path.is_file() {
            return Err(format!("{file} does not exist."));
        }
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .and_then(|conn| {
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.pragma_update(None, "query_only", true)?;
            // Only now is the file itself looked at.
            conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
            Ok(conn)
        })
        .map_err(|e| failure(e).text())?;
        Ok(Self {
            conn,
            version: format!("SQLite {}", rusqlite::version()),
        })
    }
}

impl Client for SqliteClient {
    fn version(&self) -> &str {
        &self.version
    }

    fn run(&mut self, _: Option<&str>, sql: &str, limits: &Limits) -> Result<Rows, Failure> {
        let deadline = Instant::now() + limits.time;
        let _ = self
            .conn
            .progress_handler(10_000, Some(move || Instant::now() > deadline));
        let mut statement = self.conn.prepare(sql).map_err(failure)?;
        if !statement.readonly() {
            return Err(Failure::Refused("This statement would write.".into()));
        }
        let columns = statement
            .columns()
            .iter()
            .map(|column| {
                let kind = column.decl_type().unwrap_or_default().to_lowercase();
                Column {
                    name: column.name().to_string(),
                    numeric: ["int", "real", "num", "dec", "floa", "doub"]
                        .iter()
                        .any(|part| kind.contains(part)),
                    kind,
                }
            })
            .collect::<Vec<_>>();
        let width = columns.len();
        let mut rows = Rows::new(columns);
        let mut found = statement.query([]).map_err(failure)?;
        while let Some(row) = found.next().map_err(failure)? {
            let cells = (0..width)
                .map(|index| {
                    Ok(match row.get_ref(index)? {
                        ValueRef::Null => Cell::Null,
                        ValueRef::Integer(value) => Cell::Text(value.to_string()),
                        ValueRef::Real(value) => Cell::Text(value.to_string()),
                        ValueRef::Text(value) => {
                            text_cell(String::from_utf8_lossy(value).into_owned(), limits)
                        }
                        ValueRef::Blob(value) => bytes_cell(value, limits),
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(failure)?;
            if !rows.push(cells, limits) {
                break;
            }
        }
        Ok(rows)
    }

    fn canceller(&self) -> Cancel {
        let handle = self.conn.get_interrupt_handle();
        Arc::new(move || handle.interrupt())
    }
}
