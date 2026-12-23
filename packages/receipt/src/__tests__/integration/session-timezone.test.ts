/** The daily upload window and a recorded failure's time are the same whatever zone the database session is in. */
import { beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { recordFailure } from "../../repositories/receipt";
import { describeDb } from "../helpers/db";
import { clearAll, configure, manualDetails, recordingPorts, textFile, uploadRead } from "../helpers/setup";

// `pg` reads PGOPTIONS when it connects, so every connection in this file's pool gets the zone.
vi.stubEnv("PGOPTIONS", "-c timezone=America/Los_Angeles");

const HOUR_MS = 60 * 60 * 1000;
const manual = () => uploadRead(textFile(), "text/plain", { details: manualDetails() });

beforeEach(async () => {
  await clearAll();
  configure({
    receiptSink: recordingPorts().receiptSink,
    limits: {
      uploadsPerPersonPerDay: 1,
      mailUploadsPerPersonPerDay: 100,
      mailUploadsPerRaisedPersonPerDay: 100,
      uploadBytesPerPersonPerDay: 10 * 1024 * 1024,
      uploadBytesPerDay: 10 * 1024 * 1024,
      ocrCallsPerPersonPerDay: 100,
      mailWaitingPerSender: 100,
    },
  });
});

describeDb("a database session outside UTC", () => {
  it("runs these tests in that zone", async () => {
    expect(await db.$queryRaw`SELECT current_setting('TimeZone') AS zone`).toEqual([{ zone: "America/Los_Angeles" }]);
  });

  it("counts an upload for 24 hours", async () => {
    const { id } = await manual();
    await db.receipt.update({ where: { id }, data: { uploadedAt: new Date(Date.now() - 23 * HOUR_MS) } });
    await expect(manual()).rejects.toMatchObject({ status: 429 });
    await db.receipt.update({ where: { id }, data: { uploadedAt: new Date(Date.now() - 25 * HOUR_MS) } });
    await manual();
  });

  it("stamps a first failure with the current moment", async () => {
    const { id } = await manual();
    await recordFailure(db, id, new Error("failure text"));
    const { firstFailedAt } = await db.receipt.findUniqueOrThrow({ where: { id }, select: { firstFailedAt: true } });
    expect(Math.abs(firstFailedAt!.getTime() - Date.now())).toBeLessThan(HOUR_MS);
  });
});
