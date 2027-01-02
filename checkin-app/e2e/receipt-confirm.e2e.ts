/**
 * A receipt that names someone other than its uploader as the person reimbursed waits on that
 * person's Receipts to confirm page until they confirm it there: neither the uploader, FINANCE
 * nor the Board can confirm it for them. Every page must show no error (support/pageErrors).
 */
import { expect, test, type Page } from "@playwright/test";
import { loginAs, readReceipt } from "../flow-tests/helpers";
import { watchPage, type PageWatch } from "./support/pageErrors";
import { LEADER } from "./support/programs";
import { daysAgo, uploadManual, type UploadedReceipt } from "./support/receipts";
import { BOARD, FINANCE, INVENTORY_MANAGER, releaseLibraries, send, type Undo } from "./support/seedState";
import { signIn } from "./support/session";

const UPLOADER = INVENTORY_MANAGER;
/**
 * In another household than the uploader, with a phone and an emergency contact, so no dialog
 * covers the page, and with a linked sign-in, without which the Board could confirm for them.
 */
const REIMBURSEE = LEADER;

const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const RETAILER = `E2E Reimburse ${stamp}`;
const CONFIRM = { name: "These lines and amounts are right", exact: true };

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

/** The receipt's heading in the list to confirm; the table below the list names the retailer alone. */
const waiting = (page: Page) => page.getByText(new RegExp(`^${RETAILER}, `));
/** The receipt's row in the table of reimbursements others uploaded, there before and after it is confirmed. */
const reimbursedRow = (page: Page) => page.getByRole("row").filter({ hasText: RETAILER });

/** The page has finished loading and no dialog covers it. */
async function usable(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test("a receipt waits for the person reimbursed until they confirm it", async ({ browser }) => {
  const uploader = await signIn(browser, UPLOADER);
  const reimbursee = await signIn(browser, REIMBURSEE);
  const line = `Reimbursed widget ${stamp}`;
  const corrected = `Corrected widget ${stamp}`;
  const receipt = await uploadManual(uploader.session, RETAILER, [{ description: line, quantity: 2, unitPrice: 17.29 }], daysAgo(1), reimbursee.session.personaId);
  expect(receipt.state).toBe("submitter_review");
  const path = `/api/receipts/${encodeURIComponent(receipt.id)}`;
  const state = async () => (await readReceipt<UploadedReceipt>(uploader.session, receipt.id)).json.state;

  const page = await reimbursee.context.newPage();
  const watch = watchPage(page);

  await test.step("it is listed for the person reimbursed", async () => {
    await page.goto("/receipts/confirm");
    await usable(page);
    await expect(waiting(page)).toContainText("$34.58");
    await expect(page.getByRole("cell", { name: line, exact: true })).toBeVisible();
    await noProblems(watch, "listed to confirm");
  });

  await test.step("the uploader corrects it but has no way to confirm it", async () => {
    const own = await uploader.context.newPage();
    const ownWatch = watchPage(own);
    await own.goto(`/receipts/${encodeURIComponent(receipt.id)}`);
    await usable(own);
    await expect(own.getByText("The person reimbursed confirms the lines and amounts.", { exact: true })).toBeVisible();
    await expect(own.getByRole("button", CONFIRM)).toHaveCount(0);
    await expect(own.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);
    await own.getByRole("textbox", { name: / description$/ }).first().fill(corrected);
    await own.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(own.locator(".mantine-Notification-root").filter({ hasText: "Saved" })).toBeVisible();
    await noProblems(ownWatch, "the uploader's receipt");
  });

  await test.step("nobody else's confirmation is taken", async () => {
    expect((await send(uploader.session, "POST", `${path}/submitter-confirm`, {})).status).toBe(403);
    for (const email of [UPLOADER, FINANCE, BOARD]) {
      const refused = await send(await loginAs(email), "POST", `${path}/confirmation`, { reason: "E2E on their behalf" });
      expect([email, refused.status]).toEqual([email, 403]);
    }
  });

  await test.step("it still waits after a reload", async () => {
    await page.reload();
    await usable(page);
    await expect(waiting(page)).toBeVisible();
    await expect(page.getByRole("cell", { name: corrected, exact: true })).toBeVisible();
    expect(await state()).toBe("submitter_review");
    await noProblems(watch, "still waiting");
  });

  await test.step("the person reimbursed confirms it, and it stays gone", async () => {
    await waiting(page).locator("..").getByRole("button", CONFIRM).click();
    await expect(page.locator(".mantine-Notification-root").filter({ hasText: "Confirmed" })).toBeVisible();
    await expect(waiting(page)).toHaveCount(0);
    expect(await state()).toBe("receipt_finalized");
    await noProblems(watch, "confirmed");

    await page.reload();
    await usable(page);
    await expect(reimbursedRow(page)).toBeVisible();
    await expect(waiting(page)).toHaveCount(0);
    await noProblems(watch, "gone after a reload");
  });

  await uploader.context.close();
  await reimbursee.context.close();
});
