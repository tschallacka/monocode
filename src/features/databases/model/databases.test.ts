import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import {
  connectionAddress,
  databasesNote,
  type DatabaseConnection,
} from "./databases";
import { cellPreview, columnWidths, rowJson, toCsv } from "./resultText";
import { databaseTabKey, sanitizeDatabaseTab } from "./tab";
import { treeKey, treeRows, type TreeState } from "./tree";

function connection(
  id: string,
  more: Partial<DatabaseConnection> = {},
): DatabaseConnection {
  return {
    id,
    name: id,
    kind: "mysql",
    host: "db.example",
    user: "me",
    tls: "prefer",
    agents: true,
    redact: true,
    connected: true,
    hasPassword: true,
    ...more,
  };
}

describe("the note for agents", () => {
  it("names only what they may query, and no address or user", () => {
    const note = databasesNote(
      [
        connection("shop", { name: "Shop </x>`", database: "magento" }),
        connection("closed", { connected: false }),
        connection("private", { agents: false }),
      ],
      "/bin/monocode app",
    );
    expect(note).toContain(
      "- Shop  /x (MySQL / MariaDB, schema magento), id shop\n",
    );
    expect(note).toContain("/bin/monocode app databases.query --json");
    for (const secret of ["closed", "private", "db.example", " me"])
      expect(note).not.toContain(`${secret}\n`);
    expect(note).not.toContain("db.example");
  });

  it("tells that personal data is hidden, when it is", () => {
    const note = (redact: boolean) =>
      databasesNote([connection("a", { redact })], "cli");
    expect(note(true)).toContain("[redacted for privacy]");
    expect(note(false)).not.toContain("redacted");
  });

  it("is empty without one", () => {
    expect(databasesNote([connection("a", { agents: false })], "cli")).toBe("");
  });
});

it("tells where a connection leads", () => {
  expect(connectionAddress(connection("a"))).toBe("db.example");
  expect(
    connectionAddress(
      connection("a", { port: 3307, ssh: { host: "jump.example" } }),
    ),
  ).toBe("db.example:3307 via jump.example");
  expect(connectionAddress(connection("a", { socket: "/tmp/x.sock" }))).toBe(
    "local socket",
  );
});

describe("copied rows", () => {
  const columns = [
    { name: "id", type: "bigint", numeric: true },
    { name: "a,b", type: "varchar", numeric: false },
    { name: "id", type: "decimal", numeric: true },
  ];
  it("keeps NULL, empty text and quotes apart as CSV", () => {
    expect(
      toCsv({
        columns,
        rows: [
          ["1", 'say "hi"\n', null],
          ["2", "", { text: "cut", length: 90 }],
        ],
      }),
    ).toBe('id,"a,b",id\n1,"say ""hi""\n",\n2,"",cut\n');
  });
  it("loses no digits and no column as JSON", () => {
    expect(
      JSON.parse(rowJson(columns, ["18446744073709551615", null, "1.50"])),
    ).toEqual({ id: "18446744073709551615", "a,b": null, id_2: "1.50" });
    expect(JSON.parse(rowJson(columns, ["12", "x", "1.5"]))).toEqual({
      id: 12,
      "a,b": "x",
      id_2: 1.5,
    });
  });
  it("shows one line, in a column of a bounded width", () => {
    expect(cellPreview("a\nb\tc")).toBe("a ⏎ b c");
    expect(cellPreview("x".repeat(400))).toHaveLength(301);
    const [short, long] = columnWidths({
      columns: columns.slice(0, 2),
      rows: [["1", "x".repeat(500)]],
    });
    expect(short).toBeLessThan(80);
    expect(long).toBeLessThan(360);
  });
});

describe("saved tabs", () => {
  it("keeps tables and consoles, and drops anything else", () => {
    const table = {
      connection: "a",
      name: "Shop",
      schema: "magento",
      table: "sales",
    };
    expect(sanitizeDatabaseTab({ ...table, more: 1 })).toEqual(table);
    const console = { connection: "a", name: "Shop" };
    expect(sanitizeDatabaseTab(console)).toEqual(console);
    for (const broken of [null, {}, { ...table, schema: 1 }, "a"])
      expect(sanitizeDatabaseTab(broken)).toBeUndefined();
    expect(databaseTabKey(table)).not.toBe(databaseTabKey(console));
  });
});

describe("the tree", () => {
  const one = connection("a", { database: "shop" });
  const tree: TreeState = {
    open: new Set(["a", treeKey("a", "shop"), treeKey("a", "shop", "sales")]),
    schemas: new Map([
      [
        "a",
        {
          value: [
            { name: "other", system: false },
            { name: "shop", system: false },
          ],
        },
      ],
    ]),
    tables: new Map([
      [
        treeKey("a", "shop"),
        {
          value: [
            { name: "customer", view: false },
            { name: "sales", view: false },
          ],
        },
      ],
    ]),
    columns: new Map([
      [
        treeKey("a", "shop", "sales"),
        {
          value: [{ name: "id", type: "int", nullable: false, primary: true }],
        },
      ],
    ]),
  };
  const names = (list: DatabaseConnection[], state: TreeState, filter = "") =>
    treeRows(list, state, filter).map((row) => {
      const name =
        row.kind === "connection"
          ? row.connection.name
          : row.kind === "schema"
            ? row.schema
            : row.kind === "table"
              ? row.table.name
              : row.kind === "column"
                ? row.column.name
                : row.text;
      return "  ".repeat(row.depth) + name;
    });

  it("starts with the connection's own schema", () => {
    expect(names([one], tree)).toEqual([
      "a",
      "  shop",
      "    customer",
      "    sales",
      "      id",
      "  other",
    ]);
  });

  it("shows nothing under a connection that is not connected", () => {
    expect(names([{ ...one, connected: false }], tree)).toEqual(["a"]);
  });

  it("filters on table names, also in what is closed", () => {
    const closed = { ...tree, open: new Set<string>() };
    expect(names([one, connection("b")], closed, "CUST")).toEqual([
      "a",
      "  shop",
      "    customer",
    ]);
    expect(names([one], closed, "nope")).toEqual([]);
  });

  it("leaves the only schema of SQLite out", () => {
    const file = connection("a", { kind: "sqlite", file: "/x.db" });
    const state: TreeState = {
      ...tree,
      open: new Set(["a"]),
      tables: new Map([
        [treeKey("a", "main"), { value: [{ name: "notes", view: false }] }],
      ]),
    };
    expect(names([file], state)).toEqual(["a", "  notes"]);
    expect(names([file], { ...state, tables: new Map() })).toEqual([
      "a",
      "  Loading…",
    ]);
  });
});
