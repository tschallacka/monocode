//! What the databases say about themselves, in one shape for all three kinds.
use serde::Serialize;

use super::client::Rows;
use super::sql::{name, text};
use super::store::Kind;

/// Runs one query of this module.
type Ask<'a> = &'a mut dyn FnMut(&str) -> Result<Rows, String>;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schema {
    pub name: String,
    /// Belongs to the database itself.
    pub system: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    pub name: String,
    pub view: bool,
    /// The database's own estimate.
    pub rows: Option<i64>,
    pub comment: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub primary: bool,
    pub comment: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub name: String,
    pub unique: bool,
    pub columns: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKey {
    pub name: String,
    pub columns: String,
    pub references: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDetail {
    pub columns: Vec<TableColumn>,
    pub indexes: Vec<Index>,
    pub foreign_keys: Vec<ForeignKey>,
    /// The statement that creates it, where the database can tell.
    pub ddl: Option<String>,
}

fn each<T>(rows: &Rows, make: impl Fn(&dyn Fn(usize) -> Option<String>) -> T) -> Vec<T> {
    (0..rows.rows.len())
        .map(|row| make(&|column| rows.cell(row, column).map(str::to_string)))
        .collect()
}

fn filled(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

pub fn schemas(kind: Kind, ask: Ask) -> Result<Vec<Schema>, String> {
    let system = |name: &str| match kind {
        Kind::Mysql => matches!(
            name.to_lowercase().as_str(),
            "information_schema" | "performance_schema" | "mysql" | "sys"
        ),
        _ => name == "information_schema" || name.starts_with("pg_"),
    };
    let query = match kind {
        Kind::Sqlite => {
            return Ok(vec![Schema {
                name: "main".into(),
                system: false,
            }])
        }
        Kind::Mysql => "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME",
        Kind::Postgres => {
            "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_toast%' \
             AND nspname NOT LIKE 'pg\\_temp%' ORDER BY nspname"
        }
    };
    let mut found = each(&ask(query)?, |cell| {
        let name = cell(0).unwrap_or_default();
        Schema {
            system: system(&name),
            name,
        }
    });
    found.sort_by_key(|schema| schema.system);
    Ok(found)
}

pub fn tables(kind: Kind, schema: &str, ask: Ask) -> Result<Vec<Table>, String> {
    let of = text(kind, schema);
    let query = match kind {
        Kind::Mysql => format!(
            "SELECT TABLE_NAME, TABLE_TYPE LIKE '%VIEW%', TABLE_ROWS, \
             IF(TABLE_TYPE LIKE '%VIEW%', '', TABLE_COMMENT) \
             FROM information_schema.TABLES WHERE TABLE_SCHEMA = {of} ORDER BY TABLE_NAME"
        ),
        Kind::Postgres => format!(
            "SELECT c.relname, CASE WHEN c.relkind IN ('v', 'm') THEN 1 ELSE 0 END, \
             CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END, \
             obj_description(c.oid, 'pg_class') \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = {of} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY c.relname"
        ),
        Kind::Sqlite => "SELECT name, type = 'view', NULL, NULL FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name"
            .into(),
    };
    Ok(each(&ask(&query)?, |cell| Table {
        name: cell(0).unwrap_or_default(),
        view: cell(1).as_deref() == Some("1"),
        rows: cell(2).and_then(|rows| rows.parse().ok()),
        comment: filled(cell(3)),
    }))
}

pub fn table(kind: Kind, schema: &str, table: &str, ask: Ask) -> Result<TableDetail, String> {
    let queries = match kind {
        Kind::Mysql => mysql(schema, table),
        Kind::Postgres => postgres(schema, table),
        Kind::Sqlite => sqlite(table),
    };
    let columns = each(&ask(&queries.columns)?, |cell| TableColumn {
        name: cell(0).unwrap_or_default(),
        kind: cell(1).unwrap_or_default(),
        nullable: cell(2).as_deref() == Some("1"),
        default: cell(3),
        primary: cell(4).as_deref() == Some("1"),
        comment: filled(cell(5)),
    });
    if columns.is_empty() {
        return Err(format!("There is no table {table} in {schema}."));
    }
    // The columns matter most; the rest may be hidden from this account.
    let indexes = ask(&queries.indexes).map(|rows| {
        each(&rows, |cell| Index {
            name: cell(0).unwrap_or_default(),
            unique: cell(1).as_deref() == Some("1"),
            columns: cell(2).unwrap_or_default(),
        })
    });
    let foreign_keys = ask(&queries.foreign_keys).map(|rows| {
        each(&rows, |cell| ForeignKey {
            name: cell(0).unwrap_or_default(),
            columns: cell(1).unwrap_or_default(),
            references: cell(2).unwrap_or_default(),
        })
    });
    let ddl = queries.ddl.and_then(|(query, column)| {
        ask(&query)
            .ok()
            .and_then(|rows| rows.cell(0, column).map(str::to_string))
    });
    Ok(TableDetail {
        columns,
        indexes: indexes.unwrap_or_default(),
        foreign_keys: foreign_keys.unwrap_or_default(),
        ddl,
    })
}

struct Queries {
    /// Name, type, nullable, default, primary, comment.
    columns: String,
    /// Name, unique, columns.
    indexes: String,
    /// Name, columns, what they refer to.
    foreign_keys: String,
    /// The query, and the column of its row to use.
    ddl: Option<(String, usize)>,
}

fn mysql(schema: &str, table: &str) -> Queries {
    let kind = Kind::Mysql;
    let one = format!(
        "TABLE_SCHEMA = {} AND TABLE_NAME = {}",
        text(kind, schema),
        text(kind, table)
    );
    Queries {
        columns: format!(
            "SELECT COLUMN_NAME, TRIM(CONCAT(COLUMN_TYPE, ' ', EXTRA)), IS_NULLABLE = 'YES', \
             COLUMN_DEFAULT, COLUMN_KEY = 'PRI', COLUMN_COMMENT \
             FROM information_schema.COLUMNS WHERE {one} ORDER BY ORDINAL_POSITION"
        ),
        indexes: format!(
            "SELECT INDEX_NAME, MIN(NON_UNIQUE) = 0, \
             GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ', ') \
             FROM information_schema.STATISTICS WHERE {one} \
             GROUP BY INDEX_NAME ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME"
        ),
        foreign_keys: format!(
            "SELECT CONSTRAINT_NAME, GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ', '), \
             CONCAT(REFERENCED_TABLE_SCHEMA, '.', REFERENCED_TABLE_NAME, ' (', \
             GROUP_CONCAT(REFERENCED_COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ', '), ')') \
             FROM information_schema.KEY_COLUMN_USAGE \
             WHERE {one} AND REFERENCED_TABLE_NAME IS NOT NULL \
             GROUP BY CONSTRAINT_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME \
             ORDER BY CONSTRAINT_NAME"
        ),
        ddl: Some((
            format!("SHOW CREATE TABLE {}.{}", name(kind, schema), name(kind, table)),
            1,
        )),
    }
}

fn postgres(schema: &str, table: &str) -> Queries {
    let kind = Kind::Postgres;
    let one = format!(
        "(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = {} AND c.relname = {} AND c.relkind IN ('r', 'p', 'v', 'm', 'f'))",
        text(kind, schema),
        text(kind, table)
    );
    Queries {
        columns: format!(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod), \
             CASE WHEN a.attnotnull THEN 0 ELSE 1 END, pg_get_expr(d.adbin, d.adrelid), \
             CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid \
             AND i.indisprimary AND a.attnum = ANY(i.indkey)) THEN 1 ELSE 0 END, \
             col_description(a.attrelid, a.attnum) \
             FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE a.attrelid = {one} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum"
        ),
        indexes: format!(
            "SELECT c.relname, CASE WHEN i.indisunique THEN 1 ELSE 0 END, \
             substring(pg_get_indexdef(i.indexrelid) from ' USING (.*)$') \
             FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid \
             WHERE i.indrelid = {one} ORDER BY NOT i.indisprimary, c.relname"
        ),
        foreign_keys: format!(
            "SELECT conname, substring(pg_get_constraintdef(oid) from '^FOREIGN KEY \\((.*?)\\) REFERENCES'), \
             substring(pg_get_constraintdef(oid) from ' REFERENCES (.*)$') \
             FROM pg_constraint WHERE conrelid = {one} AND contype = 'f' ORDER BY conname"
        ),
        ddl: Some((
            format!(
                "SELECT pg_get_viewdef(oid, true) FROM pg_class WHERE oid = {one} AND relkind IN ('v', 'm')"
            ),
            0,
        )),
    }
}

fn sqlite(table: &str) -> Queries {
    let of = text(Kind::Sqlite, table);
    Queries {
        columns: format!(
            "SELECT name, lower(type), \"notnull\" = 0, dflt_value, pk > 0, NULL \
             FROM pragma_table_info({of}) ORDER BY cid"
        ),
        indexes: format!(
            "SELECT l.name, l.\"unique\", (SELECT group_concat(coalesce(i.name, '(expression)'), ', ') \
             FROM pragma_index_info(l.name) i) FROM pragma_index_list({of}) l ORDER BY l.name"
        ),
        foreign_keys: format!(
            "SELECT '#' || id, group_concat(\"from\", ', '), \
             \"table\" || ' (' || group_concat(coalesce(\"to\", 'rowid'), ', ') || ')' \
             FROM pragma_foreign_key_list({of}) GROUP BY id, \"table\" ORDER BY id"
        ),
        ddl: Some((
            format!("SELECT sql FROM sqlite_master WHERE name = {of} AND type IN ('table', 'view')"),
            0,
        )),
    }
}
