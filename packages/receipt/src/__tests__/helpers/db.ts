import { describeDb as gate } from "@checkin/pg-test-harness";
import type { ReceiptState } from "@checkin/receipt-types";
import { getPrisma } from "../../db";
import type { Prisma } from "../../generated/prisma/client";

export const describeDb = gate("RECEIPT_DATABASE_URL");

/** Puts the matching receipts straight into `state`, as a fixture: outside tests only the machine moves one. */
export function placeIn(where: Prisma.ReceiptDetailWhereInput, state: ReceiptState, also: Prisma.ReceiptDetailUncheckedUpdateManyInput = {}) {
  return getPrisma().receiptDetail.updateMany({ where, data: { ...also, state, legacyState: state } });
}

/** The receipt client unsealed, for fixtures that create a receipt in a given state. */
export const unsealed = () => getPrisma();
