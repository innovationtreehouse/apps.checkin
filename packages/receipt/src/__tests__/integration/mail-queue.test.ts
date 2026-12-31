import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db";
import { ServiceError } from "@checkin/component-kit";
import type { ReceiptPeople } from "../../contract";
import { CANNOT_ASSIGN, CANNOT_CONFIRM, CANNOT_DISCARD_OWN, CANNOT_IGNORE_OWN, CANNOT_REMEMBER, mailQueueService, NO_CLAIM } from "../../services/mailQueueService";
import { REFUSAL_NOTE_KEY } from "../../services/mailIntake";
import { intakeMailedReceipt, receiptService } from "../../services/receiptService";
import type { ReceiptLimits } from "../../lib/limits";
import { describeDb, placeIn } from "../helpers/db";
import type { ReceiptMailItemStatus } from "../../generated/prisma/enums";
import { actAs, ALICE, BOB, clearAll, configure, FINANCE, okOcr, settleReads, stateOf, storeFile, TEST_ORG_ID, textFile } from "../helpers/setup";

const PEOPLE: Record<string, typeof ALICE> = { "alice@example.org": ALICE, "bob@example.org": BOB, "finn@example.org": FINANCE };

let seq = 0;
async function holdItem(status: ReceiptMailItemStatus = "held", senderAddress = "stranger@elsewhere.test", attachmentHash?: string, dmarcVerdict: string | null = null): Promise<number> {
  const n = ++seq;
  const item = await db.receiptMailItem.create({
    data: {
      orgId: TEST_ORG_ID,
      gmailMessageId: `m${n}`,
      attachmentHash: attachmentHash ?? `h${n}`,
      receivedAt: new Date(),
      senderAddress,
      status,
      dmarcVerdict,
      fileKey: await storeFile(Buffer.from(`%PDF-1.4 held ${n} ${Date.now()}`)),
      mimeType: "application/pdf",
    },
  });
  return item.id;
}

function configureQueue(limits: Partial<ReceiptLimits> = {}): void {
  configure({
    ocr: okOcr(),
    limits,
    people: {
      submitterByEmail: async (address) => PEOPLE[address] ?? null,
      personIdsAt: async (addresses) => addresses.flatMap((a) => (PEOPLE[a] ? [PEOPLE[a].id] : [])),
    },
    // Bob shares Finn's household.
    households: { householdOf: async (ids) => (ids.includes(FINANCE.id) ? [FINANCE.id, BOB.id] : []) },
  });
  actAs(FINANCE);
}

beforeEach(async () => {
  await clearAll();
  configureQueue();
});

describeDb("finance mail queue", () => {
  it("lists held items without their file, and audits each one shown", async () => {
    const id = await holdItem();
    const [shown] = await mailQueueService.listHeld();
    expect(shown).toMatchObject({ id, senderAddress: "stranger@elsewhere.test", mimeType: "application/pdf" });
    expect(shown).not.toHaveProperty("fileBlob");
    expect(shown).not.toHaveProperty("fileKey");
    const rows = await db.receiptAuditLog.findMany({ where: { action: "mail_item_viewed" } });
    expect(rows).toEqual([expect.objectContaining({ receiptId: null, userId: FINANCE.id, valueBefore: String(id) })]);
  });

  it("assigns a held item as exactly one emailed receipt uploaded by the assignee", async () => {
    const id = await holdItem();
    const out = await mailQueueService.assign(id, { email: "Alice@Example.org" });
    await settleReads();

    const receipts = await db.receipt.findMany();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ uploadedByUserId: ALICE.id, intakeSource: "email" });
    expect(await stateOf(receipts[0].id)).toBe("submitter_review");
    expect(out).toMatchObject({ id, status: "assigned", receiptId: receipts[0].id });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "assigned", fileBlob: null });
    expect(await db.receiptAuditLog.count({ where: { receiptId: receipts[0].id, action: "mail_assigned", userId: FINANCE.id } })).toBe(1);

    await expect(mailQueueService.assign(id, { email: "alice@example.org" })).rejects.toMatchObject({ status: 404 });
    expect(await db.receipt.count()).toBe(1);
  });

  it("creates one receipt when two assigns race", async () => {
    const id = await holdItem();
    const results = await Promise.allSettled([
      mailQueueService.assign(id, { email: "alice@example.org" }),
      mailQueueService.assign(id, { email: "alice@example.org" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.receipt.count()).toBe(1);
  });

  it.each([
    ["themself", "finn@example.org"],
    ["their own household", "bob@example.org"],
  ])("refuses a finance holder assigning to %s, and audits the attempt", async (_who, email) => {
    const id = await holdItem();
    await expect(mailQueueService.assign(id, { email })).rejects.toMatchObject({ status: 403 });
    expect(await db.receipt.count()).toBe(0);
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
    expect(await db.receiptAuditLog.count({ where: { action: "mail_assign_refused", valueBefore: String(id) } })).toBe(1);
  });

  it.each([
    ["their own", "finn@example.org"],
    ["a household member's", "bob@example.org"],
  ])("refuses a finance holder discarding %s mail, changes nothing and audits the attempt", async (_whose, sender) => {
    const id = await holdItem("held", sender);
    const before = await db.receiptMailItem.findUniqueOrThrow({ where: { id } });
    await expect(mailQueueService.discard(id, { reason: "junk" })).rejects.toMatchObject({ status: 403, message: CANNOT_DISCARD_OWN });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toEqual(before);
    expect(await mailQueueService.getFile(id)).toMatchObject({ id });
    expect(await db.receiptAuditLog.findMany({ where: { action: { in: ["mail_discarded", "mail_discard_refused"] } } })).toEqual([
      expect.objectContaining({ action: "mail_discard_refused", receiptId: null, userId: FINANCE.id, valueBefore: String(id), valueAfter: null }),
    ]);
  });

  it("still discards mail from a known sender outside the finance holder's household", async () => {
    const id = await holdItem("held", "alice@example.org");
    expect(await mailQueueService.discard(id, { reason: "junk" })).toMatchObject({ id, status: "discarded" });
    expect(await db.receiptAuditLog.count({ where: { action: "mail_discard_refused" } })).toBe(0);
  });

  it("answers one status and message for every email it cannot assign to", async () => {
    const id = await holdItem();
    // The host port answers null alike for no one, several people, unverified sign-in and a failed submitter gate.
    for (const email of ["nobody@example.org", "unverified@example.org"]) {
      await expect(mailQueueService.assign(id, { email })).rejects.toMatchObject({ status: 404, message: CANNOT_ASSIGN });
    }
    await expect(mailQueueService.assign(id, {})).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);
  });

  describe("assign and remember", () => {
    const people = { submitterByEmail: async (address: string) => PEOPLE[address] ?? null };
    const rememberWith = (rememberMailAlias: NonNullable<ReceiptPeople["rememberMailAlias"]>) => {
      configure({ ocr: okOcr(), people: { ...people, rememberMailAlias } });
      actAs(FINANCE);
    };

    it("runs the receipt insert inside the host's alias approval for a passing sender", async () => {
      const id = await holdItem("held", "pat.work@elsewhere.test", undefined, "pass");
      const calls: unknown[] = [];
      rememberWith(async (input, assign) => {
        calls.push(input);
        expect(await db.receipt.count()).toBe(0);
        return assign();
      });
      const out = await mailQueueService.assign(id, { email: "alice@example.org", remember: true });
      expect(calls).toEqual([{ actorId: FINANCE.id, personId: ALICE.id, address: "pat.work@elsewhere.test", mailItemId: id }]);
      expect(out).toMatchObject({ id, status: "assigned" });
      expect(await db.receipt.count()).toBe(1);
      expect(await db.receiptAuditLog.count({ where: { action: "mail_assigned", valueBefore: String(id) } })).toBe(1);
    });

    it.each([["fail"], ["none"], [null]])("refuses to remember a %s sender check and assigns nothing", async (verdict) => {
      const id = await holdItem("held", "stranger@elsewhere.test", undefined, verdict);
      let called = false;
      rememberWith(async (_input, assign) => {
        called = true;
        return assign();
      });
      await expect(mailQueueService.assign(id, { email: "alice@example.org", remember: true })).rejects.toMatchObject({ status: 409, message: CANNOT_REMEMBER });
      expect(called).toBe(false);
      expect(await db.receipt.count()).toBe(0);
      expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
    });

    it("assigns nothing when the host refuses the alias", async () => {
      const id = await holdItem("held", "pat.work@elsewhere.test", undefined, "pass");
      rememberWith(async () => {
        throw new ServiceError(409, "That address is already an alias.");
      });
      await expect(mailQueueService.assign(id, { email: "alice@example.org", remember: true })).rejects.toMatchObject({ status: 409 });
      expect(await db.receipt.count()).toBe(0);
      expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
    });

    it("hands the host the insert's failure, so its alias rolls back", async () => {
      const id = await holdItem("held", "pat.work@elsewhere.test", undefined, "pass");
      let seen: unknown = null;
      rememberWith(async (_input, assign) => {
        // Another action handles the item first, so the receipt's claim fails inside the host's callback.
        await db.receiptMailItem.update({ where: { id }, data: { status: "discarded" } });
        try {
          return await assign();
        } catch (err) {
          seen = err;
          throw err;
        }
      });
      await expect(mailQueueService.assign(id, { email: "alice@example.org", remember: true })).rejects.toMatchObject({ status: 409 });
      expect(seen).toMatchObject({ status: 409 });
      expect(await db.receipt.count()).toBe(0);
    });

    it("refuses remember when the host binds no alias port", async () => {
      const id = await holdItem("held", "pat.work@elsewhere.test", undefined, "pass");
      await expect(mailQueueService.assign(id, { email: "alice@example.org", remember: true })).rejects.toMatchObject({ status: 409 });
      expect(await db.receipt.count()).toBe(0);
    });

    it("rejects remember alongside release", async () => {
      const id = await holdItem("deferred", "alice@example.org", undefined, "pass");
      await expect(mailQueueService.assign(id, { release: true, remember: true })).rejects.toMatchObject({ status: 400 });
    });
  });

  describe("a claimed sender address", () => {
    const people = { submitterByEmail: async (address: string) => PEOPLE[address] ?? null };
    const CLAIMED = "pat.work@elsewhere.test";
    const claimant: NonNullable<ReceiptPeople["mailClaimant"]> = async (address) => (address === CLAIMED ? { personId: ALICE.id, email: "alice@example.org" } : null);
    const bind = (extra: Partial<ReceiptPeople>) => {
      configure({
        ocr: okOcr(),
        people: { ...people, mailClaimant: claimant, ...extra },
        households: { householdOf: async (ids) => (ids.includes(FINANCE.id) ? [FINANCE.id, BOB.id] : []) },
      });
      actAs(FINANCE);
    };

    it("approves in one press: assigns to the claimant inside the host's alias approval", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "pass");
      const calls: unknown[] = [];
      bind({ rememberMailAlias: async (input, assign) => { calls.push(input); return assign(); } });
      expect(await mailQueueService.assign(id, { claimed: true })).toMatchObject({ id, status: "assigned" });
      expect(calls).toEqual([{ actorId: FINANCE.id, personId: ALICE.id, address: CLAIMED, mailItemId: id }]);
      expect(await db.receipt.findFirstOrThrow()).toMatchObject({ uploadedByUserId: ALICE.id });
    });

    it.each([["fail"], ["none"], [null]])("refuses to approve from a %s sender check and assigns nothing", async (verdict) => {
      const id = await holdItem("held", CLAIMED, undefined, verdict);
      bind({ rememberMailAlias: async (_input, assign) => assign() });
      await expect(mailQueueService.assign(id, { claimed: true })).rejects.toMatchObject({ status: 409, message: CANNOT_CONFIRM });
      expect(await db.receipt.count()).toBe(0);
    });

    it("refuses to approve an address nobody claimed", async () => {
      const id = await holdItem("held", "stranger@elsewhere.test", undefined, "pass");
      bind({ rememberMailAlias: async (_input, assign) => assign() });
      await expect(mailQueueService.assign(id, { claimed: true })).rejects.toMatchObject({ status: 409, message: NO_CLAIM });
      expect(await db.receipt.count()).toBe(0);
    });

    it("refuses to approve a claim by the approver's own household", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "pass");
      bind({
        mailClaimant: async () => ({ personId: BOB.id, email: "bob@example.org" }),
        rememberMailAlias: async (_input, assign) => assign(),
      });
      await expect(mailQueueService.assign(id, { claimed: true })).rejects.toMatchObject({ status: 403 });
      expect(await db.receipt.count()).toBe(0);
    });

    it("discards as not theirs inside the host's claim drop", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "fail");
      const calls: unknown[] = [];
      bind({ dropMailClaim: async (input, discard) => { calls.push(input); return discard(); } });
      expect(await mailQueueService.discard(id, { reason: "Not the claimant's", notTheirs: true })).toMatchObject({ id, status: "discarded" });
      expect(calls).toEqual([{ actorId: FINANCE.id, address: CLAIMED, mailItemId: id }]);
    });

    it("refuses not theirs on the finance holder's own household's mail before the host drops the claim", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "fail");
      let dropped = false;
      bind({ personIdsAt: async () => [BOB.id], dropMailClaim: async (_input, discard) => { dropped = true; return discard(); } });
      await expect(mailQueueService.discard(id, { reason: "Not the claimant's", notTheirs: true })).rejects.toMatchObject({ status: 403, message: CANNOT_DISCARD_OWN });
      expect(dropped).toBe(false);
      expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
      expect(await db.receiptAuditLog.count({ where: { action: "mail_discard_refused", valueBefore: String(id) } })).toBe(1);
    });

    it("keeps the mail when the host refuses the drop", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "pass");
      bind({ dropMailClaim: async () => { throw new ServiceError(403, "refused"); } });
      await expect(mailQueueService.discard(id, { reason: "x", notTheirs: true })).rejects.toMatchObject({ status: 403 });
      expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
    });

    it("refuses not theirs when the host binds no drop port", async () => {
      const id = await holdItem("held", CLAIMED, undefined, "pass");
      bind({});
      await expect(mailQueueService.discard(id, { reason: "x", notTheirs: true })).rejects.toMatchObject({ status: 409 });
      expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "held" });
    });
  });

  it("discards only with a reason, clears the file and audits the reason", async () => {
    const id = await holdItem();
    for (const body of [{}, { reason: "   " }]) {
      await expect(mailQueueService.discard(id, body)).rejects.toMatchObject({ status: 400 });
    }
    expect(await mailQueueService.discard(id, { reason: "newsletter" })).toMatchObject({ id, status: "discarded" });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "discarded", fileBlob: null });
    expect(await db.receiptAuditLog.findFirst({ where: { action: "mail_discarded" } })).toMatchObject({
      receiptId: null,
      userId: FINANCE.id,
      valueBefore: String(id),
      valueAfter: "newsletter",
    });
    await expect(mailQueueService.discard(id, { reason: "again" })).rejects.toMatchObject({ status: 404 });
    await expect(mailQueueService.getFile(id)).rejects.toMatchObject({ status: 404 });
  });

  it("serves a held file and audits the read", async () => {
    const id = await holdItem();
    expect(await mailQueueService.getFile(id)).toMatchObject({ id, mimeType: "application/pdf" });
    expect(await db.receiptAuditLog.count({ where: { action: "mail_file_viewed", valueBefore: String(id) } })).toBe(1);
  });

  it("lists deferred items beside held ones, dating a hold with no heldAt by its row", async () => {
    const held = await holdItem();
    const deferred = await holdItem("deferred", "alice@example.org");
    const created = (id: number) => db.receiptMailItem.findUniqueOrThrow({ where: { id }, select: { createdAt: true } }).then((r) => r.createdAt);
    expect((await mailQueueService.listHeld()).map((i) => [i.id, i.status, i.heldAt])).toEqual([
      [held, "held", await created(held)],
      [deferred, "deferred", null],
    ]);
  });

  it("releases a deferred item as its sender, outside their daily upload limit, and audits who released it", async () => {
    configureQueue({ uploadsPerPersonPerDay: 0 });
    const id = await holdItem("deferred", "alice@example.org");
    await expect(mailQueueService.assign(id, { email: "alice@example.org" })).rejects.toMatchObject({ status: 429 });

    const out = await mailQueueService.assign(id, { release: true });
    const [receipt] = await db.receipt.findMany();
    expect(receipt).toMatchObject({ uploadedByUserId: ALICE.id, intakeSource: "email" });
    expect(out).toMatchObject({ id, status: "assigned", receiptId: receipt.id });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "assigned", fileBlob: null });
    expect(await db.receiptAuditLog.count({ where: { receiptId: receipt.id, action: "mail_released", userId: FINANCE.id } })).toBe(1);
    await expect(mailQueueService.assign(id, { release: true })).rejects.toMatchObject({ status: 404 });
  });

  it("releases only a deferred item, and never to the releaser's own household", async () => {
    await expect(mailQueueService.assign(await holdItem(), { release: true })).rejects.toMatchObject({ status: 409 });
    const own = await holdItem("deferred", "bob@example.org");
    await expect(mailQueueService.assign(own, { release: true })).rejects.toMatchObject({ status: 403 });
    await expect(mailQueueService.assign(own, { release: false })).rejects.toMatchObject({ status: 400 });
    expect(await db.receipt.count()).toBe(0);
  });

  it("assigns past a member's mail limit, and leaves their own mail allowance untouched", async () => {
    for (let i = 0; i < 6; i++) {
      await expect(mailQueueService.assign(await holdItem(), { email: "alice@example.org" })).resolves.toMatchObject({ status: "assigned" });
    }
    await expect(intakeMailedReceipt(ALICE, Buffer.from(`%PDF-1.4 own ${Date.now()}`), "application/pdf", async () => {})).resolves.toEqual(expect.any(String));
    expect(await db.receipt.count({ where: { uploadedByUserId: ALICE.id } })).toBe(7);
  });
});

describeDb("mailbox ignore list", () => {
  const ignoreRows = () => db.receiptAuditLog.findMany({ where: { action: { in: ["file_ignored", "file_unignored"] } }, orderBy: { id: "asc" } });

  it("discards with ignoreFile, lists the file, and discards every stored copy in the same step", async () => {
    const id = await holdItem("held", "news@elsewhere.test", "logo");
    const copy = await holdItem("deferred", "alice@example.org", "logo");
    const other = await holdItem();
    const shown = await mailQueueService.discard(id, { reason: "newsletter logo", ignoreFile: true });
    expect(shown).toMatchObject({ id, status: "discarded" });
    expect(shown).not.toHaveProperty("attachmentHash");
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: copy } })).toMatchObject({ status: "discarded", fileBlob: null });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ status: "held" });
    expect(await mailQueueService.listIgnored()).toEqual([
      expect.objectContaining({ orgId: TEST_ORG_ID, fileHash: "logo", reason: "newsletter logo", addedByUserId: FINANCE.id }),
    ]);
    const discards = await db.receiptAuditLog.findMany({ where: { action: "mail_discarded" } });
    expect(discards.map((r) => r.valueBefore).sort()).toEqual([String(id), String(copy)].sort());
    expect(await ignoreRows()).toEqual([
      expect.objectContaining({ receiptId: null, userId: FINANCE.id, fieldChanged: "mail_item", valueBefore: String(id), valueAfter: "newsletter logo" }),
    ]);
  });

  it.each([
    ["the item itself", "bob@example.org", "news@elsewhere.test", CANNOT_DISCARD_OWN],
    ["another stored copy", "news@elsewhere.test", "bob@example.org", CANNOT_IGNORE_OWN],
  ])("refuses ignoreFile when %s is from the finance holder's household, and discards and lists nothing", async (_which, sender, copySender, message) => {
    const id = await holdItem("held", sender, "logo");
    const copy = await holdItem("held", copySender, "logo");
    await expect(mailQueueService.discard(id, { reason: "logo", ignoreFile: true })).rejects.toMatchObject({ status: 403, message });
    expect(await db.receiptMailItem.count({ where: { id: { in: [id, copy] }, status: "held" } })).toBe(2);
    expect(await mailQueueService.listIgnored()).toEqual([]);
    const audit = await db.receiptAuditLog.findMany({ where: { action: { in: ["mail_discarded", "mail_discard_refused"] } } });
    expect(audit).toEqual([expect.objectContaining({ action: "mail_discard_refused", userId: FINANCE.id, valueBefore: String(id) })]);
  });

  it("discards an outside sender's item alone while a household copy of its file stays held", async () => {
    const id = await holdItem("held", "news@elsewhere.test", "logo");
    const copy = await holdItem("held", "bob@example.org", "logo");
    expect(await mailQueueService.discard(id, { reason: "logo" })).toMatchObject({ id, status: "discarded" });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: copy } })).toMatchObject({ status: "held" });
  });

  it("rejects an unknown discard field", async () => {
    const id = await holdItem();
    await expect(mailQueueService.discard(id, { reason: "x", ignoreFile: false })).rejects.toMatchObject({ status: 400 });
  });

  it("lists a discarded receipt's file, once, with no audit row on its receipt", async () => {
    const r = { id: await intakeMailedReceipt(ALICE, textFile(), "text/plain", async () => undefined) };
    await expect(mailQueueService.ignoreReceiptFile(r.id, { reason: "logo" })).rejects.toMatchObject({ status: 409 });
    actAs(ALICE);
    await receiptService.discard(r.id, "submitter");
    actAs(FINANCE);
    const entry = await mailQueueService.ignoreReceiptFile(r.id, { reason: "logo" });
    const { fileHash } = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(entry).toMatchObject({ fileHash, reason: "logo", addedByUserId: FINANCE.id });
    expect(await mailQueueService.ignoreReceiptFile(r.id, { reason: "again" })).toMatchObject({ id: entry.id, reason: "logo" });
    expect(await ignoreRows()).toEqual([expect.objectContaining({ receiptId: null, fieldChanged: "receipt", valueBefore: r.id, valueAfter: "logo" })]);
    await expect(mailQueueService.ignoreReceiptFile("no-such-receipt", { reason: "logo" })).rejects.toMatchObject({ status: 404 });
  });

  it("lists a rejected receipt's file", async () => {
    const r = { id: await intakeMailedReceipt(ALICE, textFile(), "text/plain", async () => undefined) };
    await receiptService.rejectFinancial(r.id, "not a receipt");
    const entry = await mailQueueService.ignoreReceiptFile(r.id, { reason: "logo" });
    const { fileHash } = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(entry).toMatchObject({ fileHash, reason: "logo", addedByUserId: FINANCE.id });
  });

  it("refuses to ignore a refusal note, leaving it and every other note held", async () => {
    const id = await holdItem("held", "a@elsewhere.test", REFUSAL_NOTE_KEY);
    const other = await holdItem("held", "b@elsewhere.test", REFUSAL_NOTE_KEY);
    await expect(mailQueueService.discard(id, { reason: "junk", ignoreFile: true })).rejects.toMatchObject({ status: 409 });
    expect(await db.receiptMailItem.count({ where: { id: { in: [id, other] }, status: "held" } })).toBe(2);
    expect(await mailQueueService.listIgnored()).toEqual([]);
    expect(await mailQueueService.discard(id, { reason: "junk" })).toMatchObject({ id, status: "discarded" });
    expect(await db.receiptMailItem.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ status: "held" });
  });

  it("removes an entry, audited like an add", async () => {
    const id = await holdItem("held", "news@elsewhere.test", "logo");
    await mailQueueService.discard(id, { reason: "newsletter logo", ignoreFile: true });
    const [entry] = await mailQueueService.listIgnored();
    expect(await mailQueueService.removeIgnored(entry.id)).toMatchObject({ id: entry.id, fileHash: "logo" });
    expect(await mailQueueService.listIgnored()).toEqual([]);
    expect((await ignoreRows())[1]).toMatchObject({ receiptId: null, userId: FINANCE.id, action: "file_unignored", valueBefore: "logo", valueAfter: "newsletter logo" });
    await expect(mailQueueService.removeIgnored(entry.id)).rejects.toMatchObject({ status: 404 });
  });

  describe("assignedPassingItem", () => {
    const FROM = "stranger@elsewhere.test";
    const assignedTo = async (email: string, verdict: string | null = "pass", senderAddress = FROM) => {
      const id = await holdItem("held", senderAddress);
      await db.receiptMailItem.update({ where: { id }, data: { dmarcVerdict: verdict } });
      await mailQueueService.assign(id, { email });
      return id;
    };

    it("finds a passing item from the address assigned to the person", async () => {
      const id = await assignedTo("alice@example.org");
      expect(await mailQueueService.assignedPassingItem(FROM, ALICE.id)).toEqual({ id });
    });

    it("refuses another person, another address, and a held item", async () => {
      await assignedTo("alice@example.org");
      const held = await holdItem();
      await db.receiptMailItem.update({ where: { id: held }, data: { dmarcVerdict: "pass" } });
      expect(await mailQueueService.assignedPassingItem(FROM, BOB.id)).toBeNull();
      expect(await mailQueueService.assignedPassingItem("other@elsewhere.test", ALICE.id)).toBeNull();
    });

    it.each(["fail", "none", null])("refuses a %s verdict", async (verdict) => {
      await assignedTo("alice@example.org", verdict);
      expect(await mailQueueService.assignedPassingItem(FROM, ALICE.id)).toBeNull();
    });

    it("refuses a discarded receipt, but finds a later live one", async () => {
      const first = await assignedTo("alice@example.org");
      const { receiptId } = await db.receiptMailItem.findUniqueOrThrow({ where: { id: first } });
      await placeIn({ receipt: { id: receiptId ?? "" } }, "discarded");
      expect(await mailQueueService.assignedPassingItem(FROM, ALICE.id)).toBeNull();
      const second = await assignedTo("alice@example.org");
      expect(await mailQueueService.assignedPassingItem(FROM, ALICE.id)).toEqual({ id: second });
    });
  });
});
