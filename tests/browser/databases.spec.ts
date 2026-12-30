import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 760 } });

type Asked = { command: string; args: Record<string, any> }[];
const asked = async (page: Page, command: string) =>
  (
    await page.evaluate(() =>
      (window as unknown as { asked: () => Asked }).asked(),
    )
  ).filter((one) => one.command === command);

async function connect(page: Page) {
  await page.getByRole("treeitem", { name: /Shop \(local\)/ }).click();
  await expect(
    page.getByRole("treeitem", { name: /^Close shop|shop$/ }).first(),
  ).toBeVisible();
}
const table = (page: Page, name: string) =>
  page.getByRole("treeitem", { name: new RegExp(`Open ${name}\\b`) });

test("browses a table without a way to change it", async ({ page }, info) => {
  await page.goto("/tests/browser/databases.html");
  await connect(page);
  await table(page, "sales_order").first().click();
  const grid = page.getByRole("grid", { name: "Rows" });
  await expect(grid.getByRole("row").nth(1)).toContainText("1000000001");
  await expect(page.getByText("1–200", { exact: true })).toBeVisible();
  // Only the rows in view are drawn.
  expect(await grid.getByRole("row").count()).toBeLessThan(80);
  await page.screenshot({ path: info.outputPath("table.png") });

  await page.getByRole("button", { name: "Count rows" }).click();
  await expect(page.getByText("1–200 of 1,234")).toBeVisible();
  await page.getByRole("button", { name: "Next rows" }).click();
  await expect(page.getByText("201–400 of 1,234")).toBeVisible();

  await page.getByRole("columnheader", { name: "grand_total" }).click();
  await expect(page.getByLabel("ORDER BY")).toHaveValue("`grand_total`");
  await page.getByLabel("WHERE").fill("nope = 1");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Unknown column");
  await page.getByLabel("WHERE").fill("status = 'x'");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const last = (await asked(page, "databases_browse")).at(-1)!.args.browse;
  expect(last).toMatchObject({
    filter: "status = 'x'",
    order: "`grand_total`",
    offset: 0,
  });

  const cell = grid.getByRole("gridcell").filter({ hasText: "wrap it" });
  await cell.first().dblclick();
  const value = page.getByRole("region", { name: "Value" });
  await expect(value).toContainText("more in the database");
  await page.screenshot({ path: info.outputPath("value.png") });
  await grid.focus();
  await page.keyboard.press("Escape");
  await expect(value).toHaveCount(0);

  await grid.getByRole("gridcell", { name: "pending" }).first().click({
    button: "right",
  });
  await page.getByRole("menuitem", { name: "Only Rows With" }).click();
  await expect(page.getByLabel("WHERE")).toHaveValue(
    "(status = 'x') AND `status` = 'pending'",
  );

  await page.getByRole("button", { name: "Structure" }).click();
  await expect(page.getByText("SALES_ORDER_STATUS")).toBeVisible();
  await page.screenshot({ path: info.outputPath("structure.png") });
});

test("previews tables in one tab and finds them by name", async ({
  page,
}, info) => {
  await page.goto("/tests/browser/databases.html?light");
  await connect(page);
  await table(page, "customer_entity").click();
  await table(page, "open_orders").click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await table(page, "open_orders").dblclick();
  await table(page, "customer_entity").click();
  await expect(tabs).toHaveCount(2);
  await page.getByRole("button", { name: "Open customer_entity" }).click();
  await expect(
    page.getByRole("treeitem", { name: /customer_email/ }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("light.png") });
  await page.getByLabel("Find a table").fill("ITEM");
  await expect(page.getByRole("treeitem")).toHaveCount(3);
});

test("runs the statement at the cursor in the console", async ({
  page,
}, info) => {
  await page.goto("/tests/browser/databases.html");
  await connect(page);
  await page
    .getByRole("treeitem", { name: /Shop \(local\)/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open Console" }).click();
  const editor = page.getByRole("textbox", { name: "SQL" });
  await editor.click();
  await page.keyboard.insertText("DELETE FROM a;\nSELECT 1 FROM sales_order;");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("grid", { name: "Rows" })).toBeVisible();
  const query = (await asked(page, "databases_query")).at(-1)!.args;
  expect(query).toMatchObject({
    id: "local",
    schema: "shop",
    sql: "SELECT 1 FROM sales_order",
  });
  await page.screenshot({ path: info.outputPath("console.png") });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("alert")).toContainText("only reads");

  // What was typed is there again the next time.
  await page.waitForTimeout(600);
  await page.reload();
  await connect(page);
  await page
    .getByRole("treeitem", { name: /Shop \(local\)/ })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open Console" }).click();
  await expect(editor).toContainText("SELECT 1 FROM sales_order");
});

test("asks for what SSH needs, and shows why it failed", async ({
  page,
}, info) => {
  await page.goto("/tests/browser/databases.html");
  const live = page.getByRole("treeitem", { name: /production/ });
  await live.click();
  await page.getByLabel("SSH password or passphrase").fill("wrong");
  await page.screenshot({ path: info.outputPath("prompt.png") });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Permission denied");
  await live.click();
  await page.getByLabel("SSH password or passphrase").fill("right");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("treeitem", { name: /shop_integration/ }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("hides personal data from agents unless turned off", async ({
  page,
}, info) => {
  await page.goto("/tests/browser/databases.html");
  const connection = page.getByRole("treeitem", { name: /Shop \(local\)/ });
  await connection.click({ button: "right" });
  const item = page.getByRole("menuitemcheckbox", {
    name: "Hide Personal Data",
  });
  await expect(item).toBeChecked();
  await page.screenshot({
    path: info.outputPath("menu.png"),
    animations: "disabled",
  });
  await item.click();
  await expect
    .poll(async () => (await asked(page, "databases_save"))[0]?.args.details)
    .toMatchObject({ agents: true, redact: false });

  await connection.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change Connection" }).click();
  const form = page.getByRole("dialog");
  const hide = form.getByLabel("Hide personal data from agents");
  await expect(hide).not.toBeChecked();
  await expect(form.getByText("from /Users/me/git/laya-dev")).toBeVisible();
  await hide.check();
  await hide.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("hide.png") });
  await form.getByLabel("Agents may query it").uncheck();
  await expect(hide).toBeDisabled();
  await expect(hide).not.toBeChecked();
});

test("adds a connection and imports from PhpStorm", async ({ page }, info) => {
  await page.goto("/tests/browser/databases.html?empty");
  await expect(page.getByText("MonoCode only reads")).toBeVisible();
  await page.screenshot({ path: info.outputPath("empty.png") });
  await page.getByRole("button", { name: "New connection" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Name", { exact: true }).fill("Fresh");
  await form.getByLabel("User", { exact: true }).fill("me");
  await form.getByLabel("Password").fill("p&w");
  await form.getByLabel("Connect through an SSH tunnel").check();
  await form.getByLabel(/^SSH host/).fill("jump");
  await page.screenshot({ path: info.outputPath("form.png") });
  await form.getByLabel("Port", { exact: true }).fill("99999");
  await form.getByRole("button", { name: "Save and connect" }).click();
  await expect(form.getByRole("alert")).toContainText("65535");
  await form.getByLabel("Port", { exact: true }).fill("");
  await form.getByRole("button", { name: "Save and connect" }).click();
  await expect(form).toHaveCount(0);
  const saved = (await asked(page, "databases_save"))[0].args;
  expect(saved).toMatchObject({
    id: null,
    password: "p&w",
    details: { name: "Fresh", port: null, ssh: { host: "jump", port: null } },
  });
  await expect(page.getByRole("treeitem").first()).toContainText("Fresh");
  await expect(
    page.getByRole("treeitem", { name: /shop_integration/ }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add a database connection" }).click();
  await page.getByRole("menuitem", { name: "Import from PhpStorm" }).click();
  await expect(form.getByLabel(/Oracle ERP/)).toBeDisabled();
  await expect(form.getByLabel(/shop@localhost/)).toBeChecked();
  await expect(form.getByLabel(/shop@staging/)).not.toBeChecked();
  await page.waitForTimeout(300);
  await page.screenshot({ path: info.outputPath("import.png") });
  await form.getByRole("button", { name: "Import 1" }).click();
  await expect(form).toHaveCount(0);
  expect((await asked(page, "databases_import"))[0].args).toEqual({
    project: "/repo/shop",
    ids: ["a"],
    passwords: false,
  });
});
