/**
 * In-kind gifts in the browser. An inventory manager records goods given without a receipt;
 * finance accepts the gift from the in-kind queue with a value and a bucket, then takes its
 * capital review on the gift's own page: its value is over the seed's capital thresholds. The
 * queue and the gift page are finance's and the Board's.
 */
import { expect, test, type Page } from "@playwright/test";
import { loginAs, newClassId } from "../flow-tests/helpers";
import { SEEDED_ITEM } from "./support/catalog";
import { watchPage, type PageWatch } from "./support/pageErrors";
import { FINANCE, INVENTORY_MANAGER, MEMBER, releaseLibraries, send, type Undo } from "./support/seedState";
import { signIn } from "./support/session";

const RECORD_PAGE = "/donations/in-kind-gifts";
const QUEUE_PAGE = "/donations/in-kind";

const undo: Undo[] = [];
let bucketName: string;

test.beforeAll(async () => {
  undo.push(await releaseLibraries());
  bucketName = `E2E in-kind ${Date.now()}`;
  const created = await send(await loginAs(FINANCE), "POST", "/api/budget-owners", { name: bucketName, quickBooksClassId: newClassId() });
  expect(created.status).toBe(200);
});
test.afterAll(async () => {
  for (const step of undo.reverse()) await step();
});

async function noProblems(watch: PageWatch, where: string): Promise<void> {
  expect([where, await watch.problems()]).toEqual([where, []]);
}

/** Records a one-line gift of the seeded catalog item on the no-receipt page; returns its id. */
async function recordGift(page: Page, lastName: string, description: string): Promise<number> {
  await page.goto(RECORD_PAGE);
  await page.getByLabel("Donor first name").fill("E2E");
  await page.getByLabel("Donor last name").fill(lastName);
  await page.getByLabel("Donor has no email and doesn't want a gift receipt").check();
  await page.getByRole("textbox", { name: "Add a catalog item" }).fill(SEEDED_ITEM);
  await page.getByRole("option", { name: new RegExp(`^${SEEDED_ITEM} \\(`) }).click();
  await page.getByLabel(`Description of ${SEEDED_ITEM}`).fill(description);
  await page.getByLabel(`Suggested total value of ${SEEDED_ITEM}`).fill("5000");

  const recorded = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/donations/in-kind/manual" && res.request().method() === "POST");
  await page.getByRole("button", { name: "Record gift" }).click();
  const res = await recorded;
  expect(res.status()).toBe(200);
  await expect(page.getByText("Gift recorded and loaded into inventory")).toBeVisible();
  return ((await res.json()) as { id: number }).id;
}

test.describe("in-kind gifts in the browser", () => {
  test("a gift recorded without a receipt is accepted from the queue and reviewed on its page", async ({ browser }) => {
    const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const lastName = `Donor ${stamp}`;
    const description = `Donated controller ${stamp}`;

    const manager = await signIn(browser, INVENTORY_MANAGER);
    const recordPage = await manager.context.newPage();
    const recordWatch = watchPage(recordPage);
    const id = await recordGift(recordPage, lastName, description);
    await noProblems(recordWatch, "record a gift without a receipt");
    await manager.context.close();

    const { context } = await signIn(browser, FINANCE);
    const page = await context.newPage();
    const watch = watchPage(page);
    const giftHref = `/donations/in-kind/manual/${id}`;

    await page.goto(QUEUE_PAGE);
    const gift = page.getByRole("row").filter({ has: page.locator(`a[href="${giftHref}"]`) });
    await expect(gift).toContainText("Waiting to be accepted");
    await gift.getByRole("button", { name: "Decide" }).click();
    await expect(page.getByRole("cell", { name: description, exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Budget bucket" }).click();
    await page.getByRole("option", { name: bucketName, exact: true }).click();
    await page.getByLabel("I am not the donor and do not share a household with them.").check();
    await page.getByLabel(/^To accept: I have confirmed these goods exist/).check();
    await page.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(page.getByText("Gift accepted")).toBeVisible();
    await expect(gift).toContainText("Waiting on capital review");
    await expect(gift).toContainText(bucketName);
    await expect(gift).toContainText("$5,000.00");
    await noProblems(watch, "accept the gift from the queue");

    await gift.getByRole("link").click();
    await expect(page).toHaveURL((url) => url.pathname === giftHref);
    await expect(page.getByRole("heading", { name: "In-kind gift" })).toBeVisible();
    await expect(page.getByText(`Donor: E2E ${lastName}`)).toBeVisible();
    await expect(page.getByText(`Bucket: ${bucketName}`)).toBeVisible();
    await expect(page.getByText(/^Loaded .* as donation:/)).toBeVisible();
    await noProblems(watch, "open the gift page");

    await expect(page.getByText("Capital review", { exact: true })).toBeVisible();
    await expect(page.getByRole("switch", { name: description })).not.toBeChecked();
    await page.getByRole("button", { name: "Save designation" }).click();
    await expect(page.getByText("Capital designation saved")).toBeVisible();
    await expect(page.getByText("Capital review", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: description })).toContainText("Not capital");
    await expect(page.getByText(/Capital designation set$/)).toBeVisible();
    await noProblems(watch, "designate the gift's line on its page");
    await context.close();
  });

  test("the inventory manager records gifts but is sent away from finance's queue", async ({ browser }) => {
    const { context } = await signIn(browser, INVENTORY_MANAGER);
    const page = await context.newPage();
    await page.goto(QUEUE_PAGE);
    await expect(page).not.toHaveURL((url) => url.pathname === QUEUE_PAGE);
    await expect(page.getByRole("heading", { name: "In-kind queue" })).toHaveCount(0);
    await context.close();
  });

  test("a plain member is sent away from the in-kind pages", async ({ browser }) => {
    const { context } = await signIn(browser, MEMBER);
    const page = await context.newPage();
    for (const path of [RECORD_PAGE, QUEUE_PAGE]) {
      await page.goto(path);
      await expect(page, path).not.toHaveURL((url) => url.pathname === path);
    }
    await context.close();
  });
});
