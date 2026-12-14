/**
 * Integration tests against a real Postgres. Skipped unless SHOPIFY_READ_DATABASE_URL is set
 * (and `prisma migrate deploy` has been run against it). In CI, point SHOPIFY_READ_DATABASE_URL
 * at a Testcontainers / local Postgres.
 *
 *   SHOPIFY_READ_DATABASE_URL=postgresql://... npm test
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { prisma } from "../../src/db/client.js";
import { injectFixtures } from "../../src/ingest/inject.js";
import { ingestNode } from "../../src/ingest/ingestNode.js";
import { projectNode } from "../../src/loader/index.js";
import { EventSource, ObjectType } from "../../src/generated/prisma/client.js";
import { describeDb } from "../helpers/db.js";

const STORE = "test-store.myshopify.com";

describeDb("projection into live tables (real Postgres)", () => {
  // Scope every delete to THIS suite's store so it never clobbers a sibling suite
  // running in parallel against the same database (vitest runs test files concurrently).
  const wipe = async () => {
    await prisma.shopifyRawEvent.deleteMany({ where: { storeId: STORE } });
    await prisma.shopOrderLine.deleteMany({ where: { storeId: STORE } });
    await prisma.shopRefund.deleteMany({ where: { storeId: STORE } });
    await prisma.shopOrder.deleteMany({ where: { storeId: STORE } });
    await prisma.shopBalanceTransaction.deleteMany({ where: { storeId: STORE } });
    await prisma.shopPayout.deleteMany({ where: { storeId: STORE } });
  };
  beforeEach(wipe);
  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  const orderNode = (overrides: Record<string, unknown> = {}) => ({
    id: "gid://shopify/Order/1001",
    legacyResourceId: "1001",
    name: "#1001",
    email: "buyer@example.com",
    updatedAt: "2026-02-01T10:00:00Z",
    displayFinancialStatus: "PAID",
    currentTotalPriceSet: { shopMoney: { amount: "100.00", currencyCode: "USD" } },
    lineItems: { nodes: [{ id: "gid://shopify/LineItem/2001", sku: "WIDGET-1", quantity: 2, originalUnitPriceSet: { shopMoney: { amount: "50.00", currencyCode: "USD" } } }] },
    refunds: [],
    ...overrides,
  });

  it("is idempotent — ingesting the same order twice yields one row", async () => {
    const fixture = [{ objectType: ObjectType.ORDER, node: orderNode() }];
    await injectFixtures(prisma, fixture, { storeId: STORE, test: true });
    await injectFixtures(prisma, fixture, { storeId: STORE, test: true });

    expect(await prisma.shopOrder.count({ where: { storeId: STORE } })).toBe(1);
    expect(await prisma.shopOrderLine.count({ where: { storeId: STORE } })).toBe(1);
    // The identical re-read is not appended a second time.
    expect(await prisma.shopifyRawEvent.count({ where: { storeId: STORE, objectType: ObjectType.ORDER } })).toBe(1);
  });

  it("captures a status change on a later event (cancellation/refund)", async () => {
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode() }], { storeId: STORE });
    await injectFixtures(
      prisma,
      [{ objectType: ObjectType.ORDER, node: orderNode({ updatedAt: "2026-03-01T00:00:00Z", cancelledAt: "2026-03-01T00:00:00Z", displayFinancialStatus: "REFUNDED" }) }],
      { storeId: STORE },
    );

    const row = await prisma.shopOrder.findUnique({
      where: { storeId_shopifyGid: { storeId: STORE, shopifyGid: "gid://shopify/Order/1001" } },
    });
    expect(row?.financialStatus).toBe("REFUNDED");
    expect(row?.cancelledAt).not.toBeNull();
    // A changed payload IS appended, so two raw events exist.
    expect(await prisma.shopifyRawEvent.count({ where: { storeId: STORE, objectType: ObjectType.ORDER } })).toBe(2);
  });

  it("ignores an OLDER payload arriving after a newer one (newest-wins on updatedAt)", async () => {
    const newer = orderNode({
      updatedAt: "2026-03-01T00:00:00Z",
      cancelledAt: "2026-03-01T00:00:00Z",
      displayFinancialStatus: "REFUNDED",
      totalRefundedSet: { shopMoney: { amount: "100.00", currencyCode: "USD" } },
      lineItems: { nodes: [] },
      refunds: [{ id: "gid://shopify/Refund/3001", createdAt: "2026-03-01T00:00:00Z", totalRefundedSet: { shopMoney: { amount: "100.00", currencyCode: "USD" } } }],
    });
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: newer }], { storeId: STORE });
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode() }], { storeId: STORE });

    const row = await prisma.shopOrder.findUnique({
      where: { storeId_shopifyGid: { storeId: STORE, shopifyGid: "gid://shopify/Order/1001" } },
    });
    expect(row?.financialStatus).toBe("REFUNDED");
    expect(row?.totalRefundedCents).toBe(10000);
    expect(row?.cancelledAt).not.toBeNull();
    expect(row?.updatedAt?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    // The stale node's line item is not projected either — children follow the order guard.
    expect(await prisma.shopOrderLine.count({ where: { storeId: STORE } })).toBe(0);
    // The stale payload is still logged; only projection is skipped.
    expect(await prisma.shopifyRawEvent.count({ where: { storeId: STORE, objectType: ObjectType.ORDER } })).toBe(2);
  });

  it("stores signed balance transactions whose nets sum to the payout net", async () => {
    const fixtures = [
      { objectType: ObjectType.PAYOUT, node: { id: "gid://shopify/ShopifyPaymentsPayout/5001", net: { amount: "77.00", currencyCode: "USD" }, status: "PAID", issuedAt: "2026-02-05T00:00:00Z" } },
      { objectType: ObjectType.BALANCE_TXN, node: { id: "gid://shopify/ShopifyPaymentsBalanceTransaction/9001", type: "CHARGE", amount: { amount: "100.00", currencyCode: "USD" }, fee: { amount: "3.00" }, net: { amount: "97.00" }, associatedPayout: { id: "gid://shopify/ShopifyPaymentsPayout/5001" }, associatedOrder: { id: "gid://shopify/Order/1001" } } },
      { objectType: ObjectType.BALANCE_TXN, node: { id: "gid://shopify/ShopifyPaymentsBalanceTransaction/9002", type: "REFUND", amount: { amount: "-20.00", currencyCode: "USD" }, fee: { amount: "0.00" }, net: { amount: "-20.00" }, associatedPayout: { id: "gid://shopify/ShopifyPaymentsPayout/5001" }, associatedOrder: { id: "gid://shopify/Order/1001" } } },
    ];
    await injectFixtures(prisma, fixtures, { storeId: STORE });

    const payout = await prisma.shopPayout.findUnique({
      where: { storeId_payoutGid: { storeId: STORE, payoutGid: "gid://shopify/ShopifyPaymentsPayout/5001" } },
    });
    const txns = await prisma.shopBalanceTransaction.findMany({ where: { storeId: STORE, payoutGid: "gid://shopify/ShopifyPaymentsPayout/5001" } });
    const sum = txns.reduce((s, t) => s + t.netCents, 0);

    expect(payout?.netCents).toBe(7700);
    expect(sum).toBe(payout?.netCents);
    expect(txns.some((t) => t.netCents < 0)).toBe(true); // negative refund stored
  });

  const PAYOUT_GID = "gid://shopify/ShopifyPaymentsPayout/5001";
  const payoutNode = (status: string, net: string) => ({ id: PAYOUT_GID, status, net: { amount: net, currencyCode: "USD" }, issuedAt: "2026-02-05T00:00:00Z" });
  const TXN_GID = "gid://shopify/ShopifyPaymentsBalanceTransaction/9001";
  const txnNode = (associatedPayout: { id: string } | null) => ({ id: TXN_GID, type: "CHARGE", amount: { amount: "100.00", currencyCode: "USD" }, fee: { amount: "3.00" }, net: { amount: "97.00" }, associatedPayout });
  const ingest = (objectType: ObjectType, node: unknown) => ingestNode(prisma, { storeId: STORE, objectType, node, source: EventSource.INCREMENTAL });
  const project = (objectType: ObjectType, node: unknown, rawEventId: bigint) =>
    prisma.$transaction((tx) => projectNode(tx, STORE, objectType, node, EventSource.INCREMENTAL, rawEventId));

  it("an older payout payload cannot overwrite a newer one, whose own re-projection still applies", async () => {
    const older = payoutNode("IN_TRANSIT", "50.00");
    const newer = payoutNode("PAID", "77.00");
    const { rawEventId: olderId } = await ingest(ObjectType.PAYOUT, older);
    const { rawEventId: newerId } = await ingest(ObjectType.PAYOUT, newer);
    const row = () => prisma.shopPayout.findFirst({ where: { storeId: STORE, payoutGid: PAYOUT_GID } });

    await project(ObjectType.PAYOUT, older, olderId);
    expect(await row()).toMatchObject({ status: "PAID", netCents: 7700 });

    await prisma.shopPayout.updateMany({ where: { storeId: STORE }, data: { netCents: 1 } });
    await project(ObjectType.PAYOUT, newer, newerId);
    expect(await row()).toMatchObject({ status: "PAID", netCents: 7700 });
  });

  it("an older balance transaction payload cannot detach it from its payout", async () => {
    const older = txnNode(null);
    const { rawEventId: olderId } = await ingest(ObjectType.BALANCE_TXN, older);
    await ingest(ObjectType.BALANCE_TXN, txnNode({ id: PAYOUT_GID }));

    await project(ObjectType.BALANCE_TXN, older, olderId);
    const row = await prisma.shopBalanceTransaction.findFirst({ where: { storeId: STORE, txnGid: TXN_GID } });
    expect(row?.payoutGid).toBe(PAYOUT_GID);
  });

  it("a replay of the newest balance transaction event re-applies it", async () => {
    const newer = txnNode({ id: PAYOUT_GID });
    const { rawEventId: newerId } = await ingest(ObjectType.BALANCE_TXN, newer);
    const row = () => prisma.shopBalanceTransaction.findFirst({ where: { storeId: STORE, txnGid: TXN_GID } });

    await prisma.shopBalanceTransaction.updateMany({ where: { storeId: STORE }, data: { netCents: 1, feeCents: 1, payoutGid: null } });
    await project(ObjectType.BALANCE_TXN, newer, newerId);
    expect(await row()).toMatchObject({ netCents: 9700, feeCents: 300, payoutGid: PAYOUT_GID });
  });

  it("tags injected rows by source in the append-only log", async () => {
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode() }], { storeId: STORE, test: true });
    const events = await prisma.shopifyRawEvent.findMany({ where: { storeId: STORE } });
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe(EventSource.TEST_LOADED);
  });

  const orderRow = () =>
    prisma.shopOrder.findUnique({
      where: { storeId_shopifyGid: { storeId: STORE, shopifyGid: "gid://shopify/Order/1001" } },
    });

  it("--test forces the order's test flag on and stamps TEST_LOADED on the live row", async () => {
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode({ test: false }) }], {
      storeId: STORE,
      test: true,
    });
    expect(await orderRow()).toMatchObject({ test: true, source: EventSource.TEST_LOADED });
  });

  it("stamps HAND_LOADED on injected payouts and balance transactions", async () => {
    await injectFixtures(
      prisma,
      [
        { objectType: ObjectType.PAYOUT, node: { id: "gid://shopify/ShopifyPaymentsPayout/5001", net: { amount: "1.00", currencyCode: "USD" } } },
        { objectType: ObjectType.BALANCE_TXN, node: { id: "gid://shopify/ShopifyPaymentsBalanceTransaction/9001", type: "CHARGE", amount: { amount: "1.00", currencyCode: "USD" }, fee: { amount: "0.00" }, net: { amount: "1.00" } } },
      ],
      { storeId: STORE },
    );
    expect((await prisma.shopPayout.findFirst({ where: { storeId: STORE } }))?.source).toBe(EventSource.HAND_LOADED);
    expect((await prisma.shopBalanceTransaction.findFirst({ where: { storeId: STORE } }))?.source).toBe(EventSource.HAND_LOADED);
  });

  it("an API re-ingest of the same gid restamps a hand-loaded row", async () => {
    await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode({ email: "fixture@example.com" }) }], {
      storeId: STORE,
    });
    expect((await orderRow())?.source).toBe(EventSource.HAND_LOADED);

    await ingestNode(prisma, { storeId: STORE, objectType: ObjectType.ORDER, node: orderNode(), source: EventSource.INCREMENTAL });
    expect(await orderRow()).toMatchObject({ source: EventSource.INCREMENTAL, customerEmail: "buyer@example.com" });
  });

  it("refuses an inject that reuses the GID of an API-synced row, writing nothing", async () => {
    await ingestNode(prisma, { storeId: STORE, objectType: ObjectType.ORDER, node: orderNode(), source: EventSource.BACKFILL });
    const fixtures = [
      { objectType: ObjectType.PAYOUT, node: { id: "gid://shopify/ShopifyPaymentsPayout/5001", net: { amount: "1.00", currencyCode: "USD" } } },
      { objectType: ObjectType.ORDER, node: orderNode({ email: "fixture@example.com", updatedAt: "2030-01-01T00:00:00Z" }) },
    ];

    await expect(injectFixtures(prisma, fixtures, { storeId: STORE })).rejects.toThrow(/gid:\/\/shopify\/Order\/1001/);
    expect(await orderRow()).toMatchObject({ source: EventSource.BACKFILL, customerEmail: "buyer@example.com" });
    expect(await prisma.shopPayout.count({ where: { storeId: STORE } })).toBe(0);
    expect(await prisma.shopifyRawEvent.count({ where: { storeId: STORE } })).toBe(1);
  });

  it("re-injecting a hand-loaded GID is allowed", async () => {
    const fixture = [{ objectType: ObjectType.ORDER, node: orderNode() }];
    await injectFixtures(prisma, fixture, { storeId: STORE });
    await expect(
      injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode({ name: "#fixed" }) }], { storeId: STORE }),
    ).resolves.toHaveLength(1);
    expect((await orderRow())?.name).toBe("#fixed");
  });

  describe("the store's copy outranks a hand-made one", () => {
    const storeRead = (node: unknown, source: EventSource = EventSource.INCREMENTAL) =>
      ingestNode(prisma, { storeId: STORE, objectType: ObjectType.ORDER, node, source });
    const handProject = (node: unknown) =>
      prisma.$transaction((tx) => projectNode(tx, STORE, ObjectType.ORDER, node, EventSource.HAND_LOADED, 1n));

    it("a store version replaces a hand-made one stamped later", async () => {
      await injectFixtures(
        prisma,
        [{ objectType: ObjectType.ORDER, node: orderNode({ email: "fixture@example.com", updatedAt: "2026-02-01T11:00:00Z" }) }],
        { storeId: STORE },
      );
      await storeRead(orderNode({ updatedAt: "2026-02-01T10:00:00Z", displayFinancialStatus: "REFUNDED" }));

      const row = await orderRow();
      expect(row).toMatchObject({ source: EventSource.INCREMENTAL, customerEmail: "buyer@example.com", financialStatus: "REFUNDED" });
      expect(row?.updatedAt?.toISOString()).toBe("2026-02-01T10:00:00.000Z");
    });

    it("an older store snapshot still loses to the store version that replaced the hand-made one", async () => {
      await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode({ updatedAt: "2026-02-01T11:00:00Z" }) }], {
        storeId: STORE,
      });
      await storeRead(orderNode({ updatedAt: "2026-02-01T10:00:00Z", displayFinancialStatus: "REFUNDED" }));
      await storeRead(orderNode({ updatedAt: "2026-01-15T00:00:00Z", displayFinancialStatus: "PAID" }), EventSource.BACKFILL);

      expect(await orderRow()).toMatchObject({ source: EventSource.INCREMENTAL, financialStatus: "REFUNDED" });
    });

    it("a hand-made version never replaces a row the store wrote, even stamped later", async () => {
      await storeRead(orderNode(), EventSource.BACKFILL);
      await handProject(orderNode({ email: "fixture@example.com", updatedAt: "2026-02-01T11:00:00Z" }));
      expect(await orderRow()).toMatchObject({ source: EventSource.BACKFILL, customerEmail: "buyer@example.com" });

      await prisma.shopOrder.updateMany({ where: { storeId: STORE }, data: { source: null } });
      await handProject(orderNode({ email: "fixture@example.com", updatedAt: "2026-02-01T11:00:00Z" }));
      expect(await orderRow()).toMatchObject({ source: null, customerEmail: "buyer@example.com" });
    });

    const lineNode = (id: string, sku: string, quantity: number, amount: string) => ({
      id,
      sku,
      quantity,
      originalUnitPriceSet: { shopMoney: { amount, currencyCode: "USD" } },
    });
    const refundNode = (id: string, amount: string) => ({
      id,
      createdAt: "2026-02-01T09:00:00Z",
      totalRefundedSet: { shopMoney: { amount, currencyCode: "USD" } },
    });
    const injectHandMade = (node: unknown) =>
      injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node }], { storeId: STORE });

    it("a store version replacing a hand-made one reconciles its lines to the store's", async () => {
      await injectHandMade(
        orderNode({
          updatedAt: "2026-02-01T11:00:00Z",
          lineItems: {
            nodes: [
              lineNode("gid://shopify/LineItem/2001", "HAND-A", 9, "1.00"),
              lineNode("gid://shopify/LineItem/2002", "HAND-B", 1, "5.00"),
            ],
          },
        }),
      );
      await storeRead(
        orderNode({
          lineItems: {
            nodes: [
              lineNode("gid://shopify/LineItem/2001", "WIDGET-1", 2, "50.00"),
              lineNode("gid://shopify/LineItem/2003", "WIDGET-3", 1, "7.00"),
            ],
          },
        }),
      );

      const lines = await prisma.shopOrderLine.findMany({ where: { storeId: STORE }, orderBy: { lineGid: "asc" } });
      expect(lines.map(({ lineGid, sku, quantity, priceCents, removed }) => ({ lineGid, sku, quantity, priceCents, removed }))).toEqual([
        { lineGid: "gid://shopify/LineItem/2001", sku: "WIDGET-1", quantity: 2, priceCents: 5000, removed: false },
        { lineGid: "gid://shopify/LineItem/2002", sku: "HAND-B", quantity: 1, priceCents: 500, removed: true },
        { lineGid: "gid://shopify/LineItem/2003", sku: "WIDGET-3", quantity: 1, priceCents: 700, removed: false },
      ]);
    });

    it("a truncated store version replacing a hand-made one keeps the lines it did not list", async () => {
      await injectHandMade(
        orderNode({
          updatedAt: "2026-02-01T11:00:00Z",
          lineItems: {
            nodes: [
              lineNode("gid://shopify/LineItem/2001", "HAND-A", 9, "1.00"),
              lineNode("gid://shopify/LineItem/2002", "HAND-B", 1, "5.00"),
            ],
          },
        }),
      );
      await storeRead(
        orderNode({
          lineItems: {
            nodes: [lineNode("gid://shopify/LineItem/2001", "WIDGET-1", 2, "50.00")],
            pageInfo: { hasNextPage: true },
          },
        }),
      );

      const lines = await prisma.shopOrderLine.findMany({ where: { storeId: STORE }, orderBy: { lineGid: "asc" } });
      expect(lines.map(({ lineGid, sku, removed }) => ({ lineGid, sku, removed }))).toEqual([
        { lineGid: "gid://shopify/LineItem/2001", sku: "WIDGET-1", removed: false },
        { lineGid: "gid://shopify/LineItem/2002", sku: "HAND-B", removed: false },
      ]);
    });

    it("a store version replacing a hand-made one rewrites a refund they share and the order's refund total", async () => {
      await injectHandMade(
        orderNode({
          updatedAt: "2026-02-01T11:00:00Z",
          totalRefundedSet: { shopMoney: { amount: "99.00", currencyCode: "USD" } },
          refunds: [refundNode("gid://shopify/Refund/3001", "99.00")],
        }),
      );
      await storeRead(
        orderNode({
          totalRefundedSet: { shopMoney: { amount: "20.00", currencyCode: "USD" } },
          refunds: [refundNode("gid://shopify/Refund/3001", "20.00")],
        }),
      );

      const refunds = await prisma.shopRefund.findMany({ where: { storeId: STORE } });
      expect(refunds.map(({ refundGid, totalRefundedCents }) => ({ refundGid, totalRefundedCents }))).toEqual([
        { refundGid: "gid://shopify/Refund/3001", totalRefundedCents: 2000 },
      ]);
      expect((await orderRow())?.totalRefundedCents).toBe(2000);
    });

    it("accepted limit: a hand-made-only refund stays after a store version replaces the order", async () => {
      await injectHandMade(
        orderNode({ updatedAt: "2026-02-01T11:00:00Z", refunds: [refundNode("gid://shopify/Refund/3099", "99.00")] }),
      );
      await storeRead(orderNode({ refunds: [refundNode("gid://shopify/Refund/3001", "20.00")] }));

      const refunds = await prisma.shopRefund.findMany({ where: { storeId: STORE }, orderBy: { refundGid: "asc" } });
      expect(refunds.map(({ refundGid, totalRefundedCents }) => ({ refundGid, totalRefundedCents }))).toEqual([
        { refundGid: "gid://shopify/Refund/3001", totalRefundedCents: 2000 },
        { refundGid: "gid://shopify/Refund/3099", totalRefundedCents: 9900 },
      ]);
    });

    it("a hand-made order with no store version still projects as hand-loaded", async () => {
      await injectFixtures(prisma, [{ objectType: ObjectType.ORDER, node: orderNode({ email: "fixture@example.com" }) }], {
        storeId: STORE,
      });
      expect(await orderRow()).toMatchObject({ source: EventSource.HAND_LOADED, customerEmail: "fixture@example.com" });
    });
  });
});
