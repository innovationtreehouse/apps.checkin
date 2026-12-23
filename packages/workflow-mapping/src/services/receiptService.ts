import { httpError } from "@checkin/component-kit";
import { apply as applyMove } from "@checkin/lifecycle";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { db } from "../db";
import { receivedReceiptStateEnum, type ReceivedReceiptState } from "../db/schema";
import { executePushAndSettle, type ApplyResult } from "../lib/apply-receipt";
import { insertAuditEvent, parseAuditDetails } from "../lib/audit";
import { LEG_LABEL, receiptLegs, type CloseOutBody } from "../lib/legs";
import { parseStoredReceipt, storedQuantities } from "../lib/parse-receipt";
import { needsStockCount } from "../lib/stock-count";
import { getOrgId, ports, requireActor } from "../runtime";
import { areAllLinesResolved, canMove, receivedReceiptMachine, type MoveAudit } from "../workflows/received-receipt.machine";
import { loadReceipt } from "./receiptLookup";

function asState(raw: string): ReceivedReceiptState {
  const state = receivedReceiptStateEnum.find((s) => s === raw);
  if (!state) throw httpError(400, "Invalid state");
  return state;
}

/** Open receive-queue lines per receipt, in one call for every resolved receipt given; only a resolved receipt has queued lines. */
export async function openBackorders(rows: { receiptId: string; state: string }[]): Promise<Map<string, number>> {
  const ids = rows.filter((r) => r.state === "resolved").map((r) => r.receiptId);
  return ids.length ? ports().inventorySink.openBackorders(ids) : new Map();
}

export const receiptService = {
  /** Queue rows, newest first; `states` filters (e.g. APPLY_FAILED_QUEUE_STATES), `receiptIds` narrows to those receipts. */
  async list(states?: string[], receiptIds?: string[]) {
    await requireActor();
    const filter = states?.map(asState);
    const rows = await db.receivedReceipt.findMany({
      where: {
        orgId: await getOrgId(),
        ...(filter ? { state: { in: filter } } : {}),
        ...(receiptIds ? { receiptId: { in: receiptIds } } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    const backorders = await openBackorders(rows);

    return rows.map((row) => {
      const parsed = parseStoredReceipt(row.receiptJson);
      const r = parsed.ok ? parsed.receipt : null;
      return {
        id: row.id,
        orgId: row.orgId,
        receiptId: row.receiptId,
        state: row.state,
        vendorName: r?.vendorName ?? null,
        receiptTotalCents: r?.receiptTotalCents ?? null,
        currency: r?.currency ?? DEFAULT_CURRENCY,
        lineItemCount: r?.lineItems.length ?? 0,
        openBackorders: backorders.get(row.receiptId) ?? 0,
        validationNotes: row.validationNotes,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  },

  /** Counts for the Receiving tabs; `applying` is in progress and needs no one. */
  async counts(): Promise<Record<"pending_review" | "apply_failed" | "applying", number>> {
    await requireActor();
    const rows = await db.receivedReceipt.groupBy({
      by: ["state"],
      _count: { _all: true },
      where: { orgId: await getOrgId(), state: { in: ["pending_review", "apply_failed", "applying"] } },
    });
    const counts = { pending_review: 0, apply_failed: 0, applying: 0 };
    for (const row of rows) {
      if (row.state === "pending_review" || row.state === "apply_failed" || row.state === "applying") {
        counts[row.state] = row._count._all;
      }
    }
    return counts;
  },

  /** One receipt with its lines. Never returns the stored receipt blob or submitter/reimbursement fields. */
  async detail(receiptId: number) {
    await requireActor();
    const { receiptJson, ...receipt } = await loadReceipt(receiptId);
    const backorders = await openBackorders([receipt]);
    const parsed = parseStoredReceipt(receiptJson);
    if (!parsed.ok) throw httpError(422, parsed.error);
    const p = parsed.receipt;
    const lineStatuses = await db.receivedReceiptLineStatus.findMany({
      where: { receivedReceiptId: receiptId },
      orderBy: { receiptLineItemId: "asc" },
    });

    // Money stays integer cents; the client formats once at render.
    const parsedReceipt = {
      receiptId: p.receiptId,
      orgId: p.orgId,
      vendorName: p.vendorName,
      currency: p.currency,
      receiptTotalCents: p.receiptTotalCents,
      taxCents: p.taxCents,
      shippingCents: p.shippingCents,
      discountCents: p.discountCents,
      receiptDate: p.receiptDate,
      isInKind: p.isInKind,
      openBackorders: backorders.get(receipt.receiptId) ?? 0,
      lineItems: p.lineItems.map((li) => ({
        receiptLineItemId: li.receiptLineItemId,
        lineNumber: li.lineNumber,
        description: li.description,
        partNumber: li.partNumber,
        manufacturer: li.manufacturer,
        quantity: li.quantity,
        unitPriceCents: li.unitPriceCents,
        totalPriceCents: li.totalPriceCents,
        isDelayed: li.isDelayed,
      })),
    };

    return { receipt, parsedReceipt, lineStatuses };
  },

  async proceed(receiptId: number): Promise<{ state: ReceivedReceiptState }> {
    const actor = await requireActor();
    const received = await loadReceipt(receiptId);

    if (!canMove(received.state, "proceed")) {
      throw httpError(409, `Cannot proceed receipt in state "${received.state}"`);
    }

    const lineStatuses = await db.receivedReceiptLineStatus.findMany({ where: { receivedReceiptId: receiptId } });
    const quantities = storedQuantities(received.receiptJson);
    if (!areAllLinesResolved(lineStatuses, quantities)) {
      const unrecognized = lineStatuses.filter((ls) => ls.recognitionStatus === "unrecognized").length;
      const uncounted = lineStatuses.filter((ls) => needsStockCount(ls, quantities.get(ls.receiptLineItemId))).length;
      throw httpError(400, [
        ...(unrecognized ? [`${unrecognized} line item(s) still unrecognized`] : []),
        ...(uncounted ? [`${uncounted} line item(s) still need a stock count`] : []),
      ].join("; "));
    }

    // Compare-and-set: a concurrent proceed (manual or auto) that already moved it wins.
    const moved = await applyMove(db, receivedReceiptMachine, { id: receiptId, orgId: received.orgId }, "proceed", {
      actor: { actorUserId: actor.id, actorUsername: actor.name },
      with: { matchingPendingSince: null },
      record: (): MoveAudit => ({ orgId: received.orgId, eventType: "receipt_proceeded" }),
    });
    if (!moved.applied || !moved.moved) throw httpError(409, "Receipt was already proceeded");

    return { state: moved.to };
  },

  /** Push an `applying` receipt and settle it. */
  async apply(receiptId: number): Promise<ApplyResult> {
    const actor = await requireActor();
    const received = await loadReceipt(receiptId);

    if (!canMove(received.state, "pushSucceeded")) {
      throw httpError(409, `Cannot apply receipt in state "${received.state}"`);
    }
    const parsed = parseStoredReceipt(received.receiptJson);
    if (!parsed.ok) throw httpError(422, parsed.error);

    const result = await executePushAndSettle(receiptId, received, actor.id, actor.name);
    if (!result) throw httpError(409, "Receipt is already being applied");
    return result;
  },

  /** Sends a failed receipt back to apply, or restarts one left `applying`, which stays where it is. */
  async retryApply(receiptId: number): Promise<{ state: ReceivedReceiptState }> {
    const actor = await requireActor();
    const received = await loadReceipt(receiptId);
    const restart = received.state === "applying";

    if (!restart && !canMove(received.state, "retry")) {
      throw httpError(409, `Cannot retry receipt in state "${received.state}"`);
    }

    // Compare-and-set on the row as loaded; an apply racing an in-flight push gets 409 from its claim, and any re-send is a replay.
    const asLoaded = { updatedAt: received.updatedAt };
    const by = { actorUserId: actor.id, actorUsername: actor.name };
    const row = { orgId: received.orgId, eventType: "receipt_retry_started" } as const;
    if (restart) {
      await db.$transaction(async (tx) => {
        const { count } = await tx.receivedReceipt.updateMany({
          where: { id: receiptId, state: "applying", ...asLoaded },
          data: { updatedAt: new Date() },
        });
        if (count !== 1) throw httpError(409, "Receipt was already retried");
        await insertAuditEvent(tx, { ...row, ...by, receivedReceiptId: receiptId, fromState: "applying", toState: "applying" });
      });
      return { state: "applying" };
    }

    const moved = await applyMove(db, receivedReceiptMachine, { id: receiptId, orgId: received.orgId }, "retry", {
      actor: by,
      where: asLoaded,
      record: () => row,
    });
    if (!moved.applied || !moved.moved) throw httpError(409, "Receipt was already retried");
    return { state: moved.to };
  },

  /**
   * Closes an apply_failed receipt as handled by hand, for good. Every leg that never applied needs
   * a disposition and the close needs a note; the state change and its audit row commit together.
   */
  async closeOut(receiptId: number, body: CloseOutBody): Promise<{ state: ReceivedReceiptState }> {
    const actor = await requireActor();
    const received = await loadReceipt(receiptId);

    if (!canMove(received.state, "closeOut")) {
      throw httpError(409, `Cannot close out receipt in state "${received.state}"`);
    }
    const parsed = parseStoredReceipt(received.receiptJson);
    if (!parsed.ok) throw httpError(422, parsed.error);

    const lineStatuses = await db.receivedReceiptLineStatus.findMany({ where: { receivedReceiptId: receiptId } });
    const legs = receiptLegs(received, parsed.receipt.isInKind, lineStatuses);
    const unapplied = legs.filter((l) => !l.applied).map((l) => l.leg);
    const missing = unapplied.filter((leg) => !body.legs[leg]);
    if (missing.length) throw httpError(400, `Say how each part not applied was settled: ${missing.map((l) => LEG_LABEL[l]).join(", ")}`);
    const extra = Object.keys(body.legs).filter((leg) => !unapplied.some((u) => u === leg));
    if (extra.length) throw httpError(400, `Not a part left to settle on this receipt: ${extra.join(", ")}`);

    const details = {
      note: body.note,
      legs: Object.fromEntries(legs.map(({ leg, applied }) => [leg, applied ? "applied" : body.legs[leg]])),
    };

    // Compare-and-set: a retry or another close-out that moved it first wins.
    const moved = await applyMove(db, receivedReceiptMachine, { id: receiptId, orgId: received.orgId }, "closeOut", {
      actor: { actorUserId: actor.id, actorUsername: actor.name },
      where: { updatedAt: received.updatedAt },
      with: { validationNotes: null, applyFirstFailedAt: null },
      record: (): MoveAudit => ({ orgId: received.orgId, eventType: "receipt_closed_by_hand", details: JSON.stringify(details) }),
    });
    if (!moved.applied || !moved.moved) throw httpError(409, "Receipt changed since it was loaded");

    return { state: moved.to };
  },

  async auditLog(opts: { receiptId?: number | null; limit?: number | null; before?: Date | null } = {}) {
    await requireActor();
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 500);
    const before = opts.before && !Number.isNaN(opts.before.getTime()) ? opts.before : null;
    const rows = await db.workflowAuditLog.findMany({
      where: {
        orgId: await getOrgId(),
        ...(opts.receiptId ? { receivedReceiptId: opts.receiptId } : {}),
        ...(before ? { createdAt: { lt: before } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });

    return rows.map((row) => ({
      id: row.id,
      actorUserId: row.actorUserId,
      actorUsername: row.actorUsername,
      eventType: row.eventType,
      receivedReceiptId: row.receivedReceiptId,
      lineStatusId: row.lineStatusId,
      fromState: row.fromState,
      toState: row.toState,
      details: parseAuditDetails(row.details),
      createdAt: row.createdAt.toISOString(),
    }));
  },
};
