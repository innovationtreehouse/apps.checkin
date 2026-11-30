/**
 * Income item categories and income settings in the browser. Finance books a store item to a
 * bucket and lowers a run cap; the Board views items without changing them and may raise a cap.
 * The flow stack has no store mirror, so the item a spec maps itself is the only row it works on.
 */
import { expect, test } from "@playwright/test";
import { api, type Session } from "../flow-tests/helpers";
import { watchPage, type PageWatch } from "./support/pageErrors";
import { BOARD, FINANCE, MEMBER, releaseLibraries, send, type Undo } from "./support/seedState";
import { signIn } from "./support/session";

type Bucket = { id: number; name: string; archivedAt: string | null; quickBooksClassId: string | null };
interface IncomeSettings { maxCreatesPerRun: number }

/** The active Classes in the local QuickBooks stand-in list (LOCAL_QUICKBOOKS_CLASSES); an item maps only to a bucket on one of them. */
const STAND_IN_CLASSES = ["9001", "9002", "9003", "9004", "9006"];
const CAP_FIELD = "QuickBooks deposits created per run, all sources together (at most 100)";
const LOWER_ONLY = "You can lower this. Only the Board can raise it.";

const undo: Undo[] = [];
test.beforeAll(async () => {
  undo.push(await releaseLibraries());
});
test.afterAll(async () => {
  for (const step of undo.reverse()) await step();
});

async function noProblems(watch: PageWatch, where: string): Promise<void> {
  expect([where, await watch.problems()]).toEqual([where, []]);
}

/** A live bucket on a stand-in Class: an existing one, restored if archived, or a new one on the first free Class. */
async function itemBucket(finance: Session): Promise<{ name: string; undo: Undo }> {
  // Live buckets list first, so a live one wins over an archived one on the same Class.
  const buckets = await api<Bucket[]>(finance, "/api/budget-owners?includeArchived=1");
  expect(buckets.status).toBe(200);
  const existing = buckets.json.find((b) => b.quickBooksClassId !== null && STAND_IN_CLASSES.includes(b.quickBooksClassId));
  const archive = (id: number) => async () => {
    await send(finance, "POST", `/api/budget-owners/${id}/archive`);
  };
  if (existing && existing.archivedAt === null) return { name: existing.name, undo: async () => {} };
  if (existing) {
    expect((await send(finance, "PATCH", `/api/budget-owners/${existing.id}`, { archived: false })).status).toBe(200);
    return { name: existing.name, undo: archive(existing.id) };
  }
  for (const quickBooksClassId of STAND_IN_CLASSES) {
    const name = `E2E income items ${Date.now()}`;
    const created = await send(finance, "POST", "/api/budget-owners", { name, quickBooksClassId });
    if (created.status === 200) return { name, undo: archive((created.json as Bucket).id) };
    expect(created.status).toBe(409);
  }
  throw new Error("every stand-in QuickBooks Class already has a bucket");
}

test.describe("income items and settings in the browser", () => {
  test("FINANCE books a store item to a bucket; the Board sees it but cannot change it", async ({ browser }) => {
    const finance = await signIn(browser, FINANCE);
    const board = await signIn(browser, BOARD);
    const bucket = await itemBucket(finance.session);
    const variant = String(Date.now());
    try {
      expect((await send(finance.session, "PUT", `/api/income/items/${variant}/category`, { budgetOwnerId: null })).status).toBe(200);

      await test.step("FINANCE moves the item from general income to the bucket", async () => {
        const page = await finance.context.newPage();
        const watch = watchPage(page);
        await page.goto("/income/items");
        const picker = page.getByRole("row").filter({ hasText: variant }).getByPlaceholder("Undecided");
        await expect(picker).toHaveValue("General income");
        await picker.click();
        await page.getByRole("option", { name: bucket.name, exact: true }).click();
        await expect(picker).toHaveValue(bucket.name);
        await page.reload();
        await expect(picker).toHaveValue(bucket.name);
        await noProblems(watch, "FINANCE books the item");
        await page.close();
      });

      await test.step("the Board sees the bucket but has no picker or Clear", async () => {
        const page = await board.context.newPage();
        const watch = watchPage(page);
        await page.goto("/income/items");
        const row = page.getByRole("row").filter({ hasText: variant });
        await expect(row).toContainText(bucket.name);
        await expect(row.getByRole("textbox")).toHaveCount(0);
        await expect(row.getByRole("button", { name: "Clear" })).toHaveCount(0);
        await page.waitForLoadState("networkidle");
        await noProblems(watch, "Board views items");
        await page.close();
      });

      await test.step("FINANCE clears the decision, and the unmirrored item leaves the list", async () => {
        const page = await finance.context.newPage();
        const watch = watchPage(page);
        await page.goto("/income/items");
        const row = page.getByRole("row").filter({ hasText: variant });
        await row.getByRole("button", { name: "Clear" }).click();
        await expect(row).toHaveCount(0);
        await page.reload();
        await expect(page.getByRole("heading", { name: "Item Categories" })).toBeVisible();
        await page.waitForLoadState("networkidle");
        await expect(row).toHaveCount(0);
        await noProblems(watch, "FINANCE clears the item");
        await page.close();
      });
    } finally {
      await send(finance.session, "DELETE", `/api/income/items/${variant}/category`);
      await bucket.undo();
      await finance.context.close();
      await board.context.close();
    }
  });

  test("FINANCE lowers a run cap and the Board raises it back", async ({ browser }) => {
    const finance = await signIn(browser, FINANCE);
    const board = await signIn(browser, BOARD);
    const before = await api<IncomeSettings>(finance.session, "/api/income/settings");
    expect(before.status).toBe(200);
    const saved = before.json.maxCreatesPerRun;
    expect(saved).toBeGreaterThan(1);
    try {
      await test.step("FINANCE lowers the cap, and it stays after a reload", async () => {
        const page = await finance.context.newPage();
        const watch = watchPage(page);
        await page.goto("/income/settings");
        const cap = page.getByLabel(CAP_FIELD, { exact: true });
        await expect(cap).toHaveValue(String(saved));
        await expect(page.getByText(LOWER_ONLY).first()).toBeVisible();
        await cap.fill(String(saved - 1));
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect(page.getByText("Settings saved")).toBeVisible();
        await page.reload();
        await expect(cap).toHaveValue(String(saved - 1));
        await noProblems(watch, "FINANCE lowers the cap");
        await page.close();
      });

      await test.step("the Board raises the cap back, and it stays after a reload", async () => {
        const page = await board.context.newPage();
        const watch = watchPage(page);
        await page.goto("/income/settings");
        const cap = page.getByLabel(CAP_FIELD, { exact: true });
        await expect(cap).toHaveValue(String(saved - 1));
        await expect(page.getByText(LOWER_ONLY)).toHaveCount(0);
        await cap.fill(String(saved));
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect(page.getByText("Settings saved")).toBeVisible();
        await page.reload();
        await expect(cap).toHaveValue(String(saved));
        await noProblems(watch, "Board raises the cap");
        await page.close();
      });
    } finally {
      await send(board.session, "PATCH", "/api/income/settings", { maxCreatesPerRun: saved });
      await finance.context.close();
      await board.context.close();
    }
  });

  test("a plain member is sent away from item categories and settings", async ({ browser }) => {
    const { context } = await signIn(browser, MEMBER);
    const page = await context.newPage();
    for (const path of ["/income/items", "/income/settings"]) {
      await page.goto(path);
      // The Revenue Ops role gate sends a viewer it refuses to the home page.
      await expect(page, path).toHaveURL((url) => url.pathname === "/");
    }
    await expect(page.getByRole("heading", { name: "Income settings" })).toHaveCount(0);
    await context.close();
  });
});
