/**
 * The finance mail queue behind /receipts/mail: who may list held mail and assign, release or
 * discard an item, how each action refuses, and the journeys on the held mail the receipt seed
 * puts in the queue (packages/receipt/prisma/seed.ts), found by sender. Real HTTP against the
 * running dev server. Each journey acts on its own seeded item, and every refusal that reads an
 * item uses one no journey changes, so the tests' order does not matter.
 */
import { api, BASE, loginAs, readReceipt, type Session } from "./helpers";

const FINANCE = "finance@example.com";
const BOARD = "boardmember@example.com";
const SUBMITTER = "inventory.manager@example.com";
const MEMBER = "child.family@example.com";
// The local seed's submitter with a verified sign-in: finance assigns mail only to such a person.
const MAIL_SUBMITTER = "receipt.mail.submitter@example.com";

const TO_ASSIGN = "seed-mail-assign@example.org";
const TO_DISCARD = "seed-mail-discard@example.org";
// Deferred mail from the verified submitter, so a release makes it theirs.
const TO_RELEASE = MAIL_SUBMITTER;
// Never acted on, so a refusal checked against it does not depend on the journeys' order.
const STAYS_HELD = "seed-mail-unverified@example.org";

// An id no seeded or flow-made mail item reaches.
const MISSING = 2_000_000_000;

const ASSIGN_TO = { email: MAIL_SUBMITTER };
const RELEASE = { release: true };
const DISCARD = { reason: "Not a receipt" };

interface Receipt { id: string; uploadedByUserId: number }

interface MailItem {
  id: number;
  senderAddress: string;
  status: string;
  holdReason: string | null;
  dmarcVerdict: string | null;
  mimeType: string | null;
  receiptId: string | null;
}

const post = <T = unknown>(s: Session | null, path: string, body: unknown) => api<T>(s, path, { method: "POST", body: JSON.stringify(body) });
const assign = <T = unknown>(s: Session | null, id: number, body: unknown) => post<T>(s, `/api/receipts/mail-items/${id}/assign`, body);
const discard = <T = unknown>(s: Session | null, id: number, body: unknown) => post<T>(s, `/api/receipts/mail-items/${id}/discard`, body);
const held = async (s: Session) => (await api<MailItem[]>(s, "/api/receipts/mail-items")).json;

let finance: Session;
/** The queue as the run found it, before any journey acted on it. */
let seeded: Map<string, MailItem>;
const item = (sender: string): MailItem => {
  const found = seeded.get(sender);
  if (!found) throw new Error(`seeded mail item from ${sender} is not in the queue; the flow stack needs a fresh seed`);
  return found;
};

let mailSubmitter: Session;

/** The receipt is the mail submitter's: they read it as its uploader, and it is in their own list. */
async function expectTheirReceipt(receiptId: string) {
  const read = await readReceipt<Receipt>(mailSubmitter, receiptId);
  expect(read.status).toBe(200);
  expect(read.json.uploadedByUserId).toBe(mailSubmitter.personaId);
  expect((await api<Receipt[]>(mailSubmitter, "/api/receipts/mine")).json.map((r) => r.id)).toContain(receiptId);
}

beforeAll(async () => {
  finance = await loginAs(FINANCE);
  mailSubmitter = await loginAs(MAIL_SUBMITTER);
  seeded = new Map((await held(finance)).map((i) => [i.senderAddress, i]));
});

describe("who may work the mail queue", () => {
  it("refuses anyone signed out", async () => {
    const id = item(TO_ASSIGN).id;
    expect([401, 403]).toContain((await api(null, "/api/receipts/mail-items")).status);
    expect([401, 403]).toContain((await api(null, `/api/receipts/mail-items/${id}/file`)).status);
    expect([401, 403]).toContain((await assign(null, id, ASSIGN_TO)).status);
    expect([401, 403]).toContain((await assign(null, item(TO_RELEASE).id, RELEASE)).status);
    expect([401, 403]).toContain((await discard(null, item(TO_DISCARD).id, DISCARD)).status);
  });

  it.each([
    ["a receipt submitter", SUBMITTER],
    ["the Board", BOARD],
    ["a member", MEMBER],
  ])("refuses %s, who is not finance", async (_label, email) => {
    const s = await loginAs(email);
    const id = item(TO_ASSIGN).id;
    expect((await api(s, "/api/receipts/mail-items")).status).toBe(403);
    expect((await api(s, `/api/receipts/mail-items/${id}/file`)).status).toBe(403);
    expect((await assign(s, id, ASSIGN_TO)).status).toBe(403);
    expect((await assign(s, item(TO_RELEASE).id, RELEASE)).status).toBe(403);
    expect((await discard(s, item(TO_DISCARD).id, DISCARD)).status).toBe(403);
  });
});

describe("the held mail", () => {
  it("lists each seeded item with why it is held", () => {
    expect(item(TO_ASSIGN)).toMatchObject({ status: "held", holdReason: "not_a_submitter", dmarcVerdict: "pass", mimeType: "text/plain", receiptId: null });
    expect(item(TO_DISCARD)).toMatchObject({ status: "held", holdReason: "not_a_submitter", dmarcVerdict: "pass", receiptId: null });
    expect(item(STAYS_HELD)).toMatchObject({ status: "held", holdReason: "unverified_sender", dmarcVerdict: "fail", receiptId: null });
    expect(item(TO_RELEASE)).toMatchObject({ status: "deferred", receiptId: null });
  });

  it("serves finance a held item's file", async () => {
    const res = await fetch(`${BASE}/api/receipts/mail-items/${item(STAYS_HELD).id}/file`, {
      headers: { cookie: [...finance.jar].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toContain("TEST-Seed Hardware");
  });
});

describe("assign", () => {
  it.each([
    ["no assignee", {}],
    ["a blank email", { email: "  " }],
    ["an unknown field", { email: "pat@example.org", extra: true }],
    ["remember set to false", { email: "pat@example.org", remember: false }],
    ["release and an email together", { email: "pat@example.org", release: true }],
  ])("refuses %s", async (_label, body) => {
    expect((await assign(finance, item(TO_ASSIGN).id, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await assign(finance, MISSING, ASSIGN_TO)).status).toBe(404);
  });

  it("refuses an email that names no submitter, and leaves the item held", async () => {
    expect((await assign(finance, item(STAYS_HELD).id, { email: "nobody-here@example.org" })).status).toBe(404);
    expect((await held(finance)).find((i) => i.id === item(STAYS_HELD).id)).toMatchObject({ status: "held" });
  });

  it("refuses to remember the address of mail that failed the sender check", async () => {
    expect((await assign(finance, item(STAYS_HELD).id, { email: SUBMITTER, remember: true })).status).toBe(409);
  });

  it("assigns a held item to a submitter, who then has its receipt, and the item leaves the queue", async () => {
    const { id } = item(TO_ASSIGN);
    const res = await assign<MailItem>(finance, id, ASSIGN_TO);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id, status: "assigned" });
    expect(res.json.receiptId).toEqual(expect.any(String));
    await expectTheirReceipt(res.json.receiptId!);
    expect((await held(finance)).some((i) => i.id === id)).toBe(false);
    expect((await assign(finance, id, ASSIGN_TO)).status).toBe(404);
  });
});

describe("release", () => {
  it.each([
    ["release set to false", { release: false }],
    ["release with an unknown field", { release: true, extra: true }],
  ])("refuses %s", async (_label, body) => {
    expect((await assign(finance, item(TO_RELEASE).id, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await assign(finance, MISSING, RELEASE)).status).toBe(404);
  });

  it("refuses to release a held item that was not deferred, and leaves it held", async () => {
    expect((await assign(finance, item(STAYS_HELD).id, RELEASE)).status).toBe(409);
    expect((await held(finance)).find((i) => i.id === item(STAYS_HELD).id)).toMatchObject({ status: "held" });
  });

  it("releases a deferred item as its sender's receipt, and the item leaves the queue", async () => {
    const { id } = item(TO_RELEASE);
    const res = await assign<MailItem>(finance, id, RELEASE);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id, status: "assigned" });
    expect(res.json.receiptId).toEqual(expect.any(String));
    await expectTheirReceipt(res.json.receiptId!);
    expect((await held(finance)).some((i) => i.id === id)).toBe(false);
    expect((await assign(finance, id, RELEASE)).status).toBe(404);
  });
});

describe("discard", () => {
  it.each([
    ["no reason", {}],
    ["a blank reason", { reason: "   " }],
    ["a reason over 500 characters", { reason: "x".repeat(501) }],
    ["an unknown field", { reason: "Not a receipt", extra: true }],
  ])("refuses %s", async (_label, body) => {
    expect((await discard(finance, item(TO_DISCARD).id, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await discard(finance, MISSING, DISCARD)).status).toBe(404);
  });

  it("discards a held item with a reason; it leaves the queue and cannot be discarded again", async () => {
    const { id } = item(TO_DISCARD);
    const res = await discard<MailItem>(finance, id, DISCARD);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id, status: "discarded", receiptId: null });
    expect((await held(finance)).some((i) => i.id === id)).toBe(false);
    expect((await api(finance, `/api/receipts/mail-items/${id}/file`)).status).toBe(404);
    expect((await discard(finance, id, DISCARD)).status).toBe(404);
  });
});
