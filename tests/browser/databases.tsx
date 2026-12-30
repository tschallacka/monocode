import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DatabaseBrowse,
  DatabaseCell,
  DatabaseConnection,
  DatabaseDetails,
  DatabaseRows,
} from "../../src/features/databases/model/databases";
import { DatabasePanel } from "../../src/features/databases/ui/DatabasePanel";
import { DatabasePrompts } from "../../src/features/databases/ui/DatabasePrompts";
import { FilePane } from "../../src/features/files/ui/FilePane";
import {
  applyThemePreference,
  saveThemePreference,
} from "../../src/features/settings/model/appearance";
import {
  newTab,
  openDatabaseTab,
  pinEditorFile,
} from "../../src/features/workspace/model/layout";
import "../../src/styles/index.css";

const params = new URLSearchParams(location.search);
const theme = params.has("light") ? "light" : "dark";
saveThemePreference(theme);
applyThemePreference(theme);

const PROJECT = "/repo/shop";
const base: DatabaseDetails = {
  name: "",
  kind: "mysql",
  host: "localhost",
  user: "shop",
  tls: "prefer",
  agents: true,
  redact: true,
  project: PROJECT,
};
let connections: DatabaseConnection[] = params.has("empty")
  ? []
  : [
      {
        ...base,
        id: "local",
        name: "Shop (local)",
        socket: "/tmp/mysql.sock",
        database: "shop",
        connected: false,
        hasPassword: true,
      },
      {
        ...base,
        id: "live",
        name: "Shop (production)",
        host: "db.example.com",
        ssh: { host: "jump.example.com" },
        connected: false,
        hasPassword: false,
      },
    ];

const asked: { command: string; args: Record<string, unknown> }[] = [];
Object.assign(window, { asked: () => asked });

const order = (index: number): DatabaseCell[] => [
  String(index),
  `10000${String(index).padStart(5, "0")}`,
  index % 7 ? `customer${index}@example.com` : null,
  (index * 12.5).toFixed(4),
  index % 3 ? "complete" : "pending",
  `2026-0${(index % 9) + 1}-14 09:12:${String(index % 60).padStart(2, "0")}`,
  index % 5
    ? ""
    : {
        text: `{"gift":true,"lines":[${index},${index + 1}],"note":"${"wrap it nicely ".repeat(20)}"}`,
        length: 9_000,
      },
];
const columns = [
  ["entity_id", "int", true],
  ["increment_id", "varchar", false],
  ["customer_email", "varchar", false],
  ["grand_total", "decimal", true],
  ["status", "varchar", false],
  ["created_at", "timestamp", false],
  ["gift_message", "text", false],
].map(([name, type, numeric]) => ({ name, type, numeric }));

function rows(sql: string, offset: number, limit: number): DatabaseRows {
  const total = 1234;
  const count = Math.max(0, Math.min(limit, total - offset));
  return {
    columns: columns as DatabaseRows["columns"],
    rows: Array.from({ length: count }, (_, index) =>
      order(offset + index + 1),
    ),
    more: offset + count < total,
    millis: 7,
    sql,
  };
}

const changed = () => emit("monocode-databases-changed");
const answers = new Map<string, (answer: string | null) => void>();

async function backend(command: string, args: Record<string, any>) {
  switch (command) {
    case "databases_list":
      return connections;
    case "databases_classifier":
      return params.has("empty") ? null : "/Users/me/git/laya-dev";
    case "databases_connect": {
      if (args.id === "live") {
        const answer = await new Promise<string | null>((resolve) => {
          answers.set("prompt", resolve);
          void emit("monocode-databases-prompt", {
            id: "prompt",
            message: "Enter passphrase for key 'id_ed25519':",
            confirm: false,
          });
        });
        if (answer !== "right")
          throw "The SSH connection to jump.example.com failed: Permission denied (publickey).";
      }
      connections = connections.map((one) =>
        one.id === args.id ? { ...one, connected: true } : one,
      );
      await changed();
      return "MySQL 8.4.9";
    }
    case "databases_answer":
      answers.get(args.id)?.(args.answer);
      return null;
    case "databases_disconnect":
      connections = connections.map((one) =>
        one.id === args.id ? { ...one, connected: false } : one,
      );
      return changed();
    case "databases_save": {
      const id = args.id ?? "new";
      const old = connections.find((one) => one.id === id);
      const next: DatabaseConnection = {
        connected: false,
        hasPassword: Boolean(args.password),
        ...old,
        ...args.details,
        id,
      };
      connections = old
        ? connections.map((one) => (one.id === id ? next : one))
        : [...connections, next];
      await changed();
      return { id, name: next.name, warning: null };
    }
    case "databases_schemas":
      return [
        { name: "shop", system: false },
        { name: "shop_integration", system: false },
        { name: "information_schema", system: true },
      ];
    case "databases_tables":
      return [
        { name: "catalog_product_entity", view: false, rows: 48210 },
        { name: "customer_entity", view: false, rows: 9120 },
        { name: "open_orders", view: true },
        {
          name: "sales_order",
          view: false,
          rows: 1234,
          comment: "Sales Flat Order",
        },
        { name: "sales_order_item", view: false, rows: 5020 },
      ];
    case "databases_table":
      return {
        columns: columns.map((column, index) => ({
          ...column,
          type: index ? column.type : "int unsigned auto_increment",
          nullable: index > 1,
          default: index === 4 ? "pending" : null,
          primary: index === 0,
          comment: index === 3 ? "Grand Total" : null,
        })),
        indexes: [
          { name: "PRIMARY", unique: true, columns: "entity_id" },
          { name: "SALES_ORDER_STATUS", unique: false, columns: "status" },
        ],
        foreignKeys: [
          {
            name: "SALES_ORDER_CUSTOMER",
            columns: "customer_id",
            references: "shop.customer_entity (entity_id)",
          },
        ],
        ddl: "CREATE TABLE `sales_order` (\n  `entity_id` int unsigned NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (`entity_id`)\n) ENGINE=InnoDB",
      };
    case "databases_browse": {
      const browse = args.browse as DatabaseBrowse;
      if (browse.filter.includes("nope"))
        throw "Unknown column 'nope' in 'where clause' (1054)";
      if (browse.count)
        return { ...rows("", 0, 1), rows: [["1234"]], more: false };
      return rows("", browse.offset, browse.limit);
    }
    case "databases_query":
      if (/^\s*delete/i.test(args.sql))
        throw "MonoCode only reads databases: use SELECT, WITH, SHOW or EXPLAIN.";
      return rows(args.sql, 0, 40);
    case "databases_phpstorm":
      return [
        {
          id: "a",
          name: "shop@localhost",
          details: { ...base, name: "shop@localhost", socket: "/tmp/x" },
          imported: false,
        },
        {
          id: "b",
          name: "shop@staging",
          details: {
            ...base,
            name: "shop@staging",
            ssh: { host: "staging.example.com" },
          },
          imported: true,
        },
        {
          id: "c",
          name: "Oracle ERP",
          problem: "MonoCode does not read this kind of database.",
          imported: false,
        },
      ];
    case "databases_import":
      return (args.ids as string[]).map((id) => ({
        id,
        name: "shop@localhost",
        warning: null,
      }));
    default:
      return null;
  }
}

mockWindows("main");
mockIPC(
  (command, args) => {
    if (command.startsWith("databases_"))
      asked.push({ command, args: args as Record<string, unknown> });
    return backend(command, args as Record<string, unknown>);
  },
  { shouldMockEvents: true },
);

const nothing = () => {};

function Fixture() {
  const [tab, setTab] = useState(() => newTab("session"));
  const pane = tab.editorPanes[0];
  return (
    <div className="flex h-screen bg-background-base text-content">
      <div className="flex w-[280px] shrink-0 border-r border-stroke">
        <DatabasePanel
          project={PROJECT}
          onOpen={(source, pin) =>
            setTab((old) => openDatabaseTab(old, PROJECT, source, pin))
          }
        />
      </div>
      <div className="flex min-w-0 flex-1">
        {pane ? (
          <FilePane
            pane={pane}
            focused
            dirtyFileIds={new Set()}
            fileErrorCounts={new Map()}
            sessions={[]}
            onFocus={nothing}
            onSelectFile={(_pane, id) =>
              setTab((old) => ({
                ...old,
                editorPanes: old.editorPanes.map((one) => ({
                  ...one,
                  activeFileId: id,
                })),
              }))
            }
            onCloseFile={nothing}
            onCloseOtherFiles={nothing}
            onPinFile={(id) => setTab((old) => pinEditorFile(old, id))}
            onDirtyChange={nothing}
            onErrorCountChange={nothing}
            onReorderFiles={nothing}
            onOpenFile={nothing}
            onUpdatePlan={nothing}
            onBuildPlan={nothing}
          />
        ) : null}
      </div>
      <DatabasePrompts />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
