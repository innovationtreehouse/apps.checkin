// The thank-you letter an accepted gift of goods owes its donor. It is owed in the accept step's
// transaction, once per gift, and handed to the host's email outbox right after that commits; the
// daily sweep hands over any never tried. A hand-over that fails leaves the letter stuck on the
// Problems list until a person retries it. Each letter's outbox key is fixed, so a second hand-over
// writes nothing. While the org's EIN is unset the host holds every letter, and the sweep sends them
// once it is set.
import { ServiceError } from "@checkin/component-kit";
import { formatGtinDisplay } from "@checkin/gtin";
import { DonorEmailSchema, NO_DONOR_EMAIL_LABEL } from "@checkin/receipt-types";
import { z } from "zod";
import { db, type DbOrTx } from "../db";
import type { DonorLetter, DonorLetterMail } from "../contract";
import { getCatalogLookup, getDonorLetterMail, getOrgId } from "../runtime";
import { recordEvent } from "../repositories/audit";
import type { InKindSource } from "../generated/prisma/enums";
import type { AuditContext } from "../workflows/disbursement.actor";

/** Letters handed over per sweep; the rest wait for the next run. */
export const LETTER_CAP = 50;

const SWEEP_ACTOR = { actorUserId: null, actorUsername: "system:donor-letter-sweep", correlationId: null };

/** Owed and never tried. */
const OWED = { handedOverAt: null, notOwedAt: null, firstFailedAt: null };
/** A letter whose hand-over failed and waits for a person's Retry. */
const STUCK = { handedOverAt: null, notOwedAt: null, firstFailedAt: { not: null } };

export const HAND_OVER_FAILED_AGAIN = "Retried, and the letter could not be handed to the outbox again";
const NOT_SET_UP = "Donor letters are not set up";

/** What the gift's page says of its letter; null for a gift that owes none (not accepted, or accepted before letters). */
export type LetterState = "not_owed" | "waiting_for_ein" | "sending" | "sent" | "stuck" | "dismissed";

type Counts = { handedOver: number; held: number; failed: number };
type Gift = { source: InKindSource; giftId: number };

/** The outbox key of one gift's letter. */
export const letterKey = (source: InKindSource, giftId: number): string => `in-kind-letter-${source}-${giftId}`;

const giftName = (source: string, giftId: number) => `in-kind gift ${source} ${giftId}`;
const entityOf = async (source: InKindSource, giftId: number, handle: DbOrTx = db) =>
  source === "receipt"
    ? { entityType: "in_kind" as const, entityId: (await handle.inKindDonation.findUniqueOrThrow({ where: { id: giftId }, select: { receiptId: true } })).receiptId }
    : { entityType: "manual_in_kind" as const, entityId: giftId };

/**
 * Records the gift's letter inside the accept step's transaction: owed, or closed as not owed when
 * the donor has no email. A replay records nothing more.
 */
export async function oweDonorLetter(tx: DbOrTx, orgId: string, gift: Gift, donorNoEmail: boolean): Promise<"owed" | "not_owed"> {
  const notOwed = donorNoEmail ? { notOwedAt: new Date(), notOwedReason: "donor_no_email" } : {};
  await tx.inKindDonorLetter.createMany({ data: [{ orgId, source: gift.source, giftId: gift.giftId, ...notOwed }], skipDuplicates: true });
  return donorNoEmail ? "not_owed" : "owed";
}

/** The catalog name for an item; its GTIN when the catalog cannot answer. */
async function itemName(gtin13: string): Promise<string> {
  try {
    return (await getCatalogLookup().getItem(gtin13))?.name ?? formatGtinDisplay(gtin13);
  } catch {
    return formatGtinDisplay(gtin13);
  }
}

/** The letter as the gift holds it now: the current address and names, and what was given. */
async function letterOf(source: InKindSource, giftId: number): Promise<DonorLetter> {
  const select = { donorFirstName: true, donorLastName: true, donorCompanyName: true, donorEmail: true } as const;
  const lineSelect = { select: { gtin13: true, description: true, quantity: true } } as const;
  const gift =
    source === "receipt"
      ? await db.inKindDonation.findUniqueOrThrow({ where: { id: giftId }, select: { ...select, receiptDate: true, lines: { ...lineSelect, orderBy: { lineNumber: "asc" } } } })
      : await db.manualInKindDonation.findUniqueOrThrow({ where: { id: giftId }, select: { ...select, donationDate: true, lines: { ...lineSelect, orderBy: { id: "asc" } } } });
  if (!gift.donorEmail) throw new Error("the gift has no donor email");
  if (!gift.donorFirstName || !gift.donorLastName) throw new Error("the gift has no donor name");
  const goods = [];
  for (const l of gift.lines) {
    goods.push({ quantity: l.quantity, description: l.description || (l.gtin13 ? await itemName(l.gtin13) : "donated item") });
  }
  return {
    source,
    giftId,
    to: gift.donorEmail,
    donorFirstName: gift.donorFirstName,
    donorLastName: gift.donorLastName,
    donorCompanyName: gift.donorCompanyName,
    goods,
    dateGiven: "receiptDate" in gift ? gift.receiptDate : gift.donationDate,
  };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Hands each letter to the outbox and stamps it; a held letter stays owed, and one that fails is left stuck. */
async function handOver(out: DonorLetterMail, ids: number[], counts: Counts, actor: { actorUserId: number | null; actorUsername: string | null; correlationId: string | null }): Promise<void> {
  for (const id of ids) {
    const row = await db.inKindDonorLetter.findUniqueOrThrow({ where: { id } });
    try {
      const answer = await out.post(await letterOf(row.source, row.giftId), letterKey(row.source, row.giftId));
      if (answer === "held") {
        counts.held++;
        continue;
      }
      await db.$transaction(async (tx) => {
        await tx.inKindDonorLetter.update({ where: { id }, data: { handedOverAt: new Date(), firstFailedAt: null, failureReason: null } });
        await recordEvent(tx, { orgId: row.orgId, ...(await entityOf(row.source, row.giftId)), eventType: "IN_KIND_DONOR_LETTER_HANDED_OVER", ...actor });
      });
      counts.handedOver++;
    } catch (err) {
      console.error(`[bulk-donation] donor letter for ${giftName(row.source, row.giftId)} not handed to the outbox; it is stuck until a person retries it:`, err);
      counts.failed++;
      await db.inKindDonorLetter.updateMany({ where: { id, firstFailedAt: null }, data: { firstFailedAt: new Date() } }).catch(() => undefined);
      await db.inKindDonorLetter
        .update({ where: { id }, data: { failureReason: `Not handed to the email outbox: ${errorText(err)}` } })
        .catch((e: unknown) => console.error(`[bulk-donation] donor letter ${id} not marked stuck:`, e));
    }
  }
}

/** Best effort, right after the accept commits: hands over the letters these gifts owe. Never throws. */
export async function sendDonorLetters(gifts: Gift[], actor: { actorUserId: number | null; actorUsername?: string | null; correlationId?: string | null }): Promise<void> {
  if (gifts.length === 0) return;
  try {
    const out = getDonorLetterMail();
    if (!out) return;
    const orgId = await getOrgId();
    const owed = await db.inKindDonorLetter.findMany({
      where: { orgId, OR: gifts.map((g) => ({ source: g.source, giftId: g.giftId })), ...OWED },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    await handOver(out, owed.map((r) => r.id), { handedOver: 0, held: 0, failed: 0 }, { actorUserId: actor.actorUserId, actorUsername: actor.actorUsername ?? null, correlationId: actor.correlationId ?? null });
  } catch (err) {
    console.error("[bulk-donation] donor letters not handed over; the sweep hands them over:", err);
  }
}

/** The daily hand-over of every letter never tried, oldest first. Does nothing while the host's mail out is unbound. */
export async function sweepDonorLetters(): Promise<Counts> {
  const counts = { handedOver: 0, held: 0, failed: 0 };
  const out = getDonorLetterMail();
  if (!out) return counts;
  const orgId = await getOrgId();
  const owed = await db.inKindDonorLetter.findMany({ where: { orgId, ...OWED }, select: { id: true }, orderBy: { id: "asc" }, take: LETTER_CAP });
  await handOver(out, owed.map((r) => r.id), counts, SWEEP_ACTOR);
  return counts;
}

/** Letters whose hand-over failed, timed by their first failure. */
export async function stuckLetters(orgId: string): Promise<{ source: InKindSource; giftId: number; failedAt: Date }[]> {
  const rows = await db.inKindDonorLetter.findMany({ where: { orgId, ...STUCK }, select: { source: true, giftId: true, firstFailedAt: true } });
  return rows.flatMap((r) => (r.firstFailedAt ? [{ source: r.source, giftId: r.giftId, failedAt: r.firstFailedAt }] : []));
}

/**
 * Hands one stuck letter over once, for a person's Retry. One not stuck answers 404, an unbound mail
 * out 503, a held letter 409 and a hand-over that fails again 409, leaving the letter stuck.
 */
export async function retryDonorLetter(source: string, giftId: number): Promise<void> {
  const orgId = await getOrgId();
  const row =
    (source === "receipt" || source === "manual") && Number.isSafeInteger(giftId)
      ? await db.inKindDonorLetter.findFirst({ where: { orgId, source, giftId, ...STUCK }, select: { id: true } })
      : null;
  if (!row) throw new ServiceError(404, `No stuck donor letter for ${giftName(source, giftId)}`);
  const out = getDonorLetterMail();
  if (!out) throw new ServiceError(503, NOT_SET_UP);
  const counts = { handedOver: 0, held: 0, failed: 0 };
  await handOver(out, [row.id], counts, { actorUserId: null, actorUsername: "system:problems-retry", correlationId: null });
  if (counts.held > 0) throw new ServiceError(409, "Not retried: the org's EIN is not set on Settings → Email");
  if (counts.handedOver === 0) throw new ServiceError(409, HAND_OVER_FAILED_AGAIN);
}

/** The gift's letter as its page shows it, with why it is stuck. A host that cannot answer reads as sending. */
export async function letterState(orgId: string, source: InKindSource, giftId: number): Promise<{ letterState: LetterState | null; letterFailureReason: string | null }> {
  const row = await db.inKindDonorLetter.findUnique({ where: { orgId_source_giftId: { orgId, source, giftId } } });
  if (!row) return { letterState: null, letterFailureReason: null };
  if (row.notOwedAt) return { letterState: "not_owed", letterFailureReason: null };
  if (!row.handedOverAt && row.firstFailedAt) return { letterState: "stuck", letterFailureReason: row.failureReason };
  const out = getDonorLetterMail();
  try {
    if (!row.handedOverAt) return { letterState: out && (await out.held()) ? "waiting_for_ein" : "sending", letterFailureReason: null };
    return { letterState: (await out?.states([letterKey(source, giftId)]))?.get(letterKey(source, giftId)) ?? "sending", letterFailureReason: null };
  } catch (err) {
    console.warn(`[bulk-donation] reading the donor letter state of ${giftName(source, giftId)} failed`, err);
    return { letterState: "sending", letterFailureReason: null };
  }
}

/** Finance's entry on a gift's donor email: a corrected address, or, for a gift with neither, the no-email box. */
export const DonorEmailInputSchema = z.union([z.object({ email: DonorEmailSchema }).strict(), z.object({ noEmail: z.literal(true) }).strict()]);
export type DonorEmailInput = z.infer<typeof DonorEmailInputSchema>;

const BOX_IS_FINAL = `This gift's donor has "${NO_DONOR_EMAIL_LABEL}" ticked, which is final`;
const ONLY_CORRECTED = "This gift already has the donor's email; it can be corrected, not removed";

/**
 * Finance corrects a gift donor's email. A gift with neither an email nor the box, recorded before
 * the address was required, takes one first entry: an address, or the box. A ticked box is final,
 * so no address is ever added to it, and no entry reopens a letter. A correction made before the
 * letter is handed over reaches it; one made after changes nothing sent. The audit row never holds
 * the address.
 */
export async function setDonorEmail(source: InKindSource, giftId: number, input: DonorEmailInput, audit: AuditContext) {
  const orgId = await getOrgId();
  await db.$transaction(async (tx) => {
    const where = { id: giftId, orgId };
    const select = { donorEmail: true, donorNoEmail: true } as const;
    if (source === "receipt") await tx.$queryRaw`SELECT id FROM in_kind_donations WHERE id = ${giftId} FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM manual_in_kind_donations WHERE id = ${giftId} FOR UPDATE`;
    const gift = source === "receipt" ? await tx.inKindDonation.findFirst({ where, select }) : await tx.manualInKindDonation.findFirst({ where, select });
    if (!gift) throw new ServiceError(404, "In-kind gift not found");
    if (gift.donorNoEmail) throw new ServiceError(409, BOX_IS_FINAL);
    if ("noEmail" in input && gift.donorEmail) throw new ServiceError(409, ONLY_CORRECTED);
    const data = "email" in input ? { donorEmail: input.email } : { donorEmail: null, donorNoEmail: true };
    if (source === "receipt") await tx.inKindDonation.update({ where: { id: giftId }, data });
    else await tx.manualInKindDonation.update({ where: { id: giftId }, data });
    await recordEvent(tx, {
      orgId,
      ...(await entityOf(source, giftId, tx)),
      eventType: "IN_KIND_DONOR_EMAIL_SET",
      ...audit,
      payload: { change: "noEmail" in input ? "no_email" : gift.donorEmail ? "corrected" : "set" },
    });
  });
  return { id: giftId, source, letterState: (await letterState(orgId, source, giftId)).letterState };
}
