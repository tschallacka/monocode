import { describe, expect, it } from "vitest";
import {
  nextOrder,
  quoteName,
  quoteText,
  sortOf,
  statementAt,
  statements,
} from "./sqlText";

const texts = (text: string, kind: "mysql" | "postgres" | "sqlite" = "mysql") =>
  statements(text, kind).map((one) => one.text);

describe("statements", () => {
  it("ends them at semicolons outside quotes and comments", () => {
    expect(
      texts(
        "SELECT ';' , `a;b` -- one; two\n;\n/* ; */ SELECT 'it''s;' ;; # end;\n",
      ),
    ).toEqual(["SELECT ';' , `a;b` -- one; two", "/* ; */ SELECT 'it''s;'"]);
  });

  it("knows how each kind escapes and quotes", () => {
    expect(texts("SELECT 'a\\';b'; SELECT 2")).toEqual([
      "SELECT 'a\\';b'",
      "SELECT 2",
    ]);
    expect(texts("SELECT 'a\\'; SELECT 2", "postgres")).toEqual([
      "SELECT 'a\\'",
      "SELECT 2",
    ]);
    expect(texts("SELECT $q$a;b$q$, $1; SELECT 2", "postgres")).toEqual([
      "SELECT $q$a;b$q$, $1",
      "SELECT 2",
    ]);
  });

  it("leaves an unfinished quote to the database", () => {
    expect(texts("SELECT 'a; SELECT 2")).toEqual(["SELECT 'a; SELECT 2"]);
  });
});

describe("statementAt", () => {
  const text = "SELECT 1;\n\nSELECT 2;\n";
  const at = (position: number) => statementAt(text, position, "mysql")?.text;
  it("finds the one the cursor is in or just behind", () => {
    expect(at(0)).toBe("SELECT 1");
    expect(at(9)).toBe("SELECT 1");
    expect(at(10)).toBe("SELECT 2");
    expect(at(14)).toBe("SELECT 2");
    expect(at(text.length)).toBe("SELECT 2");
    expect(statementAt(" -- nothing", 3, "mysql")).toBeUndefined();
  });
});

describe("names and values", () => {
  it("cannot end early", () => {
    expect(quoteName("mysql", "a`b")).toBe("`a``b`");
    expect(quoteName("postgres", 'a"b')).toBe('"a""b"');
    expect(quoteText("mysql", "a\\' OR 1")).toBe("'a\\\\'' OR 1'");
    expect(quoteText("postgres", "a\\'")).toBe("'a\\'''");
  });

  it("cycles the order of a column", () => {
    const up = nextOrder("mysql", "", "id");
    const down = nextOrder("mysql", up, "id");
    expect([up, down, nextOrder("mysql", down, "id")]).toEqual([
      "`id`",
      "`id` DESC",
      "",
    ]);
    expect(sortOf("mysql", down, "id")).toBe("desc");
    expect(sortOf("mysql", down, "name")).toBeUndefined();
  });
});
