/**
 * Programs in the browser: the Board creating one, families claiming, paying and asking for a
 * scholarship, the leader's roster and attendance, and the Board's removals.
 * Every test makes its own program and families, so a rerun on the same
 * stack starts clean. The local dev mock pays the checkout in place of Shopify.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { loginAs } from "../flow-tests/helpers";
import { addYouth, asViewer, mintFamily } from "./support/families";
import { persona } from "./support/kiosk";
import { adultFamily, claim, inDays, LEADER, newProgram, newSession, paidYouth, PROGRAM_DATES } from "./support/programs";
import { BOARD, FINANCE, recheckWindow, send, type Undo } from "./support/seedState";

const REASON = "The family moved away.";

const dialog = (page: Page) => page.getByRole("dialog");
const card = (page: Page, text: string): Locator => page.locator(".mantine-Card-root").filter({ hasText: text });
/** The innermost card naming `name`: on the roster tab, that person's place. */
const place = (page: Page, name: string): Locator => card(page, name).last();
const rowActions = (page: Page, name: string): Locator => page.getByRole("button", { name: `Actions for ${name}`, exact: true });

/** Opens the Remove dialog from the person's row menu. */
async function openRemove(page: Page, name: string): Promise<void> {
  await rowActions(page, name).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
}

async function programPage(page: Page, id: number): Promise<void> {
  await page.goto(`/programs/${id}`);
  await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
}

async function roster(page: Page, id: number): Promise<void> {
  await page.goto(`/program-ops/programs/${id}`);
  await page.getByRole("tab", { name: "Roster" }).click();
  await expect(page.getByRole("heading", { name: /^Active Participants/ })).toBeVisible();
}

/** Opens the household picker from the program page and ticks the member. */
async function pickMember(page: Page, button: string, member: string): Promise<void> {
  await page.getByRole("button", { name: button, exact: true }).click();
  await page.getByRole("checkbox", { name: member }).check();
}

async function sendScholarshipRequest(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Request a scholarship or payment plan/ }).click();
  await dialog(page).getByRole("radio", { name: "Scholarship" }).check();
  await dialog(page).getByRole("button", { name: "Send request" }).click();
}

async function requestScholarship(page: Page): Promise<void> {
  await sendScholarshipRequest(page);
  await expect(page.getByText(/^Requested!/)).toBeVisible();
}

async function myPrograms(page: Page, program: string): Promise<Locator> {
  await page.goto("/my-activities/programs");
  await expect(page.getByRole("heading", { name: "My Programs" })).toBeVisible();
  return card(page, program);
}

/** Answers the age step, which stands in place of every page until it is saved. */
async function giveAge(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Your date of birth" })).toBeVisible();
  await page.getByLabel("I am over 25").check();
  await page.getByRole("button", { name: "Save & continue" }).click();
}

/** The Board's audit trail for one person's rows; a place's entries are keyed by the person. */
async function auditOf(page: Page, personId: number): Promise<Locator> {
  await page.goto("/system-status/audit-log");
  await page.getByLabel("Entity #").fill(String(personId));
  const rows = page.getByRole("row").filter({ hasText: `ProgramParticipant #${personId}` });
  await expect(rows.first()).toBeVisible();
  return rows;
}

test.describe("programs in the browser", () => {
  // The fresh seed sets no background-check interval, and no leader is named without one.
  let restoreWindow: Undo;
  test.beforeAll(async () => { restoreWindow = await recheckWindow(27); });
  test.afterAll(async () => { await restoreWindow(); });

  test("P1: the Board creates a program", async ({ browser }) => {
    const name = `Browser Program ${Date.now()}`;
    const leader = LEADER;

    await asViewer(browser, BOARD, async (page) => {
      await page.goto("/program-ops/new");
      await page.getByLabel("Program Name").fill(name);
      await page.getByLabel("Program Leader").fill(leader);
      await page.getByText(leader, { exact: true }).click();
      await page.getByLabel("Start Date").fill(PROGRAM_DATES.startAt);
      await page.getByLabel("End Date").fill(PROGRAM_DATES.endAt);
      await page.getByLabel("This is a free program").uncheck();
      await page.getByLabel("Treehouse Member Price ($)").fill("40");
      await page.getByLabel("Full Price ($)").fill("50");
      await page.getByLabel("Max Participants").fill("2");
      await page.getByRole("button", { name: "Create Program" }).click();
      await expect(page).toHaveURL(/\/program-ops\/programs\/\d+$/);
      await expect(page.getByRole("heading", { name })).toBeVisible();

      await page.goto("/program-ops/programs");
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toContainText("0/2");
      await expect(row.getByRole("link", { name: "View →" })).toBeVisible();

      await page.goto("/programs");
      const listed = card(page, name);
      await expect(listed).toContainText("0/2");
      await expect(listed).toContainText("Enrolled");
    });
  });

  test("P2: a family claims a seat and pays", async ({ browser }) => {
    const program = await newProgram();
    const email = await adultFamily();
    const youth = await addYouth(email);
    await claim(email, program.id, [youth.id]);

    await asViewer(browser, email, async (page) => {
      await programPage(page, program.id);
      await expect(page.getByText(`${youth.name} — Enrolled, not paid yet`)).toBeVisible();
      await pickMember(page, "Continue enrollment", youth.name);
      await page.getByRole("button", { name: "Pay on Shopify" }).click();
      await expect(page.getByText("Payment mocked (local) — enrollment activated.")).toBeVisible();
      await expect(page.getByText(`${youth.name} — Enrolled`, { exact: true })).toBeVisible();
    });

    await asViewer(browser, program.leader, async (page) => {
      await roster(page, program.id);
      await expect(page.getByRole("heading", { name: "Active Participants (1)" })).toBeVisible();
      await expect(place(page, youth.name)).toBeVisible();
    });
  });

  test("P3: a denied scholarship cannot be asked again, and the family can still pay", async ({ browser }) => {
    const program = await newProgram();
    const email = await adultFamily();
    const youth = await addYouth(email);
    const request = (page: Page) => page.getByRole("row").filter({ hasText: youth.name });
    const refused = /was not approved, so it can't be sent again\. You can still pay for the place\./;

    await asViewer(browser, email, async (page) => {
      await programPage(page, program.id);
      await pickMember(page, "Enroll", youth.name);
      await requestScholarship(page);
      await expect(await myPrograms(page, program.name)).toContainText("Awaiting finance approval");
    });

    await asViewer(browser, FINANCE, async (page) => {
      await page.goto("/finance-ops/payment-plan");
      await request(page).getByRole("button", { name: "Refuse" }).click();
      await dialog(page).getByRole("button", { name: "Refuse" }).click();
      await expect(page.getByText("Scholarship / payment plan refused.")).toBeVisible();
      await expect(request(page)).toHaveCount(0);
    });

    await asViewer(browser, email, async (page) => {
      const enrolled = await myPrograms(page, program.name);
      await expect(enrolled).toContainText("Not paid yet");
      await expect(enrolled.getByRole("link", { name: "Pay now" })).toBeVisible();

      await programPage(page, program.id);
      await expect(page.getByText(/Capacity:\s*1\/2/)).toBeVisible();
      await pickMember(page, "Continue enrollment", youth.name);
      await sendScholarshipRequest(page);
      await expect(page.getByRole("alert").filter({ hasText: refused })).toBeVisible();

      await page.getByRole("button", { name: "Pay on Shopify" }).click();
      await expect(page.getByText("Payment mocked (local) — enrollment activated.")).toBeVisible();
      await expect(page.getByText(`${youth.name} — Enrolled`, { exact: true })).toBeVisible();
    }, refused);
  });

  test("P4: a program leader cannot add participants; the Board can", async ({ browser }) => {
    const program = await newProgram();

    await asViewer(browser, program.leader, async (page) => {
      await roster(page, program.id);
      await expect(page.getByText(/Only the Board or Finance enroll participants here/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Enroll", exact: true })).toHaveCount(0);
    });

    await asViewer(browser, BOARD, async (page) => {
      await roster(page, program.id);
      await expect(page.getByRole("button", { name: "Enroll", exact: true })).toBeVisible();
    });
  });

  test("P5: only the Board removes a paid place, with a reason", async ({ browser }) => {
    const program = await newProgram();
    const { youth } = await paidYouth(program.id);

    await asViewer(browser, program.leader, async (page) => {
      await roster(page, program.id);
      await expect(place(page, youth.name)).toBeVisible();
      await expect(rowActions(page, youth.name)).toHaveCount(0);
    });

    await asViewer(browser, BOARD, async (page) => {
      await roster(page, program.id);
      await openRemove(page, youth.name);
      const withdraw = dialog(page).getByRole("button", { name: "Withdrew: keep history" });
      await expect(withdraw).toBeDisabled();
      await expect(dialog(page).getByRole("button", { name: "Never took part: remove" })).toBeDisabled();
      await dialog(page).getByLabel("Reason").fill(REASON);
      await withdraw.click();
      await expect(page.getByRole("heading", { name: "Active Participants (0)" })).toBeVisible();

      const audit = await auditOf(page, youth.id);
      await expect(audit.filter({ hasText: "WITHDRAWN" })).toContainText(REASON);
    });
  });

  test("P6: withdraw keeps the place as history, remove deletes it", async ({ browser }) => {
    const program = await newProgram();
    const { youth: withdrawn } = await paidYouth(program.id);
    const { youth: removed } = await paidYouth(program.id);

    await asViewer(browser, BOARD, async (page) => {
      await roster(page, program.id);
      await expect(page.getByRole("heading", { name: "Active Participants (2)" })).toBeVisible();
      for (const [youth, act] of [[withdrawn, "Withdrew: keep history"], [removed, "Never took part: remove"]] as const) {
        await openRemove(page, youth.name);
        await dialog(page).getByLabel("Reason").fill(REASON);
        await dialog(page).getByRole("button", { name: act }).click();
        await expect(place(page, youth.name)).toHaveCount(0);
      }
      await expect(page.getByRole("heading", { name: "Active Participants (0)" })).toBeVisible();

      await programPage(page, program.id);
      await expect(page.getByText(/Capacity:\s*0\/2/)).toBeVisible();

      const kept = await auditOf(page, withdrawn.id);
      await expect(kept.filter({ hasText: "WITHDRAWN" })).toContainText("EDIT");
      await expect(kept.filter({ hasText: "DELETE" })).toHaveCount(0);
      await expect((await auditOf(page, removed.id)).filter({ hasText: "DELETE" })).toHaveCount(1);
    });
  });

  test("P7: a full program refuses new claims; the Board can comp", async ({ browser }) => {
    const program = await newProgram();
    await paidYouth(program.id);
    await paidYouth(program.id);
    const email = await adultFamily();
    const youth = await addYouth(email);
    const full = "Program has reached maximum capacity.";

    await asViewer(browser, email, async (page) => {
      await programPage(page, program.id);
      await expect(page.getByText(/Capacity:\s*2\/2/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Enrollment Closed (Full)" })).toBeDisabled();
    });
    await expect(claim(email, program.id, [youth.id])).rejects.toThrow(full);

    await asViewer(browser, BOARD, async (page) => {
      await roster(page, program.id);
      await page.getByLabel("Assign Participant").fill(youth.name);
      await page.getByText(youth.name, { exact: true }).click();
      await page.getByRole("button", { name: "Enroll", exact: true }).click();
      await dialog(page).getByRole("radio", { name: "No payment (comp)" }).check();
      await dialog(page).getByRole("button", { name: "Enroll", exact: true }).click();
      const question = page.getByRole("dialog", { name: `Add ${youth.name} anyway?` });
      await expect(question.getByText(full)).toBeVisible();
      await question.getByRole("button", { name: "Add anyway" }).click();
      await expect(page.getByRole("heading", { name: "Active Participants (3)" })).toBeVisible();
      await expect(place(page, youth.name)).toBeVisible();
    });
  });

  test("P8: a leader marks attendance", async ({ browser }) => {
    const program = await newProgram();
    const { email, youth } = await paidYouth(program.id);
    const session = await newSession(program.id, -90, -30);
    const upcoming = await newSession(program.id, 24 * 60, 25 * 60);
    const visit = (page: Page) => page.getByRole("row").filter({ hasText: youth.name }).filter({ hasText: session.name });

    const mark = async (page: Page, status: "Present" | "Absent") => {
      // The RSVP list below lists the youth too; the marks live in the attendance card.
      const tracking = card(page, "Attendance Tracking").last();
      const row = tracking.getByRole("row").filter({ hasText: youth.name });
      await row.getByRole("button", { name: "Manual Edit" }).click();
      await dialog(page).getByRole("textbox", { name: "Status" }).click();
      await page.getByRole("option", { name: status }).click();
      await dialog(page).getByRole("button", { name: "Save" }).click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(row).toContainText(status === "Present" ? "Arrived:" : "Absent");
    };
    const household = async (page: Page) => {
      await page.goto("/attendance/household");
      await expect(page.getByRole("heading", { name: "Household Check-ins" })).toBeVisible();
    };

    await asViewer(browser, program.leader, async (page) => {
      await page.goto(`/program-ops/sessions/${session.id}`);
      await mark(page, "Present");
    });
    await asViewer(browser, email, async (page) => {
      await household(page);
      await expect(visit(page)).toBeVisible();
    });

    await asViewer(browser, program.leader, async (page) => {
      await page.goto(`/program-ops/sessions/${session.id}`);
      await mark(page, "Absent");

      await page.goto(`/program-ops/sessions/${upcoming.id}`);
      await expect(page.getByRole("heading", { name: upcoming.name })).toBeVisible();
      await expect(page.getByRole("button", { name: "Manual Edit" })).toHaveCount(0);
    });
    await asViewer(browser, email, async (page) => {
      await household(page);
      await expect(visit(page)).toHaveCount(0);
    });
  });

  test("P9: the off-sale date closes enrollment at once", async ({ browser }) => {
    const program = await newProgram();
    const email = await adultFamily();
    const youth = await addYouth(email);
    const ended = "Sales for this program have ended.";

    await asViewer(browser, BOARD, async (page) => {
      await page.goto(`/program-ops/programs/${program.id}`);
      await page.getByLabel("Off-Sale Date").fill(inDays(-1));
      await page.getByRole("button", { name: "Save Settings" }).click();
      await expect(page.getByText("Saved.")).toBeVisible();
    });

    await asViewer(browser, email, async (page) => {
      await programPage(page, program.id);
      await expect(page.getByRole("button", { name: "Enrollment Closed (Sales ended)" })).toBeDisabled();
    });
    await expect(claim(email, program.id, [youth.id])).rejects.toThrow(ended);
  });

  test("P10: an approved scholarship enrolls the youth without payment", async ({ browser }) => {
    const program = await newProgram();
    const email = await adultFamily();
    const youth = await addYouth(email);
    const request = (page: Page) => page.getByRole("row").filter({ hasText: youth.name });

    await asViewer(browser, email, async (page) => {
      await programPage(page, program.id);
      await pickMember(page, "Enroll", youth.name);
      await requestScholarship(page);
      await expect(await myPrograms(page, program.name)).toContainText("Awaiting finance approval");
    });

    await asViewer(browser, FINANCE, async (page) => {
      await page.goto("/finance-ops/payment-plan");
      await request(page).getByRole("button", { name: "Approve & Mark Active" }).click();
      await dialog(page).getByRole("button", { name: "Approve & Mark Active" }).click();
      await expect(page.getByText("Scholarship / payment plan approved.")).toBeVisible();
    });

    await asViewer(browser, email, async (page) => {
      const enrolled = await myPrograms(page, program.name);
      await expect(enrolled).not.toContainText("Not paid yet");
      await expect(enrolled).not.toContainText("Awaiting finance approval");
      await programPage(page, program.id);
      await expect(page.getByText(`${youth.name} — Enrolled`, { exact: true })).toBeVisible();
    });
  });

  test("P11: a signed-out visitor signs in before any enrollment form, and lands back on the program", async ({ browser }) => {
    const program = await newProgram();
    const context = await browser.newContext();
    // The flow stack's database never pauses; a slow wake probe would hard-reload the page mid-test.
    await context.route("**/api/health/db", (route) => route.fulfill({ json: { ok: true } }));
    const page = await context.newPage();
    // With no field to type an email in, neither page can answer whether one has an account.
    const asksNothing = async () => {
      await expect(page.getByRole("textbox")).toHaveCount(0);
      await expect(page.getByRole("checkbox")).toHaveCount(0);
    };

    await programPage(page, program.id);
    await asksNothing();
    await page.getByRole("button", { name: "Sign in to enroll" }).click();

    await expect(page).toHaveURL((url) => url.pathname === "/signin");
    const newRegistrant = page.getByRole("button", { name: /New registrant/ });
    await expect(newRegistrant).toBeVisible();
    await asksNothing();
    await newRegistrant.click();

    await expect(page).toHaveURL((url) => url.pathname === `/programs/${program.id}`);
    await giveAge(page);
    await expect(page.locator("h1").filter({ hasText: program.name })).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname === `/programs/${program.id}`);
    await context.close();
  });

  test("P12: an adult with no age on file gives it first, then enrolls themself", async ({ browser }) => {
    const program = await newProgram();
    const email = await mintFamily();
    const { name } = await persona(email);
    const contact = { phone: "555-123-4567", emergencyContactName: "Pat Outside", emergencyContactPhone: "555-987-6543" };
    expect((await send(await loginAs(email), "POST", "/api/profile/onboarding", contact)).status).toBe(200);

    await asViewer(browser, email, async (page) => {
      await page.goto(`/programs/${program.id}`);
      await expect(page.getByRole("heading", { name: "Your date of birth" })).toBeVisible();
      await expect(page.getByRole("heading", { name: program.name })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Enroll", exact: true })).toHaveCount(0);
      await giveAge(page);

      await expect(page.getByRole("heading", { name: program.name })).toBeVisible();
      await pickMember(page, "Enroll", name);
      await page.getByRole("button", { name: "Pay on Shopify" }).click();
      await expect(page.getByText("Payment mocked (local) — enrollment activated.")).toBeVisible();
      await expect(page.getByText(`${name} — Enrolled`, { exact: true })).toBeVisible();
    });
  });
});
