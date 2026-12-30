//! Keeps personal data out of the rows an agent gets. A column that holds any is
//! hidden as a whole. Fixed rules decide first: names such as `email`, and values
//! that look like a phone number. A classifier judges the text they cannot place,
//! and what nobody could judge is hidden as well.
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::LazyLock;

use regex::Regex;

use super::client::{Cell, Column, Rows};
use super::sql::{self, Piece};
use super::store::Kind;

pub const HIDDEN: &str = "[redacted for privacy]";

/// Values of one column the rules could not place.
#[derive(Clone, Debug)]
pub struct Sample {
    pub column: String,
    pub values: Vec<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub hidden: Vec<String>,
    /// Hidden only because the classifier did not answer, and why it did not.
    pub unjudged: Vec<String>,
    pub problem: Option<String>,
}

/// Hides personal data in `rows`, the answer to `sql`. `judge` tells for each
/// sample whether it holds personal data; it is not called without samples.
pub fn redact(
    kind: Kind,
    sql: &str,
    rows: &mut Rows,
    judge: impl FnOnce(&[Sample]) -> Result<Vec<bool>, String>,
) -> Report {
    let mut report = Report::default();
    let pieces = sql::pieces(kind, sql);
    if only_structure(&pieces) {
        return report;
    }
    let mut hide = vec![false; rows.columns.len()];
    let (mut asked, mut samples) = (Vec::new(), Vec::new());
    for (at, column) in rows.columns.iter().enumerate() {
        let values: Vec<&str> = rows
            .rows
            .iter()
            .filter_map(|row| row.get(at)?.text())
            .filter(|text| !text.trim().is_empty())
            .collect();
        match verdict(column, &pieces, &values) {
            Verdict::Personal => hide[at] = true,
            Verdict::Clear => {}
            Verdict::Unsure => {
                asked.push(at);
                samples.push(Sample {
                    column: column.name.clone(),
                    values: spread(&values),
                });
            }
        }
    }
    let mut unjudged = HashSet::new();
    if !samples.is_empty() {
        match judge(&samples) {
            Ok(answers) if answers.len() == asked.len() => {
                for (at, personal) in asked.iter().zip(answers) {
                    hide[*at] = personal;
                }
            }
            answer => {
                report.problem = Some(match answer {
                    Err(problem) => problem,
                    Ok(_) => "The classifier gave an incomplete answer.".into(),
                });
                for at in asked {
                    hide[at] = true;
                    unjudged.insert(at);
                }
            }
        }
    }
    for row in &mut rows.rows {
        for (cell, _) in row.iter_mut().zip(&hide).filter(|(_, hide)| **hide) {
            if cell.text().is_some_and(|text| !text.is_empty()) {
                *cell = Cell::Text(HIDDEN.into());
            }
        }
    }
    for (at, column) in rows.columns.iter().enumerate().filter(|(at, _)| hide[*at]) {
        if unjudged.contains(&at) {
            report.unjudged.push(column.name.clone());
        } else {
            report.hidden.push(column.name.clone());
        }
    }
    report
}

/// An error can quote a value: `invalid input syntax for type integer: "..."`.
/// What the query itself says may stay.
pub fn redact_error(sql: &str, error: &str) -> String {
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"'[^']*'|"[^"]*""#).unwrap());
    // Names MySQL gives to the parts of a query.
    const PARTS: [&str; 7] = [
        "field list",
        "where clause",
        "order clause",
        "group statement",
        "on clause",
        "having clause",
        "SELECT",
    ];
    let known = sql.to_lowercase();
    let unknown = QUOTED.find_iter(error).find(|quoted| {
        let text = &quoted.as_str()[1..quoted.len() - 1];
        let name = text.rsplit('.').next().unwrap_or(text).to_lowercase();
        !PARTS.contains(&text) && (name.is_empty() || !known.contains(&name))
    });
    let shown = match unknown {
        // A value can hold quotes as well, so everything up to the last goes.
        Some(first) => {
            let end = error.rfind(['\'', '"']).map_or(error.len(), |at| at + 1);
            format!("{}{HIDDEN}{}", &error[..first.start()], &error[end..])
        }
        None => error.to_string(),
    };
    EMAIL.replace_all(&shown, HIDDEN).into_owned()
}

#[derive(Debug, PartialEq)]
enum Verdict {
    Personal,
    Clear,
    Unsure,
}

fn verdict(column: &Column, pieces: &[Piece], values: &[&str]) -> Verdict {
    if values.is_empty() {
        return Verdict::Clear;
    }
    let origin = origin(&column.name, pieces);
    let mut names: Vec<&str> = vec![&column.name];
    names.extend(origin.names.iter().map(String::as_str));
    // `MAX(email)` is a name too when nothing else was given.
    names.extend(
        column
            .name
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|part| part.len() < column.name.len()),
    );

    let kind = column.kind.to_lowercase();
    let is = |kinds: &[&str]| kinds.iter().any(|one| kind.starts_with(one));
    let numeric = column.numeric || values.iter().all(|value| NUMBER.is_match(value));
    let date = is(&["date", "time", "year", "interval"])
        || !numeric && values.iter().all(|value| DATE.is_match(value));
    if numeric || date {
        let counted = names
            .iter()
            .any(|name| COUNTING.contains(&name.to_lowercase().as_str()));
        let words = if date { BIRTH } else { NUMBERS };
        return if !counted && names.iter().any(|name| names_one(name, words)) {
            Verdict::Personal
        } else {
            Verdict::Clear
        };
    }
    if is(&["bool", "bit", "uuid"]) || values.iter().all(|value| yes_or_no(value)) {
        return Verdict::Clear;
    }
    if names.iter().any(|name| {
        [PERSONAL, NUMBERS, BIRTH]
            .iter()
            .any(|words| names_one(name, words))
    }) || values.iter().any(|value| personal_value(value))
    {
        return Verdict::Personal;
    }
    if origin.plain && technical(&column.name) {
        return Verdict::Clear;
    }
    Verdict::Unsure
}

/// Text columns with these names are personal. Written without separators:
/// `first_name`, `firstName` and `FIRSTNAME` are all `firstname`.
const PERSONAL: &[&str] = &[
    // Contact.
    "email",
    "emails",
    "emailadres",
    "mailadres",
    "mailaddress",
    "username",
    "gebruikersnaam",
    "nickname",
    "skype",
    "whatsapp",
    // Who.
    "firstname",
    "middlename",
    "lastname",
    "surname",
    "familyname",
    "givenname",
    "fullname",
    "maidenname",
    "voornaam",
    "voornamen",
    "achternaam",
    "tussenvoegsel",
    "roepnaam",
    "initials",
    "voorletters",
    "klantnaam",
    "customername",
    "buyername",
    "contactname",
    "contactperson",
    "contactpersoon",
    "username",
    "billingname",
    "shippingname",
    "billtoname",
    "shiptoname",
    "recipient",
    "ontvanger",
    "recipientname",
    "cardholder",
    "ccowner",
    "gender",
    "geslacht",
    "nationality",
    "company",
    "companyname",
    "bedrijf",
    "bedrijfsnaam",
    // Where.
    "address",
    "addresses",
    "adres",
    "adressen",
    "street",
    "straat",
    "straatnaam",
    "streetname",
    "city",
    "plaats",
    "woonplaats",
    "plaatsnaam",
    "latitude",
    "longitude",
    // Papers and accounts.
    "iban",
    "bankaccount",
    "rekeningnummer",
    "accountnumber",
    "passport",
    "paspoort",
    "vatid",
    "vatnumber",
    "taxvat",
    "btwnummer",
    "taxid",
    "useragent",
    "forwardedfor",
    // Written by or about a customer.
    "comment",
    "comments",
    "opmerking",
    "opmerkingen",
    "customernote",
    "customercomment",
    "ordercomment",
    "review",
    "remark",
    "remarks",
    "feedback",
];

/// Personal also when the column holds numbers.
const NUMBERS: &[&str] = &[
    "phone",
    "phonenumber",
    "telephone",
    "telefoon",
    "telefoonnummer",
    "telnr",
    "telno",
    "mobile",
    "mobiel",
    "gsm",
    "fax",
    "cellphone",
    "zip",
    "zipcode",
    "postcode",
    "postalcode",
    "postal",
    "housenumber",
    "huisnummer",
    "housenr",
    "bsn",
    "ssn",
    "socialsecuritynumber",
    "kvk",
    "kvknummer",
    "ip",
    "ipaddress",
    "remoteip",
    "clientip",
    "remoteaddr",
];

const BIRTH: &[&str] = &[
    "dob",
    "birthday",
    "birthdate",
    "dateofbirth",
    "birth",
    "born",
    "geboren",
    "geboortedatum",
    "geboortedag",
];

/// What a name can end in without being about a person: `email_sent` is a flag.
const ABOUT: &[&str] = &[
    "id",
    "ids",
    "type",
    "status",
    "code",
    "enabled",
    "active",
    "flag",
    "sent",
    "count",
    "total",
    "template",
    "at",
    "required",
    "allowed",
    "label",
    "subject",
    "validated",
    "verified",
];

/// And what it can start with: `is_mobile`, `show_phone`.
const FLAG: &[&str] = &[
    "is", "has", "send", "show", "require", "requires", "can", "use", "allow",
];

/// Functions whose number says nothing about a person.
const COUNTING: &[&str] = &[
    "count",
    "sum",
    "avg",
    "length",
    "char_length",
    "octet_length",
    "isnull",
    "exists",
];

fn words(name: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    let mut lower = false;
    for c in name.chars() {
        if !c.is_alphabetic() || c.is_uppercase() && lower {
            words.push(String::new());
        }
        if c.is_alphabetic() {
            words.last_mut().unwrap().extend(c.to_lowercase());
        }
        lower = c.is_lowercase();
    }
    words.retain(|word| !word.is_empty());
    words
}

fn names_one(name: &str, list: &[&str]) -> bool {
    let words = words(name);
    if words
        .first()
        .is_some_and(|word| FLAG.contains(&word.as_str()))
    {
        return false;
    }
    let about = words
        .last()
        .is_some_and(|word| ABOUT.contains(&word.as_str()));
    (0..words.len()).any(|from| {
        (from + 1..=words.len().min(from + 3))
            // `postal_code` and `vat_id` are whole names; `email_id` is not one.
            .filter(|to| *to == words.len() || !about)
            .any(|to| list.contains(&words[from..to].concat().as_str()))
    })
}

/// Names of columns that hold no text about anyone, so nobody has to judge them.
fn technical(name: &str) -> bool {
    const LAST: &[&str] = &[
        "id", "ids", "sku", "skus", "status", "state", "type", "code", "method", "path", "price",
        "qty", "currency", "scope", "uuid", "guid", "version", "ean", "class", "key",
    ];
    const ABOUT_TABLES: &[&str] = &[
        "table",
        "column",
        "schema",
        "index",
        "constraint",
        "indexer",
    ];
    let words = words(name);
    let (Some(first), Some(last)) = (words.first(), words.last()) else {
        return false;
    };
    name.chars().all(|c| c.is_alphanumeric() || c == '_')
        && (LAST.contains(&last.as_str()) || ABOUT_TABLES.contains(&first.as_str()))
}

static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*-?(0|[1-9]\d*)?(\.\d+)?\s*$").unwrap());
static DATE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d{4}-\d\d-\d\d([ T]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d(:?\d\d)?)?)?$").unwrap()
});
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[\p{L}\d._%+'-]+(@|%40)[\p{L}\d-]+(\.[\p{L}\d-]+)*\.\p{L}{2,}").unwrap()
});
/// A number that is the whole value, and one inside other text.
static PHONE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(\+|00[ -]?|\(0|0)[1-9][\d ().\-/]{6,18}\s*$").unwrap());
static PHONE_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(^|[^\w+])(\+[1-9]\d{0,2}[ \-.(]{0,2}\d([ \-.()]{0,2}\d){6,11}|06([ -]?\d){8})($|\W)",
    )
    .unwrap()
});
/// A Dutch postcode that is the whole value, and one before a place name.
static POSTCODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*[1-9]\d{3} ?[A-Za-z]{2}\s*$").unwrap());
static POSTCODE_IN_TEXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[1-9]\d{3} ?[A-Z]{2}[\s,]+['’]?\p{Lu}").unwrap());
static IBAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Z]{2}\d{2}( ?[A-Z\d]{4}){2,7}( ?[A-Z\d]{1,3})?\b").unwrap());
/// A key of stored JSON or of PHP's serialized data, with how its value begins.
static KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"["']([A-Za-z][\w-]{1,40})\\*["']\s*[:;]\s*([^\s,}]{1,4})"#).unwrap()
});

fn personal_value(value: &str) -> bool {
    EMAIL.is_match(value)
        || phone(value)
        || PHONE_IN_TEXT.is_match(value)
        || POSTCODE.is_match(value)
        || POSTCODE_IN_TEXT.is_match(value)
        || IBAN.find_iter(value).any(|found| iban(found.as_str()))
        || address(value)
        || personal_key(value)
}

/// Barcodes and order numbers can start with zeros too, but are longer or do not
/// go on with another digit after the first.
fn phone(value: &str) -> bool {
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    PHONE.is_match(value)
        && if value.trim_start().starts_with(['+', '(']) || value.trim_start().starts_with("00") {
            (9..=15).contains(&digits)
        } else {
            (9..=11).contains(&digits)
        }
}

fn iban(text: &str) -> bool {
    let text: Vec<u8> = text.bytes().filter(|byte| *byte != b' ').collect();
    text[4..]
        .iter()
        .chain(&text[..4])
        .fold(0u32, |rest, byte| match byte {
            b'0'..=b'9' => (rest * 10 + u32::from(byte - b'0')) % 97,
            _ => (rest * 100 + u32::from(byte - b'A') + 10) % 97,
        })
        == 1
}

/// Internet addresses, also a list of them as proxies write it. Those of a
/// machine itself or of a local network lead to nobody.
fn address(value: &str) -> bool {
    let mut found = false;
    for part in value.split(',') {
        match part.trim().parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => {
                found |= !(ip.is_loopback() || ip.is_private() || ip == Ipv4Addr::UNSPECIFIED);
            }
            Ok(IpAddr::V6(ip)) => found |= !(ip.is_loopback() || ip.is_unspecified()),
            Err(_) => return false,
        }
    }
    found
}

fn personal_key(value: &str) -> bool {
    KEY.captures_iter(value).any(|found| {
        let begins = &found[2];
        let empty = [
            "null", "\"\"", "\\\"\\", "N;", "s:0", "{", "[]", "[{", "true", "fals", "a:", "b:",
        ]
        .iter()
        .any(|none| begins.starts_with(none));
        !empty
            && [PERSONAL, NUMBERS, BIRTH]
                .iter()
                .any(|words| names_one(&found[1], words))
    })
}

fn yes_or_no(value: &str) -> bool {
    ["true", "false", "yes", "no", "t", "f", "y", "n"]
        .iter()
        .any(|one| value.eq_ignore_ascii_case(one))
}

/// Different values from everywhere in the result.
fn spread(values: &[&str]) -> Vec<String> {
    const MOST: usize = 24;
    let mut seen = HashSet::new();
    let different: Vec<&str> = values
        .iter()
        .map(|value| value.trim())
        .filter(|value| seen.insert(*value))
        .collect();
    let count = different.len().min(MOST);
    (0..count)
        .map(|at| different[at * different.len() / count].to_string())
        .collect()
}

/// Statements that show how a database is built, never what is in it. The list
/// of running queries is not one of them.
fn only_structure(pieces: &[Piece]) -> bool {
    let mut names = pieces.iter().filter_map(|piece| match piece {
        Piece::Name(name) => Some(name.to_uppercase()),
        _ => None,
    });
    match names.next().as_deref() {
        Some("EXPLAIN" | "DESCRIBE" | "DESC") => true,
        Some("SHOW") => names
            .find(|name| !["FULL", "GLOBAL", "SESSION", "EXTENDED"].contains(&name.as_str()))
            .is_some_and(|name| {
                [
                    "CREATE",
                    "COLUMNS",
                    "FIELDS",
                    "TABLES",
                    "TABLE",
                    "INDEX",
                    "INDEXES",
                    "KEYS",
                    "DATABASES",
                    "SCHEMAS",
                    "VARIABLES",
                    "STATUS",
                    "ENGINES",
                    "COLLATION",
                    "CHARACTER",
                    "TRIGGERS",
                    "PROCEDURE",
                    "FUNCTION",
                ]
                .contains(&name.as_str())
            }),
        _ => false,
    }
}

/// What a query makes a column from.
struct Origin {
    /// Other names in its expression: `CONCAT(firstname, ' ', lastname) AS x`,
    /// and what those are made from in turn.
    names: Vec<String>,
    /// It is a column under its own name, or came with a `*`.
    plain: bool,
}

fn origin(name: &str, pieces: &[Piece]) -> Origin {
    let mut names = made_from(name, pieces);
    let plain = names.is_empty();
    let mut seen = HashSet::from([name.to_lowercase()]);
    let mut at = 0;
    while at < names.len() {
        if seen.insert(names[at].to_lowercase()) {
            let more = made_from(&names[at], pieces);
            names.extend(more);
        }
        at += 1;
    }
    Origin { names, plain }
}

fn is_word(piece: &Piece, words: &[&str]) -> bool {
    matches!(piece, Piece::Name(name) if words.iter().any(|word| name.eq_ignore_ascii_case(word)))
}

/// The names of columns and functions in an expression.
fn names_in(expression: &[Piece]) -> impl Iterator<Item = &String> {
    const WORDS: &[&str] = &[
        "AS",
        "AND",
        "OR",
        "NOT",
        "NULL",
        "IS",
        "IN",
        "LIKE",
        "BETWEEN",
        "CASE",
        "WHEN",
        "THEN",
        "ELSE",
        "END",
        "DISTINCT",
        "SELECT",
        "FROM",
        "WHERE",
        "BY",
        "ORDER",
        "SEPARATOR",
        "USING",
    ];
    expression
        .iter()
        .enumerate()
        .filter_map(move |(at, piece)| match piece {
            // `customer.` only says where the column is.
            Piece::Name(_) if expression.get(at + 1) == Some(&Piece::Mark(b'.')) => None,
            Piece::Name(name) if !is_word(piece, WORDS) => Some(name),
            _ => None,
        })
}

/// How many of `pieces` come before the end of the expression they are in: a
/// comma, a keyword or the bracket around it.
fn reach<'a>(pieces: impl Iterator<Item = &'a Piece>, open: u8, close: u8) -> usize {
    const ENDS: &[&str] = &[
        "SELECT", "DISTINCT", "FROM", "WHERE", "HAVING", "ON", "BY", "JOIN", "LIMIT", "UNION",
        "WITH", "ORDER", "GROUP",
    ];
    let mut depth = 0;
    pieces
        .take_while(|piece| {
            match piece {
                Piece::Mark(mark) if *mark == open => depth += 1,
                Piece::Mark(mark) if *mark == close => {
                    if depth == 0 {
                        return false;
                    }
                    depth -= 1;
                }
                _ if depth > 0 => {}
                Piece::Mark(b',') => return false,
                _ => return !is_word(piece, ENDS),
            }
            true
        })
        .count()
}

/// Looks up every place where the query mentions `name`, and gives the other
/// names in the expression there.
fn made_from(name: &str, pieces: &[Piece]) -> Vec<String> {
    let mut names = Vec::new();
    for (at, piece) in pieces.iter().enumerate() {
        let (Piece::Name(word) | Piece::Text(word)) = piece else {
            continue;
        };
        if !word.eq_ignore_ascii_case(name) {
            continue;
        }
        if let Some(expression) = in_column_list(at, pieces) {
            names.extend(names_in(expression).cloned());
            continue;
        }
        let from = at - reach(pieces[..at].iter().rev(), b')', b'(');
        let to = at + 1 + reach(pieces[at + 1..].iter(), b'(', b')');
        // Only a list of columns starts after one of these.
        let listed = pieces[..from].last().is_some_and(|piece| {
            matches!(piece, Piece::Mark(b',' | b'(')) || is_word(piece, &["SELECT", "DISTINCT"])
        });
        if listed {
            let others = names_in(&pieces[from..at]).chain(names_in(&pieces[at + 1..to]));
            names.extend(others.cloned());
        }
    }
    names
}

/// The expression behind a name in the list of `WITH a (x, y) AS (SELECT ...)`
/// or of `(SELECT ...) AS a (x, y)`.
fn in_column_list(at: usize, pieces: &[Piece]) -> Option<&[Piece]> {
    let in_list = |piece: &&Piece| !matches!(piece, Piece::Mark(mark) if *mark != b',');
    let open = at.checked_sub(1 + pieces[..at].iter().rev().take_while(in_list).count())?;
    let close = at + pieces[at..].iter().take_while(in_list).count();
    if pieces[open] != Piece::Mark(b'(') || pieces.get(close) != Some(&Piece::Mark(b')')) {
        return None;
    }
    let commas = pieces[open..at]
        .iter()
        .filter(|piece| **piece == Piece::Mark(b','));
    let position = commas.count();
    let after = &pieces[close + 1..];
    let body = if after.first().is_some_and(|piece| is_word(piece, &["AS"])) {
        let start = after
            .iter()
            .position(|piece| !is_word(piece, &["AS", "NOT", "MATERIALIZED"]))?;
        (after[start] == Piece::Mark(b'(')).then_some(&after[start..])?
    } else {
        // The name of the table, and perhaps AS.
        let mut end = open.checked_sub(1)?;
        if is_word(&pieces[end.checked_sub(1)?], &["AS"]) {
            end -= 1;
        }
        if pieces[end.checked_sub(1)?] != Piece::Mark(b')') {
            return None;
        }
        let mut depth = 0;
        let start = pieces[..end].iter().rposition(|piece| {
            match piece {
                Piece::Mark(b')') => depth += 1,
                Piece::Mark(b'(') => depth -= 1,
                _ => {}
            }
            depth == 0
        })?;
        &pieces[start..end]
    };
    let first = body.iter().position(|piece| is_word(piece, &["SELECT"]))? + 1;
    let mut rest = &body[first..];
    if rest
        .first()
        .is_some_and(|piece| is_word(piece, &["DISTINCT", "ALL"]))
    {
        rest = &rest[1..];
    }
    for _ in 0..position {
        let length = reach(rest.iter(), b'(', b')');
        if rest.get(length) != Some(&Piece::Mark(b',')) {
            return None;
        }
        rest = &rest[length + 1..];
    }
    Some(&rest[..reach(rest.iter(), b'(', b')')])
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn rows(columns: &[(&str, &str, &[&str])]) -> Rows {
        let mut rows = Rows::new(
            columns
                .iter()
                .map(|(name, kind, _)| Column {
                    name: name.to_string(),
                    kind: kind.to_string(),
                    numeric: kind.contains("int") || kind.contains("decimal"),
                })
                .collect(),
        );
        let most = columns.iter().map(|one| one.2.len()).max().unwrap_or(0);
        rows.rows = (0..most)
            .map(|row| {
                columns
                    .iter()
                    .map(|one| match one.2.get(row) {
                        Some(value) => Cell::Text(value.to_string()),
                        None => Cell::Null,
                    })
                    .collect()
            })
            .collect();
        rows
    }

    fn decide(sql: &str, name: &str, kind: &str, values: &[&str]) -> Verdict {
        let rows = rows(&[(name, kind, values)]);
        verdict(&rows.columns[0], &sql::pieces(Kind::Mysql, sql), values)
    }

    #[test]
    fn names_of_columns_decide() {
        for name in [
            "email",
            "customer_email",
            "emailAddress",
            "e-mail",
            "EMAIL",
            "address",
            "adres",
            "billing_address",
            "address_line_1",
            "street",
            "postcode",
            "postal_code",
            "zip_code",
            "telephone",
            "phone",
            "phone_number",
            "mobiel",
            "firstname",
            "last_name",
            "Achternaam",
            "shipping_name",
            "city",
            "vat_id",
            "remote_ip",
            "customer_note",
            "MAX(email)",
            "Postal Code",
        ] {
            assert_eq!(
                decide("", name, "varchar", &["zz"]),
                Verdict::Personal,
                "{name}"
            );
        }
        for name in [
            "email_sent",
            "address_type",
            "is_mobile",
            "customer_email_id",
            "sku",
        ] {
            assert_ne!(
                decide("", name, "varchar", &["zz"]),
                Verdict::Personal,
                "{name}"
            );
        }
        for name in ["phone", "postcode", "zip"] {
            assert_eq!(
                decide("", name, "int", &["612345678"]),
                Verdict::Personal,
                "{name}"
            );
        }
        for name in [
            "address_id",
            "customer_id",
            "total",
            "email_count",
            "COUNT(phone)",
        ] {
            assert_eq!(decide("", name, "int", &["12"]), Verdict::Clear, "{name}");
        }
        assert_eq!(
            decide("", "dob", "date", &["1984-03-12"]),
            Verdict::Personal
        );
        assert_eq!(
            decide("", "created_at", "datetime", &["2026-01-02 03:04:05"]),
            Verdict::Clear
        );
        assert_eq!(decide("", "email", "varchar", &[]), Verdict::Clear);
        assert_eq!(decide("", "x", "varchar", &["Sanne"]), Verdict::Unsure);
    }

    #[test]
    fn values_decide_under_any_name() {
        for value in [
            "s.devries@example.com",
            "Mail naar jan@voorbeeld.nl graag",
            "0612345678",
            "06-12345678",
            "+31 20 123 4567",
            "0031612345678",
            "(020) 123 45 67",
            "Bel me op 06 12345678.",
            "5421AB",
            "1012 JS",
            "Kerkstraat 12, 5421 AB Gemert",
            "NL91 ABNA 0417 1643 00",
            "84.23.11.9",
            "84.23.11.9, 10.0.0.1",
            "2a02:a210::1",
            r#"{"firstname":"Eva","region":null}"#,
            r#"{\"street\":[\"Markt 1\"]}"#,
            r#"a:1:{s:9:"telephone";s:4:"1234";}"#,
        ] {
            assert!(personal_value(value), "{value}");
        }
        for value in [
            "WW-4431-XL",
            "8712345678901",
            "0887276543210",
            "000000123",
            "100000123",
            "2.4.7",
            "192.168.1.4",
            "127.0.0.1",
            "Maat 1000 ST per doos",
            "general/store_information/name",
            "catalog_product_price",
            r#"{"email":null,"street":[],"qty":2}"#,
            r#"{"email":{"label":"Verplicht"}}"#,
            "Werkbroek 6200 zwart",
        ] {
            assert!(!personal_value(value), "{value}");
        }
    }

    #[test]
    fn another_name_does_not_hide_where_a_column_comes_from() {
        for sql in [
            "SELECT lastname AS x FROM customer",
            "SELECT id, c.lastname x FROM customer c",
            "SELECT CONCAT(c.firstname, ' ', c.lastname) AS `x`, id FROM customer c",
            "SELECT x FROM (SELECT UPPER(lastname) AS x FROM customer) a",
            "SELECT SUBSTRING(email FROM 1 FOR 3) AS 'x' FROM customer",
            "SELECT x FROM (SELECT y AS x FROM (SELECT lastname AS y FROM c) a) b",
            "WITH a (id, x) AS (SELECT DISTINCT id, IF(id > 1, lastname, '') FROM c) SELECT * FROM a",
            "WITH a (x) AS MATERIALIZED ((SELECT lastname FROM c)) SELECT x FROM a",
            "SELECT * FROM (SELECT c.id, c.lastname FROM c) AS a (id, x)",
        ] {
            assert_eq!(
                decide(sql, "x", "varchar", &["zz"]),
                Verdict::Personal,
                "{sql}"
            );
        }
        // A name that is clear by itself says nothing about another column.
        assert_eq!(
            decide("SELECT e.sku FROM p e", "sku", "varchar", &["zz"]),
            Verdict::Clear
        );
        assert_eq!(
            decide("SELECT name AS sku FROM p", "sku", "varchar", &["zz"]),
            Verdict::Unsure
        );
        for sql in [
            "SELECT x, email FROM p WHERE email = 'a' ORDER BY x",
            "SELECT 'email' AS x FROM p",
            "SELECT email.title AS x FROM email",
        ] {
            assert_eq!(
                decide(sql, "x", "varchar", &["zz"]),
                Verdict::Unsure,
                "{sql}"
            );
        }
        let count = "SELECT COUNT(DISTINCT email) AS phone FROM customer";
        assert_eq!(decide(count, "phone", "bigint", &["5"]), Verdict::Clear);
        assert_eq!(
            decide("select upper(lastname)", "upper", "text", &["zz"]),
            Verdict::Personal
        );
    }

    #[test]
    fn hides_whole_columns_and_reports_them() {
        let answer = || {
            rows(&[
                ("id", "int", &["1", "2", "3"]),
                ("email", "varchar", &["a@example.com", ""]),
                ("title", "varchar", &["Dhr.", "Mevr.", "Dhr."]),
                ("label", "varchar", &["Zwart", "Geel", "Rood"]),
            ])
        };
        let sql = "SELECT * FROM t";
        let mut rows = answer();
        let report = redact(Kind::Mysql, sql, &mut rows, |samples| {
            assert_eq!(samples.len(), 2);
            assert_eq!(samples[0].values, ["Dhr.", "Mevr."]);
            Ok(vec![true, false])
        });
        assert_eq!(report.hidden, ["email", "title"]);
        assert_eq!(report.problem, None);
        assert_eq!(rows.cell(0, 0), Some("1"));
        assert_eq!(rows.cell(0, 1), Some(HIDDEN));
        // Whether there is a value may be known.
        assert_eq!(rows.cell(1, 1), Some(""));
        assert_eq!(rows.rows[2][1], Cell::Null);
        assert_eq!(rows.cell(2, 2), Some(HIDDEN));
        assert_eq!(rows.cell(0, 3), Some("Zwart"));

        // Without a judgement nothing gets through that the rules did not clear.
        let mut rows = answer();
        let report = redact(Kind::Mysql, sql, &mut rows, |_| Err("Not there.".into()));
        assert_eq!(report.hidden, ["email"]);
        assert_eq!(report.unjudged, ["title", "label"]);
        assert_eq!(report.problem.as_deref(), Some("Not there."));
        assert_eq!(rows.cell(0, 0), Some("1"));
        assert_eq!(rows.cell(0, 3), Some(HIDDEN));

        for sql in ["EXPLAIN SELECT 1", "SHOW FULL COLUMNS FROM t", "DESC t"] {
            let report = redact(Kind::Mysql, sql, &mut answer(), |_| panic!("{sql}"));
            assert_eq!(report, Report::default());
        }
        let report = redact(Kind::Mysql, "SHOW FULL PROCESSLIST", &mut answer(), |all| {
            Ok(vec![false; all.len()])
        });
        assert_eq!(report.hidden, ["email"]);
    }

    #[test]
    fn errors_keep_what_the_query_says_and_lose_the_rest() {
        let sql = "SELECT nope, CAST(email AS int) FROM shop.Orders";
        for error in [
            "Unknown column 'nope' in 'field list'",
            "Table 'shop.orders' doesn't exist",
            "column \"nope\" does not exist",
            "You have an error",
        ] {
            assert_eq!(redact_error(sql, error), error);
        }
        for (error, shown) in [
            (
                "invalid input syntax for type integer: \"Jan de Boer\"",
                "invalid input syntax for type integer: [redacted for privacy]",
            ),
            (
                "Incorrect value: 'Pat O'Brien' for column 'email' at row 1",
                "Incorrect value: [redacted for privacy] at row 1",
            ),
            ("near a@example.com", "near [redacted for privacy]"),
        ] {
            assert_eq!(redact_error(sql, error), shown);
        }
    }
}
