/** The figures a confirmation or a finance approval stands for. A plain module: the pages send them and the server compares them. */
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { z } from "zod";

const cents = z.number().nullish().transform((v) => v ?? 0);

/** What is claimed or paid on a receipt. Bookkeeping, such as the retailer or a part number, is dropped. */
const ShownFiguresSchema = z.object({
  receiptDate: z.string().trim().nullable(),
  currency: z.string().default(DEFAULT_CURRENCY),
  shippingCents: cents,
  taxCents: cents,
  tipCents: cents,
  feeCents: cents,
  discountCents: cents,
  receiptTotalCents: z.number().nullable(),
  usdTotalCents: z.number().nullish().transform((v) => v ?? null),
  lineItems: z.array(
    z.object({ description: z.string().trim(), quantity: z.number(), unitPriceCents: z.number(), totalPriceCents: z.number() }),
  ),
});

/** The figures of a receipt as a page shows it, which its confirm or approve request carries. */
export const shownFigures = (receipt: z.input<typeof ShownFiguresSchema>) => ShownFiguresSchema.parse(receipt);

/** Whether `shown`, as a request carried it, holds exactly the receipt's current figures. */
export function showsFigures(shown: unknown, receipt: z.input<typeof ShownFiguresSchema>): boolean {
  const parsed = ShownFiguresSchema.safeParse(shown);
  return parsed.success && JSON.stringify(parsed.data) === JSON.stringify(shownFigures(receipt));
}
