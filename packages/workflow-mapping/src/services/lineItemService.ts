import { catalogSettingsMessage, httpError, isComponentHttpError, isServiceError, zodHttpError } from "@checkin/component-kit";
import { formatGtinDisplay, isProvisionalGtin13, isValidGtin13 } from "@checkin/gtin";
import {
  catalogCheckReferencesSchema,
  catalogItemReferenceProposalSchema,
  catalogProvisionalItemProposalSchema,
  catalogReferenceConflictSchema,
  stockCountSchema,
  USAGE_BEHAVIORS,
} from "@checkin/receipt-types";
import { z } from "zod";
import { activeCatalogItemSchema, createdIdSchema, gtin13Schema, orgProvisionalItemSchema, orgProvisionalPartsSchema, refCheckResultSchema, type OrgProvisionalPart } from "../contract";
import { tryAutoProceedApply } from "../lib/auto-proceed";
import { ports, requireActor } from "../runtime";
import type { NewWorkflowAuditEvent, ReceivedReceiptLineStatusRow } from "../db/schema";
import { loadEditableLine, setLineStockCount, updateEditableLine } from "./receiptLookup";

export const AssociateBodySchema = z.object({
  gtin13: z.string().min(1),
  // Inventory units per receipt-line unit; integer, defaults to 1 ("each").
  conversionFactor: z.number().int().positive().optional(),
  // The stock to add in place of quantity × factor; absent means none is chosen.
  stockCount: stockCountSchema.optional(),
});
export type AssociateBody = z.infer<typeof AssociateBodySchema>;

export const ProposeBodySchema = z.object({
  proposedName: z.string().min(1),
  proposedCategoryId: z.number().int().positive(),
  proposedSubcategoryId: z.number().int().positive(),
  proposedUsageBehavior: z.enum(USAGE_BEHAVIORS),
  // Human-entered: inventory units per receipt-line unit. Integer, default 1.
  conversionFactor: z.number().int().positive().optional(),
  // The stock to add in place of quantity × factor; absent means none is chosen.
  stockCount: stockCountSchema.optional(),
});
export type ProposeBody = z.infer<typeof ProposeBodySchema>;

export function normalizeDescription(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Throws the 503 a person reads when the catalog needs fixing: no catalog bound, or its database missing. */
function refuseCatalogSettings(err: unknown): void {
  const message = catalogSettingsMessage(err);
  if (message) throw httpError(503, message);
}

/**
 * Run a catalog call. An unbound catalog or a missing catalog database is a 503 saying so, and an
 * HTTP error the binding throws (a payload outside the submission contract is a 400) keeps its status.
 * Any other failure surfaces as 502: a catalog ServiceError keeps its message; any other error is
 * logged and answered with a plain message.
 */
async function viaCatalog<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    refuseCatalogSettings(err);
    if (isComponentHttpError(err)) throw err;
    if (isServiceError(err)) throw httpError(502, err.message);
    console.error("[workflow-mapping] catalog call failed", err);
    throw httpError(502, "The catalog couldn't be reached; try again");
  }
}

/** A submission payload checked against the catalog contract; a miss is the 400 the binding would answer. */
function contractPayload<S extends z.ZodType>(schema: S, payload: unknown): z.infer<S> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw zodHttpError(parsed.error, "Invalid catalog submission");
  return parsed.data;
}

/** A provisional proposal's fields, checked before a GTIN is allocated so a refused proposal spends no sequence id. */
const provisionalProposalFieldsSchema = catalogProvisionalItemProposalSchema.omit({ provisionalGtin13: true });

export const PROVISIONAL_PARTS_LIMIT = 20;

export const lineItemService = {
  /** The org's pending and local-only parts the associate picker offers for `q`; a blank `q` lists none. */
  async searchProvisionalParts(q: string): Promise<OrgProvisionalPart[]> {
    const term = q.trim();
    if (!term) return [];
    const { catalogReader } = ports();
    const parts = await viaCatalog(async () => orgProvisionalPartsSchema.parse(await catalogReader.searchOrgProvisionalItems(term)));
    return parts.slice(0, PROVISIONAL_PARTS_LIMIT).map(({ gtin13, name, status }) => ({ gtin13, name, status }));
  },

  /**
   * CI3: optimistic association. The line is recognized with the manager's GTIN at once; a
   * reference proposal and any conflict reports go to the catalog without gating the receipt.
   * The GTIN must name an approved, non-archived catalog item, or one of the org's provisional
   * parts that is pending or catalog-rejected (a local-only part): 400 if malformed, 404 if none,
   * 409 for a provisional part the catalog resolved to a real one. A provisional part takes no
   * reference proposal or conflict report. A line already on the same GTIN and factor only takes
   * the body's stock count, with no catalog work; with the same count too, nothing is written or
   * logged.
   */
  async associateGtin(receiptId: number, lineId: number, body: AssociateBody): Promise<void> {
    const actor = await requireActor();
    const { gtin13 } = body;
    if (!isValidGtin13(gtin13)) {
      throw httpError(400, `"${gtin13}" is not a GTIN-13: it needs 13 digits ending in a valid check digit`);
    }
    const conversionFactor = body.conversionFactor ?? 1;
    const stockCount = body.stockCount ?? null;
    const edit = await loadEditableLine(receiptId, lineId);
    const { received, lineItem, receipt } = edit;
    const provisional = isProvisionalGtin13(gtin13);
    const sameMapping = (line: ReceivedReceiptLineStatusRow) =>
      (provisional
        ? line.recognitionStatus === "provisional" && line.provisionalItemGtin13 === gtin13
        : line.recognitionStatus === "recognized" && line.assignedGtin13 === gtin13) &&
      line.conversionFactor === conversionFactor;
    const alreadyAssociated = (line: ReceivedReceiptLineStatusRow) => sameMapping(line) && line.stockCount === stockCount;
    if (alreadyAssociated(edit.lineStatus)) return;
    const by = { orgId: received.orgId, actorUserId: actor.id, actorUsername: actor.name, receivedReceiptId: receiptId, lineStatusId: lineId };
    if (sameMapping(edit.lineStatus)) {
      await setLineStockCount(edit, stockCount, by, sameMapping);
      await tryAutoProceedApply(receiptId, received, actor);
      return;
    }
    const { catalogReader, catalogSubmissions } = ports();
    const audit: NewWorkflowAuditEvent = { ...by, eventType: "line_associated", details: JSON.stringify({ gtin13 }) };

    if (provisional) {
      const part = await viaCatalog(async () => orgProvisionalItemSchema.parse(await catalogReader.getOrgProvisionalItem(gtin13)));
      if (!part) throw httpError(404, `No catalog item has Part ID ${formatGtinDisplay(gtin13)}`);
      if (part.resolvedToGtin13) {
        throw httpError(409, `${formatGtinDisplay(gtin13)} is now ${formatGtinDisplay(part.resolvedToGtin13)}; pick that part instead`);
      }
      // Manual association: the human-entered factor is authoritative; version 1.
      const written = await updateEditableLine(edit, {
        recognitionStatus: "provisional",
        assignedGtin13: null,
        provisionalItemGtin13: gtin13,
        proposedName: part.proposedName,
        conversionFactor,
        conversionVersion: 1,
        stockCount,
      }, audit, alreadyAssociated);
      if (written) await tryAutoProceedApply(receiptId, received, actor);
      return;
    }

    const item = await viaCatalog(async () => activeCatalogItemSchema.parse(await catalogReader.getActiveItem(gtin13)));
    if (!item) throw httpError(404, `No catalog item has Part ID ${formatGtinDisplay(gtin13)}`);

    const retailer = receipt.vendorName ?? undefined;
    const normalizedDesc =
      !lineItem.partNumber && lineItem.manufacturer && lineItem.description
        ? normalizeDescription(lineItem.description)
        : null;

    const refCheck = await viaCatalog(async () =>
      refCheckResultSchema.parse(
        await catalogReader.checkReferences(
          catalogCheckReferencesSchema.parse({
            retailer,
            partNumber: lineItem.partNumber,
            manufacturer: lineItem.manufacturer,
            description: lineItem.description,
          }),
        ),
      ),
    );

    const needsProposal =
      (lineItem.partNumber && lineItem.manufacturer && !refCheck.mfr_part.exists) ||
      (lineItem.partNumber && !refCheck.retailer_part.exists) ||
      (!lineItem.partNumber && lineItem.manufacturer && normalizedDesc && !refCheck.mfr_desc.exists);

    if (needsProposal) {
      const proposal = contractPayload(catalogItemReferenceProposalSchema, {
        partNumber: lineItem.partNumber ?? undefined,
        manufacturer: lineItem.manufacturer ?? undefined,
        retailer,
        description: normalizedDesc ?? undefined,
        gtin13,
        localUserId: actor.id,
        conversionFactor,
      });
      await viaCatalog(async () => createdIdSchema.parse(await catalogSubmissions.proposeItemReference(proposal)));
    }

    const conflicts: Array<{ ref: typeof refCheck.mfr_part; fields: Record<string, string | undefined> }> = [];
    if (lineItem.partNumber && lineItem.manufacturer) {
      conflicts.push({
        ref: refCheck.mfr_part,
        fields: { manufacturer: lineItem.manufacturer, partNumber: lineItem.partNumber },
      });
    }
    if (lineItem.partNumber) {
      conflicts.push({ ref: refCheck.retailer_part, fields: { retailer, partNumber: lineItem.partNumber } });
    }
    if (!lineItem.partNumber && lineItem.manufacturer && normalizedDesc) {
      conflicts.push({
        ref: refCheck.mfr_desc,
        fields: { manufacturer: lineItem.manufacturer, description: normalizedDesc },
      });
    }
    for (const { ref, fields } of conflicts) {
      if (!ref.exists || ref.gtin13 === gtin13 || ref.id == null || ref.gtin13 == null) continue;
      const { id: itemReferenceId, gtin13: existingGtin13 } = ref;
      const conflict = contractPayload(catalogReferenceConflictSchema, {
        itemReferenceId,
        existingGtin13,
        proposedGtin13: gtin13,
        ...fields,
        receiptId: received.receiptId,
        lineItemId: lineItem.receiptLineItemId,
      });
      await viaCatalog(async () => createdIdSchema.parse(await catalogSubmissions.reportConflict(conflict)));
    }

    // Manual association: the human-entered factor is authoritative; version 1.
    const written = await updateEditableLine(edit, {
      recognitionStatus: "recognized",
      assignedGtin13: gtin13,
      provisionalItemGtin13: null,
      proposedName: null,
      conversionFactor,
      conversionVersion: 1,
      stockCount,
    }, audit, alreadyAssociated);

    if (written) await tryAutoProceedApply(receiptId, received, actor);
  },

  async proposeProvisionalItem(
    receiptId: number,
    lineId: number,
    body: ProposeBody,
  ): Promise<{ provisionalGtin13: string }> {
    const actor = await requireActor();
    const conversionFactor = body.conversionFactor ?? 1;
    const edit = await loadEditableLine(receiptId, lineId);
    const { received, lineItem, receipt } = edit;
    const { catalogSubmissions } = ports();

    const fields = contractPayload(provisionalProposalFieldsSchema, {
      proposedName: body.proposedName,
      proposedCategoryId: body.proposedCategoryId,
      proposedSubcategoryId: body.proposedSubcategoryId,
      proposedUsageBehavior: body.proposedUsageBehavior,
      localUserId: actor.id,
      partNumber: lineItem.partNumber ?? undefined,
      manufacturer: lineItem.manufacturer ?? undefined,
      retailer: receipt.vendorName ?? undefined,
      conversionFactor,
    });
    const provisionalGtin13 = await viaCatalog(async () =>
      gtin13Schema.parse(await catalogSubmissions.allocateProvisionalGtin()),
    );
    await viaCatalog(() => catalogSubmissions.proposeProvisionalItem({ ...fields, provisionalGtin13 }));

    // Provisional: human-entered factor; version 1 (no catalog reference yet).
    await updateEditableLine(edit, {
      recognitionStatus: "provisional",
      assignedGtin13: null,
      provisionalItemGtin13: provisionalGtin13,
      proposedName: body.proposedName,
      conversionFactor,
      conversionVersion: 1,
      stockCount: body.stockCount ?? null,
    }, {
      orgId: received.orgId,
      actorUserId: actor.id,
      actorUsername: actor.name,
      eventType: "line_proposed",
      receivedReceiptId: receiptId,
      lineStatusId: lineId,
      details: JSON.stringify({ provisionalGtin13, proposedName: body.proposedName }),
    });

    await tryAutoProceedApply(receiptId, received, actor);

    return { provisionalGtin13 };
  },

  async markNonInventory(receiptId: number, lineId: number): Promise<void> {
    const actor = await requireActor();
    const edit = await loadEditableLine(receiptId, lineId);
    const { received } = edit;

    await updateEditableLine(edit, { recognitionStatus: "non_inventory", assignedGtin13: null, provisionalItemGtin13: null, proposedName: null, stockCount: null }, {
      orgId: received.orgId,
      actorUserId: actor.id,
      actorUsername: actor.name,
      eventType: "line_marked_non_inventory",
      receivedReceiptId: receiptId,
      lineStatusId: lineId,
    });

    await tryAutoProceedApply(receiptId, received, actor);
  },
};
