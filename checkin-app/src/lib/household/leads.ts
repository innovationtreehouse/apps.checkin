import { type DbClient, type TxClient, withTx } from "@/lib/db-client";
import { orgToday } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import { mayDeclareAges } from "@/lib/person/adultDob";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { closePersonAgreementOnLead } from "@/lib/membership/personAgreementTriggers";
import { isKnownAdult, isYouthPerson } from "@/lib/programAge";
import { hasAdultLead } from "@/lib/household/adultLead";

/**
 * Shared household-lead ownership check: the person's household and whether they
 * lead it. A sysadmin who is not a lead gets `isLead: false`. Returns null when
 * the user has no household. Callers own the error strings (they differ per route),
 * so this returns facts, not responses.
 */
export async function householdLeadship(
    userId: number,
): Promise<{ householdId: number; isLead: boolean } | null> {
    const user = await prisma.person.findUnique({
        where: { id: userId },
        select: { householdId: true, isHouseholdLead: true },
    });
    if (!user?.householdId) return null;
    return { householdId: user.householdId, isLead: user.isHouseholdLead };
}

/**
 * Emergency-contacts flavour of {@link householdLeadship}: the householdId on
 * success, or an `{error,status}` the route can return directly.
 */
export async function leadHousehold(
    userId: number,
): Promise<number | { error: string; status: number }> {
    const hh = await householdLeadship(userId);
    if (!hh) return { error: "You must create a household first.", status: 400 };
    if (!hh.isLead) return { error: "Only household leads can manage emergency contacts.", status: 403 };
    return hh.householdId;
}

/**
 * Maximum number of leads a single household may have.
 * This is policy, not schema shape — change it here, not in a migration.
 */
export const MAX_HOUSEHOLD_LEADS = 2;

/**
 * The person-level "is a household lead" predicate. Spread it into any Person filter,
 * including one under a household relation (`householdMembers: { where | some | none }`);
 * use {@link householdLeadsWhere} when the household is known.
 */
export const leadMembersWhere = () => ({ isHouseholdLead: true }) as const;

/**
 * The canonical "leads of household X" Prisma filter. Single source of truth
 * for the `{ householdId, isHouseholdLead: true }` predicate that would otherwise
 * be hand-spelled at every count/list/stamp call site — keeps them from drifting.
 */
export const householdLeadsWhere = (householdId: number) =>
    ({ householdId, ...leadMembersWhere() }) as const;

/** The columns {@link hasAdultLead} reads of a lead. */
export const LEAD_AGE_SELECT = { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } as const;

/** Whether this household has a lead known to be 18 or over ({@link hasAdultLead}). */
export async function householdHasAdultLead(db: DbClient, householdId: number, today: Date): Promise<boolean> {
    return hasAdultLead(await db.person.findMany({ where: householdLeadsWhere(householdId), select: LEAD_AGE_SELECT }), today);
}

/** Whether this person's household has a lead known to be 18 or over ({@link hasAdultLead}). */
export async function personHouseholdHasAdultLead(db: DbClient, personId: number, today: Date): Promise<boolean> {
    const leads = await db.person.findMany({
        where: { ...leadMembersWhere(), household: { householdMembers: { some: { id: personId } } } },
        select: LEAD_AGE_SELECT,
    });
    return hasAdultLead(leads, today);
}

/** The ids of this household's leads. */
export async function householdLeadIds(db: DbClient, householdId: number): Promise<number[]> {
    const leads = await db.person.findMany({ where: householdLeadsWhere(householdId), select: { id: true } });
    return leads.map((l) => l.id);
}

/** Whether the caller may set ages in this household ({@link mayDeclareAges}). */
export async function setsHouseholdAges(db: DbClient, callerId: number, householdId: number): Promise<boolean> {
    return mayDeclareAges(callerId, await householdLeadIds(db, householdId));
}

/** Thrown by {@link addHouseholdLead} when the per-household lead cap is reached. */
export class HouseholdLeadLimitError extends Error {
    constructor(public readonly householdId: number) {
        super(`A household can have at most ${MAX_HOUSEHOLD_LEADS} leads.`);
        this.name = "HouseholdLeadLimitError";
    }
}

/**
 * Thrown when a leader whose household is passed to a lead helper does not actually
 * belong to that household — the invariant `Person.householdId === householdId` that
 * makes `isHouseholdLead` mean "lead of their OWN household". Callers pass the
 * person's own household, so this is a guard against a future miswire, not a
 * user-facing case.
 */
export class HouseholdLeadMismatchError extends Error {
    constructor(public readonly householdId: number, public readonly personId: number) {
        super(`Person ${personId} is not a member of household ${householdId}.`);
        this.name = "HouseholdLeadMismatchError";
    }
}

/**
 * Thrown by {@link addHouseholdLead} when the promotion target is a youth. The UI
 * hides "Make Lead" for youth, but that's client-side only — this is the server
 * enforcement so a direct POST can't flag a youth as a household lead.
 */
export class HouseholdLeadYouthError extends Error {
    constructor(public readonly householdId: number, public readonly personId: number) {
        super("A youth cannot be a household lead.");
        this.name = "HouseholdLeadYouthError";
    }
}

/** Thrown by {@link addHouseholdLead} when nothing on file says the promotion target is an adult or a youth. */
export class HouseholdLeadAgeUnknownError extends Error {
    constructor(public readonly householdId: number, public readonly personId: number) {
        super("Add this person's date of birth, or confirm they are over 25, before making them a household lead.");
        this.name = "HouseholdLeadAgeUnknownError";
    }
}

/** Nobody becomes a lead of a DENIED household. Callers raise it to the board after their transaction. */
export class HouseholdLeadDeniedError extends Error {
    constructor(public readonly householdId: number, public readonly personId: number) {
        super("This household has been denied membership, so no one can be made its lead.");
        this.name = "HouseholdLeadDeniedError";
    }
}

/**
 * The count-then-flag core, run inside a transaction. Takes a row lock on the
 * household first so concurrent promotions are serialized: a second caller
 * blocks on the lock, then sees the updated count and is rejected — closing the
 * check-then-act (TOCTOU) race that a bare count+update would leave open.
 *
 * Leadership is `Person.isHouseholdLead`: a person always
 * leads their OWN household ({@link Person.householdId}), so the cap counts
 * flagged members of `householdId`. Caller guarantees `householdId` is the
 * participant's household.
 */
async function addHouseholdLeadTx(
    tx: TxClient,
    householdId: number,
    personId: number,
    whileLocked?: (tx: TxClient) => Promise<void>,
    founding = false,
): Promise<{ created: boolean }> {
    // The OrgMembership lock comes before the Household lock, the order every
    // caller that also checks for a deny takes them in, so a deny of this
    // household serializes with the promotion.
    const denied = await lockAndFindDeniedHousehold(tx, [householdId]) !== null;

    // The row lock serializes lead additions for this household. Postgres' default
    // Read Committed isolation does NOT prevent two transactions from both
    // counting N and both flagging — the explicit lock is what does.
    await lockLiveHouseholds(tx, [householdId]);
    await whileLocked?.(tx);

    const person = await tx.person.findUnique({
        where: { id: personId },
        select: { isHouseholdLead: true, householdId: true, ...LEAD_AGE_SELECT },
    });
    // Invariant: isHouseholdLead means "lead of their OWN household". Flagging a
    // person whose householdId != the counted/locked household would silently
    // flag them as lead of the wrong household and make the cap count
    // meaningless — reject instead.
    if (person && person.householdId !== householdId) {
        throw new HouseholdLeadMismatchError(householdId, personId);
    }
    if (person?.isHouseholdLead) return { created: false };
    // Checked after the already-lead return: re-saving an existing lead promotes nobody.
    if (denied) throw new HouseholdLeadDeniedError(householdId, personId);
    // Youth exclusion (server-side; UI also filters).
    const today = await orgToday(new Date(), tx);
    if (person && isYouthPerson(person, today)) {
        throw new HouseholdLeadYouthError(householdId, personId);
    }
    if (person && !founding && !isKnownAdult(person, today)) {
        throw new HouseholdLeadAgeUnknownError(householdId, personId);
    }

    const count = await tx.person.count({ where: { ...householdLeadsWhere(householdId) } });
    if (count >= MAX_HOUSEHOLD_LEADS) {
        throw new HouseholdLeadLimitError(householdId);
    }

    await tx.person.update({ where: { id: personId }, data: { isHouseholdLead: true } });
    await closePersonAgreementOnLead(tx, personId);
    return { created: true };
}

/**
 * Add a household lead, enforcing the per-household cap atomically.
 *
 * Idempotent: if the participant is already a lead of the household this is a
 * no-op and does NOT count against the cap. Throws {@link HouseholdLeadLimitError}
 * when the household already has {@link MAX_HOUSEHOLD_LEADS} distinct leads, and
 * {@link HouseholdLeadAgeUnknownError} when the participant's age group is unknown.
 *
 * Pass the prisma singleton and the call runs in its own atomic transaction;
 * pass a transaction client (inside an existing `$transaction`) and the lock +
 * count + create join that transaction instead. Either way the cap check and the
 * insert are serialized against concurrent promotions for the same household.
 *
 * Does not audit the promotion itself — callers own that, since the actor varies (and is
 * absent for system flows like sign-up). A promotion closes the person's open, unsigned
 * individual agreement, which writes that closure's own system audit row.
 *
 * `whileLocked` runs once the household's locks are held, before anything is
 * read or written, so a caller can re-check a rule that a household change decides.
 *
 * @returns `{ created: true }` if a lead row was inserted, `{ created: false }`
 *          if the participant was already a lead.
 */
export async function addHouseholdLead(
    db: DbClient,
    householdId: number,
    personId: number,
    whileLocked?: (tx: TxClient) => Promise<void>,
): Promise<{ created: boolean }> {
    return withTx(db, (tx) => addHouseholdLeadTx(tx, householdId, personId, whileLocked));
}

/**
 * Makes a new person the lead of the household just created for them, before any age is
 * on file: sign-in asks for it next. Every other promotion goes through {@link addHouseholdLead}.
 */
export async function addFoundingHouseholdLead(
    db: DbClient,
    householdId: number,
    personId: number,
): Promise<{ created: boolean }> {
    return withTx(db, (tx) => addHouseholdLeadTx(tx, householdId, personId, undefined, true));
}

export const LEAD_WITH_EMAIL_REQUIRED = "This household needs at least one lead with an email on file. Add an email to another lead first.";

/** Thrown when a change would leave a household that has a lead with an email with none. */
export class HouseholdLeadEmailError extends Error {
    readonly status = 409;
    constructor() {
        super(LEAD_WITH_EMAIL_REQUIRED);
        this.name = "HouseholdLeadEmailError";
    }
}

const hasEmail = (email: unknown): boolean => typeof email === "string" && email.trim() !== "";

/**
 * Whether changing `personId` to `after` leaves `householdId` with no lead who has an email,
 * when it has one now. A household with none already is left alone: it is either grandfathered
 * or a name-only household that never had an address. An archived household is left alone too. `after.email` undefined keeps the stored
 * address; `after.isLead` false drops them as a lead. `leavingId` is another lead who goes in the
 * same change. Call it under the household's lock.
 */
export async function leavesNoLeadWithEmail(
    db: DbClient,
    householdId: number,
    personId: number,
    after: { email?: unknown; isLead?: boolean },
    leavingId?: number,
): Promise<boolean> {
    const leads = await db.person.findMany({ where: { ...householdLeadsWhere(householdId), household: { archivedAt: null } }, select: { id: true, email: true } });
    if (!leads.some((l) => hasEmail(l.email))) return false;
    return !leads.filter((l) => l.id !== leavingId).some((l) => l.id !== personId
        ? hasEmail(l.email)
        : after.isLead !== false && hasEmail(after.email === undefined ? l.email : after.email));
}

export const GRANT_NEEDS_LEAD_EMAIL = "A lead of this household needs an email on file before membership can be granted. Add one first.";

/** Whether any lead of the household has an email on file. */
export async function hasLeadWithEmail(db: DbClient, householdId: number): Promise<boolean> {
    const leads = await db.person.findMany({ where: householdLeadsWhere(householdId), select: { email: true } });
    return leads.some((l) => hasEmail(l.email));
}

/** Throws {@link HouseholdLeadEmailError} when {@link leavesNoLeadWithEmail}. */
export async function refuseLeavingNoLeadWithEmail(db: DbClient, householdId: number, personId: number, after: { email?: unknown; isLead?: boolean }): Promise<void> {
    if (await leavesNoLeadWithEmail(db, householdId, personId, after)) throw new HouseholdLeadEmailError();
}

/** Result of a demote attempt. `not_lead`: wasn't a lead. `last_lead`: refused —
 *  removing them would leave the household with zero leads (a "broken" household).
 *  `last_lead_with_email`: refused — they are the household's only lead with an email. */
export type RemoveLeadResult =
    | { removed: true }
    | { removed: false; reason: "not_lead" | "last_lead" | "last_lead_with_email" };

/**
 * The count-then-clear core, the demote mirror of {@link addHouseholdLeadTx}. Takes
 * the SAME Household row lock FIRST, so two concurrent demotes of a 2-lead household
 * serialize: the second blocks, then sees count === 1 and is refused — closing the
 * TOCTOU race where both read count === 2, both pass the last-lead guard, and both
 * clear, leaving the household with zero leads. Under Read Committed the lock is the
 * only thing that prevents this; a bare count+update does not.
 */
async function removeHouseholdLeadTx(
    tx: TxClient,
    householdId: number,
    personId: number,
): Promise<RemoveLeadResult> {
    await lockLiveHouseholds(tx, [householdId]);

    const person = await tx.person.findUnique({
        where: { id: personId },
        select: { isHouseholdLead: true, householdId: true },
    });
    if (person && person.householdId !== householdId) {
        throw new HouseholdLeadMismatchError(householdId, personId);
    }
    if (!person?.isHouseholdLead) return { removed: false, reason: "not_lead" };

    const count = await tx.person.count({ where: { ...householdLeadsWhere(householdId) } });
    if (count <= 1) return { removed: false, reason: "last_lead" };
    if (await leavesNoLeadWithEmail(tx, householdId, personId, { isLead: false })) return { removed: false, reason: "last_lead_with_email" };

    await tx.person.update({ where: { id: personId }, data: { isHouseholdLead: false } });
    return { removed: true };
}

/**
 * Remove a household lead, refusing to drop the household's last lead, atomically.
 *
 * Pass the prisma singleton to run in its own transaction, or a tx client to join
 * an existing one. Either way the last-lead check and the clear are serialized
 * against concurrent demotes/promotes for the same household via the Household row
 * lock — see {@link removeHouseholdLeadTx}. Does not write an audit log — callers own that.
 */
export async function removeHouseholdLead(
    db: DbClient,
    householdId: number,
    personId: number,
): Promise<RemoveLeadResult> {
    return withTx(db, (tx) => removeHouseholdLeadTx(tx, householdId, personId));
}
