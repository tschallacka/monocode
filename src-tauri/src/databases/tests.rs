use super::store::tests::{details, scratch};
use super::*;

const LIMITS: Limits = Limits {
    rows: 3,
    time: Duration::from_secs(5),
    cell: 100,
};

fn state(folder: &Path) -> Databases {
    let store = Store::load(folder.join("databases.json"), Vault::fixed(Some([1; 32])));
    Databases::new(store, Laya::new(|| None))
}

fn add(state: &Databases, details: Details, password: Option<&str>) -> String {
    let password = password.map(str::to_string);
    let (id, _) = state.store.put(None, details, password, None).unwrap();
    state.connect(&id, None).unwrap();
    id
}

const TABLES: &str = "
    CREATE TABLE customer (id INTEGER PRIMARY KEY, email VARCHAR(80) NOT NULL DEFAULT 'x', born DATE);
    CREATE UNIQUE INDEX by_email ON customer (email);
    CREATE TABLE sales (id INTEGER PRIMARY KEY, customer_id INTEGER, total DECIMAL(10,2),
        CONSTRAINT whose FOREIGN KEY (customer_id) REFERENCES customer (id));
    CREATE VIEW buyers AS SELECT email FROM customer;
    INSERT INTO customer VALUES (1, 'a@example.com', '1990-02-03'), (2, 'b''s', NULL),
        (3, 'c', NULL), (4, 'd', NULL), (5, 'e', NULL);
    INSERT INTO sales VALUES (1, 1, 12.50);
";

/// The same expectations for every kind of database.
fn reads_and_never_writes(state: &Databases, id: &str, schema: &str) {
    let run = |sql: &str| state.run(id, Some(schema), sql, &LIMITS, None, None);
    let rows = run("SELECT id, email, born FROM customer ORDER BY id").unwrap();
    let names: Vec<_> = rows.columns.iter().map(|one| one.name.as_str()).collect();
    assert_eq!(names, ["id", "email", "born"]);
    assert!(rows.columns[0].numeric && !rows.columns[1].numeric);
    assert_eq!((rows.rows.len(), rows.more), (3, true));
    assert_eq!(rows.cell(0, 2), Some("1990-02-03"));
    assert_eq!(rows.cell(1, 1), Some("b's"));
    assert_eq!(rows.rows[1][2], Cell::Null);
    // A limit of the query's own that is larger than what is asked for.
    let rows = run("SELECT id FROM customer ORDER BY id LIMIT 5").unwrap();
    assert_eq!((rows.rows.len(), rows.more), (3, true));
    let rows = run("SELECT total FROM sales; -- all").unwrap();
    assert_eq!(
        (rows.cell(0, 0).unwrap().trim_end_matches('0'), rows.more),
        ("12.5", false)
    );
    assert!(run("SELECT nope FROM customer")
        .unwrap_err()
        .contains("nope"));
    assert!(run("DELETE FROM customer")
        .unwrap_err()
        .contains("only reads"));

    // An agent gets no personal data, whatever the query calls the columns.
    let renamed =
        "WITH a (x, y) AS (SELECT email, born FROM customer WHERE id = 1) SELECT * FROM a";
    let input = json!({"database": id, "schema": schema, "sql": renamed});
    let answer = agent_answer(state, "/", "databases.query", &input).unwrap();
    assert_eq!(answer["rows"], json!([[privacy::HIDDEN, privacy::HIDDEN]]));
    assert!(answer["note"].as_str().unwrap().contains("replaced: x, y."));

    let kind = state.store.get(id).unwrap().details.kind;
    let schemas = catalog(state, id, None, schema::schemas).unwrap();
    assert!(schemas.iter().any(|one| one.name == schema && !one.system));
    let tables = catalog(state, id, None, |kind, run| {
        schema::tables(kind, schema, run)
    })
    .unwrap();
    let listed: Vec<_> = tables
        .iter()
        .map(|one| (one.name.as_str(), one.view))
        .collect();
    assert_eq!(
        listed,
        [("buyers", true), ("customer", false), ("sales", false)]
    );
    let table = |name: &str| {
        catalog(state, id, None, |kind, run| {
            schema::table(kind, schema, name, run)
        })
    };
    let customer = table("customer").unwrap();
    assert_eq!(customer.columns.len(), 3);
    let (key, email) = (&customer.columns[0], &customer.columns[1]);
    assert!(key.primary && !email.primary && !email.nullable);
    assert!(email.default.as_ref().unwrap().contains('x'), "{email:?}");
    assert!(customer.columns[2].nullable);
    let index = customer
        .indexes
        .iter()
        .find(|one| one.name == "by_email")
        .unwrap();
    assert!(index.unique && index.columns.contains("email"));
    let sales = table("sales").unwrap();
    assert_eq!(sales.foreign_keys.len(), 1, "{sales:?}");
    assert_eq!(sales.foreign_keys[0].columns, "customer_id");
    assert!(sales.foreign_keys[0].references.contains("customer"));
    assert!(table("missing").is_err());

    let mut browse = Browse {
        schema: schema.into(),
        table: "customer".into(),
        filter: "id > 1 -- not the first".into(),
        order: "id DESC".into(),
        offset: 1,
        limit: 2,
        count: false,
    };
    let rows = run(&browse.sql(kind)).unwrap();
    assert_eq!((rows.cell(0, 0), rows.cell(1, 0)), (Some("4"), Some("3")));
    browse.count = true;
    assert_eq!(run(&browse.sql(kind)).unwrap().cell(0, 0), Some("4"));
    browse.filter = "1=1); DELETE FROM customer; SELECT (1".into();
    assert!(run(&browse.sql(kind)).is_err());

    // The second lock: the database itself refuses, whatever the check missed.
    let one = state.store.get(id).unwrap();
    let link = state.link(id);
    let mut client = state.open(&one, &link, None).unwrap();
    for sql in [
        "INSERT INTO customer VALUES (9, 'z', NULL)",
        "UPDATE customer SET email = 'z'",
        "DELETE FROM sales",
        "CREATE TABLE made (id INTEGER)",
        "DROP TABLE sales",
        "SELECT 1; DELETE FROM sales",
    ] {
        assert!(client.run(Some(schema), sql, &LIMITS).is_err(), "{sql}");
    }
    let rows = client
        .run(Some(schema), "SELECT COUNT(*) FROM customer", &LIMITS)
        .unwrap();
    assert_eq!(rows.cell(0, 0), Some("5"));
}

/// `slow` never ends by itself.
fn stops_on_time_and_on_request(state: &Arc<Databases>, id: &str, slow: &'static str) {
    let short = Limits {
        time: Duration::from_millis(400),
        ..LIMITS
    };
    let started = Instant::now();
    assert!(state.run(id, None, slow, &short, None, None).is_err());
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "{:?}",
        started.elapsed()
    );

    let (other, name) = (state.clone(), id.to_string());
    let long = Limits {
        time: Duration::from_secs(20),
        ..LIMITS
    };
    let query = std::thread::spawn(move || other.run(&name, None, slow, &long, Some("q"), None));
    let started = Instant::now();
    while lock(&state.running).get("q").is_none() {
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(300));
    let running = lock(&state.running).get("q").cloned().unwrap();
    running.stop();
    assert_eq!(query.join().unwrap().unwrap_err(), "The query was stopped.");
    assert!(started.elapsed() < Duration::from_secs(5));
    // And the connection still works for the next one.
    let rows = state
        .run(id, None, "SELECT 1", &LIMITS, None, None)
        .unwrap();
    assert_eq!(rows.cell(0, 0), Some("1"));
}

fn sqlite_file(folder: &Path) -> Details {
    let file = folder.join("shop.db");
    rusqlite::Connection::open(&file)
        .unwrap()
        .execute_batch(TABLES)
        .unwrap();
    let mut one = details("shop", Kind::Sqlite);
    one.file = Some(file.to_string_lossy().into_owned());
    one
}

const ENDLESS: &str =
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n";

#[test]
fn sqlite_reads_and_never_writes() {
    let folder = scratch();
    let state = Arc::new(state(&folder));
    let id = add(&state, sqlite_file(&folder), None);
    reads_and_never_writes(&state, &id, "main");
    stops_on_time_and_on_request(&state, &id, ENDLESS);
    let mut missing = details("gone", Kind::Sqlite);
    missing.file = Some(folder.join("gone.db").to_string_lossy().into_owned());
    let (gone, _) = state.store.put(None, missing, None, None).unwrap();
    assert!(state
        .connect(&gone, None)
        .unwrap_err()
        .contains("does not exist"));
    assert!(!folder.join("gone.db").exists());
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
fn agents_get_connected_databases_of_their_project_only() {
    let folder = scratch();
    let (shop, other) = (folder.join("shop"), folder.join("other"));
    let tree = folder.join("trees/shop-2");
    for path in [&shop, &other, &tree] {
        std::fs::create_dir_all(path).unwrap();
    }
    std::fs::create_dir_all(shop.join(".git/worktrees/shop-2")).unwrap();
    std::fs::write(
        tree.join(".git"),
        format!("gitdir: {}/.git/worktrees/shop-2\n", shop.display()),
    )
    .unwrap();
    let state = state(&folder);
    let mut one = sqlite_file(&folder);
    one.project = Some(shop.to_string_lossy().into_owned());
    let id = add(&state, one.clone(), None);
    let ask = |cwd: &Path, action: &str, input: Value| {
        agent_answer(&state, &cwd.to_string_lossy(), action, &input)
    };
    let count = |cwd: &Path| {
        ask(cwd, "databases.list", json!({})).unwrap()["databases"]
            .as_array()
            .unwrap()
            .len()
    };
    assert_eq!((count(&shop), count(&tree), count(&other)), (1, 1, 0));
    let query = json!({
        "sql": "SELECT id, born, email AS x, 'zz' AS y FROM customer ORDER BY id",
        "limit": 2
    });
    let answer = ask(&tree, "databases.query", query.clone()).unwrap();
    assert_eq!(answer["columns"], json!(["id", "born", "x", "y"]));
    let gone = privacy::HIDDEN;
    assert_eq!(
        answer["rows"],
        json!([["1", gone, gone, gone], ["2", null, gone, gone]])
    );
    let note = answer["note"].as_str().unwrap();
    assert!(note.contains("which was replaced: born, x."), "{note}");
    assert!(
        note.contains("to be safe: y. The classifier Laya is not installed."),
        "{note}"
    );
    let harmless = json!({"sql": "SELECT COUNT(email) AS n FROM customer"});
    let answer = ask(&shop, "databases.query", harmless).unwrap();
    assert_eq!(
        (&answer["rows"], &answer["note"]),
        (&json!([["5"]]), &Value::Null)
    );
    one.redact = false;
    state
        .store
        .put(Some(id.clone()), one.clone(), None, None)
        .unwrap();
    let answer = ask(&tree, "databases.query", query.clone()).unwrap();
    assert_eq!(
        answer["rows"],
        json!([
            ["1", "1990-02-03", "a@example.com", "zz"],
            ["2", null, "b's", "zz"]
        ])
    );
    assert_eq!(answer["note"], Value::Null);
    assert_eq!(answer["moreRows"], true);
    let named = json!({"database": "SHOP", "table": "sales"});
    let answer = ask(&shop, "databases.schema", named).unwrap();
    assert_eq!(answer["detail"]["columns"][2]["name"], "total");
    let answer = ask(&shop, "databases.schema", json!({"match": "CUST"})).unwrap();
    assert_eq!(answer["tables"].as_array().unwrap().len(), 1);
    // Naming one of another project is no way around it.
    let sneaky = json!({"database": id, "sql": "SELECT 1"});
    assert!(ask(&other, "databases.query", sneaky).is_err());
    assert!(ask(&shop, "databases.query", json!({"sql": "DROP TABLE sales"})).is_err());

    one.agents = false;
    state
        .store
        .put(Some(id.clone()), one.clone(), None, None)
        .unwrap();
    assert!(ask(&shop, "databases.query", query.clone()).is_err());
    one.agents = true;
    state.store.put(Some(id.clone()), one, None, None).unwrap();
    assert!(ask(&shop, "databases.query", query.clone()).is_ok());
    state.store.set_connected(&id, false).unwrap();
    let refused = ask(&shop, "databases.query", query).unwrap_err();
    assert!(refused.contains("No database is connected"), "{refused}");
    std::fs::remove_dir_all(folder).unwrap();
}

/// Needs servers of its own: see docs/databases.md. The account must be allowed
/// to write, or the test proves nothing.
#[test]
#[ignore]
fn mysql_reads_and_never_writes() {
    use ::mysql::prelude::Queryable;
    let socket = std::env::var("MONOCODE_TEST_MYSQL_SOCKET").unwrap();
    let port = std::env::var("MONOCODE_TEST_MYSQL_PORT").unwrap();
    let builder = ::mysql::OptsBuilder::new()
        .socket(Some(socket.clone()))
        .user(Some("root"));
    let mut admin = ::mysql::Conn::new(builder).unwrap();
    for sql in [
        "DROP DATABASE IF EXISTS monocode_test",
        "CREATE DATABASE monocode_test",
        "USE monocode_test",
        "DROP USER IF EXISTS 'pat'@'%'",
        "CREATE USER 'pat'@'%' IDENTIFIED BY 'p&w'",
        "GRANT ALL ON *.* TO 'pat'@'%'",
    ] {
        admin.query_drop(sql).unwrap();
    }
    admin.query_drop(TABLES).unwrap();
    let folder = scratch();
    let state = Arc::new(state(&folder));
    let mut one = details("shop", Kind::Mysql);
    one.user = "root".into();
    one.socket = Some(socket);
    one.database = Some("monocode_test".into());
    let id = add(&state, one, None);
    reads_and_never_writes(&state, &id, "monocode_test");
    stops_on_time_and_on_request(&state, &id, "SELECT SLEEP(30) FROM customer");
    let types = "SELECT CAST('{\"a\":1}' AS JSON), 0x00FF, b'101', TIME '-26:03:04.5', \
        TIMESTAMP '2026-01-02 03:04:05', CAST(18446744073709551615 AS UNSIGNED), 'é😀', 1.50";
    let rows = state.run(&id, None, types, &LIMITS, None, None).unwrap();
    let cells: Vec<_> = (0..8).map(|at| rows.cell(0, at).unwrap()).collect();
    assert_eq!(
        cells,
        [
            "{\"a\": 1}",
            "0x00ff",
            "0x05",
            "-26:03:04.5",
            "2026-01-02 03:04:05",
            "18446744073709551615",
            "é😀",
            "1.50"
        ]
    );
    admin
        .query_drop("CREATE TABLE bits (flag BIT(10)); INSERT INTO bits VALUES (b'1000000001')")
        .unwrap();
    let bits = "SELECT flag FROM bits";
    let rows = state.run(&id, None, bits, &LIMITS, None, None).unwrap();
    assert_eq!(rows.cell(0, 0), Some("513"));
    // Over the network, with encryption and a password.
    let mut far = details("far", Kind::Mysql);
    far.host = "127.0.0.1".into();
    far.port = port.parse().ok();
    far.user = "pat".into();
    let far = add(&state, far, Some("p&w"));
    let cipher = "SHOW SESSION STATUS LIKE 'Ssl_cipher'";
    let rows = state.run(&far, None, cipher, &LIMITS, None, None).unwrap();
    assert!(!rows.cell(0, 1).unwrap().is_empty());
    // What a read-only transaction alone would let through.
    for sql in [
        "SET GLOBAL max_connections = 5",
        "SELECT 1 INTO OUTFILE '/tmp/monocode-outfile'",
    ] {
        assert!(state.run(&far, None, sql, &LIMITS, None, None).is_err());
    }
    admin.query_drop("DROP DATABASE monocode_test").unwrap();
    std::fs::remove_dir_all(folder).unwrap();
}

#[test]
#[ignore]
fn postgres_reads_and_never_writes() {
    let folder_of_socket = std::env::var("MONOCODE_TEST_POSTGRES_FOLDER").unwrap();
    let port: u16 = std::env::var("MONOCODE_TEST_POSTGRES_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let user = std::env::var("MONOCODE_TEST_POSTGRES_USER").unwrap();
    let mut admin = ::postgres::Config::new()
        .host(&folder_of_socket)
        .port(port)
        .user(&user)
        .dbname("postgres")
        .connect(::postgres::NoTls)
        .unwrap();
    admin
        .batch_execute("DROP SCHEMA IF EXISTS monocode_test CASCADE; CREATE SCHEMA monocode_test; SET search_path = monocode_test")
        .unwrap();
    admin.batch_execute(TABLES).unwrap();
    let folder = scratch();
    let state = Arc::new(state(&folder));
    let mut one = details("shop", Kind::Postgres);
    one.user = user.clone();
    one.port = Some(port);
    one.database = Some("postgres".into());
    one.socket = Some(folder_of_socket);
    let id = add(&state, one.clone(), None);
    reads_and_never_writes(&state, &id, "monocode_test");
    stops_on_time_and_on_request(&state, &id, "SELECT pg_sleep(30)");
    let types = "SELECT 1.50::numeric, '{\"a\":1}'::jsonb, '\\x00ff'::bytea, ARRAY[1,2], true, \
        'a'::varchar, '2026-01-02 03:04:05+00'::timestamptz AT TIME ZONE 'UTC'";
    let rows = state.run(&id, None, types, &LIMITS, None, None).unwrap();
    let cells: Vec<_> = (0..7).map(|at| rows.cell(0, at).unwrap()).collect();
    assert_eq!(
        cells,
        [
            "1.50",
            "{\"a\": 1}",
            "\\x00ff",
            "{1,2}",
            "t",
            "a",
            "2026-01-02 03:04:05"
        ]
    );
    // Turning the lock off from inside a query does not work either.
    for sql in [
        "SELECT set_config('transaction_read_only', 'off', false)",
        "WITH gone AS (DELETE FROM monocode_test.sales RETURNING id) SELECT * FROM gone",
        "EXPLAIN ANALYZE DELETE FROM monocode_test.sales",
    ] {
        let result = state.run(&id, None, sql, &LIMITS, None, None);
        assert!(result.is_err(), "{sql}");
    }
    assert!(state
        .run(&id, None, "EXPLAIN SELECT 1", &LIMITS, None, None)
        .is_ok());
    one.socket = None;
    one.host = "127.0.0.1".into();
    let far = add(&state, one, None);
    let encrypted = "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()";
    let rows = state
        .run(&far, None, encrypted, &LIMITS, None, None)
        .unwrap();
    assert_eq!(rows.cell(0, 0), Some("t"));
    admin
        .batch_execute("DROP SCHEMA monocode_test CASCADE")
        .unwrap();
    std::fs::remove_dir_all(folder).unwrap();
}
