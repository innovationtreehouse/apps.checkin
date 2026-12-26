/**
 * Finance review in the browser: FINANCE and the Board open every tab of /finance/review, the
 * receipt tabs (the "More" states included), the expense tabs and the Board tab, and each must
 * show no error (support/pageErrors). The tab list is read off the page itself. A line waiting for
 * approval counts for whoever can approve it, and a record's reason leads to the act that answers it.
 */
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { loginAs } from "../flow-tests/helpers";
import { lineRow } from "./support/expenseLines";
import { asViewer } from "./support/families";
import { watchPage } from "./support/pageErrors";
import { expenseFrom, expenseInBucket, raiseException } from "./support/receipts";
import { APPROVER, BOARD, bucket, FINANCE, INVENTORY_MANAGER, MEMBER, releaseLibraries, type Undo } from "./support/seedState";
import { signIn } from "./support/session";

const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const undo: Undo[] = [];
test.beforeAll(async () => {
  undo.push(await releaseLibraries());
});
test.afterAll(async () => {
  for (const step of undo.reverse()) await step();
});

/** The tab buttons in the Receipts, Expenses and Board rows. */
const tabButtons = (page: Page) => page.locator("button[aria-pressed]");
/** The "More" picker's input; its listbox carries the same label. */
const moreStates = (page: Page) => page.getByRole("textbox", { name: "More receipt states" });

async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
}

for (const email of [FINANCE, BOARD]) {
  test(`${email} opens every Finance review tab without an error`, async ({ browser }) => {
    const { context } = await signIn(browser, email);
    const page = await context.newPage();
    const watch = watchPage(page);
    await page.goto("/finance/review");
    await expect(page.getByRole("heading", { name: "Finance review" })).toBeVisible();
    await settled(page);

    const labels = (await tabButtons(page).allInnerTexts()).map((t) => t.replace(/\s*\d+\s*$/, "").trim());
    expect(labels).toEqual(expect.arrayContaining(["Expenses", "To sign", "Account holds", "QuickBooks", "Board"]));
    const failures: string[] = [];
    for (const [i, label] of labels.entries()) {
      await test.step(label, async () => {
        await tabButtons(page).nth(i).click();
        await expect(tabButtons(page).nth(i)).toHaveAttribute("aria-pressed", "true");
        await settled(page);
        failures.push(...(await watch.problems()).map((p) => `${label}: ${p}`));
      });
    }

    await moreStates(page).click();
    const options = await page.getByRole("option").allInnerTexts();
    await page.keyboard.press("Escape");
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      const name = option.replace(/\s*\d+\s*$/, "").trim();
      await test.step(`More › ${name}`, async () => {
        await moreStates(page).click();
        await page.getByRole("option").filter({ hasText: name }).first().click();
        await settled(page);
        failures.push(...(await watch.problems()).map((p) => `More › ${name}: ${p}`));
      });
    }
    await context.close();
    expect(failures).toEqual([]);
  });
}

test("a plain member is sent away from Finance review", async ({ browser }) => {
  const { context } = await signIn(browser, MEMBER);
  const page = await context.newPage();
  await page.goto("/finance/review");
  // The Finance section's role gate sends a viewer it refuses to the home page.
  await expect(page).toHaveURL((url) => url.pathname === "/");
  await expect(page.getByRole("heading", { name: "Finance review" })).toHaveCount(0);
  await context.close();
});

/** The number a green count pill inside `tab` names; a tab with nothing to act on has no such pill. */
async function toActOn(tab: Locator): Promise<number> {
  const [label] = await tab.locator('[aria-label$="act on"]').evaluateAll((pills) => pills.map((p) => p.getAttribute("aria-label") ?? ""));
  return label ? parseInt(label, 10) : 0;
}

const APPROVALS = "/programs-i-lead/expense-approvals";
const BOARD_TAB = "/finance/review?queue=board";
const approvalsTab = (page: Page) => page.getByRole("tab", { name: /^Expense approvals/ });
const boardTab = (page: Page) => tabButtons(page).filter({ hasText: /^Board/ });
const rowOf = (page: Page, retailer: string) => page.getByRole("row").filter({ hasText: retailer });

/** Opens the page as `email` and runs `steps` once its counts and rows have loaded. */
async function opened(browser: Browser, email: string, path: string, steps: (page: Page) => Promise<void>): Promise<void> {
  await asViewer(browser, email, async (page) => {
    const counts = path === BOARD_TAB ? page.waitForResponse((res) => res.url().endsWith("/api/expense/finance-queue/counts")) : null;
    await page.goto(path);
    await counts;
    await settled(page);
    await steps(page);
  });
}

test("a line waiting for approval counts for its bucket's approver, and for the Board only when no approver can act", async ({ browser }) => {
  // A second bucket keeps the approver's page open to them once they no longer own the first.
  const kept = await bucket(`E2E kept bucket ${stamp()}`, APPROVER);
  undo.push(kept.undo);
  const losing = await bucket(`E2E waiting bucket ${stamp()}`, APPROVER);
  undo.push(losing.undo);
  const retailer = `E2E Waiting line ${stamp()}`;
  let approverBefore = 0;
  let boardBefore = 0;

  await opened(browser, APPROVER, APPROVALS, async (page) => {
    await expect(approvalsTab(page)).toBeVisible();
    approverBefore = await toActOn(approvalsTab(page));
  });
  await opened(browser, BOARD, BOARD_TAB, async (page) => { boardBefore = await toActOn(boardTab(page)); });

  await expenseInBucket(losing.id, retailer, `E2E waiting line ${stamp()}`);

  await opened(browser, APPROVER, APPROVALS, async (page) => {
    await expect(rowOf(page, retailer)).toBeVisible();
    await expect.poll(() => toActOn(approvalsTab(page))).toBe(approverBefore + 1);
  });
  await opened(browser, BOARD, BOARD_TAB, async (page) => {
    await expect(rowOf(page, retailer)).toHaveCount(0);
    expect(await toActOn(boardTab(page))).toBe(boardBefore);
  });

  await losing.undo();

  await opened(browser, APPROVER, APPROVALS, async (page) => {
    await expect(approvalsTab(page)).toBeVisible();
    await expect(rowOf(page, retailer)).toHaveCount(0);
    expect(await toActOn(approvalsTab(page))).toBe(approverBefore);
  });
  await opened(browser, BOARD, BOARD_TAB, async (page) => {
    await expect(rowOf(page, retailer)).toContainText("1 line to approve as Board");
    await expect.poll(() => toActOn(boardTab(page))).toBe(boardBefore + 1);
  });
});

test("a record's reason in Finance review leads to the act that answers it", async ({ browser }) => {
  const owned = await bucket(`E2E reasons bucket ${stamp()}`, APPROVER);
  undo.push(owned.undo);
  const unassigned = { retailer: `E2E No bucket ${stamp()}`, line: `E2E unassigned line ${stamp()}` };
  await expenseFrom(await loginAs(INVENTORY_MANAGER), unassigned.retailer, [{ description: unassigned.line, quantity: 1, unitPrice: 12.5 }]);
  const excepted = { retailer: `E2E Exception ${stamp()}`, line: `E2E excepted line ${stamp()}` };
  await raiseException(await expenseInBucket(owned.id, excepted.retailer, excepted.line), "E2E: not this bucket's purchase");

  const cases = [
    { ...unassigned, reason: "Bucket to assign", place: "Assign bucket, in the lines" },
    { ...excepted, reason: "Exception raised by a bucket's owner", place: "Reject exception or Assign bucket, in the lines" },
  ];
  await opened(browser, FINANCE, "/finance/review?queue=expenses", async (page) => {
    for (const { retailer, line, reason, place } of cases) {
      await test.step(reason, async () => {
        await page.goto("/finance/review?queue=expenses");
        await expect(rowOf(page, retailer)).toContainText(reason);
        await rowOf(page, retailer).getByRole("link").click();
        await expect(page.getByRole("alert").filter({ hasText: "Waiting on finance:" })).toContainText(`${reason} · ${place}`);
        await expect(lineRow(page, line).getByRole("button", { name: "Assign bucket", exact: true })).toBeEnabled();
      });
    }
    // The line now open is the excepted one, whose other answer is in its More menu.
    await page.waitForLoadState("networkidle");
    await lineRow(page, excepted.line).getByRole("button", { name: "More", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Reject exception", exact: true })).toBeVisible();
  });
});
