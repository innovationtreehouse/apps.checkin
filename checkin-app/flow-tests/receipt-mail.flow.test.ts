/**
 * The finance mail queue behind /receipts/mail: who may list held mail and assign, release or
 * discard an item, and how each action answers a bad request or an item that is not held. Real
 * HTTP against the running dev server. The flow stack runs with mail intake unbound and the seed
 * holds no mail, so no route here can bring an item into the queue; the journeys that act on a
 * held item stay todo until a seed or dev route can create one.
 */
import { api, loginAs, type Session } from "./helpers";

const FINANCE = "finance@example.com";
const BOARD = "boardmember@example.com";
const SUBMITTER = "inventory.manager@example.com";
const MEMBER = "child.family@example.com";

// An id no seeded or flow-made mail item reaches.
const MISSING = 2_000_000_000;

const ASSIGN_TO = { email: "inventory.manager@example.com" };
const RELEASE = { release: true };
const DISCARD = { reason: "Not a receipt" };

const post = (s: Session | null, path: string, body: unknown) => api(s, path, { method: "POST", body: JSON.stringify(body) });
const assign = (s: Session | null, id: number, body: unknown) => post(s, `/api/receipts/mail-items/${id}/assign`, body);
const discard = (s: Session | null, id: number, body: unknown) => post(s, `/api/receipts/mail-items/${id}/discard`, body);

let finance: Session;
beforeAll(async () => {
  finance = await loginAs(FINANCE);
});

describe("who may work the mail queue", () => {
  it("refuses anyone signed out", async () => {
    expect([401, 403]).toContain((await api(null, "/api/receipts/mail-items")).status);
    expect([401, 403]).toContain((await assign(null, MISSING, ASSIGN_TO)).status);
    expect([401, 403]).toContain((await assign(null, MISSING, RELEASE)).status);
    expect([401, 403]).toContain((await discard(null, MISSING, DISCARD)).status);
  });

  it.each([
    ["a receipt submitter", SUBMITTER],
    ["the Board", BOARD],
    ["a member", MEMBER],
  ])("refuses %s, who is not finance", async (_label, email) => {
    const s = await loginAs(email);
    expect((await api(s, "/api/receipts/mail-items")).status).toBe(403);
    expect((await assign(s, MISSING, ASSIGN_TO)).status).toBe(403);
    expect((await assign(s, MISSING, RELEASE)).status).toBe(403);
    expect((await discard(s, MISSING, DISCARD)).status).toBe(403);
  });

  it("lets finance list the held mail", async () => {
    const res = await api<unknown>(finance, "/api/receipts/mail-items");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json)).toBe(true);
  });
});

describe("assign", () => {
  it.each([
    ["no assignee", {}],
    ["a blank email", { email: "  " }],
    ["an unknown field", { email: "pat@example.org", extra: true }],
    ["remember set to false", { email: "pat@example.org", remember: false }],
    ["release and an email together", { email: "pat@example.org", release: true }],
  ])("refuses %s before looking for the item", async (_label, body) => {
    expect((await assign(finance, MISSING, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await assign(finance, MISSING, ASSIGN_TO)).status).toBe(404);
  });

  it.todo("assigns a held item to a submitter, who then has its receipt, and the item leaves the queue");
  it.todo("refuses to assign a held item to the finance holder's own household");
});

describe("release", () => {
  it.each([
    ["release set to false", { release: false }],
    ["release with an unknown field", { release: true, extra: true }],
  ])("refuses %s before looking for the item", async (_label, body) => {
    expect((await assign(finance, MISSING, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await assign(finance, MISSING, RELEASE)).status).toBe(404);
  });

  it.todo("releases a deferred item as its sender's receipt, and the item leaves the queue");
  it.todo("refuses to release a held item that was not deferred");
});

describe("discard", () => {
  it.each([
    ["no reason", {}],
    ["a blank reason", { reason: "   " }],
    ["a reason over 500 characters", { reason: "x".repeat(501) }],
    ["an unknown field", { reason: "Not a receipt", extra: true }],
  ])("refuses %s before looking for the item", async (_label, body) => {
    expect((await discard(finance, MISSING, body)).status).toBe(400);
  });

  it("answers 404 for an item that is not held", async () => {
    expect((await discard(finance, MISSING, DISCARD)).status).toBe(404);
  });

  it.todo("discards a held item with a reason, and the item leaves the queue");
});
