/**
 * Expense: the persona matrix over all 46 routes (anonymous, plain member, bucket
 * approver, Board, FINANCE), field stripping on the approver view, one FINANCE journey and one
 * approver sign-off journey. Real HTTP against the running dev server and the seeded expense DB
 * (docker-compose.flow.yml + packages/expense/prisma/seed.ts).
 *
 * The expense seed names checkin ids from a fresh baseline: bucket 2 is the first program's
 * ("Woodworking 101"), and person 10 (tool.certifier) submitted every seeded expense. The
 * approver is inventory.manager, made that bucket's owner for this suite and cleared after.
 */
import { loginAs, api, accountOfType, type Session } from "./helpers";

// The first test to touch each of the 46 routes waits on the dev server compiling it.
jest.setTimeout(120_000);

const FINANCE = "finance@example.com";
const BOARD = "boardmember@example.com";
const APPROVER = "inventory.manager@example.com";
const PLAIN = "parent.family@example.com";
const SUBMITTER = "tool.certifier@example.com";
const REIMBURSEE = "member.pricing@example.com"; // an adult by date of birth
const MINOR = "child.family@example.com";
const PROGRAM = "Woodworking 101";

const PROGRAM_EXPENSE = "seed-expense-program";
const UNASSIGNED_EXPENSE = "seed-expense-unassigned";
const HELD_EXPENSE = "seed-expense-held";
const REIMBURSEMENT_EXPENSE = "seed-expense-reimbursement";

type Gate = "approver" | "signoff" | "financeOrBoard" | "finance";
type Route = [method: string, path: string, gate: Gate, body?: unknown];

const E = `/api/expense/expenses/${PROGRAM_EXPENSE}`;
// Every registered route, with concrete ids. Writes carry bodies that fail validation or
// target nothing, so the matrix checks admission without changing seeded state.
const ROUTES: Route[] = [
  ["GET", "/api/expense/expenses", "approver"],
  ["GET", "/api/expense/expenses/count", "approver"],
  ["GET", E, "approver"],
  ["GET", `${E}/line-item-approvals`, "approver"],
  ["POST", `${E}/line-item-approvals/0/approve`, "approver", {}],
  ["POST", `${E}/line-item-approvals/0/raise-exception`, "approver", {}],
  ["GET", `${E}/signoffs`, "approver"],
  ["POST", `${E}/line-items/0/signoffs`, "signoff", {}],
  ["GET", "/api/expense/queue?view=all", "approver"],
  ["GET", "/api/expense/counts", "approver"],
  ["GET", "/api/expense/account-mapping", "financeOrBoard"],
  ["GET", "/api/expense/account-mapping/catalog", "financeOrBoard"],
  ["GET", "/api/expense/qb-accounts", "financeOrBoard"],
  ["GET", "/api/expense/local-owners", "financeOrBoard"],
  ["GET", "/api/expense/ownership-map", "financeOrBoard"],
  ["GET", "/api/expense/provisional-items", "financeOrBoard"],
  ["GET", "/api/expense/expense-events", "financeOrBoard"],
  ["GET", "/api/expense/expense-events/count", "financeOrBoard"],
  ["GET", "/api/expense/received-expense-payloads", "financeOrBoard"],
  ["GET", "/api/expense/qb-exclusions", "financeOrBoard"],
  ["GET", "/api/expense/org-settings", "financeOrBoard"],
  ["PUT", "/api/expense/org-settings", "financeOrBoard", { unknownField: 1 }],
  ["GET", "/api/expense/finance-queue?tab=expenses", "financeOrBoard"],
  ["GET", "/api/expense/finance-queue/counts", "financeOrBoard"],
  ["POST", "/api/expense/flags/0/check-off", "financeOrBoard", {}],
  ["POST", `${E}/line-item-approvals/0/reject`, "finance", {}],
  ["POST", `${E}/line-item-approvals/0/assign-owner`, "finance", {}],
  ["POST", `${E}/line-item-approvals/0/finance-assign`, "finance", {}],
  ["POST", `${E}/capital-review/submit`, "finance", {}],
  ["POST", `${E}/set-depreciation-cycle/submit`, "finance", {}],
  ["PUT", `${E}/reimbursee`, "finance", {}],
  ["PUT", `/api/expense/expense-holds/${HELD_EXPENSE}/line-items/0/account`, "finance", {}],
  ["POST", "/api/expense/expense-holds/no-such-expense/resubmit", "finance", {}],
  ["POST", "/api/expense/account-mapping", "finance", {}],
  ["PUT", "/api/expense/account-mapping/0", "finance", {}],
  ["DELETE", "/api/expense/account-mapping/0", "finance"],
  ["POST", "/api/expense/qb-accounts", "finance", {}],
  ["PUT", "/api/expense/qb-accounts/0", "finance", {}],
  ["DELETE", "/api/expense/qb-accounts/0", "finance"],
  ["PUT", "/api/expense/ownership-map", "finance", {}],
  ["POST", "/api/expense/capital-assets/seed", "finance", []],
  ["GET", `${E}/qb-candidates`, "finance"],
  ["POST", `${E}/qb-match`, "finance", {}],
  ["POST", "/api/expense/qb-exclusions", "finance", {}],
];

const send = (s: Session | null, method: string, path: string, body?: unknown) =>
  api(s, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const denied = (status: number) => status === 401 || status === 403;

type BucketRow = { id: number; name: string };
type ExpenseRow = { id: string; submitterId?: number; state: string; vendorName: string | null };
type Approval = { id: number; lineItemId: number; budgetOwnerId: number | null; status: string };
type SignoffStatus = { lineItemId: number; filled: string[]; missing: string[] };

let bucketId: number;

async function setOwner(board: Session, personId: number | null): Promise<void> {
  const res = await send(board, "PUT", `/api/budget-owners/${bucketId}/owner`, { personId, acknowledgeCheck: true });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  expect((await loginAs(SUBMITTER)).personaId).toBe(10); // the seed's submitter id
  const board = await loginAs(BOARD);
  const buckets = await api<BucketRow[]>(board, "/api/budget-owners");
  const bucket = buckets.json.find((b) => b.name === PROGRAM);
  expect(bucket).toBeDefined();
  bucketId = bucket!.id;
  await setOwner(board, (await loginAs(APPROVER)).personaId);
});

afterAll(async () => {
  await setOwner(await loginAs(BOARD), null);
});

describe("expense — persona matrix", () => {
  it("rejects every route without a session", async () => {
    for (const [method, path, , body] of ROUTES) {
      const { status } = await send(null, method, path, body);
      expect([method, path, denied(status)]).toEqual([method, path, true]);
    }
  });

  it("denies every route to a plain member", async () => {
    const member = await loginAs(PLAIN);
    for (const [method, path, , body] of ROUTES) {
      expect([method, path, (await send(member, method, path, body)).status]).toEqual([method, path, 403]);
    }
  });

  it("admits a bucket approver to the approver routes and sign-off only", async () => {
    const approver = await loginAs(APPROVER);
    for (const [method, path, gate, body] of ROUTES) {
      const { status } = await send(approver, method, path, body);
      const admitted = gate === "approver" || gate === "signoff";
      expect([method, path, denied(status)]).toEqual([method, path, !admitted]);
      if (admitted && method === "GET") expect([path, status]).toEqual([path, 200]);
    }
  });

  it("admits Board everywhere except the FINANCE-only routes", async () => {
    const board = await loginAs(BOARD);
    for (const [method, path, gate, body] of ROUTES) {
      const { status } = await send(board, method, path, body);
      expect([method, path, denied(status)]).toEqual([method, path, gate === "finance"]);
      if (gate !== "finance" && method === "GET") expect([path, status]).toEqual([path, 200]);
    }
  });

  it("admits FINANCE everywhere", async () => {
    const finance = await loginAs(FINANCE);
    for (const [method, path, , body] of ROUTES) {
      const { status } = await send(finance, method, path, body);
      expect([method, path, denied(status)]).toEqual([method, path, false]);
      // A GET naming line 0 is admitted and then finds nothing; QuickBooks is off here, so candidates answer 503.
      if (method === "GET" && !path.includes("/0/")) expect([path, status]).toEqual([path, path.endsWith("/qb-candidates") ? 503 : 200]);
    }
  });
});

describe("expense — field stripping", () => {
  it("serves an approver internal fields only, FINANCE the submitter too", async () => {
    const approver = await loginAs(APPROVER);
    const finance = await loginAs(FINANCE);
    const asApprover = await api<{ Expense: ExpenseRow; ExpenseQueueReason: unknown[] }>(approver, E);
    const asFinance = await api<{ Expense: ExpenseRow }>(finance, E);
    expect(asApprover.status).toBe(200);
    expect(asApprover.json.Expense.vendorName).toBe("TEST-Lumber Co");
    expect(asApprover.json.Expense.submitterId).toBeUndefined();
    expect(asApprover.json.ExpenseQueueReason).toEqual([]);
    expect(asFinance.json.Expense.submitterId).toBe(10);
  });

  it("confines an approver's list to their bucket's expenses", async () => {
    const approver = await loginAs(APPROVER);
    const { json } = await api<{ Expense: ExpenseRow[] }>(approver, "/api/expense/expenses");
    expect(json.Expense.map((e) => e.id)).toEqual([PROGRAM_EXPENSE]);
    expect((await api(approver, `/api/expense/expenses/${HELD_EXPENSE}`)).status).toBe(404);
  });
});

describe("expense — approver sign-off journey", () => {
  it("approves the program line, which is the program approver's sign-off, then FINANCE signs as Treasurer", async () => {
    const approver = await loginAs(APPROVER);
    const counts = await api<Record<string, number>>(approver, "/api/expense/counts");
    expect(counts.json.owner_approval).toBe(1);

    const approvals = await api<{ LineItemOwnerApproval: Approval[] }>(approver, `${E}/line-item-approvals`);
    const [line] = approvals.json.LineItemOwnerApproval;
    expect(line.status).toBe("pending");

    // The Treasurer signs only after the line is approved.
    const finance = await loginAs(FINANCE);
    expect((await send(finance, "POST", `${E}/line-items/${line.lineItemId}/signoffs`, { seat: "TREASURER" })).status).toBe(403);

    const approved = await send(approver, "POST", `${E}/line-item-approvals/${line.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect((approved.json as Approval).status).toBe("approved");

    // There is no program-approver seat; a card charge takes no submitter seat; the approver never signs as Treasurer.
    expect((await send(approver, "POST", `${E}/line-items/${line.lineItemId}/signoffs`, { seat: "PROGRAM_APPROVER" })).status).toBe(400);
    expect((await send(approver, "POST", `${E}/line-items/${line.lineItemId}/signoffs`, { seat: "SUBMITTER" })).status).toBe(403);
    expect((await send(approver, "POST", `${E}/line-items/${line.lineItemId}/signoffs`, { seat: "TREASURER" })).status).toBe(403);

    // FINANCE fills the Treasurer seat; a card charge takes no submitter seat, so nothing is missing.
    expect((await send(finance, "POST", `${E}/line-items/${line.lineItemId}/signoffs`, { seat: "TREASURER" })).status).toBe(200);
    const status = await api<SignoffStatus[]>(approver, `${E}/signoffs`);
    expect(status.json[0]).toMatchObject({ filled: ["TREASURER"], missing: [] });
    expect((await api(approver, "/programs-i-lead/expense-approvals")).status).toBe(200);
  });
});

describe("expense — FINANCE journey", () => {
  it("edits settings, curates mapping and buckets, works holds and flags, and sets a reimbursee", async () => {
    const f = await loginAs(FINANCE);
    const stamp = Date.now();

    // Settings: FINANCE tightens a threshold; loosening it past the policy value is the Board's.
    expect((await send(f, "PUT", "/api/expense/org-settings", { boardReviewTotalCents: 250_000 })).status).toBe(403);
    const settings = await send(f, "PUT", "/api/expense/org-settings", { boardReviewTotalCents: 150_000 });
    expect(settings.status).toBe(200);
    expect(settings.json).toMatchObject({ boardReviewTotalCents: 150_000 });
    expect((await send(f, "PUT", "/api/expense/org-settings", { boardReviewTotalCents: -1 })).status).toBe(400);

    // QuickBooks accounts and an account-mapping rule: create, edit, delete. A Bank account is
    // refused, and a rule takes a Fixed Asset account only when it says it's capital.
    const [bank, expense, otherExpense, fixedAsset] = await Promise.all(["Bank", "Expense", "Other Expense", "Fixed Asset"].map((t) => accountOfType(f, t)));
    expect((await send(f, "POST", "/api/expense/qb-accounts", { name: `Checking ${stamp}`, qbAccount: bank })).status).toBe(400);
    const account = await send(f, "POST", "/api/expense/qb-accounts", { name: `Supplies ${stamp}`, qbAccount: expense });
    expect(account.status).toBe(200);
    const accountId = (account.json as { id: number }).id;
    expect((await send(f, "PUT", `/api/expense/qb-accounts/${accountId}`, { name: `Supplies ${stamp}`, qbAccount: otherExpense })).status).toBe(200);
    const rule = { category: "*", subcategory: "*", partNumber: "*", isDelayed: null, isCapital: null, qbAccount: expense };
    expect((await send(f, "POST", "/api/expense/account-mapping", { ...rule, qbAccount: fixedAsset })).status).toBe(400);
    expect((await send(f, "POST", "/api/expense/account-mapping", { ...rule, isCapital: true })).status).toBe(400);
    const mapping = await send(f, "POST", "/api/expense/account-mapping", rule);
    expect(mapping.status).toBe(200);
    const mappingId = (mapping.json as { id: number }).id;
    expect((await send(f, "PUT", `/api/expense/account-mapping/${mappingId}`, { ...rule, isCapital: false })).status).toBe(200);
    expect((await send(f, "DELETE", `/api/expense/account-mapping/${mappingId}`)).status).toBe(200);

    // Buckets come from checkin's BudgetOwner table; map a part to the org-level bucket.
    const buckets = await api<{ id: number; name: string }[]>(f, "/api/expense/local-owners");
    const facility = buckets.json.find((b) => b.name === "Facility")!;
    expect(facility).toBeDefined();
    const catalog = await api<Array<{ gtin13: string; name: string }>>(f, "/api/catalog/items?q=Power%20Distribution%20Hub");
    const part = catalog.json.find((i) => i.name === "Power Distribution Hub")!.gtin13;
    expect((await send(f, "PUT", "/api/expense/ownership-map", { gtin13: "0000000000017", budgetOwnerId: facility.id })).status).toBe(400);
    expect((await send(f, "PUT", "/api/expense/ownership-map", { gtin13: part, budgetOwnerId: facility.id })).status).toBe(200);

    // Assign the unassigned card-charge line to the org-level bucket: such a line takes no approval step, so the system approves it.
    const U = `/api/expense/expenses/${UNASSIGNED_EXPENSE}`;
    const [unassigned] = (await api<{ LineItemOwnerApproval: Approval[] }>(f, `${U}/line-item-approvals`)).json.LineItemOwnerApproval;
    const assigned = await send(f, "POST", `${U}/line-item-approvals/${unassigned.id}/assign-owner`, { budgetOwnerId: facility.id });
    expect(assigned.status).toBe(200);
    expect(assigned.json).toMatchObject({ budgetOwnerId: facility.id, status: "approved", decidedByUserId: null });

    // Finance queue: the unknown reimbursee and the unreviewed tax are reasons read from the expense.
    type QueueRow = { expenseId: string | null; reasons: { code: string }[] };
    const reasonsOf = async (id: string) =>
      ((await api<QueueRow[]>(f, "/api/expense/finance-queue?tab=expenses")).json.find((r) => r.expenseId === id)?.reasons ?? []).map((x) => x.code);
    expect(await reasonsOf(REIMBURSEMENT_EXPENSE)).toContain("REIMBURSEE_TO_NAME");
    expect(await reasonsOf(HELD_EXPENSE)).toContain("TAX_NOT_REVIEWED");
    expect((await api<{ expenses: { total: number } }>(f, "/api/expense/finance-queue/counts")).json.expenses.total).toBeGreaterThan(0);

    // Holds: set an account on the held line, then resubmit.
    const held = await api<{ Expense: { holds: { lineItemId: number }[] } }>(f, `/api/expense/expenses/${HELD_EXPENSE}`);
    const [hold] = held.json.Expense.holds;
    expect(hold).toBeDefined();
    const H = `/api/expense/expense-holds/${HELD_EXPENSE}`;
    expect((await send(f, "PUT", `${H}/line-items/${hold.lineItemId}/account`, { qbAccount: expense })).status).toBe(200);
    expect((await send(f, "POST", `${H}/resubmit`, {})).status).toBe(200);

    // Reimbursee: FINANCE names an adult other than the uploader, never itself or a minor, which clears the queue reason.
    const reimbursee = (await loginAs(REIMBURSEE)).personaId;
    const minor = (await loginAs(MINOR)).personaId;
    const R = `/api/expense/expenses/${REIMBURSEMENT_EXPENSE}/reimbursee`;
    expect((await send(f, "PUT", R, { personId: f.personaId })).status).toBe(403);
    expect((await send(f, "PUT", R, { personId: minor })).status).toBe(400);
    const set = await send(f, "PUT", R, { personId: reimbursee });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ reimburseePersonId: reimbursee });
    expect((await send(f, "PUT", R, { personId: reimbursee })).status).toBe(409);
    expect(await reasonsOf(REIMBURSEMENT_EXPENSE)).not.toContain("REIMBURSEE_TO_NAME");

    // Capital seed, then QuickBooks: exclusions record, and candidates answer "not connected" while QuickBooks is off.
    const seed = await send(f, "POST", "/api/expense/capital-assets/seed", [{ assetNumber: `ITFA${String(stamp).slice(-4)}`, description: "Seed saw" }]);
    expect(seed.status).toBe(200);
    expect(seed.json).toMatchObject({ created: 1, errors: 0 });
    expect((await send(f, "POST", "/api/expense/qb-exclusions", { qbTxnEntity: "Purchase", qbTxnId: `qb-${stamp}`, reason: "hand-booked" })).status).toBe(200);
    const candidates = await send(f, "GET", `/api/expense/expenses/${HELD_EXPENSE}/qb-candidates`);
    expect(candidates.status).toBe(503);
    expect(JSON.stringify(candidates.json)).toContain("QuickBooks is not connected");
  });

  it("server-renders an expense page (proves the library tsx transpiles)", async () => {
    const f = await loginAs(FINANCE);
    expect((await api(f, "/expense/expenses")).status).toBe(200);
    expect((await api(f, `/expense/expenses/${PROGRAM_EXPENSE}`)).status).toBe(200);
  });
});

describe("expense — held expense into the outbox", () => {
  type Held = { Expense: { state: string; qbMatchState: string; holds: { lineItemId: number; reason: string; status: string }[] } };
  type QueueRow = { expenseId: string | null; reasons: { code: string }[] };

  it("sets the held line's account, approves the tax, signs, and resubmits it to qb_complete with nothing left in the finance queue", async () => {
    const f = await loginAs(FINANCE);
    const board = await loginAs(BOARD);
    const HE = `/api/expense/expenses/${HELD_EXPENSE}`;
    const H = `/api/expense/expense-holds/${HELD_EXPENSE}`;
    const read = async () => (await api<Held>(f, HE)).json.Expense;
    const reasonsOf = async () => {
      const codes: string[] = [];
      for (const tab of ["expenses", "holds"]) {
        const row = (await api<QueueRow[]>(f, `/api/expense/finance-queue?tab=${tab}`)).json.find((r) => r.expenseId === HELD_EXPENSE);
        codes.push(...(row?.reasons ?? []).map((x) => x.code));
      }
      return codes;
    };

    const before = await read();
    expect(before.state).toBe("qb_on_hold");
    const [hold] = before.holds;
    expect(hold).toMatchObject({ reason: "NO_MATCH", status: "PENDING" });
    expect(await reasonsOf()).toEqual(expect.arrayContaining(["ACCOUNT_HOLD", "TAX_NOT_REVIEWED"]));

    expect((await send(f, "PUT", `${H}/line-items/${hold.lineItemId}/account`, { qbAccount: await accountOfType(f, "Expense") })).status).toBe(200);
    expect((await send(f, "POST", `${HE}/tax-approval`, { note: "Tax checked against the receipt" })).status).toBe(200);
    expect((await send(f, "POST", `${HE}/tax-approval`, {})).status).toBe(409);
    expect(await reasonsOf()).not.toContain("TAX_NOT_REVIEWED");

    // An unsigned line keeps the expense out of the outbox: a resubmit leaves it held.
    expect((await send(f, "POST", `${H}/resubmit`, {})).status).toBe(200);
    expect((await read()).state).toBe("qb_on_hold");

    const [line] = (await api<SignoffStatus[]>(f, `${HE}/signoffs`)).json;
    for (const seat of line.missing) {
      expect([seat, (await send(seat === "BOARD" ? board : f, "POST", `${HE}/line-items/${line.lineItemId}/signoffs`, { seat })).status]).toEqual([seat, 200]);
    }
    expect((await api<SignoffStatus[]>(f, `${HE}/signoffs`)).json[0].missing).toEqual([]);

    // QuickBooks is not connected here, so the outbox commit is as far as it goes.
    expect((await send(f, "POST", `${H}/resubmit`, {})).status).toBe(200);
    const after = await read();
    expect(after).toMatchObject({ state: "qb_complete", qbMatchState: "UNMATCHED" });
    expect(after.holds).toEqual([expect.objectContaining({ lineItemId: hold.lineItemId, status: "RESOLVED" })]);
    expect(await reasonsOf()).toEqual([]);
  });
});
