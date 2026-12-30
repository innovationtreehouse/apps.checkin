import { z } from "zod";

/** A stock count a person typed for a line; stock is stored in 32-bit integers. */
export const stockCountSchema = z.int32().positive();

/**
 * A receipt quantity in inventory units. Rounded to 15 significant digits, so a decimal quantity
 * multiplies as written: 1.15 × 100 is 115, not 114.99999999999999.
 */
export function convertedQuantity(quantity: number, conversionFactor: number): number {
  return Number((quantity * conversionFactor).toPrecision(15));
}

/**
 * The stock a line adds: the count a person chose, else quantity × factor. Null when there is no
 * count and the result isn't whole, so the line can't load until a person gives one.
 */
export function stockUnits(line: { quantity: number; conversionFactor: number; stockCount?: number | null }): number | null {
  if (line.stockCount != null) return line.stockCount;
  const units = convertedQuantity(line.quantity, line.conversionFactor);
  return Number.isInteger(units) ? units : null;
}
