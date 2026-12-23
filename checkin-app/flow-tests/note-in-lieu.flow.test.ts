/**
 * A signed note in place of a lost receipt, from the upload form's request to the QuickBooks
 * outbox. A $50 reimbursement note is filed, signed by its purchaser, approved and signed by
 * finance, and is ready to post once the Board's decision is recorded, not before. An Everyday
 * card-charge note is ready once finance signs. Real HTTP against the running dev server.
 */
import { accountOfType, api, BASE, loginAs, newClassId, orgToday, readReceipt, type Session } from "./helpers";

const SUBMITTER = "inventory.manager@example.com";
const FINANCE = "finance@example.com";
const BOARD = "boardmember@example.com";
const APPROVER = "keyholder1@example.com";

const LOST = "Lost on the way home";
const CASH_STATEMENT =
  "I paid for these items for the organization. The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. I haven't been repaid for this purchase, and I haven't submitted it another way.";
const CARD_STATEMENT =
  "I made this purchase for the organization with its card. The details above are true to the best of my knowledge. I don't have a receipt, for the reason given. I haven't submitted it another way.";

type Receipt = { id: string; state: string; noteReason?: string | null; notePaymentType?: string | null; reviewedAt?: string | null };
type Received = { id: number; receiptId: string };
type Detail = { ReceivedReceiptLineStatus: Array<{ id: number }> };
type Approval = { id: number; lineItemId: number; status: string };
type ExpenseRead = { Expense: { state: string; qbMatchState: string; holds: { lineItemId: number; status: string }[] } };
type SignoffStatus = { lineItemId: number; missing: string[] };

// The first test to touch each route waits on the dev server compiling it.
jest.setTimeout(120_000);

const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const send = <T = unknown>(s: Session, method: string, path: string, body?: unknown) =>
  api<T>(s, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = <T = unknown>(s: Session, path: string, body: unknown = {}) => send<T>(s, "POST", path, body);

let submitter: Session;
let finance: Session;
let board: Session;
let approver: Session;
let bucketId: number | undefined;
let today: string;
let purchaser: string;

beforeAll(async () => {
  [submitter, finance, board, approver, today] = await Promise.all([loginAs(SUBMITTER), loginAs(FINANCE), loginAs(BOARD), loginAs(APPROVER), orgToday()]);
  purchaser = (await api<{ profile: { name: string } }>(submitter, "/api/profile")).json.profile.name;
  const bucket = await post<{ id: number }>(finance, "/api/budget-owners", { name: `Notes ${stamp}`, quickBooksClassId: newClassId() });
  expect(bucket.status).toBe(200);
  bucketId = bucket.json.id;
  expect((await send(board, "PUT", `/api/budget-owners/${bucketId}/owner`, { personId: approver.personaId, acknowledgeCheck: true })).status).toBe(200);
});

afterAll(async () => {
  if (bucketId !== undefined) await send(board, "PUT", `/api/budget-owners/${bucketId}/owner`, { personId: null });
});

/** Files a one-line note as the upload form does: details and a reason, and no file. */
async function fileNote(retailer: string, dollars: number, over: Record<string, unknown> = {}) {
  const form = new FormData();
  form.append("data", JSON.stringify({
    details: { retailer, receiptDate: today, receiptTotal: String(dollars), lineItems: [{ description: "Clamps", quantity: 1, unitPrice: dollars }] },
    noteReason: LOST,
    ...over,
  }));
  const req = new Request(BASE, { method: "POST", body: form });
  return api<Receipt>(submitter, "/api/receipts/upload", {
    method: "POST",
    body: await req.arrayBuffer(),
    headers: { "content-type": req.headers.get("content-type") ?? "" },
  });
}

const noteOf = (retailer: string, amount: string, paidWith: string, statement: string) =>
  [
    `Purchaser: ${purchaser}`,
    `Store: ${retailer}`,
    `Date: ${today}`,
    `Item: Clamps, 1 × ${amount} = ${amount}`,
    `Total: ${amount} USD`,
    `Paid with: ${paidWith}`,
    `Why there is no receipt: ${LOST}`,
    "",
    statement,
  ].join("\n");

/** Takes a signed note through receiving, its bucket's approval and capital review, to finance's signature. */
async function approve(expenseId: string): Promise<number> {
  const row = (await api<Received[]>(submitter, "/api/workflow-mapping/receipts")).json.find((r) => r.receiptId === expenseId)!;
  const [received] = (await api<Detail>(submitter, `/api/workflow-mapping/receipts/${row.id}`)).json.ReceivedReceiptLineStatus;
  expect((await post(submitter, `/api/workflow-mapping/receipts/${row.id}/lines/${received.id}/non-inventory`)).status).toBe(200);

  const E = `/api/expense/expenses/${expenseId}`;
  const [line] = (await api<{ LineItemOwnerApproval: Approval[] }>(finance, `${E}/line-item-approvals`)).json.LineItemOwnerApproval;
  expect((await post(finance, `${E}/line-item-approvals/${line.id}/assign-owner`, { budgetOwnerId: bucketId })).status).toBe(200);
  expect((await post(approver, `${E}/line-item-approvals/${line.id}/approve`)).status).toBe(200);
  // Capital thresholds left unset send every expense through capital review.
  if ((await expense(expenseId)).state === "capital_review") {
    expect((await post(finance, `${E}/capital-review/submit`, { lineItems: [{ lineItemId: line.lineItemId, isCapital: false }] })).status).toBe(200);
  }
  return line.lineItemId;
}

const expense = async (id: string) => (await api<ExpenseRead>(finance, `/api/expense/expenses/${id}`)).json.Expense;
const missing = async (id: string) => (await api<SignoffStatus[]>(finance, `/api/expense/expenses/${id}/signoffs`)).json[0].missing;
const sign = async (id: string, lineItemId: number, signer: Session, seat: string) =>
  expect([seat, (await post(signer, `/api/expense/expenses/${id}/line-items/${lineItemId}/signoffs`, { seat })).status]).toEqual([seat, 200]);

/** Gives a line held for its account one, and prepares the expense again. */
async function settleAccount(id: string, lineItemId: number): Promise<void> {
  if ((await expense(id)).state !== "qb_on_hold") return;
  const H = `/api/expense/expense-holds/${id}`;
  expect((await send(finance, "PUT", `${H}/line-items/${lineItemId}/account`, { qbAccount: await accountOfType(finance, "Expense") })).status).toBe(200);
  expect((await post(finance, `${H}/resubmit`)).status).toBe(200);
}

describe("a signed note in lieu of a receipt", () => {
  it("a $50 reimbursement note is ready to post once the Board's decision is recorded, not before", async () => {
    const retailer = `Yard sale ${stamp}`;
    const filed = await fileNote(retailer, 50, { needsReimbursement: true, notePaymentType: "cash" });
    expect(filed.status).toBe(200);
    expect(filed.json.state).toBe("submitter_review");
    const id = filed.json.id;
    expect((await readReceipt<Receipt>(submitter, id)).json).toMatchObject({ noteReason: LOST, notePaymentType: "cash", reviewedAt: null });
    expect((await api(submitter, `/api/receipts/${id}/file`)).status).toBe(404);

    // Only the note as it stands can be signed.
    const text = noteOf(retailer, "$50.00", "Cash", CASH_STATEMENT);
    expect((await post(submitter, `/api/receipts/${id}/submitter-confirm`, { signedText: text.replace("$50.00", "$40.00") })).status).toBe(409);
    const signed = await post<Receipt>(submitter, `/api/receipts/${id}/submitter-confirm`, { signedText: text });
    expect(signed.status).toBe(200);
    expect(signed.json.state).toBe("receipt_finalized");

    // Signing the note was the purchaser's sign-off on the expense, so the approval goes straight on.
    const lineItemId = await approve(id);
    await sign(id, lineItemId, finance, "TREASURER");
    if ((await missing(id)).includes("BOARD")) await sign(id, lineItemId, board, "BOARD");

    expect(await missing(id)).toEqual(["BOARD_APPROVAL"]);
    expect((await post(finance, `/api/expense/expense-holds/${id}/resubmit`)).status).toBe(200);
    expect((await expense(id)).state).toBe("qb_pending");

    // Finance signed as Treasurer, so a Board member records what the Board decided.
    expect((await post(board, `/api/expense/expenses/${id}/board-authorization`, { authorization: "Board vote: reimburse this purchase" })).status).toBe(200);
    expect(await missing(id)).toEqual([]);
    await settleAccount(id, lineItemId);
    // QuickBooks is not connected here, so the outbox commit is as far as it goes.
    expect(await expense(id)).toMatchObject({ state: "qb_complete", qbMatchState: "UNMATCHED" });
  });

  it("an Everyday card-charge note is ready to post once finance signs", async () => {
    const retailer = `Corner store ${stamp}`;
    const filed = await fileNote(retailer, 12);
    expect(filed.status).toBe(200);
    expect(filed.json.state).toBe("submitter_review");
    const id = filed.json.id;
    expect((await post<Receipt>(submitter, `/api/receipts/${id}/submitter-confirm`, { signedText: noteOf(retailer, "$12.00", "The organization's card", CARD_STATEMENT) })).json.state).toBe("receipt_finalized");

    const lineItemId = await approve(id);
    expect(await missing(id)).toEqual(["TREASURER"]);
    expect((await expense(id)).state).toBe("qb_pending");
    await sign(id, lineItemId, finance, "TREASURER");
    expect(await missing(id)).toEqual([]);
    await settleAccount(id, lineItemId);
    expect(await expense(id)).toMatchObject({ state: "qb_complete", qbMatchState: "UNMATCHED" });
  });

  it("refuses a file and a note together, and neither", async () => {
    const form = new FormData();
    form.append("file", new Blob([`both ${stamp}`], { type: "text/plain" }), "receipt.txt");
    form.append("data", JSON.stringify({ details: { retailer: "Both", receiptDate: today, receiptTotal: "5", lineItems: [{ description: "Tape", quantity: 1, unitPrice: 5 }] }, noteReason: LOST }));
    const both = new Request(BASE, { method: "POST", body: form });
    expect((await api(submitter, "/api/receipts/upload", { method: "POST", body: await both.arrayBuffer(), headers: { "content-type": both.headers.get("content-type") ?? "" } })).status).toBe(400);
    expect((await fileNote("Neither", 5, { noteReason: undefined })).status).toBe(400);
  });
});
