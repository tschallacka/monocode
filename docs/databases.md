# Databases

The **Databases** tab, next to the files and Git tabs, connects a project to
MySQL, MariaDB, PostgreSQL and SQLite databases. You can browse them, and agents
can query them. MonoCode only reads: there is no way to change data or structure
from here.

## Add a connection

Choose **+ → New Connection…** and fill in where the database is. A connection can
use a host and port, a unix socket, or a file for SQLite, and can go through an
SSH tunnel. The tunnel uses the `ssh` of your system, with your own SSH config,
keys and agent. When ssh needs a password, a passphrase or a confirmation of the
host, MonoCode shows its question.

A connection belongs to the project it was added in, unless you check **Show it
in every project**. **Change Connection…** and **Remove Connection…** in its menu
change what MonoCode saved, never the database.

### Import from PhpStorm

**+ → Import from PhpStorm…** lists the data sources of the project's `.idea`
folder, including their SSH tunnels and unix sockets. PhpStorm's files are only
read. Importing a data source again updates its connection.

Passwords are left out unless you check **Also copy the passwords PhpStorm
saved**. That works on macOS, for passwords PhpStorm keeps in the keychain; macOS
asks for your permission for each one. Fill in any other password with **Change
Connection…**.

### Saved passwords

Passwords are encrypted in MonoCode's data folder. The key is in the keychain of
your system. Without a keychain, a password is kept only until MonoCode quits.

## Browse

Click a connection to connect it. It stays connected, also after a restart, until
you choose **Disconnect**. Under it are its schemas, tables, views and columns.

- Click a table for its rows, 200 at a time. Click a column header to sort, or
  type a condition after `WHERE`. A single click opens the table in a preview tab,
  a double click keeps the tab.
- Double-click a value to read all of it. Its menu copies the value, the row or
  all rows, or filters on it.
- **Structure** shows the columns, indexes and foreign keys.
- **Open Console** in the menu of a connection runs your own SQL. <kbd>⌘↵</kbd>
  (<kbd>Ctrl+Enter</kbd> elsewhere) runs the selection, or the statement at the
  cursor. What you type is kept.

## Agents

While a connection is connected, agents in its project can query it with
`databases.list`, `databases.schema` and `databases.query` of the `app` CLI. They
need no `/operator` for this, except Codex: its sandbox only reaches MonoCode in a
thread with [operator access](agent-access.md).

A query returns at most 1000 rows and stops after 25 seconds. Agents never get the
password, and cannot connect a database themselves.

**What a query returns goes to the provider of the agent.** Uncheck **Agents May
Query It** in the menu of a connection to keep agents out of it. Orchestration
workers and sessions on a remote machine have no access.

### Personal data

Before an agent gets the result of a query, MonoCode replaces every value of a
column with personal data by `[redacted for privacy]`. Empty values stay empty,
and a note tells the agent which columns were replaced. You still see everything
in the tables and the console. Uncheck **Hide Personal Data** in the
menu of a connection to turn it off, for example for made-up test data.

Two things decide, both on your computer:

1. Fixed rules. Columns named after an email, address, phone, postal code, name of
   a person, city, birthday and the like are always hidden, also under another name
   (`lastname AS x`). So is a column with a value that looks like an email address,
   phone number, Dutch postal code, IBAN or internet address.
2. [Laya](https://github.com/NandhaKishorM/laya), a small classifier, judges the
   text columns the rules cannot place, from up to 24 different values of each.

MonoCode starts its own Laya server when an agent first needs it and stops it
after 15 minutes without queries. It looks for `laya_server.py` with a `.venv` in
`~/git/laya-dev`, `~/laya-dev` and `~/tools/laya`, and otherwise for a
`laya-server` command. That command must listen on `LAYA_HOST` and `LAYA_PORT` and
answer `GET /health` and `POST /v1/systemone`. When Laya is missing or does not
answer in time, the columns it should have judged are hidden as well.

This lowers the risk; it is no guarantee:

- Laya makes mistakes. Of 50 made-up columns, made to be difficult, it missed 1 of
  the 20 with personal data and hid 8 of the 30 others.
  A name in the middle of a longer text is what it misses most easily.
- Numbers and dates are only judged by the name of their column. Ids, such as a
  customer number, are not hidden.
- An agent can still learn something from a condition, such as whether an email
  address occurs.

For a database that agents must never learn anything from, uncheck **Agents May
Query It**.

## What keeps it read-only

1. MonoCode sends one statement at a time, and only `SELECT`, `WITH`, `SHOW`,
   `DESCRIBE`, `EXPLAIN`, `VALUES` and `TABLE`, as far as the database has them.
   It refuses MySQL's `INTO OUTFILE`, row locks and `/*! ... */` comments.
2. The statement runs in a read-only transaction. SQLite files are opened
   read-only.

A function that acts outside the transaction can still have an effect, such as
`pg_terminate_backend` or `GET_LOCK`, if the database user may call it. For a
production database, connect as a user that may only read.

## Test against real servers

`cargo test` covers SQLite. The same expectations run against servers with:

```bash
MONOCODE_TEST_MYSQL_SOCKET=/path/mysql.sock MONOCODE_TEST_MYSQL_PORT=3306 \
MONOCODE_TEST_POSTGRES_FOLDER=/path/to/socket/folder MONOCODE_TEST_POSTGRES_PORT=5432 \
MONOCODE_TEST_POSTGRES_USER=postgres \
cargo test --lib databases -- --ignored
```

Use throwaway servers: the tests connect as an administrator without a password,
and create and drop a `monocode_test` database or schema and a user `pat`.

With Laya installed, this measures how often the rules and Laya are wrong together:

```bash
cargo test --lib laya_and_the_rules_together -- --ignored --nocapture
```

Return to the [README](../README.md) for a quick start.
