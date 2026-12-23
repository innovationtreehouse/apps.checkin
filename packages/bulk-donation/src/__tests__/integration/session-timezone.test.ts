/** The times a donor is recorded and replaced are the same whatever zone the database session is in. */
import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { recordInKindDonor } from "../../inKind";
import { describeDb } from "../helpers/db";
import { configureTestRuntime, TEST_ORG_ID } from "../helpers/factories";

// `pg` reads PGOPTIONS when it connects, so every connection in this file's pool gets the zone.
vi.stubEnv("PGOPTIONS", "-c timezone=America/Los_Angeles");

const HOUR_MS = 60 * 60 * 1000;
const RECEIPT_ID = "11111111-1111-4111-8111-111111111111";
const DONOR = { firstName: "Jane", lastName: "Doe", companyName: "Acme", email: "donor@example.org", noEmail: false };

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.inKindDonation.deleteMany({});
  await db.inKindSyncMark.deleteMany({});
  configureTestRuntime();
});

describeDb("a database session outside UTC", () => {
  it("runs these tests in that zone", async () => {
    expect(await db.$queryRaw`SELECT current_setting('TimeZone') AS zone`).toEqual([{ zone: "America/Los_Angeles" }]);
  });

  it("stamps a recorded and a replaced donor with the current moment", async () => {
    await recordInKindDonor(TEST_ORG_ID, RECEIPT_ID, DONOR, 0);
    await recordInKindDonor(TEST_ORG_ID, RECEIPT_ID, { ...DONOR, firstName: "John" }, 1);
    const { donorRecordedAt, donorReplacedAt } = await db.inKindDonation.findUniqueOrThrow({
      where: { orgId_receiptId: { orgId: TEST_ORG_ID, receiptId: RECEIPT_ID } },
    });
    expect(Math.abs(donorRecordedAt!.getTime() - Date.now())).toBeLessThan(HOUR_MS);
    expect(Math.abs(donorReplacedAt!.getTime() - Date.now())).toBeLessThan(HOUR_MS);
  });
});
