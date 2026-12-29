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
Query It** in the menu of a connection to keep agents out of it, for example for a
production database with customer data. Orchestration workers and sessions on a
remote machine have no access.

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

Return to the [README](../README.md) for a quick start.
