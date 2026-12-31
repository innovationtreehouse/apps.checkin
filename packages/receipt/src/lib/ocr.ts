import Anthropic, {
  APIConnectionError,
  APIError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from "@anthropic-ai/sdk";
import type { FailureKind } from "@checkin/component-kit";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { ZodError } from "zod";
import { OCR_FILE_REFUSED, OcrDataSchema, type OcrData, type OcrProvider, type OcrResult } from "../contract";
import { ports } from "../runtime";

const MODEL = "claude-opus-5-5";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Parse a verbatim money string ("$69.89", "$1,553.00"). Models copy strings reliably but
 *  sometimes emit the JSON number with the decimal dropped, so the string wins. */
export function parseMoney(s: unknown): number | null {
  if (s == null) return null;
  const m = String(s).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

const lineItemSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    description: { type: "string", description: "Item name or description" },
    partNumber: { type: "string", description: "SKU or part number if shown" },
    manufacturer: { type: "string", description: "Manufacturer name if shown" },
    quantity: { type: "number", description: "Quantity, default 1" },
    unitPrice: { type: "number", description: "Price per unit" },
    totalPrice: { type: "number", description: "The line's total as printed; omit if the receipt prints none" },
    isDelayed: { type: "boolean", description: "True if item is marked backordered or delayed" },
  },
  required: ["description", "quantity", "unitPrice", "isDelayed"],
};

export const EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    retailer: { type: "string", description: "Store or vendor name, empty if not shown" },
    receiptNumber: { type: "string", description: "Receipt or invoice number printed on the receipt, if present" },
    orderNumber: { type: "string", description: "Order number or confirmation number, if present" },
    receiptDate: { type: "string", description: "Date in YYYY-MM-DD format, empty if not shown" },
    currency: { type: "string", description: "3-letter currency code, default USD" },
    shipping: { type: "number", description: "Shipping cost, 0 if not present" },
    tax: { type: "number", description: "Tax amount, 0 if not present" },
    tip: { type: "number", description: "Tip or gratuity amount, 0 if not present; never a line item" },
    fee: { type: "number", description: "Card surcharge, convenience fee or service fee, 0 if not present; not a tip, and never a line item" },
    discount: { type: "number", description: "Total discount or coupon amount, 0 if not present" },
    receiptTotalText: {
      type: "string",
      description: 'The receipt/order total copied VERBATIM as printed, e.g. "$69.89" — digits and decimal exactly as shown',
    },
    receiptTotal: { type: "number", description: "Total amount paid; omit if no total is shown" },
    lineItems: { type: "array", description: "All line items on the receipt", items: lineItemSchema },
  },
  required: ["retailer", "receiptDate", "currency", "shipping", "tax", "tip", "fee", "discount", "lineItems"],
};

const INSTRUCTION =
  "Extract all data from this receipt. Use today's date to resolve any ambiguous years. If a field is not present on the receipt, use the default value described in the schema.";

/** Map a raw model object to OcrData, keeping only the receipt's own fields. */
export function mapRawToOcrData(raw: Record<string, unknown>): OcrData {
  const totalFromText = parseMoney(raw.receiptTotalText);
  const lines = Array.isArray(raw.lineItems) ? raw.lineItems : [];
  return OcrDataSchema.parse({
    retailer: String(raw.retailer ?? ""),
    receiptNumber: raw.receiptNumber ? String(raw.receiptNumber) : undefined,
    orderNumber: raw.orderNumber ? String(raw.orderNumber) : undefined,
    receiptDate: String(raw.receiptDate ?? ""),
    currency: String(raw.currency ?? "").trim().toUpperCase() || DEFAULT_CURRENCY,
    shipping: Number(raw.shipping ?? 0),
    tax: Number(raw.tax ?? 0),
    tip: Number(raw.tip ?? 0),
    fee: Number(raw.fee ?? 0),
    discount: Number(raw.discount ?? 0),
    receiptTotalText: raw.receiptTotalText ? String(raw.receiptTotalText) : undefined,
    receiptTotal: totalFromText ?? (raw.receiptTotal == null ? null : Number(raw.receiptTotal)),
    lineItems: lines.map((item: unknown) => {
      const li = (item ?? {}) as Record<string, unknown>;
      return {
        description: String(li.description ?? ""),
        partNumber: li.partNumber ? String(li.partNumber) : undefined,
        manufacturer: li.manufacturer ? String(li.manufacturer) : undefined,
        quantity: Number(li.quantity ?? 1),
        unitPrice: Number(li.unitPrice ?? 0),
        totalPrice: li.totalPrice == null ? undefined : Number(li.totalPrice),
        isDelayed: Boolean(li.isDelayed ?? false),
      };
    }),
  });
}

type ContentBlock = Anthropic.Beta.Messages.BetaContentBlockParam;
type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/** The file as bytes in the request; the API never fetches a URL. */
export function buildContent(file: Buffer, mimeType: string): ContentBlock[] {
  if (mimeType === "text/plain") {
    return [{ type: "text", text: `Receipt contents:\n\n${file.toString("utf-8")}` }];
  }
  const data = file.toString("base64");
  if (mimeType === "application/pdf") {
    return [{ type: "document", source: { type: "base64", media_type: "application/pdf", data } }];
  }
  if (IMAGE_TYPES.includes(mimeType)) {
    return [{ type: "image", source: { type: "base64", media_type: mimeType as ImageMediaType, data } }];
  }
  throw new Error(`Unsupported MIME type: ${mimeType}`);
}

/** The turn, as a line for the model, when the image was saved sideways or upside down. */
export function rotationNote(mimeType: string, rotation = 0): ContentBlock[] {
  if (!rotation || !IMAGE_TYPES.includes(mimeType)) return [];
  return [{ type: "text", text: `This image is stored turned: rotate it ${rotation} degrees clockwise to read it upright.` }];
}

/** A reading without its retailer, date or total still lands, for its submitter to fill in; one without lines does not. */
function complete(data: OcrData): boolean {
  return data.lineItems.length > 0;
}

/** The kind of a failed model call, from the SDK's error classes. Rate limits arrive after the SDK's own retries. */
export function ocrKind(err: unknown): FailureKind {
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) return "connection";
  // Billing is ours to fix, not the file's. A used-up credit balance can arrive as a 400 named only by its wording.
  if (err instanceof APIError && err.type === "billing_error") return "connection";
  if (err instanceof BadRequestError && /credit balance/i.test(err.message)) return "connection";
  if (err instanceof RateLimitError || err instanceof InternalServerError || err instanceof APIConnectionError) return "system";
  // The request's content: a bad or unprocessable file, or one too large.
  if (err instanceof BadRequestError || err instanceof UnprocessableEntityError || (err instanceof APIError && err.status === 413)) return "data";
  return "bug";
}

const CALL_FAILED: Record<FailureKind, string> = {
  system: "the reading service did not answer",
  connection: "the reading service refused our account",
  settings: "OCR is not configured",
  data: OCR_FILE_REFUSED,
  bug: "the call to the reading service failed unexpectedly",
};

/** The real provider. Without a key it fails closed into ocr_failed; manual entry keeps working. */
export function createAnthropicOcr(apiKey: string | undefined): OcrProvider {
  if (!apiKey) return { extract: async () => ({ success: false, kind: "settings", error: "OCR is not configured" }) };
  const client = new Anthropic({ apiKey, timeout: 120_000, maxRetries: 2 });

  return {
    async extract(file, mimeType, rotation): Promise<OcrResult> {
      try {
        const response = await client.beta.messages.create({
          model: MODEL,
          max_tokens: 16000,
          betas: [FALLBACK_BETA],
          fallbacks: "default",
          output_config: { effort: "medium", format: { type: "json_schema", schema: EXTRACT_SCHEMA } },
          messages: [{ role: "user", content: [...buildContent(file, mimeType), ...rotationNote(mimeType, rotation), { type: "text", text: INSTRUCTION }] }],
        });
        if (response.stop_reason === "refusal") return { success: false, kind: "data", error: "the reader refused it" };

        const text = response.content.find((b) => b.type === "text");
        if (!text || text.type !== "text") return { success: false, kind: "data", error: "the reader's answer could not be understood" };
        let raw: unknown;
        try {
          raw = JSON.parse(text.text);
        } catch {
          return { success: false, kind: "data", error: "the reader's answer could not be understood" };
        }
        if (typeof raw !== "object" || raw === null) return { success: false, kind: "data", error: "the reader's answer could not be understood" };

        let data: OcrData;
        try {
          data = mapRawToOcrData(raw as Record<string, unknown>);
        } catch (err) {
          // Field paths only: the values are receipt text, which is personal.
          const fields = err instanceof ZodError ? err.issues.map((i) => i.path.map(String).join(".")) : [];
          console.error("[receipt] OCR answer failed the schema:", { fields });
          return { success: false, kind: "data", error: "the reader's answer had a field we could not use" };
        }
        if (!complete(data)) return { success: false, kind: "data", error: "no line items were found" };
        return { success: true, data };
      } catch (err) {
        const kind = ocrKind(err);
        // The API's message can echo the request; log only what identifies the call.
        const id = err instanceof APIError ? { status: err.status, requestId: err.requestID } : { error: err instanceof Error ? err.name : typeof err };
        console.error("[receipt] OCR call failed:", { kind, ...id });
        return { success: false, kind, error: CALL_FAILED[kind] };
      }
    },
  };
}

/** Deterministic local adapter (CHECKIN_ENV=local, flow tests, dev seed): a receipt dated the org's today. */
export const fixtureOcr: OcrProvider = {
  extract: async () => ({
    success: true,
    data: {
      retailer: "Fixture Hardware",
      receiptDate: await ports().orgDates.today(),
      currency: DEFAULT_CURRENCY,
      shipping: 0,
      tax: 0,
      tip: 0,
      fee: 0,
      discount: 0,
      receiptTotal: 12.5,
      lineItems: [{ description: "Fixture widget", quantity: 1, unitPrice: 12.5, isDelayed: false }],
    },
  }),
};
