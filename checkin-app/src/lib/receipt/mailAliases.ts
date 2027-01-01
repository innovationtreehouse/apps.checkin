/**
 * The extra addresses a person's receipt mail may come from. Finance and the Board manage
 * anyone's; a receipt submitter adds and removes their own, and one they add waits until finance
 * approves it from the first mail sent from it. Audit rows carry no address.
 */
import { mailQueueService } from "@checkin/receipt";
import { ServiceError } from "@checkin/component-kit";
import { z } from "zod";
import { personActor } from "@/lib/auditActor";
import prisma from "@/lib/prisma";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import type { TxClient } from "@/lib/db-client";
import { deliverOutbox, enqueueToPerson } from "@/lib/emailOutbox";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { findSelfGrantRefusal, recordSelfGrantRefusal, SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { lockMailAliasKey } from "@/lib/person/mailAliases";
import { normalizeEmail, sameAddress } from "@/lib/prismaEmailNormalize";
import { ApiResponseError, badRequest, forbidden, notFound } from "@/security/handler";

/** Refused for a reason other than the own-household rule, which has its own table. */
export const MAIL_ALIAS_REFUSAL_TABLE = "PersonMailAliasRefusal";

const ALIAS_FIELDS = {
  id: true,
  personId: true,
  address: true,
  addedById: true,
  createdAt: true,
  approvedAt: true,
  approvedById: true,
  person: { select: { id: true, name: true, email: true } },
} as const;

const OWN_FIELDS = { id: true, personId: true, address: true, addedById: true, createdAt: true, approvedAt: true } as const;

const AddSchema = z.object({ personEmail: z.string(), address: z.string() });
const OwnAddSchema = z.object({ address: z.string() });

export const NO_CLAIM = "Nobody is waiting for this address to be confirmed as theirs.";

/** The most extra addresses, waiting or approved, a person may hold, whoever adds them. */
export const MAX_ALIASES_PER_PERSON = 2;

const ADD_REFUSALS = {
  mailbox: "That is the receipt mailbox's own address.",
  sign_in: "That address is already a sign-in address.",
  alias: "That address is already an alias.",
  limit: `That person already has ${MAX_ALIASES_PER_PERSON} extra receipt addresses. Remove one to add another.`,
} as const;

/** An address the person added for themself, not one finance or the Board added for them. */
const selfAdded = (alias: { personId: number; addedById: number }) => alias.addedById === alias.personId;

/** Writes the person's email about finance confirming or removing an address they added themself. */
function noticeSelfAdded(tx: TxClient, key: "receipt.mailAliasConfirmed" | "receipt.mailAliasRemoved", alias: { id: number; personId: number; address: string }) {
  return enqueueToPerson(tx, {
    personId: alias.personId,
    key,
    ctx: (name) => ({ name, address: alias.address }),
    change: key === "receipt.mailAliasConfirmed" ? "receipt address confirmed" : "receipt address removed",
    idempotencyKey: `${key}-${alias.id}`,
  });
}

export function listMailAliases() {
  return prisma.personMailAlias.findMany({ select: ALIAS_FIELDS, orderBy: { address: "asc" } });
}

/** The person's own addresses, waiting or approved. */
export function listOwnMailAliases(personId: number) {
  return prisma.personMailAlias.findMany({ where: { personId }, select: OWN_FIELDS, orderBy: { address: "asc" } });
}

/** Addresses people added for themselves that finance has not yet approved, with each person's name. */
export async function listMailClaims() {
  const waiting = await prisma.personMailAlias.findMany({
    where: { approvedAt: null },
    select: { ...OWN_FIELDS, person: { select: { id: true, name: true } } },
    orderBy: { address: "asc" },
  });
  return waiting.filter(selfAdded);
}

/** The person waiting for finance to approve exactly this address, which they added for themself, else null. */
export async function mailClaimant(raw: string): Promise<{ personId: number; email: string } | null> {
  const alias = await prisma.personMailAlias.findUnique({
    where: { address: raw.trim().toLowerCase() },
    select: { personId: true, addedById: true, approvedAt: true, person: { select: { email: true } } },
  });
  if (!alias || alias.approvedAt || !selfAdded(alias) || !alias.person.email) return null;
  return { personId: alias.personId, email: alias.person.email };
}

/** Everyone with one of these addresses as their sign-in email, verified or not, or as an alias, approved or waiting. */
export async function personIdsAt(addresses: string[]): Promise<number[]> {
  const people = await prisma.person.findMany({
    where: { OR: addresses.flatMap((a) => [{ email: sameAddress(a) }, { mailAliases: { some: { address: normalizeEmail(a) } } }]) },
    select: { id: true },
  });
  return people.map((p) => p.id);
}

export async function addMailAlias(actorId: number, input: unknown) {
  const body = AddSchema.safeParse(input);
  if (!body.success) throw badRequest("Give the person's sign-in email and the address to add");
  const address = body.data.address.trim().toLowerCase();
  if (!isValidEmail(address)) throw badRequest("Invalid email format");

  const person = await prisma.person.findFirst({
    where: { email: sameAddress(body.data.personEmail) },
    select: { id: true, householdId: true, email: true },
  });
  if (!person) throw notFound("Nobody signs in with that email");

  const conflict = await findSelfGrantRefusal(prisma, actorId, { personId: person.id, householdId: person.householdId }, { table: "PersonMailAlias", attempted: { personId: person.id } });
  if (conflict) {
    await recordSelfGrantRefusal(prisma, conflict);
    throw forbidden(SELF_GRANT_REFUSAL_MESSAGE);
  }

  const id = await insertAlias(actorId, person, address);
  return prisma.personMailAlias.findUniqueOrThrow({ where: { id }, select: ALIAS_FIELDS });
}

/** A receipt submitter adding an address of their own. It waits until finance approves it from mail sent from it. */
export async function addOwnMailAlias(personId: number, input: unknown) {
  const body = OwnAddSchema.safeParse(input);
  if (!body.success) throw badRequest("Give the address to add");
  const address = body.data.address.trim().toLowerCase();
  if (!isValidEmail(address)) throw badRequest("Invalid email format");
  const person = await prisma.person.findUnique({ where: { id: personId }, select: { id: true, email: true } });
  if (!person) throw notFound("Person not found");
  const id = await insertAlias(personId, person, address);
  return prisma.personMailAlias.findUniqueOrThrow({ where: { id }, select: OWN_FIELDS });
}

/** Adds `address` for `person`, added by `actorId`, and returns its id; a refusal is audited and thrown. */
async function insertAlias(actorId: number, person: { id: number; email: string | null }, address: string): Promise<number> {
  const canonicalKey = canonicalizeEmail(address);
  const added = await prisma.$transaction(async (tx) => {
    await lockMailAliasKey(tx, canonicalKey);
    const refused = await addRefusal(tx, person, address, canonicalKey);
    if (refused) {
      await tx.auditLog.create({
        data: { ...personActor(actorId), action: "EDIT", tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: person.id, newData: { attempted: "add", reason: refused } },
      });
      return refused;
    }
    const alias = await tx.personMailAlias.create({ data: { personId: person.id, address, canonicalKey, addedById: actorId }, select: { id: true } });
    await tx.auditLog.create({
      data: { ...personActor(actorId), action: "CREATE", tableName: "PersonMailAlias", affectedEntityId: alias.id, secondaryAffectedEntity: person.id, newData: { personId: person.id } },
    });
    return alias.id;
  });
  if (typeof added === "string") throw new ApiResponseError(409, ADD_REFUSALS[added]);
  return added;
}

/** Why this address cannot be added. The same person's dot and plus variants are allowed: each is its own exact address. */
async function addRefusal(
  tx: Parameters<typeof lockMailAliasKey>[0],
  person: { id: number; email: string | null },
  address: string,
  canonicalKey: string,
): Promise<keyof typeof ADD_REFUSALS | null> {
  const mailbox = process.env.RECEIPT_MAILBOX_ADDRESS;
  if (mailbox && canonicalizeEmail(mailbox) === canonicalKey) return "mailbox";
  if (person.email?.toLowerCase() === address) return "sign_in";
  // ponytail: the lock is per address, not per person, so two concurrent adds of different addresses can pass a full count by one.
  if ((await tx.personMailAlias.count({ where: { personId: person.id } })) >= MAX_ALIASES_PER_PERSON) return "limit";
  // ponytail: scans every email, as canonical keys are not stored on Person; adds are rare, at most MAX_ALIASES_PER_PERSON each.
  const people = await tx.person.findMany({ where: { email: { not: null }, id: { not: person.id } }, select: { email: true } });
  if (people.some((p) => p.email && canonicalizeEmail(p.email) === canonicalKey)) return "sign_in";
  const aliases = await tx.personMailAlias.findMany({ where: { canonicalKey }, select: { personId: true, address: true } });
  return aliases.some((a) => a.personId !== person.id || a.address === address) ? "alias" : null;
}

async function deleteAlias(tx: TxClient, actorId: number, alias: { id: number; personId: number; addedById: number; approvedById: number | null }, newData?: { reason: "not_theirs"; mailItemId: number }) {
  await tx.personMailAlias.delete({ where: { id: alias.id } });
  await tx.auditLog.create({
    data: {
      ...personActor(actorId),
      action: "DELETE",
      tableName: "PersonMailAlias",
      affectedEntityId: alias.id,
      secondaryAffectedEntity: alias.personId,
      oldData: { personId: alias.personId, addedById: alias.addedById, approvedById: alias.approvedById },
      newData,
    },
  });
}

/** Finance or the Board removing anyone's alias; a person who added it themself is told. */
export async function removeMailAlias(actorId: number, id: number) {
  const { alias, notice } = await prisma.$transaction(async (tx) => {
    const alias = await tx.personMailAlias.findUnique({ where: { id }, select: ALIAS_FIELDS });
    if (!alias) throw notFound("Alias not found");
    await deleteAlias(tx, actorId, alias);
    const notice = selfAdded(alias) && actorId !== alias.personId ? await noticeSelfAdded(tx, "receipt.mailAliasRemoved", alias) : null;
    return { alias, notice };
  });
  if (notice !== null) await deliverOutbox([notice]);
  return alias;
}

/** A person removing one of their own addresses, waiting or approved. */
export async function removeOwnMailAlias(personId: number, id: number) {
  return prisma.$transaction(async (tx) => {
    const alias = await tx.personMailAlias.findFirst({ where: { id, personId }, select: { ...OWN_FIELDS, approvedById: true } });
    if (!alias) throw notFound("Address not found");
    await deleteAlias(tx, personId, alias);
    const { approvedById: _approver, ...own } = alias;
    return own;
  });
}

/**
 * Counts an alias once a receipt from exactly its address, with a passing sender check, is this
 * person's, and the approver is outside their household. A merge moves an alias with its
 * approvedAt and approvedById: the approval judged the address, which is still the same person's.
 */
export async function approveMailAlias(actorId: number, id: number) {
  const alias = await prisma.personMailAlias.findUnique({
    where: { id },
    select: { id: true, personId: true, address: true, addedById: true, approvedAt: true, person: { select: { householdId: true } } },
  });
  if (!alias) throw notFound("Alias not found");
  if (alias.approvedAt) throw new ApiResponseError(409, "That alias is already approved.");

  const conflict = await findSelfGrantRefusal(prisma, actorId, { personId: alias.personId, householdId: alias.person.householdId }, { table: "PersonMailAlias", attempted: { approveAliasId: id } });
  if (conflict) {
    await recordSelfGrantRefusal(prisma, conflict);
    throw forbidden(SELF_GRANT_REFUSAL_MESSAGE);
  }

  const item = await mailQueueService.assignedPassingItem(alias.address, alias.personId);
  if (!item) {
    await prisma.auditLog.create({
      data: {
        ...personActor(actorId),
        action: "EDIT",
        tableName: MAIL_ALIAS_REFUSAL_TABLE,
        affectedEntityId: id,
        secondaryAffectedEntity: alias.personId,
        newData: { attempted: "approve", reason: "no_assigned_passing_item" },
      },
    });
    throw new ApiResponseError(409, "No mail from that address with a passing sender check has been assigned to this person.");
  }

  const { approved, notice } = await prisma.$transaction(async (tx) => {
    const done = await tx.personMailAlias.updateMany({ where: { id, approvedAt: null }, data: { approvedAt: new Date(), approvedById: actorId } });
    if (done.count !== 1) throw notFound("Alias not found");
    await tx.auditLog.create({
      data: {
        ...personActor(actorId),
        action: "EDIT",
        tableName: "PersonMailAlias",
        affectedEntityId: id,
        secondaryAffectedEntity: alias.personId,
        newData: { approved: true, mailItemId: item.id },
      },
    });
    const notice = selfAdded(alias) ? await noticeSelfAdded(tx, "receipt.mailAliasConfirmed", alias) : null;
    return { approved: await tx.personMailAlias.findUniqueOrThrow({ where: { id }, select: ALIAS_FIELDS }), notice };
  });
  if (notice !== null) await deliverOutbox([notice]);
  return approved;
}

/** Holds the alias transaction open across the receipt insert, which may store the file in its bucket. */
const REMEMBER_TIMEOUT_MS = 30_000;

/**
 * Finance assigning held mail with "remember": approves the item's sender address as the
 * assignee's alias and runs `assign` inside this transaction, so the alias and the mail item that
 * vouches for it land together. The receipt library has checked the item passed DMARC. A pending
 * alias on that exact address of the same person is approved; any other refusal is the add's.
 * It runs inside the receipt library's call, so it throws the kit's ServiceError, which the route
 * translates by brand.
 */
export async function rememberMailAlias<T>(
  { actorId, personId, address: raw, mailItemId }: { actorId: number; personId: number; address: string; mailItemId: number },
  assign: () => Promise<T>,
): Promise<T> {
  const address = raw.trim().toLowerCase();
  const person = await prisma.person.findUnique({ where: { id: personId }, select: { id: true, householdId: true, email: true } });
  if (!person) throw new ServiceError(404, "Person not found");

  const conflict = await findSelfGrantRefusal(prisma, actorId, { personId, householdId: person.householdId }, { table: "PersonMailAlias", attempted: { rememberMailItemId: mailItemId } });
  if (conflict) {
    await recordSelfGrantRefusal(prisma, conflict);
    throw new ServiceError(403, SELF_GRANT_REFUSAL_MESSAGE);
  }

  const canonicalKey = canonicalizeEmail(address);
  const outcome = await prisma.$transaction(
    async (tx): Promise<{ refused: keyof typeof ADD_REFUSALS } | { assigned: T; notice: number | null }> => {
      await lockMailAliasKey(tx, canonicalKey);
      const pending = await tx.personMailAlias.findFirst({ where: { personId, address, approvedAt: null }, select: { id: true, addedById: true } });
      const refused = pending ? null : await addRefusal(tx, person, address, canonicalKey);
      if (refused) {
        await tx.auditLog.create({
          data: { ...personActor(actorId), action: "EDIT", tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: personId, newData: { attempted: "remember", reason: refused } },
        });
        return { refused };
      }
      const id = pending?.id ?? (await tx.personMailAlias.create({ data: { personId, address, canonicalKey, addedById: actorId }, select: { id: true } })).id;
      if (!pending) {
        await tx.auditLog.create({
          data: { ...personActor(actorId), action: "CREATE", tableName: "PersonMailAlias", affectedEntityId: id, secondaryAffectedEntity: personId, newData: { personId } },
        });
      }
      await tx.personMailAlias.update({ where: { id }, data: { approvedAt: new Date(), approvedById: actorId } });
      await tx.auditLog.create({
        data: { ...personActor(actorId), action: "EDIT", tableName: "PersonMailAlias", affectedEntityId: id, secondaryAffectedEntity: personId, newData: { approved: true, mailItemId } },
      });
      const notice = pending && selfAdded({ personId, addedById: pending.addedById }) ? await noticeSelfAdded(tx, "receipt.mailAliasConfirmed", { id, personId, address }) : null;
      return { assigned: await assign(), notice };
    },
    { timeout: REMEMBER_TIMEOUT_MS },
  );
  if ("refused" in outcome) throw new ServiceError(409, ADD_REFUSALS[outcome.refused]);
  if (outcome.notice !== null) await deliverOutbox([outcome.notice]);
  return outcome.assigned;
}

/**
 * Finance saying held mail from a claimed address is not the claimant's: deletes the claim and runs
 * `discard` inside this transaction, so the claim goes exactly when the mail does, and tells the
 * claimant. Nobody drops a claim of their own or their household's. It runs inside the receipt
 * library's call, so it throws the kit's ServiceError, as rememberMailAlias does.
 */
export async function dropMailClaim<T>(
  { actorId, address: raw, mailItemId }: { actorId: number; address: string; mailItemId: number },
  discard: () => Promise<T>,
): Promise<T> {
  const address = raw.trim().toLowerCase();
  const claim = await prisma.personMailAlias.findUnique({
    where: { address },
    select: { id: true, personId: true, addedById: true, approvedById: true, approvedAt: true, person: { select: { householdId: true } } },
  });
  if (!claim || claim.approvedAt || !selfAdded(claim)) throw new ServiceError(409, NO_CLAIM);

  const conflict = await findSelfGrantRefusal(prisma, actorId, { personId: claim.personId, householdId: claim.person.householdId }, { table: "PersonMailAlias", attempted: { dropClaimMailItemId: mailItemId } });
  if (conflict) {
    await recordSelfGrantRefusal(prisma, conflict);
    throw new ServiceError(403, SELF_GRANT_REFUSAL_MESSAGE);
  }

  const { discarded, notice } = await prisma.$transaction(
    async (tx) => {
      const current = await tx.personMailAlias.findFirst({ where: { id: claim.id, approvedAt: null }, select: { id: true } });
      if (!current) throw new ServiceError(409, NO_CLAIM);
      await deleteAlias(tx, actorId, claim, { reason: "not_theirs", mailItemId });
      const notice = await noticeSelfAdded(tx, "receipt.mailAliasRemoved", { id: claim.id, personId: claim.personId, address });
      return { discarded: await discard(), notice };
    },
    { timeout: REMEMBER_TIMEOUT_MS },
  );
  await deliverOutbox([notice]);
  return discarded;
}

export function aliasId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw badRequest("Invalid alias id");
  return id;
}
