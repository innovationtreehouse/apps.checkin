import { NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { VALID_CONTACT_WHERE } from "@/lib/emergencyContacts/valid";
import { logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import { PAYMENT_ERROR_STATUS } from "@/lib/membership/paymentErrorStatus";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { membershipYearCycle, bgValidUntilBoundary, grantableYears, lastSettledYears, validThroughShown } from "@/lib/membership/renewal";
import { grantableApplicationWhere, settledThisCycleWhere } from "@/lib/membership/lifecycle";
import { yearVariantId, PaymentError } from "@/lib/membership/payment";
import { grantInFlightWhere, grantMembership, grantMessage } from "@/lib/membership/grant";
import { lastRevokes, reactivateMembership, reactivationYears } from "@/lib/membership/reactivate";
import { liveMembershipYear, membershipYearLabel } from "@/lib/programYear";
import { ensureHouseholdMembership, HOUSEHOLD, isHouseholdStatus } from "@/lib/membership/householdStatus";
import { apply } from "@/lib/lifecycle/machine";
import { notifyBoardOfDenial } from "@/lib/membership/denial";
import { deliverOutbox } from "@/lib/emailOutbox";
import { personActor } from "@/lib/auditActor";
import { closeHouseholdApplications, lockOpenApplications } from "@/lib/membership/archive";
import { ReviewError } from "@/lib/membership/review";
import { lockBoardRoles } from "@/lib/roles";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { searchId } from "@/lib/searchId";
import { withArchivedHouseholds } from "@/lib/household/archived";
import { ArchivedHouseholdError } from "@/lib/household/archiveGuard";
import { resolveActorHouseholdId, sharesHousehold } from "@/lib/conflictOfInterest";
import { householdCheckStandings } from "@/lib/membership/checkStanding";
import { noteStands } from "@/lib/membership/notRenewing";
import { orgToday } from "@/lib/appSettings";
import { handler, ApiResponseError } from "@/security/handler";

export const dynamic = 'force-dynamic';

// Emergency contacts are their own entity; the admin editor works in
// terms of a single primary contact, so map the household's primary valid contact
// back onto the flat emergencyContactName/Phone shape the client expects.

// "Valid until" is DERIVED, never stored: validThroughShown — the boundary closing the
// live membership year when the household settled for it, else the one closing the
// latest year it settled. Deriving keeps it consistent with everything else the
// boundary drives (renewal sweep, badge years, pricing) with nothing to hand-update.
function withFlatContact<T extends { emergencyContacts: { name: string; phone: string; email: string | null }[] }>(h: T) {
    const primary = h.emergencyContacts[0] ?? null;
    const { emergencyContacts: _drop, ...rest } = h;
    return { ...rest, emergencyContactName: primary?.name ?? null, emergencyContactPhone: primary?.phone ?? null, emergencyContactEmail: primary?.email ?? null };
}

export const GET = handler(
    'GET /api/membership-ops/households',
    async ({ req, auth }) => {
        try {
            const url = new URL(req.url);
            const id = url.searchParams.get('id');
            const q = url.searchParams.get('q') || '';

            if (id) {
                // The Board looks up an archived household by id, to read or unarchive it.
                const household = await withArchivedHouseholds((tx) => tx.household.findUnique({
                    where: { id: parseInt(id) },
                    // The detail page and the Edit Info modal read these.
                    select: {
                        id: true, name: true, archivedAt: true,
                        line1: true, line2: true, city: true, state: true, postalCode: true,
                        householdMembers: {
                            select: {
                                id: true, name: true, email: true, isHouseholdLead: true, lastBackgroundCheck: true,
                                // The Edit Info modal offers "Make lead" only to a known adult (isKnownAdult).
                                dateOfBirth: true, isDeclaredAdult: true, ageToCome: true,
                                // Program enrollments for the household detail view. Extra field the
                                // Edit Info modal (same endpoint) simply ignores.
                                programParticipants: {
                                    where: ENROLLED_PARTICIPANT,
                                    select: { status: true, program: { select: { id: true, name: true } } },
                                    orderBy: { program: { name: "asc" } },
                                },
                            }
                        },
                        orgMembership: { select: { id: true, status: true, memberSince: true, isVolunteerFamily: true } },
                        emergencyContacts: {
                            where: VALID_CONTACT_WHERE,
                            orderBy: [{ priority: "asc" }, { id: "asc" }],
                            select: { name: true, phone: true, email: true },
                            take: 1,
                        },
                    }
                }));
                if (!household) return { OpsHouseholdsPage: { household: null } };
                const householdLeads = household.householdMembers.filter(p => p.isHouseholdLead).map(p => ({ personId: p.id }));

                // ONE settings read serves the derived valid-until and the BG check lapse date below.
                const settings = await prisma.boardSettings.findUnique({
                    where: { id: 1 }, select: { orgMembershipYearBoundary: true, bgRecheckMonths: true },
                });
                const detailCycle = settings?.orgMembershipYearBoundary
                    ? membershipYearCycle(settings.orgMembershipYearBoundary, await orgToday())
                    : null;
                // "Settled for the live year" = ANY fee-paid process (settledThisCycleWhere)
                // recording that year, INITIAL or RENEWAL. ARCHIVED never completed payment
                // and does not extend the horizon (the sweep alone treats it as handled).
                // Same test the list branch and membershipValidThrough use. No boundary
                // matches nothing.
                const detailSettled = household.orgMembership
                    ? (await prisma.orgMembershipProcess.findFirst({
                          where: {
                              orgMembershipId: household.orgMembership.id,
                              ...settledThisCycleWhere(detailCycle?.cycleStart.getUTCFullYear() ?? null),
                          },
                          select: { id: true },
                      })) !== null
                    : false;
                const bgSettings = {
                    orgMembershipYearBoundary: settings?.orgMembershipYearBoundary ?? null,
                    bgRecheckMonths: settings?.bgRecheckMonths ?? 0,
                };
                // Only whether each member's check is disputed: never the review, its decisions or who made them.
                // The viewer's own household always reads as undisputed.
                const isOwn = sharesHousehold(await resolveActorHouseholdId(prisma, auth.type === "session" ? auth.user.id : null), household.id);
                const { members: standings } = await householdCheckStandings(prisma, household.id, null);
                const disputed = new Set(standings.filter((m) => !isOwn && m.standing === "DISPUTED").map((m) => m.personId));
                // Per member — every member with a passed check (leads AND non-lead PERSON_BG
                // subjects alike); null when no check on file / policy unset.
                const membersWithBg = household.householdMembers.map((m) => ({
                    ...m,
                    bgValidUntil: bgValidUntilBoundary(m.lastBackgroundCheck, bgSettings),
                    disputed: disputed.has(m.id),
                }));
                // Household level — the LATER lastBackgroundCheck among household leads who
                // passed (either lead's valid check covers the household).
                const latestLeadBg = household.householdMembers
                    .filter((m) => m.isHouseholdLead && m.lastBackgroundCheck)
                    .reduce<Date | null>((acc, m) => (!acc || m.lastBackgroundCheck! > acc ? m.lastBackgroundCheck! : acc), null);
                const householdBgValidUntil = bgValidUntilBoundary(latestLeadBg, bgSettings);

                // The latest application's agreement signing, for the board's signer card.
                const signingProcess = household.orgMembership
                    ? await prisma.orgMembershipProcess.findFirst({
                          where: { orgMembershipId: household.orgMembership.id },
                          orderBy: { id: "desc" },
                          select: { id: true, zohoEnvelopeId: true, contractSignedAt: true, zohoSignerPersonId: true },
                      })
                    : null;
                const signer = signingProcess?.zohoSignerPersonId
                    ? await prisma.person.findUnique({ where: { id: signingProcess.zohoSignerPersonId }, select: { name: true, email: true } })
                    : null;
                const signing = signingProcess && {
                    processId: signingProcess.id,
                    contractStarted: !!signingProcess.zohoEnvelopeId,
                    contractSignedAt: signingProcess.contractSignedAt,
                    signerName: signer?.name?.trim() || signer?.email || null,
                };

                const membership = household.orgMembership;
                const validUntil = membership?.status === "ACTIVE" && detailCycle && settings?.orgMembershipYearBoundary
                    ? validThroughShown(
                          settings.orgMembershipYearBoundary,
                          detailCycle,
                          detailSettled ? detailCycle.cycleStart.getUTCFullYear() : (await lastSettledYears([membership.id])).get(membership.id) ?? null,
                      )
                    : null;

                return { OpsHouseholdsPage: {
                    signing,
                    household: {
                        ...withFlatContact(household),
                        householdMembers: membersWithBg,
                        householdLeads,
                        bgValidUntil: householdBgValidUntil,
                    },
                    validUntil,
                } };
            }

            // A bare number searches ids too — the household's own, and any member's,
            // since both are printed in the ops tables and pasted back into this box.
            const idQuery = searchId(q);
            const whereClause = q ? {
                OR: [
                    { name: { contains: q, mode: 'insensitive' as const } },
                    { householdMembers: { some: { name: { contains: q, mode: 'insensitive' as const } } } },
                    { householdMembers: { some: { email: { contains: q, mode: 'insensitive' as const } } } },
                    ...(idQuery !== null ? [
                        { id: idQuery },
                        { householdMembers: { some: { id: idQuery } } },
                    ] : []),
                ]
            } : {};

            // The live cycle drives the settled arm of the process include below (no boundary ⇒ matches nothing).
            const settings = await prisma.boardSettings.findUnique({ where: { id: 1 } });
            const today = await orgToday();
            const cycle = settings?.orgMembershipYearBoundary
                ? membershipYearCycle(settings.orgMembershipYearBoundary, today)
                : null;

            const listArgs = {
                where: whereClause,
                // The list and the household pickers read only these columns.
                select: {
                    id: true, name: true, archivedAt: true,
                    householdMembers: {
                        // isHouseholdLead + lastBackgroundCheck drive the household-level BG check
                        // lapse date below. Board-only endpoint; lastBackgroundCheck rides along in the
                        // JSON at the same trust level as the rest of the row.
                        select: { id: true, name: true, email: true, isBoardMember: true, emailUndeliverableAt: true, isHouseholdLead: true, lastBackgroundCheck: true }
                    },
                    // ONE probe serves both flags computed below: grantableApplicationWhere
                    // (an application a grant can pay) and settledThisCycleWhere (a fee-paid
                    // process recording the live year; ARCHIVED never paid). No boundary
                    // matches no row, keeping one query shape.
                    orgMembership: {
                        select: {
                            id: true,
                            status: true,
                            memberSince: true,
                            notRenewingYear: true,
                            processes: {
                                where: {
                                    OR: [
                                        grantableApplicationWhere,
                                        settledThisCycleWhere(cycle?.cycleStart.getUTCFullYear() ?? null),
                                    ],
                                },
                                select: { id: true, status: true, membershipYear: true },
                            },
                        },
                    },
                },
                orderBy: {
                    id: 'desc'
                },
                ...(q && { take: 20 })
            } satisfies Prisma.HouseholdFindManyArgs;
            // The Board's "Show archived households" switch adds the archived ones.
            const households = url.searchParams.get('includeArchived') === '1'
                ? await withArchivedHouseholds((tx) => tx.household.findMany(listArgs))
                : await prisma.household.findMany(listArgs);

            const applicationStep = await applicationStepsBeforePayment(households.flatMap((h) => (h.orgMembership ? [h.orgMembership.id] : [])));

            const recheckMonths = settings?.bgRecheckMonths ?? 0;
            const bgSettings = { orgMembershipYearBoundary: settings?.orgMembershipYearBoundary ?? null, bgRecheckMonths: recheckMonths };

            const notRenewingSince = await notRenewingNotedAt(households.flatMap((h) => {
                const m = h.orgMembership;
                return m && noteStands(m.notRenewingYear, settings?.orgMembershipYearBoundary, today) ? [{ id: m.id, year: m.notRenewingYear }] : [];
            }));

            // The latest settled year of each ACTIVE household not settled for the live year, for its valid-until.
            const lapsedYears = await lastSettledYears(households.flatMap((h) =>
                h.orgMembership?.status === "ACTIVE" && !h.orgMembership.processes.some((p) => p.status !== "PENDING_PAYMENT") ? [h.orgMembership.id] : []));

            const years = grantableYears(settings?.orgMembershipYearBoundary, today);
            const reactivatable = await reactivationYears(
                households.flatMap((h) => (h.orgMembership?.status === "REVOKED" ? [{ id: h.orgMembership.id, householdId: h.id }] : [])),
                years.map((y) => y.year),
            );

            const revokes = await lastRevokes([...reactivatable.keys()]);

            const withGrantable = households.map((h) => {
                // Split the single OR probe by status: PENDING_PAYMENT awaits a grant;
                // any other row is a fee-paid process, so the live year is settled.
                const { processes = [], id: membershipId, notRenewingYear, ...orgMembership } = h.orgMembership ?? {};
                const notRenewingAt = membershipId === undefined ? undefined : notRenewingSince.get(membershipId);
                const awaiting = processes.find((p) => p.status === "PENDING_PAYMENT");
                const awaitingPayment = !!awaiting;
                const settledForComingYear = processes.some((p) => p.status !== "PENDING_PAYMENT");
                // Household-level BG check lapse date — later lastBackgroundCheck among leads
                // who passed; no per-member values in the list response.
                const latestLeadBg = h.householdMembers
                    .filter((m) => m.isHouseholdLead && m.lastBackgroundCheck)
                    .reduce<Date | null>((acc, m) => (!acc || m.lastBackgroundCheck! > acc ? m.lastBackgroundCheck! : acc), null);
                const bgValidUntil = bgValidUntilBoundary(latestLeadBg, bgSettings);
                return {
                    ...h,
                    orgMembership: h.orgMembership ? orgMembership : null,
                    awaitingPayment,
                    // The year the application awaiting payment was opened for.
                    awaitingPaymentYear: awaiting?.membershipYear ?? null,
                    applicationStep: (membershipId !== undefined && applicationStep.get(membershipId)) || null,
                    settledForComingYear,
                    // The year a grant makes this revoked household active again for.
                    reactivatesYear: (membershipId !== undefined && reactivatable.get(membershipId)) || null,
                    lastRevoke: (membershipId !== undefined && revokes.get(membershipId)) || null,
                    bgValidUntil,
                    notRenewing: notRenewingYear != null && notRenewingAt ? { year: notRenewingYear, since: notRenewingAt } : null,
                    validUntil: h.orgMembership?.status === "ACTIVE" && cycle && settings?.orgMembershipYearBoundary
                        ? validThroughShown(
                              settings.orgMembershipYearBoundary,
                              cycle,
                              settledForComingYear ? cycle.cycleStart.getUTCFullYear() : lapsedYears.get(h.orgMembership.id) ?? null,
                          )
                        : null,
                };
            });

            const liveYear = liveMembershipYear(settings?.orgMembershipYearBoundary, today);
            const renewalProductMissing = liveYear !== null && !(await yearVariantId(liveYear))
                ? membershipYearLabel(liveYear)
                : null;

            return { OpsHouseholdsPage: {
                households: withGrantable,
                grantYears: years,
                renewalProductMissing,
            } };
        } catch (error) {
            await logBackendError(error, "GET /api/membership-ops/households");
            throw new ApiResponseError(500, "Failed to fetch households");
        }
    }
);

/** The step of each membership's grant-target application, where that step is before payment. */
async function applicationStepsBeforePayment(membershipIds: number[]): Promise<Map<number, string>> {
    if (membershipIds.length === 0) return new Map();
    const rows = await prisma.orgMembershipProcess.findMany({
        where: { orgMembershipId: { in: membershipIds }, ...grantInFlightWhere },
        orderBy: { id: "desc" },
        select: { orgMembershipId: true, status: true },
    });
    const newest = new Map<number, string>();
    for (const row of rows) {
        if (row.orgMembershipId !== null && !newest.has(row.orgMembershipId)) newest.set(row.orgMembershipId, row.status);
    }
    return new Map([...newest].filter(([, status]) => status !== "PENDING_PAYMENT"));
}

/** When each membership's current "won't renew" note was made, from its audit row. */
async function notRenewingNotedAt(noted: { id: number; year: number }[]): Promise<Map<number, Date>> {
    if (noted.length === 0) return new Map();
    const yearOf = new Map(noted.map((n) => [n.id, n.year]));
    const rows = await prisma.auditLog.findMany({
        where: { tableName: "OrgMembership", affectedEntityId: { in: noted.map((n) => n.id) } },
        orderBy: { timestamp: "asc" },
        select: { affectedEntityId: true, timestamp: true, newData: true },
    });
    const notedAt = rows.filter((r) => {
        const data = r.newData;
        return typeof data === "object" && data !== null && !Array.isArray(data) && data.notRenewingYear === yearOf.get(r.affectedEntityId);
    });
    return new Map(notedAt.map((r) => [r.affectedEntityId, r.timestamp]));
}

export const POST = withAuth(
    { roles: ['isSysadmin', 'isBoardMember'] },
    async (req, auth) => {
        try {
            const body = await req.json();
            const { householdId, active, deny, year, reason, acknowledgeYearMismatch, expectedStatus, reactivate } = body;

            if (!householdId) {
                return apiError("Household ID is required", 400);
            }

            // Every household-status action here — deny, restore, grant, revoke — is refused
            // for the actor's own household. No role bypasses it.
            if (await hasHouseholdConflict(prisma, auth.user.id, householdId)) {
                return apiError("You cannot change your own household's membership — someone outside your household must.", 403);
            }
            const actor = personActor(auth.user.id);
            const trimmedReason = typeof reason === "string" ? reason.trim() : "";

            // Deny / restore — a separate legal act from grant/revoke. Denying blocks login for
            // every member of the household (enforced in the auth layer) and closes its unpaid
            // applications. Restore is "undeny": DENIED → NONE only, refused while a refund is owed.
            if (typeof deny === "boolean") {
                if (!trimmedReason) return apiError(deny ? "A reason is required to deny a household's membership." : "A reason is required to restore a denied household.", 400);
                const emails: number[] = [];
                const outcome = await prisma.$transaction(async (tx) => {
                    if (deny) {
                        // Two separate legal actions → two separate software actions: a household
                        // containing a board member cannot be denied. Remove the board role first.
                        // Enforced server-side; the UI's disabled button is only a courtesy. Probed
                        // under the board-role lock so a BOARD grant landing at the same moment is
                        // either seen here or refused by setRoleFlag's DENIED check.
                        await lockBoardRoles(tx);
                        const boardMemberInHousehold = await tx.person.findFirst({
                            where: { householdId, roles: { some: { role: "BOARD" } } },
                            select: { id: true }
                        });
                        if (boardMemberInHousehold) return "boardMember" as const;
                    }
                    // Membership, household, then applications: the order lib/lockOrder.ts states.
                    if (deny) {
                        const membership = await ensureHouseholdMembership(tx, householdId);
                        const openApplications = await lockOpenApplications(tx, membership.id);
                        const { applied } = await apply(tx, HOUSEHOLD, { id: membership.id }, "deny", { actor, reason: trimmedReason });
                        if (!applied) return "notApplied" as const;
                        await closeHouseholdApplications(tx, openApplications, actor, "deny");
                        emails.push(...await notifyBoardOfDenial(tx, householdId));
                        return membership.id;
                    }
                    const found = await tx.orgMembership.findUnique({ where: { householdId }, select: { id: true } });
                    if (!found) return "notApplied" as const;
                    const openApplications = await lockOpenApplications(tx, found.id);
                    const membership = await tx.orgMembership.findUniqueOrThrow({ where: { id: found.id }, select: { id: true, status: true } });
                    if (membership.status !== "DENIED") return "notApplied" as const;
                    if (openApplications.some((p) => p.paidAt)) return "refundOwed" as const;
                    const { applied } = await apply(tx, HOUSEHOLD, { id: membership.id }, "restore", { actor, reason: trimmedReason });
                    return applied ? membership.id : "notApplied" as const;
                }).catch((e: unknown) => {
                    if (e instanceof ReviewError) return e;
                    throw e;
                });
                if (outcome instanceof ReviewError) return apiError(outcome.message, 409);
                if (outcome === "boardMember") {
                    return apiError("This household includes a board member. Remove the board role before denying membership.", 409);
                }
                if (outcome === "refundOwed") {
                    return apiError("This household has an application with a payment recorded. Refund it in Shopify and record the refund first, then restore the household.", 409);
                }
                if (outcome === "notApplied") {
                    return apiError(deny ? "This household is already denied." : "Only a denied household can be restored.", 409);
                }
                await deliverOutbox(emails);
                return NextResponse.json({ success: true, membership: await prisma.orgMembership.findUnique({ where: { id: outcome } }) });
            }

            // The year's control: pays an application awaiting payment, opens a renewal or joining application,
            // or, when the page offered it, reactivates a revoked household that already completed the year.
            if (year !== undefined) {
                if (!trimmedReason) return apiError("A reason is required to grant a year or open an application.", 400);
                // The grant applies only to the status the Board saw, so a page that doesn't send it is refused.
                if (!isHouseholdStatus(expectedStatus)) return apiError("Reload the page and try again.", 400);
                const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
                if (!grantableYears(settings?.orgMembershipYearBoundary, await orgToday()).some((y) => y.year === year)) {
                    return apiError("That membership year can't be granted now. Reload the page and try again.", 400);
                }
                try {
                    if (reactivate === true) {
                        await reactivateMembership(householdId, { actorId: auth.user.id, reason: trimmedReason }, year);
                        return NextResponse.json({ success: true, message: `Reactivated: the household is a member again for ${membershipYearLabel(year)}.` });
                    }
                    const result = await grantMembership(householdId, { actorId: auth.user.id, reason: trimmedReason }, year, expectedStatus, acknowledgeYearMismatch === true);
                    return NextResponse.json({
                        success: true,
                        ...result,
                        message: grantMessage(result),
                    });
                } catch (e) {
                    if (e instanceof PaymentError) {
                        return apiError(e.message, PAYMENT_ERROR_STATUS[e.code]);
                    }
                    throw e; // unexpected → outer catch → 500
                }
            }

            // Revoke is asked for by name, so a grant from a page without a year never lands here.
            if (active !== false) return apiError("Reload the page and try again.", 400);

            if (!trimmedReason) return apiError("A reason is required to revoke a household's membership.", 400);

            // Revoke: only a household that is still ACTIVE at write time.
            const existingMembership = await prisma.orgMembership.findUnique({ where: { householdId } });
            if (existingMembership && (await apply(prisma, HOUSEHOLD, { id: existingMembership.id }, "revoke", { actor, reason: trimmedReason })).applied) {
                return NextResponse.json({ success: true, message: "Membership deactivated" });
            }

            return NextResponse.json({ success: true, message: "No change needed" });
        } catch (error) {
            if (error instanceof ArchivedHouseholdError) return apiError(error.message, error.status);
            await logBackendError(error, "POST /api/membership-ops/households");
            return apiError("Failed to update membership", 500);
        }
    }
);
