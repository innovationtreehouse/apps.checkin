/**
 * The watermark never moves past the read's start minus the safety lag, so a node that
 * changed while the read paged past it is read again next run.
 */
import { it, expect, vi } from "vitest";
import type { PrismaClient } from "../../src/db/client.js";
import { ObjectType } from "../../src/generated/prisma/client.js";
import { advanceWatermark, WATERMARK_SAFETY_LAG_MS } from "../../src/sync/cursor.js";

function prismaWithWatermark(stored: Date | null) {
  const upsert = vi.fn(async () => ({}));
  const prisma = {
    syncState: {
      findUnique: vi.fn(async () => (stored ? { lastUpdatedAtProcessed: stored } : null)),
      upsert,
    },
  } as unknown as PrismaClient;
  return { prisma, upsert };
}

const readStartedAt = new Date("2026-12-14T12:00:00.000Z");
const ceiling = new Date(readStartedAt.getTime() - WATERMARK_SAFETY_LAG_MS);

it("holds the watermark behind the read's start when the batch reaches past it", async () => {
  const { prisma, upsert } = prismaWithWatermark(null);

  await advanceWatermark(prisma, "s", ObjectType.ORDER, new Date("2026-12-14T12:00:06.000Z"), readStartedAt);

  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { lastUpdatedAtProcessed: ceiling } }));
});

it("takes the batch's newest timestamp when it is older than the ceiling", async () => {
  const { prisma, upsert } = prismaWithWatermark(null);
  const older = new Date("2026-12-14T11:00:00.000Z");

  await advanceWatermark(prisma, "s", ObjectType.ORDER, older, readStartedAt);

  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { lastUpdatedAtProcessed: older } }));
});

it("never moves a stored watermark backward to reach the ceiling", async () => {
  const { prisma, upsert } = prismaWithWatermark(new Date("2026-12-14T11:58:00.000Z"));

  await advanceWatermark(prisma, "s", ObjectType.ORDER, new Date("2026-12-14T12:00:06.000Z"), readStartedAt);

  expect(upsert).not.toHaveBeenCalled();
});
