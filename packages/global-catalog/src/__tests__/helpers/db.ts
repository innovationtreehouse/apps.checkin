import { backendPid, describeDb as gate, waitersBehind } from "@checkin/pg-test-harness";
import { prisma, initDb } from "../../db";
import type { Prisma } from "../../generated/prisma/client";

export const describeDb = gate("CATALOG_DATABASE_URL");

export async function resetDb(): Promise<void> {
  // No-op without a database URL, so a `beforeAll(resetDb)` doesn't connect when the
  // describeDb gate skips the suite.
  if (!process.env.CATALOG_DATABASE_URL) return;
  await prisma.orgEvent.deleteMany();
  await prisma.workflowTransitionLog.deleteMany();
  await prisma.provisionalItemMappingLog.deleteMany();
  await prisma.conversionChallenge.deleteMany();
  await prisma.itemReferenceProposal.deleteMany();
  await prisma.itemReference.deleteMany();
  await prisma.referenceConflict.deleteMany();
  await prisma.provisionalItem.deleteMany();
  await prisma.item.deleteMany();
  await prisma.subcategory.deleteMany();
  await prisma.category.deleteMany();
  await prisma.provisionalPartSequence.deleteMany();
  await initDb();
}

/** Runs `action` while another transaction holds `hold` uncommitted, committing once `action` waits on its locks. */
export async function racing<T>(hold: (tx: Prisma.TransactionClient) => Promise<unknown>, action: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let held!: (pid: number) => void;
  const isHeld = new Promise<number>((r) => (held = r));
  const holder = prisma.$transaction(
    async (tx) => {
      await hold(tx);
      held(await backendPid(tx));
      await released;
    },
    { timeout: 20_000 },
  );
  const holderPid = await isHeld;
  const result = Promise.allSettled([action()]).then(([r]) => r);
  try {
    await waitersBehind(prisma, holderPid);
  } finally {
    release();
    await holder;
  }
  return result;
}
