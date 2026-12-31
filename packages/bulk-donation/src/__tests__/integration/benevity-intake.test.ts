/**
 * Benevity intake through the services: upload + dedup, owner assignment against the owner
 * directory, comment rules, donor-read auditing, nav counts, and the pre-seated QB match state.
 */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db, getPrisma } from "../../db";
import { parseBenevityCsv } from "../../lib/csv-parser";
import { uploadedFileService } from "../../services/uploadedFileService";
import { transactionService } from "../../services/transactionService";
import { commentRuleService } from "../../services/commentRuleService";
import { getNavCounts } from "../../services/navCountsService";
import { ServiceError } from "@checkin/component-kit";
import { makeAccountMapRule, configureTestRuntime, TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const AUDIT = { actorUserId: 1, actorUsername: "testfinance", correlationId: "corr-intake" };

const HEADER =
  "Disbursement ID,Disbursement Date,Company Name,Transaction ID,Donation Amount,Match Amount,Cause Support Fee,Donation Method,Donation Type,Donor First Name,Donor Last Name,Donor Comment,Merchant Fee,Check Fee";
const DONOR_FIELDS = ["Jane", "Doe", "Robotics team", "John", "Smith"];
const DONOR_KEYS = ["donorFirstName", "donorLastName", "donorComment"];

function csv(rows: string[]): Buffer {
  return Buffer.from([HEADER, ...rows.map((row) => `${row},0.00,0.00`)].join("\n"));
}

async function upload(rows: string[]) {
  const buffer = csv(rows);
  return uploadedFileService.processUpload(orgId, 1, "testfinance", "benevity.csv", buffer, parseBenevityCsv(buffer), "corr-intake");
}

const FILE = [
  "D-1,2026-09-01,Acme Corp,T-1,100.00,50.00,2.50,check,standard,Jane,Doe,Robotics team",
  "D-1,2026-09-01,Acme Corp,T-2,20.00,0,0,check,standard,John,Smith,Robotics team",
  "D-1,2026-09-01,Acme Corp,T-3,10.00,0,0,check,standard,Ann,Lee,",
];

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.disbursementEvent.deleteMany({});
  await db.disbursementHold.deleteMany({});
  await getPrisma().disbursementSnapshot.deleteMany({});
  await db.transactionCommentRule.deleteMany({});
  await db.transaction.deleteMany({});
  await db.uploadedFile.deleteMany({});
  await db.accountMap.deleteMany({});
  configureTestRuntime();
});

describeDb("upload and dedup", () => {
  it("inserts new rows, auto-marks comment-less gifts organizational-level, and re-upload is a no-op", async () => {
    const first = await upload(FILE);
    expect(first).toMatchObject({ rowCount: 3, newRowCount: 3, duplicateRowCount: 0, allDuplicate: false });
    const t3 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-3" } });
    expect(t3.isOrganizationalLevel).toBe(true);

    const again = await upload(FILE);
    expect(again).toMatchObject({ rowCount: 3, newRowCount: 0, duplicateRowCount: 3, allDuplicate: true });
    expect(await db.transaction.count({ where: { orgId } })).toBe(3);

    expect(await uploadedFileService.deleteBlob(orgId, again.id, AUDIT)).toEqual({ id: again.id, blobDeleted: true });
    await expect(uploadedFileService.deleteBlob(orgId, first.id, AUDIT)).rejects.toBeInstanceOf(ServiceError);
  });

  it("file listing never selects the blob", async () => {
    await upload(FILE);
    const [file] = await uploadedFileService.listFiles(orgId);
    expect(file).not.toHaveProperty("fileBlob");
  });
});

describeDb("owner assignment", () => {
  it("rejects an owner the directory does not list, and an archived one", async () => {
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    await expect(transactionService.assignOwner(orgId, t1.id, 12345, false, AUDIT)).rejects.toThrow("Unknown owner");
    await expect(transactionService.assignOwner(orgId, t1.id, 99, false, AUDIT)).rejects.toThrow(/archived/);
    expect((await db.transaction.findUniqueOrThrow({ where: { id: t1.id } })).budgetOwnerId).toBeNull();
  });

  it("a comment rule bulk-assigns identical comments and the disbursement completes", async () => {
    await makeAccountMapRule(orgId);
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    await transactionService.assignOwner(orgId, t1.id, 201, true, AUDIT);

    const t2 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-2" } });
    expect(t2.budgetOwnerId).toBe(201);
    await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId: "D-1" } });
    expect(await getNavCounts(orgId)).toEqual({ unassignedQueue: 0, disbursementHolds: 0 });
  });

  it("the owner and organizational-level writes return no donor field", async () => {
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    const t2 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-2" } });
    const assigned = await transactionService.assignOwner(orgId, t1.id, 201, false, AUDIT);
    const orgLevel = await transactionService.markOrganizationalLevel(orgId, t2.id, AUDIT);
    for (const row of [assigned, orgLevel]) {
      for (const key of DONOR_KEYS) expect(row).not.toHaveProperty(key);
    }
    expect(assigned).toMatchObject({ id: t1.id, budgetOwnerId: 201 });
    expect(orgLevel).toMatchObject({ id: t2.id, isOrganizationalLevel: true });
  });
});

describeDb("concurrent owner decisions", () => {
  it("racing assign and organizational-level calls record exactly one decision; the loser is refused", async () => {
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    const results = await Promise.allSettled([
      transactionService.assignOwner(orgId, t1.id, 201, false, AUDIT),
      transactionService.assignOwner(orgId, t1.id, 202, false, AUDIT),
      transactionService.markOrganizationalLevel(orgId, t1.id, AUDIT),
      transactionService.markOrganizationalLevel(orgId, t1.id, AUDIT),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(ServiceError);
        expect([400, 409]).toContain((r.reason as ServiceError).status);
      }
    }
    const row = await db.transaction.findUniqueOrThrow({ where: { id: t1.id } });
    expect(row.budgetOwnerId !== null && row.isOrganizationalLevel).toBe(false);
    const decisions = await db.workflowEvent.count({
      where: { orgId, entityId: String(t1.id), eventType: { in: ["OWNER_ASSIGNED", "ORG_LEVEL_MARKED"] } },
    });
    expect(decisions).toBe(1);
  });
});

describeDb("gifts for an already-completed disbursement", () => {
  it("refuses the whole file, names the disbursement, and imports nothing", async () => {
    await makeAccountMapRule(orgId);
    await db.transactionCommentRule.create({ data: { orgId, comment: "Robotics team", budgetOwnerId: 201, createdByUserId: 1 } });
    await upload(FILE.slice(0, 2));
    await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId: "D-1" } });
    const filesBefore = await db.uploadedFile.count({ where: { orgId } });

    const late = upload([
      ...FILE.slice(0, 2),
      "D-1,2026-09-01,Acme Corp,T-9,30.00,0,0,check,standard,Bo,Kim,Robotics team",
      "D-2,2026-09-08,Acme Corp,T-10,5.00,0,0,check,standard,Al,Ng,Robotics team",
    ]);
    await expect(late).rejects.toMatchObject({ status: 409, message: expect.stringContaining("D-1") });
    expect(await db.transaction.count({ where: { orgId, transactionId: { in: ["T-9", "T-10"] } } })).toBe(0);
    expect(await db.uploadedFile.count({ where: { orgId } })).toBe(filesBefore);
  });

  it("an upload racing the completing assignment never stores a gift the completion missed", async () => {
    await makeAccountMapRule(orgId);
    await db.transactionCommentRule.create({ data: { orgId, comment: "Robotics team", budgetOwnerId: 201, createdByUserId: 1 } });
    for (let i = 0; i < 5; i++) {
      const d = `D-R${i}`;
      await upload([
        `${d},2026-09-01,Acme Corp,T-R${i}a,10.00,0,0,check,standard,Jane,Doe,Robotics team`,
        `${d},2026-09-01,Acme Corp,T-R${i}b,10.00,0,0,check,standard,John,Smith,Chess club`,
      ]);
      const open = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: `T-R${i}b` } });

      const [assigned, late] = await Promise.allSettled([
        transactionService.assignOwner(orgId, open.id, 202, false, AUDIT),
        upload([`${d},2026-09-01,Acme Corp,T-R${i}c,5.00,0,0,check,standard,Bo,Kim,Debate club`]),
      ]);
      expect(assigned.status).toBe("fulfilled");

      const completed = (await db.disbursementEvent.count({ where: { orgId, disbursementId: d } })) === 1;
      const stored = (await db.transaction.count({ where: { orgId, transactionId: `T-R${i}c` } })) === 1;
      if (late.status === "rejected") {
        expect(late.reason).toMatchObject({ status: 409 });
        expect(completed && !stored).toBe(true);
      } else {
        expect(stored && !completed).toBe(true);
      }
    }
  });
});

describeDb("comment rules apply at upload", () => {
  it("a later upload whose comment matches a rule takes its owner, attributed to the uploader", async () => {
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    await transactionService.assignOwner(orgId, t1.id, 201, true, AUDIT);

    await upload(["D-2,2026-09-08,Acme Corp,T-4,5.00,0,0,check,standard,Bo,Kim,Robotics team"]);
    const t4 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-4" } });
    expect(t4.budgetOwnerId).toBe(201);
    expect(t4.budgetOwnerAssignedByUserId).toBe(1);
    const rule = await db.transactionCommentRule.findFirstOrThrow({ where: { orgId, comment: "Robotics team" } });
    const evt = await db.workflowEvent.findFirstOrThrow({ where: { orgId, eventType: "OWNER_ASSIGNED", entityId: String(t4.id) } });
    expect(JSON.parse(evt.payload!)).toEqual({ budgetOwnerId: 201, viaCommentRule: true, commentRuleId: rule.id });
  });

  it("a deleted rule leaves the gifts it placed, and a later gift with its comment waits unassigned", async () => {
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    await transactionService.assignOwner(orgId, t1.id, 201, true, AUDIT);
    const rule = await db.transactionCommentRule.findFirstOrThrow({ where: { orgId, comment: "Robotics team" } });
    const placed = () => db.transaction.findMany({ where: { orgId, donorComment: "Robotics team", budgetOwnerId: 201 }, orderBy: { id: "asc" }, select: { transactionId: true } });

    await commentRuleService.deleteCommentRule(orgId, rule.id, AUDIT);
    await upload(["D-2,2026-09-08,Acme Corp,T-4,5.00,0,0,check,standard,Bo,Kim,Robotics team"]);

    expect(await placed()).toEqual([{ transactionId: "T-1" }, { transactionId: "T-2" }]);
    const t4 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-4" } });
    expect(t4).toMatchObject({ budgetOwnerId: null, isOrganizationalLevel: false });
    expect((await getNavCounts(orgId)).unassignedQueue).toBe(1);
  });

  it("a rule pointing at an archived owner leaves the gift unassigned", async () => {
    await db.transactionCommentRule.create({ data: { orgId, comment: "Robotics team", budgetOwnerId: 99, createdByUserId: 1 } });
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    expect(t1.budgetOwnerId).toBeNull();
  });
});

describeDb("upload runs the owner-assigned cycle per new disbursement", () => {
  async function ruleFor(comment: string, budgetOwnerId: number) {
    await db.transactionCommentRule.create({ data: { orgId, comment, budgetOwnerId, createdByUserId: 1 } });
  }

  it("a disbursement fully assigned at upload completes, attributed to the uploader", async () => {
    await makeAccountMapRule(orgId);
    await ruleFor("Robotics team", 201);
    await upload([
      ...FILE,
      "D-2,2026-09-01,Acme Corp,T-5,7.00,0,0,check,standard,Al,Ng,",
    ]);

    for (const disbursementId of ["D-1", "D-2"]) {
      await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId } });
      expect(await db.disbursementSnapshot.findFirstOrThrow({ where: { orgId, disbursementId } })).toMatchObject({ state: "completed" });
    }
    const completed = await db.workflowEvent.findFirstOrThrow({ where: { orgId, disbursementId: "D-1", eventType: "DISBURSEMENT_COMPLETED" } });
    expect(completed.actorUserId).toBe(1);
    expect(completed.correlationId).toBe("corr-intake");
    expect(await getNavCounts(orgId)).toEqual({ unassignedQueue: 0, disbursementHolds: 0 });
  });

  it("a partly assigned disbursement waits for ownership, and a fully assigned one with no account map goes on hold", async () => {
    await ruleFor("Robotics team", 201);
    await upload([
      "D-1,2026-09-01,Acme Corp,T-1,100.00,0,0,check,standard,Jane,Doe,Robotics team",
      "D-1,2026-09-01,Acme Corp,T-2,20.00,0,0,check,standard,John,Smith,Chess club",
      "D-2,2026-09-01,Acme Corp,T-3,10.00,0,0,check,standard,Ann,Lee,Robotics team",
    ]);

    expect(await db.disbursementEvent.count({ where: { orgId } })).toBe(0);
    expect(await db.disbursementSnapshot.findFirstOrThrow({ where: { orgId, disbursementId: "D-1" } })).toMatchObject({ state: "awaiting_ownership" });
    const d2 = await db.disbursementSnapshot.findFirstOrThrow({ where: { orgId, disbursementId: "D-2" } });
    expect(d2.state).toBe("on_hold");
    expect(await getNavCounts(orgId)).toEqual({ unassignedQueue: 1, disbursementHolds: 1 });

    await makeAccountMapRule(orgId);
    const t2 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-2" } });
    await transactionService.assignOwner(orgId, t2.id, 201, false, AUDIT);
    await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId: "D-1" } });
  });
});

/** Benevity's Donations Report: a preamble carrying the disbursement, the gift table, then a footer; CRLF. */
describeDb("a Donations Report upload", () => {
  const REPORT_HEADER = [
    "Company", "Project", "Donation Date", "Donor First Name", "Donor Last Name", "Email", "Address", "City",
    "State/Province", "Postal Code", "Activity", "Comment", "Transaction ID", "Donation Frequency", "Currency",
    "Project Remote ID", "Source", "Reason", "Total Donation to be Acknowledged", "Match Amount",
    "Cause Support Fee", "Merchant Fee", "Fee Comment",
  ].join(",");
  const gift = (txn: string, comment: string, gross: string, match: string) =>
    `Example Co,Example Nonprofit,2026-02-06T15:03:38Z,Pat,Example,Not shared by donor,Not shared by donor,Not shared by donor,` +
    `Not shared by donor,00000,,${comment},${txn},One Time,USD,,Donation,User Donation,${gross},${match},0.00,0.00,`;
  const REPORT = Buffer.from([
    "Donations Report,",
    '"#-------------------------------------------",',
    "Charity Name,Example Nonprofit",
    "Charity ID,000-000000000",
    "Period Ending,Thu 16 Apr 2026 0:00:00",
    "Currency,USD",
    "Payment Method,EFT",
    "Disbursement ID,DISB0000AA",
    '"#-------------------------------------------",',
    "",
    REPORT_HEADER,
    gift("TXNR1", "Robotics team", '"1,200.00"', "300.00"),
    gift("TXNR2", "Robotics team", "50.00", "0.00"),
    gift("TXNR3", "", "25.00", "0.00"),
    'Totals,,,,,,,,,,,,,,,,,,"1,275.00",300.00,0.00,0.00',
    'Total Donations (Gross),"1,575.00"',
    "Check Fee,0.00",
    'Net Total Payment,"1,575.00"',
    "",
  ].join("\r\n"));
  const uploadReport = () =>
    uploadedFileService.processUpload(orgId, 1, "testfinance", "donations-report.csv", REPORT, parseBenevityCsv(REPORT), "corr-intake");

  it("stores each gift under the preamble's disbursement, and a re-upload is a no-op", async () => {
    expect(await uploadReport()).toMatchObject({ rowCount: 3, newRowCount: 3, duplicateRowCount: 0, allDuplicate: false });
    const rows = await db.transaction.findMany({ where: { orgId }, orderBy: { transactionId: "asc" } });
    expect(rows.map((r) => r.transactionId)).toEqual(["TXNR1", "TXNR2", "TXNR3"]);
    for (const r of rows) {
      expect(r).toMatchObject({ disbursementId: "DISB0000AA", disbursementDate: "2026-04-16", companyName: "Example Co", donationMethod: null, donationType: null });
    }
    expect(rows[0]).toMatchObject({ donationAmountCents: 120000, matchAmountCents: 30000, isOrganizationalLevel: false });
    expect(rows[2].isOrganizationalLevel).toBe(true);

    expect(await uploadReport()).toMatchObject({ rowCount: 3, newRowCount: 0, duplicateRowCount: 3, allDuplicate: true });
    expect(await db.transaction.count({ where: { orgId } })).toBe(3);
  });

  it("an owner assigned with a comment rule covers the matching gift, and the disbursement completes", async () => {
    await makeAccountMapRule(orgId, { companyName: "Example Co", donationMethod: null, donationType: null });
    await uploadReport();
    expect(await getNavCounts(orgId)).toEqual({ unassignedQueue: 2, disbursementHolds: 0 });

    const r1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "TXNR1" } });
    await transactionService.assignOwner(orgId, r1.id, 201, true, AUDIT);

    expect((await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "TXNR2" } })).budgetOwnerId).toBe(201);
    await db.disbursementEvent.findFirstOrThrow({ where: { orgId, disbursementId: "DISB0000AA" } });
    expect(await getNavCounts(orgId)).toEqual({ unassignedQueue: 0, disbursementHolds: 0 });
  });
});

describeDb("donor data stays out of the workflow log", () => {
  it("no workflow event payload carries a donor field", async () => {
    await makeAccountMapRule(orgId);
    await upload(FILE);
    const t1 = await db.transaction.findFirstOrThrow({ where: { orgId, transactionId: "T-1" } });
    await transactionService.assignOwner(orgId, t1.id, 201, true, AUDIT);
    await transactionService.listTransactions(orgId);

    const payloads = (await db.workflowEvent.findMany({ where: { orgId } })).map((e) => e.payload ?? "");
    expect(payloads.length).toBeGreaterThan(0);
    for (const p of payloads) for (const f of DONOR_FIELDS) expect(p).not.toContain(f);
  });
});
