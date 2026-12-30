import { stockUnits, type CompletedReceiptLineItem } from "@checkin/receipt-types";
import type { ReceivedReceiptLineStatusRow } from "../db/schema";
import { isInventoryLine } from "./legs";

export type CountedLine = Pick<ReceivedReceiptLineStatusRow, "recognitionStatus" | "assignedGtin13" | "provisionalItemGtin13" | "conversionFactor" | "stockCount">;

/** The stock a line adds: its chosen count, else receipt quantity × factor; null when that isn't whole. */
export function lineStockUnits(line: Pick<CountedLine, "conversionFactor" | "stockCount">, quantity: number): number | null {
  return stockUnits({ quantity, conversionFactor: line.conversionFactor, stockCount: line.stockCount });
}

/** Whether a matched line waits for a person's count. A line missing from the receipt loads nothing, so it needs none. */
export function needsStockCount(line: CountedLine, quantity: number | undefined): boolean {
  return isInventoryLine(line) && quantity !== undefined && lineStockUnits(line, quantity) === null;
}

const DECIDED = ["recognized", "provisional", "non_inventory"];

/** Whether a line is decided and, when it goes to stock, has a whole count. */
export function isLineSettled(line: CountedLine, quantity: number | undefined): boolean {
  return DECIDED.includes(line.recognitionStatus) && !needsStockCount(line, quantity);
}

/** Receipt quantities by receiptLineItemId. */
export function lineQuantities(lineItems: Pick<CompletedReceiptLineItem, "receiptLineItemId" | "quantity">[]): Map<number, number> {
  return new Map(lineItems.map((li) => [li.receiptLineItemId, li.quantity]));
}
