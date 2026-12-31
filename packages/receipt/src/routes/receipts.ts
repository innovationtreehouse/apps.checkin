/**
 * The receipt endpoints. The registry gates each route; the services narrow rows by `access`,
 * filter a submitter by the principal's id, and throw ServiceError for every expected failure.
 */
import { httpError, parseId, query, readJson } from "@checkin/component-kit";
import { z } from "zod";
import type { ReceiptFileRouteHandler, ReceiptRouteHandler } from "../contract";
import { parseListFilter } from "../lib/listFilter";
import { MAX_REJECT_REASON } from "../lib/reasonLimits";
import { importReceipts } from "../services/importService";
import { orgSettingsService } from "../services/orgSettingsService";
import { stuckNoticeReason } from "../services/outcomeNotices";
import { receiptService, type DonorCheck } from "../services/receiptService";
import { MAX_UPLOAD_BODY_BYTES, ownLine, readJsonCapped, readUploadForm, stampLines } from "./_shared";

/** The org-wide list, narrowed and paged by the query as `parseListFilter` reads it. */
export const list: ReceiptRouteHandler = async ({ req }) => ({ ReceiptView: await receiptService.list(parseListFilter(query(req))) });

/** "My receipts". `?hideCompleted=1` drops complete ones; an owed, unpaid receipt always stays. */
export const mine: ReceiptRouteHandler = async ({ req }) => {
  const hideCompleted = ["1", "true"].includes(query(req).get("hideCompleted") ?? "");
  return { ReceiptView: await receiptService.listMine({ hideCompleted }) };
};

export const needsAttention: ReceiptRouteHandler = async ({ access }) => ({ ReceiptView: await receiptService.listNeedsAttention(access) });

/**
 * How many of the org's receipts each review queue holds, for the review screen's tabs. FINANCE's
 * own queues leave out receipts the FINANCE caller is conflicted on; BOARD, which only reads, gets
 * org-wide counts.
 */
export const queueCounts: ReceiptRouteHandler = async ({ financeActorId }) => ({
  ReceiptQueueCounts: await receiptService.queueCounts(financeActorId),
});

/** Reimbursements waiting for the caller's confirmation, as the person reimbursed or a Board member on their behalf. */
export const confirmations: ReceiptRouteHandler = async () => ({ ReceiptConfirmationView: await receiptService.listConfirmations() });

/** Reimbursements naming the caller that someone else uploaded, with what became of each. */
export const reimbursements: ReceiptRouteHandler = async () => ({ ReceiptReimbursedView: await receiptService.listReimbursedToMe() });

/** People matching `?q=`, or whose whole name is `?sameName=`, for naming who is reimbursed on upload. */
export const reimburseeOptions: ReceiptRouteHandler = async ({ req }) => {
  const sameName = query(req).get("sameName");
  return { ReceiptReimburseeOption: sameName ? await receiptService.reimburseesNamed(sameName) : await receiptService.reimburseeOptions(query(req).get("q")) };
};

export const getSettings: ReceiptRouteHandler = async () => ({ ReceiptOrgSettings: await orgSettingsService.get() });

export const updateSettings: ReceiptRouteHandler = async ({ req }) => ({ ReceiptOrgSettings: await orgSettingsService.update(await readJson(req)) });

export const getOcrSwitch: ReceiptRouteHandler = async () => ({ ReceiptOcrSwitch: await orgSettingsService.ocrSwitch() });

export const updateOcrSwitch: ReceiptRouteHandler = async ({ req }) => ({ ReceiptOcrSwitch: await orgSettingsService.setOcrSwitch(await readJson(req)) });

/** Body `{ reason }`: gives the person a full reading allowance from now. */
export const resetOcrAllowance: ReceiptRouteHandler = async ({ req, params }) => ({
  ReceiptOcrAllowance: await receiptService.resetOcrAllowance(parseId(params.personId, "person id"), await readJson(req)),
});

/**
 * Multipart: `file` is the receipt, `data` an optional JSON string of the upload input. With
 * `data.details` the upload is manual; without, OCR reads the file in this request.
 * `checkDonor` is the host's refusal hook for a typed-in donor; it runs before anything is written.
 */
export const upload = (checkDonor: DonorCheck): ReceiptRouteHandler => async ({ req }) => {
  const form = await readUploadForm(req);
  const file = form.get("file");
  if (!(file instanceof File)) throw httpError(400, "A receipt file is required");
  const data = form.get("data");
  let input: unknown = {};
  if (typeof data === "string" && data.trim()) {
    try {
      input = JSON.parse(data);
    } catch {
      throw httpError(400, "data must be JSON");
    }
  }
  return { ReceiptView: await receiptService.upload(Buffer.from(await file.arrayBuffer()), file.type, input, checkDonor) };
};

/**
 * Historical bulk import: one result row per receipt; a re-run skips rows already loaded. The
 * whole body, base64 rows included, fits the upload ceiling, so each row's file does too (about
 * 8 MB raw after base64). A batch over it is refused and must be split; a larger receipt goes
 * through the upload route.
 */
export const importBatch: ReceiptRouteHandler = async ({ req }) => {
  const batch = await readJsonCapped(
    req.body,
    req.headers.get("content-length"),
    MAX_UPLOAD_BODY_BYTES,
    "Import batch is over the upload size limit; split it into smaller batches",
  );
  return { ReceiptImportResult: (await importReceipts(batch)).results };
};

/** The receipt, and for finance and the Board why its outcome email is stuck, when it is. */
export const get: ReceiptRouteHandler = async ({ params, access }) => {
  const receipt = await receiptService.get(params.id, access);
  return {
    ReceiptView: { ...receipt, lineItems: stampLines(receipt.lineItems, receipt) },
    ReceiptOutcomeNoticeView: access === "finance" ? await stuckNoticeReason(params.id) : null,
  };
};

export const addLine: ReceiptRouteHandler = async (ctx) => ({
  ReceiptLineView: ownLine(ctx, await receiptService.addLine(ctx.params.id, ctx.access, await readJson(ctx.req))),
});

export const editLine: ReceiptRouteHandler = async (ctx) => {
  const line = await receiptService.editLine(ctx.params.id, ctx.access, parseId(ctx.params.lineItemId, "line item id"), await readJson(ctx.req));
  return { ReceiptLineView: ownLine(ctx, line) };
};

export const edit: ReceiptRouteHandler = async ({ req, params, access }) => ({
  ReceiptView: await receiptService.edit(params.id, access, await readJson(req)),
});

/** Body `{ shown, usdTotal? }`: the figures the page showed, and the dollar total of a receipt in another currency. */
export const approve: ReceiptRouteHandler = async ({ req, params }) => {
  const body: unknown = await req.json().catch(() => ({}));
  return { ReceiptView: await receiptService.approveFinancial(params.id, body) };
};

const RejectBody = z.object({ reason: z.string().trim().min(1).max(MAX_REJECT_REASON) }).strict();

export const reject: ReceiptRouteHandler = async ({ req, params }) => {
  const body = RejectBody.safeParse(await readJson(req));
  if (!body.success) throw httpError(400, `A reason of up to ${MAX_REJECT_REASON} characters is required to reject a receipt`);
  return { ReceiptView: await receiptService.rejectFinancial(params.id, body.data.reason) };
};

export const discard: ReceiptRouteHandler = async ({ params, access }) => ({ ReceiptView: await receiptService.discard(params.id, access) });

export const resubmit: ReceiptRouteHandler = async ({ params, access }) => ({ ReceiptView: await receiptService.resubmit(params.id, access) });

export const retryOcr: ReceiptRouteHandler = async ({ params, access }) => ({ ReceiptView: await receiptService.retryOcr(params.id, access) });

export const restartFlow: ReceiptRouteHandler = async ({ params }) => ({ ReceiptView: await receiptService.restartFlow(params.id) });

/** A confirm request: the figures the page showed, which the service checks, and a Board member's reason. */
async function confirmBody(req: Request): Promise<{ shown?: unknown; reason: string | null }> {
  const body: unknown = await req.json().catch(() => ({}));
  if (typeof body !== "object" || body === null) return { reason: null };
  return { shown: "shown" in body ? body.shown : undefined, reason: "reason" in body && typeof body.reason === "string" ? body.reason : null };
}

export const submitterConfirm: ReceiptRouteHandler = async ({ req, params }) => ({
  ReceiptView: await receiptService.submitterConfirm(params.id, (await confirmBody(req)).shown),
});

export const submitterDiscard: ReceiptRouteHandler = async ({ params }) => ({ ReceiptView: await receiptService.submitterDiscard(params.id) });

/** The uploader acknowledges finance's rejection of their receipt, which leaves their My receipts pill. */
export const acknowledgeRejection: ReceiptRouteHandler = async ({ params }) => ({
  ReceiptView: await receiptService.acknowledgeRejection(params.id),
});

/** Turn the receipt's image; anyone who may view the file may turn it. */
export const rotation: ReceiptRouteHandler = async ({ req, params, access }) => ({
  ReceiptView: await receiptService.setRotation(params.id, await readJson(req), access),
});

export const confirmation: ReceiptRouteHandler = async ({ req, params }) => {
  const { shown, reason } = await confirmBody(req);
  return { ReceiptConfirmationView: await receiptService.confirmAsReimbursee(params.id, shown, reason) };
};

/** `checkDonor` as on `upload`. */
export const inKind = (checkDonor: DonorCheck): ReceiptRouteHandler => async ({ req, params }) => ({
  ReceiptView: await receiptService.setInKind(params.id, await readJson(req), checkDonor),
});

export const reimbursement: ReceiptRouteHandler = async ({ req, params }) => ({
  ReceiptView: await receiptService.setReimbursement(params.id, await readJson(req)),
});

export const auditLogs: ReceiptRouteHandler = async ({ params }) => ({ ReceiptAuditLog: await receiptService.listAuditLogs(params.id) });

/** Manual S1 re-send of one finalized receipt. Until X6 is bound it answers `pushed: false`. */
export const pushToInventory: ReceiptRouteHandler = async ({ params }) => ({ ReceiptPushResult: await receiptService.push(params.id) });

export const deleteLine: ReceiptRouteHandler = async ({ params, access }) => {
  await receiptService.deleteLine(params.id, access, parseId(params.lineItemId, "line item id"));
  return {};
};

/** The only way a receipt's bytes leave; the service audits every read. */
export const file: ReceiptFileRouteHandler = async ({ params, access }) => {
  const stored = await receiptService.getFile(params.id, access);
  return {
    row: { fileBlob: stored.fileBlob, uploadedByUserId: stored.uploadedByUserId, reimburseePersonId: stored.reimburseePersonId },
    contentType: stored.mimeType,
    filename: stored.mimeType === "text/plain" ? `receipt-${params.id}.txt` : undefined,
  };
};

export const duplicateGroup: ReceiptRouteHandler = async ({ params }) => ({ ReceiptDuplicateGroup: await receiptService.duplicateGroup(params.id) });

export const duplicateQueue: ReceiptRouteHandler = async () => ({ ReceiptDuplicateQueueRow: await receiptService.duplicateQueue() });

const NotThisOneBody = z.object({ otherId: z.string().min(1) }).strict();

export const notThisOne: ReceiptRouteHandler = async ({ req, params }) => {
  const body = NotThisOneBody.safeParse(await readJson(req));
  if (!body.success) throw httpError(400, "Name the match that is not this one");
  return { ReceiptDuplicateGroup: await receiptService.notThisOne(params.id, body.data.otherId) };
};

export const undoNotThisOne: ReceiptRouteHandler = async ({ params }) => ({
  ReceiptDuplicateGroup: await receiptService.undoNotThisOne(params.id, params.otherId),
});

const ShownIdsBody = z.object({ shownIds: z.array(z.string().min(1)).min(1).max(100) }).strict();

export const differentPurchases: ReceiptRouteHandler = async ({ req, params }) => {
  const body = ShownIdsBody.safeParse(await readJson(req));
  if (!body.success) throw httpError(400, "Send the ids of the receipts the panel showed");
  return { ReceiptView: await receiptService.differentPurchases(params.id, body.data.shownIds) };
};

export const keepThisOne: ReceiptRouteHandler = async ({ req, params }) => {
  const body = ShownIdsBody.safeParse(await readJson(req));
  if (!body.success) throw httpError(400, "Send the ids of the receipts the panel showed");
  return { ReceiptView: await receiptService.keepThisOne(params.id, body.data.shownIds) };
};
