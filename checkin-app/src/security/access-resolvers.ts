/**
 * Per-request context (CallerContext) plus the per-row scope resolver.
 *
 * Two layers of resolution:
 *   1. CallerContext — built once per request: caller's identity, household,
 *      programs led/coreVol'd in, active visitors in the building (if isKeyholder).
 *   2. scopesHeld(modelName, row, ctx) — called once per row in the response:
 *      returns the set of Scopes the caller holds for that particular row.
 *
 * Plus the admission-gate resolver (resolveAccess) for the route entry check,
 * and the per-request role membership test (callerHoldsRole) used by the
 * handler to walk the orderedView.
 *
 * IMPORTANT: This file is CODEOWNERS-gated.
 */
import prisma from '@/lib/prisma';
import { config, isStagingAccessAllowed } from '@/lib/config';
import { constantTimeEqual } from '@/lib/signatureCompare';
import { householdLeadship } from '@/lib/household/leads';
import { isAcceptedSession } from '@/lib/session/acceptedSession';
import type { AuthResult } from '@/types/auth';
import { CRON_SECRET_ENV, deriveCtxNeeds, type Authorize, type CronSecretName, type CtxNeeds, type Role } from './core';
import { ENROLLED_PARTICIPANT } from '@/lib/person/filters';
import { LIVE_VISIT } from '@/lib/visit/filters';
import { canSeeCatalog, isTreehouseVolunteer } from '@/lib/volunteer';
import { bucketsApprovedBy } from '@/lib/finance/bucketApprovers';
import { storedIdsOf } from '@/lib/person/mergeChain';

export interface CallerContext {
    selfId?: number;
    householdId?: number;
    isKeyholder: boolean;
    isKiosk: boolean;
    programsLed: Set<number>;
    programsCoreVolIn: Set<number>;
    /** Union of participant IDs across programsLed ∪ programsCoreVolIn. */
    participantIdsInScopePrograms: Set<number>;
    /** Household IDs of those participants — i.e. households with a child in a
     *  program the caller leads/core-vols. Drives the 'their_program_households' scope. */
    householdIdsInScopePrograms: Set<number>;
    /** Event IDs whose Event.programId is in programsLed ∪ programsCoreVolIn.
     *  Neither RSVP nor Visit has a programId column; both reach a program only
     *  via their event → Event.programId. Drives 'their_program_participants' on
     *  RSVP (eventId) and on Visit (associatedEventId). */
    eventIdsInScopePrograms: Set<number>;
    /** Person IDs with an un-departed Visit. Only populated for keyholders. */
    activeVisitorIds: Set<number>;
    /** Members of the caller's household, INCLUDING the caller. Populated
     *  only when the caller leads their household (householdLeadship → isLead);
     *  a sysadmin who is not a lead gets none. The empty set for everyone else
     *  is what makes 'led_households' narrower than 'their_households'.
     *  Visit has no householdId column; it reaches a household only via
     *  personId ∈ this set. Drives 'led_households'. */
    ledHouseholdMemberIds: Set<number>;
    /** Members of the caller's household, the caller included, lead or not. Read only by
     *  the finance-view own-record check; no scope or field grant depends on it. */
    householdMemberIds?: Set<number>;
    /** Programs in which the caller, or a member of the caller's household, is an enrolled
     *  participant. Fetched only for a route whose view lists programEnrolledHousehold. */
    programsEnrolledIn?: Set<number>;
    /** Programs the caller administers (ProgramAdministrator rows). Fetched only for a
     *  route whose policy names an administrator role, scope or admission. */
    programsAdministered?: Set<number>;
    /** Enrolled participants of programsAdministered. Drives 'their_administered_participants'. */
    participantIdsInAdministeredPrograms?: Set<number>;
    /** Households of those participants. Drives 'their_administered_households'. */
    householdIdsInAdministeredPrograms?: Set<number>;
}

/**
 * Build the per-request context, fetching ONLY what `needs` says this route's
 * policy can consume (see deriveCtxNeeds in core.ts). An unfetched field stays
 * an empty set — strictly fewer scopes than a full fetch, and provably
 * output-identical for any scope the route's tokens don't grant (the
 * ctxNeeds equivalence test asserts this per registered route). Session-derived
 * fields (selfId/householdId/isKeyholder) are always populated.
 */
export async function buildCallerContext(auth: AuthResult, needs: CtxNeeds): Promise<CallerContext> {
    const ctx: CallerContext = {
        selfId: undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: auth.type === 'kiosk',
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
    };

    // Prisma drops an undefined `where` value, so an id-less session would match every
    // program below; it gets the empty context instead, as does a non-integer id.
    if (auth.type !== 'session' || !Number.isInteger(auth.user.id)) return ctx;

    ctx.selfId = auth.user.id;
    ctx.householdId = auth.user.householdId;
    ctx.isKeyholder = auth.user.isKeyholder;

    const [ledPrograms, coreVols, visits, ledHouseholdMembers, householdMembers, enrolled, administered] = await Promise.all([
        needs.programs
            ? prisma.program.findMany({
                  where: { leadMentorId: auth.user.id },
                  select: { id: true, participants: { where: ENROLLED_PARTICIPANT, select: { personId: true } } },
              })
            : [],
        needs.programs
            ? prisma.programVolunteer.findMany({
                  where: { personId: auth.user.id, isCore: true },
                  select: {
                      programId: true,
                      program: { select: { participants: { where: ENROLLED_PARTICIPANT, select: { personId: true } } } },
                  },
              })
            : [],
        // A tombstoned visit keeps departedAt null forever, so LIVE_VISIT is what
        // stops a deleted open visit from reading as "still in the building".
        needs.activeVisitors && ctx.isKeyholder
            ? prisma.visit.findMany({
                  where: { departedAt: null, ...LIVE_VISIT },
                  select: { personId: true },
              })
            : [],
        // Leadership comes from the DB, not the session claim, so a promotion
        // applies at once. Only an actual lead gets the roster; a non-lead
        // member, sysadmin or not, gets the empty set.
        needs.ledHouseholdMembers
            ? householdLeadship(auth.user.id).then(lead =>
                  lead?.isLead
                      ? prisma.person.findMany({
                            where: { householdId: lead.householdId },
                            select: { id: true },
                        })
                      : [],
              )
            : [],
        needs.householdMembers && ctx.householdId !== undefined
            ? prisma.person.findMany({ where: { householdId: ctx.householdId }, select: { id: true } })
            : [],
        // The household is read from the DB, not the session, so a move applies at once.
        needs.enrolledPrograms
            ? prisma.programParticipant.findMany({
                  where: { ...ENROLLED_PARTICIPANT, person: { household: { householdMembers: { some: { id: auth.user.id } } } } },
                  select: { programId: true },
              })
            : [],
        needs.administeredPrograms
            ? prisma.programAdministrator.findMany({
                  where: { personId: auth.user.id },
                  select: {
                      programId: true,
                      program: { select: { participants: { where: ENROLLED_PARTICIPANT, select: { personId: true } } } },
                  },
              })
            : [],
    ]);

    for (const p of ledPrograms) {
        ctx.programsLed.add(p.id);
        for (const pp of p.participants) ctx.participantIdsInScopePrograms.add(pp.personId);
    }
    for (const v of coreVols) {
        ctx.programsCoreVolIn.add(v.programId);
        for (const pp of v.program.participants) ctx.participantIdsInScopePrograms.add(pp.personId);
    }
    for (const v of visits) ctx.activeVisitorIds.add(v.personId);
    for (const m of ledHouseholdMembers) ctx.ledHouseholdMemberIds.add(m.id);
    if (needs.householdMembers) ctx.householdMemberIds = new Set(householdMembers.map(m => m.id));
    if (needs.enrolledPrograms) ctx.programsEnrolledIn = new Set(enrolled.map(e => e.programId));
    if (needs.administeredPrograms) {
        ctx.programsAdministered = new Set(administered.map(a => a.programId));
        ctx.participantIdsInAdministeredPrograms = new Set(
            administered.flatMap(a => a.program.participants.map(pp => pp.personId)),
        );
    }
    const administeredParticipants = ctx.participantIdsInAdministeredPrograms ?? new Set<number>();

    const scopePrograms = [...ctx.programsLed, ...ctx.programsCoreVolIn];
    await Promise.all([
        // Households of the children in the caller's programs — for Trusted Adult
        // pickup-note visibility (program leads see operational notes for the
        // households whose kids they oversee).
        needs.programHouseholds && ctx.participantIdsInScopePrograms.size
            ? prisma.person
                  .findMany({
                      where: { id: { in: [...ctx.participantIdsInScopePrograms] } },
                      select: { householdId: true },
                  })
                  .then(members => {
                      for (const m of members) ctx.householdIdsInScopePrograms.add(m.householdId);
                  })
            : undefined,
        // Events belonging to the caller's programs — RSVP reaches a program only via
        // eventId → Event.programId (RSVP has no programId column). Drives the
        // 'their_program_participants' scope on RSVP rows.
        needs.programEvents && scopePrograms.length
            ? prisma.event
                  .findMany({
                      where: { programId: { in: scopePrograms } },
                      select: { id: true },
                  })
                  .then(events => {
                      for (const e of events) ctx.eventIdsInScopePrograms.add(e.id);
                  })
            : undefined,
        needs.administeredHouseholds
            ? prisma.person
                  .findMany({
                      where: { id: { in: [...administeredParticipants] } },
                      select: { householdId: true },
                  })
                  .then(members => {
                      ctx.householdIdsInAdministeredPrograms = new Set(members.map(m => m.householdId));
                  })
            : undefined,
    ]);

    return ctx;
}

/**
 * Per-row scope resolver: the declarative `SCOPE_BINDINGS` table interpreted by
 * one engine (scopes.ts), so the bindings can be checked in CI (field typos,
 * forgotten models, route-grant seam). Re-exported here so call sites can
 * `import { scopesHeld } from './access-resolvers'`.
 *
 * The `ROW_SCOPE_KEY` fail-closed map lives in scopeBindings.ts (it gates
 * EmergencyContact: a key-less row yields NO scopes, not even `everyones`).
 */
export { scopesHeld } from './scopeBindings';

/** A certifier holds at least one MAY_CERTIFY_OTHERS toolStatus on the session. */
function isCertifier(auth: AuthResult): boolean {
    return (
        auth.type === 'session' &&
        (auth.user.toolStatuses ?? []).some(ts => ts.level === 'MAY_CERTIFY_OTHERS')
    );
}

/**
 * A session isAcceptedSession refuses (no positive integer id, a denied
 * household, or an open household question on a route without
 * `allowJoinPending`) is unauthenticated: it admits only on `public` and selects
 * only the `anyone`/`unauthenticated` view, whatever role flags it carries.
 * authenticateRequest already downgrades such a session; these resolvers deny
 * it on their own so no caller depends on that.
 */
function isRefusedSession(auth: AuthResult, opts?: { allowJoinPending?: boolean }): boolean {
    return auth.type === 'session' && !isAcceptedSession(auth.user, opts);
}

export function callerHoldsRole(
    role: Role,
    auth: AuthResult,
    params: Record<string, string>,
    ctx: CallerContext,
    opts?: { allowJoinPending?: boolean },
): boolean {
    if (isRefusedSession(auth, opts)) return role === 'anyone' || role === 'unauthenticated';
    switch (role) {
        case 'anyone':
            return true;
        case 'unauthenticated':
            return auth.type === 'unauthenticated';
        case 'authenticated':
            return auth.type === 'session';
        case 'kiosk':
            return auth.type === 'kiosk';
        case 'isSysadmin':
            return auth.type === 'session' && auth.user.isSysadmin;
        case 'isBoardMember':
            return auth.type === 'session' && auth.user.isBoardMember;
        case 'isKeyholder':
            return auth.type === 'session' && auth.user.isKeyholder;
        case 'isBackgroundCheckReviewer':
            return auth.type === 'session' && auth.user.isBackgroundCheckReviewer;
        case 'isOperations':
            return auth.type === 'session' && auth.user.isOperations;
        case 'isInventoryManager':
            return auth.type === 'session' && auth.user.isInventoryManager === true;
        case 'isFinance':
            return auth.type === 'session' && auth.user.isFinance === true;
        case 'certifier':
            return isCertifier(auth);
        case 'householdLead':
            return auth.type === 'session' && !!auth.user.householdLead;
        case 'programLeadMentor': {
            const id = parseInt(params.id ?? '', 10);
            return !isNaN(id) && ctx.programsLed.has(id);
        }
        case 'programCoreVolunteer': {
            const id = parseInt(params.id ?? '', 10);
            return !isNaN(id) && ctx.programsCoreVolIn.has(id);
        }
        case 'programEnrolledHousehold': {
            const id = parseInt(params.id ?? '', 10);
            return auth.type === 'session' && !isNaN(id) && ctx.programsEnrolledIn?.has(id) === true;
        }
        case 'programAdministrator': {
            const id = parseInt(params.id ?? '', 10);
            return auth.type === 'session' && !isNaN(id) && ctx.programsAdministered?.has(id) === true;
        }
    }
}

export interface ResolverContext {
    auth: AuthResult;
    params: Record<string, string>;
    callerContext: CallerContext;
    /** The request's Authorization header; only `cronSecret` routes read it. */
    authorization?: string | null;
    /** The route's own `allowJoinPending`. */
    allowJoinPending?: boolean;
    /** The parsed JSON request body; only a gate naming a body field reads it. */
    body?: unknown;
}

/**
 * A positive integer id from a JSON body field: a JSON number, or a string of
 * digits. Anything else is null, so a value two parsers could read as
 * different ids never reaches a gate.
 */
export function bodyIdField(body: unknown, field: string): number | null {
    if (typeof body !== 'object' || body === null) return null;
    const raw: unknown = (body as Record<string, unknown>)[field];
    const id = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** The household the caller leads, from the database, or null when they lead none. */
async function ledHouseholdId(personId: number): Promise<number | null> {
    const person = await prisma.person.findUnique({
        where: { id: personId },
        select: { householdId: true, isHouseholdLead: true },
    });
    return person?.isHouseholdLead && person.householdId ? person.householdId : null;
}

/**
 * An adult in an ACTIVE-membership household, or a Treehouse Volunteer (role
 * holder or staff account) whatever their age or membership.
 */
function submitsReceipts(auth: AuthResult): boolean {
    return (
        auth.type === 'session' &&
        ((auth.user.isActiveOrgMember === true && auth.user.ageBand === 'adult') || isTreehouseVolunteer(auth.user))
    );
}

/** Whether receipt `receiptId` names this person, or anyone merged into them, as its reimbursee. */
async function isReimburseeOf(personId: number, receiptId: string | undefined): Promise<boolean> {
    // Prisma drops an undefined `where` value, which would match any receipt naming them.
    if (!receiptId || !process.env.RECEIPT_DATABASE_URL) return false;
    // Lazy, so only this gate loads the receipt library.
    const { db } = await import('@checkin/receipt');
    const named = await db.receipt.count({ where: { id: receiptId, reimburseePersonId: { in: await storedIdsOf(personId) } } });
    return named > 0;
}

/** Whether the caller leads the household of membership application `processId`. */
async function leadsApplicationHousehold(personId: number, processId: number): Promise<boolean> {
    const [led, process] = await Promise.all([
        ledHouseholdId(personId),
        prisma.orgMembershipProcess.findUnique({
            where: { id: processId },
            select: { orgMembership: { select: { householdId: true } } },
        }),
    ]);
    return led !== null && led === process?.orgMembership?.householdId;
}

/**
 * Whether the caller may act for person `personId` on their own place: the person
 * themself when an adult, or a lead of that person's household.
 */
async function actsForPerson(caller: { id: number; ageBand?: string }, personId: number): Promise<boolean> {
    if (personId === caller.id) return caller.ageBand === 'adult';
    const [led, person] = await Promise.all([
        ledHouseholdId(caller.id),
        prisma.person.findUnique({ where: { id: personId }, select: { householdId: true } }),
    ]);
    return led !== null && led === person?.householdId;
}

/**
 * The runs the caller may reserve on: every run for the Board and sysadmins,
 * else the runs they lead or administer. The reservation staff gates admit by
 * this, and GET /api/programs/reservation-staffed lists it.
 */
export function reservationStaffRuns(auth: AuthResult, callerContext: CallerContext): 'every' | ReadonlySet<number> {
    if (reservesOnEveryRun(auth)) return 'every';
    return new Set([...callerContext.programsLed, ...(callerContext.programsAdministered ?? [])]);
}

function reservesOnEveryRun(auth: AuthResult): boolean {
    return auth.type === 'session' && (auth.user.isSysadmin || auth.user.isBoardMember);
}

/** reservationStaffRuns over a context fetched with the reservation staff gate's needs; no fetch for the Board and sysadmins. */
export async function runsReservableBy(auth: AuthResult): Promise<'every' | ReadonlySet<number>> {
    if (reservesOnEveryRun(auth)) return 'every';
    const needs = deriveCtxNeeds({ authorize: 'program-reservation-staff', orderedView: [] });
    return reservationStaffRuns(auth, await buildCallerContext(auth, needs));
}

/**
 * `Authorization: Bearer <secret>` against the named secret's env var. Unset or
 * empty fails closed.
 */
function cronSecretMatches(name: CronSecretName, authorization: string | null | undefined): boolean {
    const secret = process.env[CRON_SECRET_ENV[name]];
    if (!secret || !authorization) return false;
    return constantTimeEqual(authorization, `Bearer ${secret}`);
}

/**
 * Admission gate — the per-route `authorize` check. Returns whether the
 * caller is even allowed to *invoke* the endpoint (401/403 if not). View
 * resolution (orderedView) is downstream.
 *
 * ops-stg ACCESS GATE, checked FIRST, ahead of every `authorize` branch below —
 * including `'public'`. This is the surface that made the pre-gate design
 * dangerous: `authenticateRequest` (lib/auth.ts) already downgrades a
 * non-org/non-flagged caller to `unauthenticated` on staging, but
 * `authorize: 'public'` unconditionally returns `{ allowed: true }` regardless
 * of `auth` — so without this check, an anonymous `curl` of
 * `GET /api/programs/[id]` (registered `authorize: 'public'`, returning real
 * enrolled minors' names/household/emergency contacts) would sail straight
 * through on a copy of prod data. Re-derives the predicate independently
 * (not just `auth.type !== 'unauthenticated'`) as belt-and-suspenders: even if
 * a future caller ever constructs an `AuthResult` without going through
 * `authenticateRequest`, this still fails closed on its own.
 */
export async function resolveAccess(
    authorize: Authorize,
    ctx: ResolverContext,
): Promise<{ allowed: boolean }> {
    const { auth, params, callerContext } = ctx;

    // A machine caller: the secret alone decides, ahead of the staging gate,
    // which keys on human session claims a scheduled job never has.
    if (typeof authorize === 'object' && 'cronSecret' in authorize) {
        return { allowed: cronSecretMatches(authorize.cronSecret, ctx.authorization) };
    }

    if (config.isStaging()) {
        const claims = auth.type === 'session' ? auth.user : null;
        if (!isStagingAccessAllowed(claims)) {
            return { allowed: false };
        }
    }

    if (isRefusedSession(auth, { allowJoinPending: ctx.allowJoinPending })) return { allowed: authorize === 'public' };

    const isSysAdminOrBoard = auth.type === 'session' && (auth.user.isSysadmin || auth.user.isBoardMember);
    const reservesOn = (id: number) => {
        const runs = reservationStaffRuns(auth, callerContext);
        return runs === 'every' || runs.has(id);
    };

    if (typeof authorize === 'string') {
        switch (authorize) {
            case 'public':
                return { allowed: true };
            case 'authenticated':
                return { allowed: auth.type === 'session' };
            case 'self': {
                if (auth.type !== 'session') return { allowed: false };
                // Bind to the resource id param. No id param (e.g. GET /api/profile)
                // → 'self' just means authenticated; the handler scopes to
                // auth.user.id itself. Present-but-mismatched → fail closed.
                const target = params.id ?? params.participantId;
                if (target === undefined) return { allowed: true };
                const targetId = parseInt(target, 10);
                return { allowed: !isNaN(targetId) && targetId === auth.user.id };
            }
            case 'kiosk':
                return { allowed: auth.type === 'kiosk' };
            case 'catalog-viewer':
                // The catalog audience (lib/volunteer.ts), read from session claims.
                return { allowed: auth.type === 'session' && canSeeCatalog(auth.user) };
            case 'receipt-submitter':
                return { allowed: submitsReceipts(auth) };
            case 'receipt-viewer':
                if (auth.type !== 'session') return { allowed: false };
                return { allowed: submitsReceipts(auth) || (await isReimburseeOf(auth.user.id, params.id)) };
            case 'inventory-manager':
                // Catalog WRITE admission — INVENTORY_MANAGER only (a
                // sysadmin grants themselves the role; no sysadmin-or-Board auto-admit here).
                return { allowed: auth.type === 'session' && auth.user.isInventoryManager === true };
            case 'finance':
                // FINANCE only: finance work excludes sysadmins, so they are not auto-admitted.
                return { allowed: auth.type === 'session' && auth.user.isFinance === true };
            case 'finance-or-board':
                // FINANCE or BOARD; still no sysadmin.
                return {
                    allowed: auth.type === 'session' &&
                        (auth.user.isFinance === true || auth.user.isBoardMember === true),
                };
            case 'expense-approver': {
                // FINANCE, BOARD, or an approver of some bucket, read by the same
                // lookup the expense library signs with (the session carries no
                // approver flag). Still no sysadmin.
                if (auth.type !== 'session') return { allowed: false };
                const u = auth.user;
                if (u.isFinance === true || u.isBoardMember === true) return { allowed: true };
                return { allowed: (await bucketsApprovedBy(u.id)).length > 0 };
            }
            case 'certifier':
                // Certifiers see the shop member roster; sysadmins and the Board always may too.
                return { allowed: isCertifier(auth) || isSysAdminOrBoard };
            case 'program-lead-mentor': {
                const id = parseInt(params.id ?? '', 10);
                if (isNaN(id)) return { allowed: false };
                return { allowed: callerContext.programsLed.has(id) || isSysAdminOrBoard };
            }
            case 'program-roster-staff': {
                const id = parseInt(params.id ?? '', 10);
                if (isNaN(id)) return { allowed: false };
                const isFinance = auth.type === 'session' && auth.user.isFinance === true;
                const administers = callerContext.programsAdministered?.has(id) === true;
                return { allowed: callerContext.programsLed.has(id) || administers || isSysAdminOrBoard || isFinance };
            }
            case 'program-reservation-staff': {
                const id = parseInt(params.id ?? '', 10);
                if (isNaN(id)) return { allowed: false };
                return { allowed: reservesOn(id) };
            }
            case 'person-or-household-lead': {
                if (auth.type !== 'session') return { allowed: false };
                const personId = Number(params.personId);
                if (!Number.isSafeInteger(personId) || personId <= 0) return { allowed: false };
                return { allowed: await actsForPerson(auth.user, personId) };
            }
            case 'program-core-volunteer': {
                const id = parseInt(params.id ?? '', 10);
                if (isNaN(id)) return { allowed: false };
                return { allowed: callerContext.programsCoreVolIn.has(id) || isSysAdminOrBoard };
            }
            case 'household-lead': {
                if (auth.type !== 'session') return { allowed: false };
                return { allowed: !!auth.user.householdLead };
            }
            case 'household-member': {
                if (auth.type !== 'session') return { allowed: false };
                return { allowed: auth.user.householdId !== undefined || isSysAdminOrBoard };
            }
            case 'household-lead-only': {
                if (auth.type !== 'session') return { allowed: false };
                return { allowed: (await ledHouseholdId(auth.user.id)) !== null };
            }
        }
    } else if ('anyRole' in authorize) {
        if (auth.type !== 'session') return { allowed: false };
        return { allowed: authorize.anyRole.some(r => auth.user[r] === true) };
    } else if ('programReservationStaff' in authorize) {
        const id = parseInt(params.id ?? '', 10);
        const otherId = bodyIdField(ctx.body, authorize.programReservationStaff.andProgram.body);
        if (isNaN(id) || otherId === null) return { allowed: false };
        return { allowed: reservesOn(id) && reservesOn(otherId) };
    } else if ('householdLeadOnly' in authorize) {
        if (auth.type !== 'session') return { allowed: false };
        const processId = bodyIdField(ctx.body, authorize.householdLeadOnly.application.body);
        if (processId === null) return { allowed: false };
        return { allowed: await leadsApplicationHousehold(auth.user.id, processId) };
    }
    return { allowed: false };
}
