/**
 * The incremental read's overlap against real Postgres: a node that changed while the read
 * paged past it is read next run, and re-reading the overlap writes nothing new. Skipped
 * unless SHOPIFY_READ_DATABASE_URL is set.
 */
import { it, expect, beforeEach, afterAll } from "vitest";
import { prisma } from "../../src/db/client.js";
import { ingestNode } from "../../src/ingest/ingestNode.js";
import { readSinceIso, advanceWatermark } from "../../src/sync/cursor.js";
import { EventSource, ObjectType } from "../../src/generated/prisma/client.js";
import { describeDb } from "../helpers/db.js";

const STORE = "watermark-overlap-test.myshopify.com";
const OT = ObjectType.ORDER;
const CUTOVER = "2026-01-01T00:00:00.000Z";

const order = (n: number, updatedAt: string) => ({
  id: `gid://shopify/Order/${n}`,
  legacyResourceId: String(n),
  name: `#${n}`,
  updatedAt,
  displayFinancialStatus: "PAID",
  currentTotalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
});

/** One incremental run as the stream does it: read from the watermark, ingest, advance. */
async function runRead(returned: ReturnType<typeof order>[], readStartedAt: Date): Promise<void> {
  const since = new Date(await readSinceIso(prisma, STORE, OT, CUTOVER));
  let max: Date | null = null;
  for (const node of returned.filter((o) => new Date(o.updatedAt) >= since)) {
    const res = await ingestNode(prisma, { storeId: STORE, objectType: OT, node, source: EventSource.INCREMENTAL });
    if (res.occurredAt && (!max || res.occurredAt > max)) max = res.occurredAt;
  }
  await advanceWatermark(prisma, STORE, OT, max, readStartedAt);
}

const watermark = async () =>
  (await prisma.syncState.findUnique({ where: { storeId_objectType: { storeId: STORE, objectType: OT } } }))
    ?.lastUpdatedAtProcessed ?? null;

async function clean() {
  await prisma.shopifyRawEvent.deleteMany({ where: { storeId: STORE } });
  await prisma.shopOrderLine.deleteMany({ where: { storeId: STORE } });
  await prisma.shopOrder.deleteMany({ where: { storeId: STORE } });
  await prisma.syncState.deleteMany({ where: { storeId: STORE } });
}

// Run 1 starts at 12:00:00. Orders 1 and 2 change at 12:00:03; the read has already paged past
// that second, so order 1 sorts behind the cursor and is not returned. Order 3 changes at
// 12:00:04 and is returned, which would lift a plain max-seen watermark past order 1.
const R1 = new Date("2026-12-14T12:00:00.000Z");
const R2 = new Date("2026-12-14T12:10:00.000Z");
const T = "2026-12-14T12:00:03Z";
const o1 = order(9101, T);
const o2 = order(9102, T);
const o3 = order(9103, "2026-12-14T12:00:04Z");

describeDb("watermark overlap", () => {
  beforeEach(clean);
  afterAll(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it("reads next run an order that sorted behind the cursor in the same second", async () => {
    await runRead([o2, o3], R1);
    expect(await prisma.shopOrder.count({ where: { storeId: STORE, shopifyGid: o1.id } })).toBe(0);

    await runRead([o1, o2, o3], R2);

    expect(await prisma.shopOrder.count({ where: { storeId: STORE, shopifyGid: o1.id } })).toBe(1);
  });

  it("re-reading the overlap writes no duplicate events or rows and never moves the watermark back", async () => {
    await runRead([o1, o2, o3], R1);
    const afterFirst = await watermark();
    const eventsAfterFirst = await prisma.shopifyRawEvent.count({ where: { storeId: STORE } });

    await runRead([o1, o2, o3], R2);

    expect(await prisma.shopifyRawEvent.count({ where: { storeId: STORE } })).toBe(eventsAfterFirst);
    expect(eventsAfterFirst).toBe(3);
    expect(await prisma.shopOrder.count({ where: { storeId: STORE } })).toBe(3);
    const afterSecond = await watermark();
    if (!afterFirst || !afterSecond) throw new Error("watermark not set");
    expect(afterSecond.getTime()).toBeGreaterThanOrEqual(afterFirst.getTime());
  });
});
