use std::sync::Arc;
use std::time::Duration;

use mysql::consts::ColumnType;
use mysql::prelude::Queryable;
use mysql::{Conn, Error, Opts, OptsBuilder, SslOpts, Value};

use super::client::{
    bytes_cell, text_cell, Cancel, Cell, Client, Column, Failure, Limits, Rows, Target,
};
use super::store::Tls;

pub struct MysqlClient {
    conn: Conn,
    opts: Opts,
    version: String,
    mariadb: bool,
    spent: bool,
}

fn failure(error: Error) -> Failure {
    match error {
        Error::MySqlError(error) => Failure::Refused(format!("{} ({})", error.message, error.code)),
        error if error.is_connectivity_error() => Failure::Lost(error.to_string()),
        error => Failure::Refused(error.to_string()),
    }
}

impl MysqlClient {
    pub fn open(target: &Target) -> Result<Self, String> {
        let details = &target.details;
        let (host, port) = target.address();
        let base = OptsBuilder::new()
            .user(Some(details.user.clone()).filter(|user| !user.is_empty()))
            .pass(target.password.clone())
            .db_name(details.database.clone())
            // Otherwise the driver leaves a tunnel for the socket whose path
            // the server names, which is one on another machine.
            .prefer_socket(false)
            .tcp_connect_timeout(Some(Duration::from_secs(10)))
            .read_timeout(Some(Duration::from_secs(60)))
            .write_timeout(Some(Duration::from_secs(20)));
        let base = match details
            .socket
            .as_ref()
            .filter(|_| target.tunnel_port.is_none())
        {
            Some(socket) => base.socket(Some(socket.clone())),
            None => base.ip_or_hostname(Some(host)).tcp_port(port),
        };
        let encrypted = |verify: bool| {
            let ssl = SslOpts::default()
                .with_danger_accept_invalid_certs(!verify)
                .with_danger_skip_domain_validation(!verify);
            Opts::from(base.clone().ssl_opts(Some(ssl)))
        };
        let plain = Opts::from(base.clone());
        // A socket or a tunnel is already private.
        let private = details.socket.is_some() || target.tunnel_port.is_some();
        let (conn, opts) = match details.tls {
            Tls::Verify if !private => {
                let opts = encrypted(true);
                (Conn::new(opts.clone()), opts)
            }
            Tls::Prefer if !private => {
                let opts = encrypted(false);
                match Conn::new(opts.clone()) {
                    Err(Error::TlsError(_) | Error::DriverError(_)) => {
                        (Conn::new(plain.clone()), plain)
                    }
                    conn => (conn, opts),
                }
            }
            _ => (Conn::new(plain.clone()), plain),
        };
        let mut conn = conn.map_err(|e| failure(e).text())?;
        // Statements the driver runs by itself fall under this too.
        conn.query_drop("SET SESSION TRANSACTION READ ONLY")
            .map_err(|e| failure(e).text())?;
        let version = conn
            .query_first::<String, _>("SELECT VERSION()")
            .map_err(|e| failure(e).text())?
            .unwrap_or_default();
        let mariadb = version.to_lowercase().contains("mariadb");
        Ok(Self {
            conn,
            opts,
            version: if mariadb {
                format!("MariaDB {}", version.split('-').next().unwrap_or_default())
            } else {
                format!("MySQL {version}")
            },
            mariadb,
            spent: false,
        })
    }

    fn rows(&mut self, sql: &str, limits: &Limits) -> Result<Rows, Error> {
        // Preparing makes the server refuse more than one statement; the driver
        // itself always allows several in plain text.
        let statement = self.conn.prep(sql)?;
        let cancel = self.canceller();
        let mut result = self.conn.exec_iter(statement, ())?;
        let columns = result.columns();
        let mut rows = Rows::new(columns.as_ref().iter().map(column).collect());
        let types: Vec<ColumnType> = columns.as_ref().iter().map(|c| c.column_type()).collect();
        while let Some(row) = result.next() {
            let cells = row?
                .unwrap()
                .into_iter()
                .zip(&types)
                .map(|(value, kind)| cell(value, *kind, limits))
                .collect();
            if rows.push(cells, limits) {
                continue;
            }
            // The limit for the session leaves at most this row, but not when
            // the query has a limit of its own. Dropping the result would read
            // all the others, so the server is told to stop.
            if result.next().is_some() {
                self.spent = true;
                cancel();
            }
            break;
        }
        Ok(rows)
    }
}

impl Client for MysqlClient {
    fn version(&self) -> &str {
        &self.version
    }

    fn run(&mut self, schema: Option<&str>, sql: &str, limits: &Limits) -> Result<Rows, Failure> {
        if let Some(schema) = schema {
            self.conn.select_db(schema).map_err(failure)?;
        }
        let time = if self.mariadb {
            format!("max_statement_time = {}", limits.time.as_secs_f32())
        } else {
            format!("max_execution_time = {}", limits.time.as_millis())
        };
        self.conn
            .query_drop(format!(
                "SET SESSION {time}, sql_select_limit = {}",
                limits.rows + 1
            ))
            .and_then(|()| self.conn.query_drop("START TRANSACTION READ ONLY"))
            .map_err(failure)?;
        let rows = self.rows(sql, limits);
        if self.conn.query_drop("ROLLBACK").is_err() {
            self.spent = true;
        }
        rows.map_err(failure)
    }

    fn canceller(&self) -> Cancel {
        let opts = self.opts.clone();
        let id = self.conn.connection_id();
        Arc::new(move || {
            if let Ok(mut conn) = Conn::new(opts.clone()) {
                let _ = conn.query_drop(format!("KILL QUERY {id}"));
            }
        })
    }

    fn spent(&self) -> bool {
        self.spent
    }
}

fn column(column: &mysql::Column) -> Column {
    use ColumnType::*;
    let kind = column.column_type();
    let (name, numeric) = match kind {
        MYSQL_TYPE_TINY => ("tinyint", true),
        MYSQL_TYPE_SHORT => ("smallint", true),
        MYSQL_TYPE_INT24 => ("mediumint", true),
        MYSQL_TYPE_LONG => ("int", true),
        MYSQL_TYPE_LONGLONG => ("bigint", true),
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => ("decimal", true),
        MYSQL_TYPE_FLOAT => ("float", true),
        MYSQL_TYPE_DOUBLE => ("double", true),
        MYSQL_TYPE_YEAR => ("year", true),
        MYSQL_TYPE_BIT => ("bit", true),
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => ("date", false),
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => ("time", false),
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => ("datetime", false),
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => ("timestamp", false),
        MYSQL_TYPE_JSON => ("json", false),
        MYSQL_TYPE_ENUM => ("enum", false),
        MYSQL_TYPE_SET => ("set", false),
        MYSQL_TYPE_GEOMETRY => ("geometry", false),
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => {
            // 63 is the character set of bytes.
            (
                if column.character_set() == 63 {
                    "blob"
                } else {
                    "text"
                },
                false,
            )
        }
        _ if column.character_set() == 63 => ("binary", false),
        _ => ("varchar", false),
    };
    Column {
        name: column.name_str().into_owned(),
        kind: name.into(),
        numeric,
    }
}

fn cell(value: Value, kind: ColumnType, limits: &Limits) -> Cell {
    let text = match value {
        Value::NULL => return Cell::Null,
        Value::Bytes(bytes) if kind == ColumnType::MYSQL_TYPE_BIT && bytes.len() <= 8 => bytes
            .iter()
            .fold(0u64, |sum, byte| sum << 8 | u64::from(*byte))
            .to_string(),
        Value::Bytes(bytes) => return bytes_cell(&bytes, limits),
        Value::Int(value) => value.to_string(),
        Value::UInt(value) => value.to_string(),
        Value::Float(value) => value.to_string(),
        Value::Double(value) => value.to_string(),
        Value::Date(year, month, day, hour, minute, second, micros) => {
            let mut text = format!("{year:04}-{month:02}-{day:02}");
            if kind != ColumnType::MYSQL_TYPE_DATE {
                text += &format!(" {hour:02}:{minute:02}:{second:02}");
                text += &fraction(micros);
            }
            text
        }
        Value::Time(negative, days, hours, minutes, seconds, micros) => format!(
            "{}{:02}:{minutes:02}:{seconds:02}{}",
            if negative { "-" } else { "" },
            days * 24 + u32::from(hours),
            fraction(micros)
        ),
    };
    text_cell(text, limits)
}

fn fraction(micros: u32) -> String {
    if micros == 0 {
        String::new()
    } else {
        format!(".{micros:06}").trim_end_matches('0').to_string()
    }
}
