//! Decides which SQL may be sent at all. Every query passes through here, those
//! of the browser and those of agents alike. It is the first of two locks: the
//! drivers also run each query in a read-only transaction, but a server lets some
//! things through there (SET GLOBAL, KILL, INTO OUTFILE) that this stops.
use super::store::Kind;

/// Statements that only read, by their first word.
fn reads(kind: Kind, word: &str) -> bool {
    match word {
        "SELECT" | "WITH" | "VALUES" | "EXPLAIN" => true,
        "TABLE" | "SHOW" => kind != Kind::Sqlite,
        "DESCRIBE" | "DESC" => kind == Kind::Mysql,
        _ => false,
    }
}

/// Returns the single statement in `sql`, without its closing semicolon.
pub fn check(kind: Kind, sql: &str) -> Result<String, String> {
    if sql.contains('\0') {
        return Err("The query contains a null character.".into());
    }
    if kind == Kind::Mysql {
        // MySQL runs what these comments hold. Both checks ignore quoting on
        // purpose: how a string ends depends on settings of the server.
        if sql.contains("/*!") || sql.contains("/*M!") {
            return Err("Comments that MySQL runs as SQL (/*! ... */) are not allowed.".into());
        }
        if sql
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| {
                word.eq_ignore_ascii_case("OUTFILE") || word.eq_ignore_ascii_case("DUMPFILE")
            })
        {
            return Err("Writing a file on the server is not allowed.".into());
        }
    }
    let scan = scan(kind, sql)?;
    let Some(first) = scan.words.first() else {
        return Err("Write a query first.".into());
    };
    if !reads(kind, first) {
        return Err(format!(
            "{first} is not allowed. This connection only reads: use {}.",
            match kind {
                Kind::Mysql => "SELECT, WITH, SHOW, DESCRIBE or EXPLAIN",
                Kind::Postgres => "SELECT, WITH, SHOW, VALUES, TABLE or EXPLAIN",
                Kind::Sqlite => "SELECT, WITH, VALUES or EXPLAIN",
            }
        ));
    }
    let locks = scan.words.windows(2).any(|pair| {
        matches!(
            (pair[0].as_str(), pair[1].as_str()),
            ("FOR", "UPDATE") | ("FOR", "SHARE") | ("SHARE", "MODE")
        )
    });
    if kind == Kind::Mysql && locks {
        return Err("Locking rows (FOR UPDATE, FOR SHARE) is not allowed.".into());
    }
    Ok(sql[..scan.end].trim().to_string())
}

/// Whether the statement is one whose rows a cursor can step through.
pub fn has_cursor(sql: &str) -> bool {
    scan(Kind::Postgres, sql).is_ok_and(|scan| {
        scan.words
            .first()
            .is_some_and(|word| matches!(word.as_str(), "SELECT" | "WITH" | "VALUES" | "TABLE"))
    })
}

/// A part of a statement, without spaces and comments.
#[derive(Clone, Debug, PartialEq)]
pub enum Piece {
    /// A word, or a quoted name without its quotes.
    Name(String),
    /// A string without its quotes.
    Text(String),
    Mark(u8),
}

/// The parts of a statement that passed `check`; none for one that cannot be read.
pub fn pieces(kind: Kind, sql: &str) -> Vec<Piece> {
    let Ok(scan) = scan(kind, sql) else {
        return Vec::new();
    };
    scan.parts
        .into_iter()
        .map(|(start, end)| {
            let part = &sql[start..end];
            let quote = part.chars().next().unwrap_or(' ');
            let inner = || {
                let inner = &part[1..part.len() - 1];
                inner.replace(&format!("{quote}{quote}"), &quote.to_string())
            };
            match quote {
                '`' => Piece::Name(inner()),
                '"' if kind != Kind::Mysql => Piece::Name(inner()),
                '"' | '\'' => Piece::Text(inner()),
                '$' => Piece::Text(part.to_string()),
                _ if is_word(part.as_bytes()[0]) => Piece::Name(part.to_string()),
                _ => Piece::Mark(part.as_bytes()[0]),
            }
        })
        .collect()
}

struct Scan {
    /// Words outside strings and comments, in upper case.
    words: Vec<String>,
    /// Where each word, quoted part and mark starts and ends.
    parts: Vec<(usize, usize)>,
    /// Where the statement ends, before its semicolon.
    end: usize,
}

fn scan(kind: Kind, sql: &str) -> Result<Scan, String> {
    let bytes = sql.as_bytes();
    let (mut words, mut parts) = (Vec::new(), Vec::new());
    let mut end = None;
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        let next = bytes.get(at + 1).copied();
        if byte.is_ascii_whitespace() {
            at += 1;
            continue;
        }
        let dashes = byte == b'-'
            && next == Some(b'-')
            // For MySQL 5--1 is a sum.
            && (kind != Kind::Mysql || bytes.get(at + 2).is_none_or(u8::is_ascii_whitespace));
        if dashes || (byte == b'#' && kind == Kind::Mysql) {
            at = find(bytes, at, b"\n").unwrap_or(bytes.len());
            continue;
        }
        if byte == b'/' && next == Some(b'*') {
            at = comment(bytes, at, kind == Kind::Postgres).ok_or("A comment is not closed.")?;
            continue;
        }
        if end.is_some() {
            return Err("Run one statement at a time.".into());
        }
        let start = at;
        match byte {
            b';' => {
                end = Some(at);
                at += 1;
            }
            b'\'' | b'"' | b'`' => {
                let escapes = kind == Kind::Mysql && byte != b'`'
                    || kind == Kind::Postgres
                        && byte == b'\''
                        && at > 0
                        && bytes[at - 1].eq_ignore_ascii_case(&b'e')
                        && (at < 2 || !is_word(bytes[at - 2]));
                at = quoted(bytes, at, escapes).ok_or("A quote is not closed.")?;
            }
            b'$' if kind == Kind::Postgres && (at == 0 || !is_word(bytes[at - 1])) => {
                at = dollar_quoted(bytes, at)?;
            }
            _ if is_word(byte) => {
                while at < bytes.len() && is_word(bytes[at]) {
                    at += 1;
                }
                words.push(sql[start..at].to_uppercase());
            }
            _ => at += 1,
        }
        if byte != b';' {
            parts.push((start, at));
        }
    }
    Ok(Scan {
        words,
        parts,
        end: end.unwrap_or(sql.len()),
    })
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 0x80
}

fn find(bytes: &[u8], from: usize, what: &[u8]) -> Option<usize> {
    bytes[from..]
        .windows(what.len())
        .position(|part| part == what)
        .map(|index| from + index)
}

fn comment(bytes: &[u8], start: usize, nests: bool) -> Option<usize> {
    let mut depth = 1;
    let mut at = start + 2;
    while at + 1 < bytes.len() {
        match (&bytes[at..at + 2], nests) {
            (b"*/", _) => {
                depth -= 1;
                at += 2;
                if depth == 0 {
                    return Some(at);
                }
            }
            (b"/*", true) => {
                depth += 1;
                at += 2;
            }
            _ => at += 1,
        }
    }
    None
}

fn quoted(bytes: &[u8], start: usize, escapes: bool) -> Option<usize> {
    let quote = bytes[start];
    let mut at = start + 1;
    while at < bytes.len() {
        if escapes && bytes[at] == b'\\' {
            at += 2;
        } else if bytes[at] != quote {
            at += 1;
        } else if bytes.get(at + 1) == Some(&quote) {
            at += 2;
        } else {
            return Some(at + 1);
        }
    }
    None
}

/// `$1` is a parameter; `$$...$$` and `$tag$...$tag$` are strings.
fn dollar_quoted(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut at = start + 1;
    while at < bytes.len() && is_word(bytes[at]) {
        at += 1;
    }
    if bytes.get(at) != Some(&b'$') || bytes[start + 1].is_ascii_digit() {
        return Ok(at.max(start + 1));
    }
    let tag = &bytes[start..=at];
    find(bytes, at + 1, tag)
        .map(|index| index + tag.len())
        .ok_or_else(|| "A $-quote is not closed.".into())
}

/// A name as the database wants it written.
pub fn name(kind: Kind, value: &str) -> String {
    match kind {
        Kind::Mysql => format!("`{}`", value.replace('`', "``")),
        _ => format!("\"{}\"", value.replace('"', "\"\"")),
    }
}

/// A string literal. With MySQL's NO_BACKSLASH_ESCAPES the doubled backslash
/// stays doubled, which finds nothing but never ends the string early.
pub fn text(kind: Kind, value: &str) -> String {
    let value = value.replace('\'', "''");
    match kind {
        Kind::Mysql => format!("'{}'", value.replace('\\', "\\\\")),
        _ => format!("'{value}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Kind; 3] = [Kind::Mysql, Kind::Postgres, Kind::Sqlite];

    #[test]
    fn queries_that_read_pass_without_their_semicolon() {
        for kind in ALL {
            for sql in [
                "SELECT 1",
                " select * from t where a = 'x;y' ; ",
                "-- all of it\nSELECT 1; -- done",
                "/* why */ WITH a AS (SELECT 1) SELECT * FROM a",
                "(SELECT 1) UNION (SELECT 2)",
                "EXPLAIN SELECT 1",
            ] {
                let out = check(kind, sql).unwrap_or_else(|e| panic!("{kind:?} {sql}: {e}"));
                assert!(!out.ends_with(';'), "{out}");
            }
        }
        assert_eq!(
            check(Kind::Mysql, "SELECT 'it''s; \\'; --' ;").unwrap(),
            "SELECT 'it''s; \\'; --'"
        );
        assert!(check(Kind::Mysql, "SHOW CREATE TABLE a").is_ok());
        assert!(check(Kind::Mysql, "DESCRIBE a").is_ok());
        assert!(check(Kind::Postgres, "SELECT $$a;b$$, $tag$ ; $$ $tag$, E'\\';'").is_ok());
        assert!(check(Kind::Postgres, "SELECT 1 /* a /* b */ ; */").is_ok());
    }

    #[test]
    fn anything_that_could_write_is_refused() {
        for kind in ALL {
            for sql in [
                "",
                "  -- nothing\n",
                "INSERT INTO t VALUES (1)",
                "UPDATE t SET a = 1",
                "DELETE FROM t",
                "DROP TABLE t",
                "SET GLOBAL read_only = 0",
                "COMMIT",
                "BEGIN",
                "CALL wipe()",
                "KILL 4",
                "ATTACH 'x' AS y",
                "PRAGMA journal_mode = DELETE",
                "DO $$ BEGIN END $$",
                "COPY t TO PROGRAM 'x'",
                "SELECT 1; DELETE FROM t",
                "SELECT 1;; SELECT 2",
                "SELECT 'open",
                "SELECT 1 /* open",
            ] {
                assert!(check(kind, sql).is_err(), "{kind:?} {sql}");
            }
        }
        for sql in [
            "SELECT * FROM t INTO OUTFILE '/tmp/x'",
            "SELECT * FROM t INTO/**/dumpfile '/tmp/x'",
            // Hidden in what looks like a string under other quoting rules.
            "SELECT '\\' INTO OUTFILE '/tmp/x' -- '",
            "/*!50000 DELETE FROM t */",
            "SELECT 1 /*M!100100 INTO @a */",
            "SELECT * FROM t FOR UPDATE",
            "SELECT * FROM t lock in share mode",
        ] {
            assert!(check(Kind::Mysql, sql).is_err(), "{sql}");
        }
    }

    #[test]
    fn names_and_text_cannot_end_early() {
        assert_eq!(name(Kind::Mysql, "a`b"), "`a``b`");
        assert_eq!(name(Kind::Postgres, "a\"b"), "\"a\"\"b\"");
        assert_eq!(text(Kind::Mysql, "a'\\"), "'a''\\\\'");
        assert_eq!(text(Kind::Sqlite, "a'\\"), "'a''\\'");
    }

    #[test]
    fn knows_what_a_cursor_can_read() {
        assert!(has_cursor("-- x\nselect 1"));
        assert!(!has_cursor("EXPLAIN SELECT 1"));
        assert!(!has_cursor("SHOW search_path"));
    }
}
