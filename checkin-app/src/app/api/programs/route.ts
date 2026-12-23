import { NextResponse, type NextRequest } from "next/server";
import type { Program } from "@/generated/prisma/client";
import { withAuth } from "@/lib/auth";
import { ApiResponseError, handler } from "@/security/handler";
import type { AuthenticatedUser } from "@/types/auth";
import prisma from "@/lib/prisma";
import { enqueueNewProgramLeader } from "@/lib/changeNotices";
import { deliverOutbox } from "@/lib/emailOutbox";
import { createClaimantProduct, createShopifySingleVariantProgram, programProductHandle } from "@/lib/shopify/products";
import { fullPriceToSave } from "@/lib/programCheckout";
import { isProgramStoreClosed } from "@/lib/programs/storeClosed";
import { adjustProgramInventory } from "@/lib/shopify/stock";
import { logBackendError } from "@/lib/logger";
import { isMembershipFeeSettled } from "@/lib/orgMembership";
import { dollarsToCentsOrNull } from "@checkin/money";
import { apiError } from "@/lib/api-response";
import { ENROLLED_PARTICIPANT } from "@/lib/person/filters";
import { staleWhileRevalidate } from "@/lib/staleCache";
import { validateProgramAgeBounds, isLeaderAgeEligible } from "@/lib/programAge";
import { recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { parseProgramName, resolveProgramYear } from "@/lib/programs/update";
import { leaderEmailRefusal, programLeaderIneligibility } from "@/lib/programs/leaderEligibility";
import { isProgramNameTaken, PROGRAM_NAME_TAKEN, programNameFields } from "@/lib/programs/nameKey";
import { enrollmentClosedBy } from "@/lib/programs/saleState";
import { orgToday } from "@/lib/appSettings";
import { isLiveHousehold } from "@/lib/household/archived";
import { ARCHIVED_HOUSEHOLD_REFUSAL, lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { assertMayTakePosition } from "@/lib/person/positionEligibility";
import { ServiceError } from "@checkin/component-kit";
import { personActor, recordAudit } from "@/lib/auditActor";
import { openPersonAgreementOnEngage } from "@/lib/membership/personAgreementTriggers";
import { SELF_GRANT_REFUSAL_MESSAGE } from "@/lib/membership/selfGrantGuard";
import { emailAfterAssignment } from "@/lib/membership/positionCheck";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";
import { programPriceRefusal, copyVolunteers, countLapsedChecks, enqueueCopiedCoreVolunteers, lapsedCheckMessage, loadCopySource, refuseCopiedVolunteers, type CopySource } from "@/lib/programs/copy";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";
import { parseDateOnly } from "@/lib/time";


// Public catalog projection: every Program column whose `/// @sensitivity:` tier
// is `public` per src/security/generated/classifications.ts, in schema order.
// Deliberately omits `leadMentorNotificationSettings` (tier `personal`) — GET is
// anonymous-readable and its rows are shared through a 60s cache, so a bare
// findMany shipped that column to every signed-out visitor. Keep this in sync
// with the classifications Program block when columns are added.
const PUBLIC_PROGRAM_SELECT = {
    id: true,
    name: true,
    leadMentorId: true,
    startAt: true,
    endAt: true,
    appliesToYear: true,
    phase: true,
    enrollmentStatus: true,
    offSaleAt: true,
    orgMemberOnly: true,
    publiclyVisible: true,
    announceOnOpen: true,
    minAge: true,
    maxAge: true,
    maxParticipants: true,
    orgMemberPriceCents: true,
    nonOrgMemberPriceCents: true,
    shopifyProductId: true,
    shopifyVariantId: true,
    claimantShopifyProductId: true,
    claimantShopifyVariantId: true,
    previousRunId: true,
    ongoing: true,
    reservationsEnabled: true,
    confirmationDeadline: true,
    confirmationReminderDays: true,
} as const;

// The public catalog: every caller is admitted and sees the same columns; the
// session only widens which rows. authenticateRequest turns a refused session
// (denied household, open household question) into an unauthenticated one, so it
// sees what an anonymous visitor sees. On staging, resolveAccess 401s anonymous.
export const GET = handler('GET /api/programs', async ({ req, auth }) => {
    const user = auth.type === 'session' ? auth.user : undefined;
    try {
        return { ProgramCatalogRow: await catalogRows(req, user) };
    } catch (error) {
        await logBackendError(error, "GET /api/programs");
        throw new ApiResponseError(500, "Failed to fetch programs");
    }
});

async function catalogRows(req: NextRequest, user: AuthenticatedUser | undefined) {
    const { searchParams } = new URL(req.url);
    const activeOnly = searchParams.get("active") === "true";

    // The membership fee is settled, not "is a member": a paid household awaiting
    // background clearance sees members-only programs too.
    const isSysAdminOrBoard = hasAnyRole(user, SYSADMIN_OR_BOARD);
    const canSeeMembersOnly = isSysAdminOrBoard || (user ? await isMembershipFeeSettled(user.id) : false);

    const today = await orgToday();
    const andClauses: Record<string, unknown>[] = [];

    if (activeOnly) {
        andClauses.push({ endAt: { gte: today } });
    }

    // A members-only program is hidden from non-members unless its leader opted
    // it into the public catalogue (publiclyVisible) — enrollment stays gated.
    if (!canSeeMembersOnly) {
        andClauses.push({ OR: [{ orgMemberOnly: false }, { publiclyVisible: true }] });
    }

    if (!isSysAdminOrBoard) {
        andClauses.push(user
            ? { OR: [{ phase: { not: 'PLANNING' } }, { leadMentorId: user.id }] }
            : { phase: { not: 'PLANNING' } });
    }

    const where = andClauses.length > 0 ? { AND: andClauses } : undefined;

    // ANONYMOUS-ONLY cache (lib/staleCache): a signed-out caller's where-clause
    // varies only by `active` and the day, so each `active` value has its own
    // entry. The day is not in the key: the first request after midnight still
    // gets the last-good list, then the entry refreshes. A session (draft/mentor
    // visibility varies the payload) never touches the cache, so it cannot leak.
    //
    // ONLY the static rows are cached — never enrollment figures. The counts
    // come from a separate LIVE query raced against a short timeout: merged in
    // when the database answers, omitted entirely when it doesn't.
    // Stale program names are fine; stale "spots taken" numbers are not.
    if (!user) {
        const { value: staticRows } = await staleWhileRevalidate(
            `programs:public:static:${activeOnly ? "active" : "all"}`,
            60_000,
            () => prisma.program.findMany({ where, orderBy: { startAt: 'asc' }, select: PUBLIC_PROGRAM_SELECT }),
        );
        const counts = await Promise.race([
            prisma.program.findMany({
                where: { id: { in: staticRows.map((prg) => prg.id) } },
                select: { id: true, _count: { select: { participants: { where: ENROLLED_PARTICIPANT }, volunteers: true, events: true } } },
            }).catch(() => null),
            new Promise<null>((resolve) => { const t = setTimeout(() => resolve(null), 2_500); t.unref?.(); }),
        ]);
        const countById = new Map((counts ?? []).map((c) => [c.id, c._count]));
        return staticRows.map((prg) => {
            const count = countById.get(prg.id);
            return withClosedBy(count ? { ...prg, _count: count } : prg, today);
        });
    }

    const rows = await prisma.program.findMany({
        where,
        orderBy: { startAt: 'asc' },
        select: { ...PUBLIC_PROGRAM_SELECT, _count: { select: { participants: { where: ENROLLED_PARTICIPANT }, volunteers: true, events: true } } },
    });
    return rows.map((prg) => withClosedBy(prg, today));
}

// saleEndedAt is internal-tier and not selected; the off-sale date alone decides, as the claim route does until the sweep runs.
function withClosedBy<P extends Omit<Parameters<typeof enrollmentClosedBy>[0], 'saleEndedAt'> & { _count?: { participants: number } }>(prg: P, today: Date) {
    return { ...prg, enrollmentClosedBy: enrollmentClosedBy({ ...prg, saleEndedAt: null }, prg._count?.participants, today) };
}

const STALE_PRICE_PAGE_MESSAGE = 'This page is out of date. Reload it and enter the prices again.';

const CREATED_BUT_UNFINISHED = "Program created, but finishing its setup failed. Run Sync to Shopify to link its store products.";
// Sync to Shopify refuses a program whose store products are already linked.
const LINKED_BUT_UNFINISHED = "Program created and linked to its store products, but finishing its setup failed, so it may show as sold out. Check System Status > Link Status.";

// Creating a program names its lead, and only the Board assigns one. With
// `copyFromProgramId` it copies that program's announce opt-in and volunteers too.
export const POST = withAuth({ roles: ['isBoardMember'] }, async (req, auth) => {
    let shopifyData: { shopifyProductId: string, shopifyVariantId: string } | null = null;
    let claimantData: { claimantShopifyProductId: string, claimantShopifyVariantId: string } | null = null;
    // Set once the program row commits; from then on the create has succeeded.
    let newProgram: Program | null = null;

    try {
        const body = await req.json();
        // A create page from an older build sends bare memberPrice/nonMemberPrice; reading
        // neither would save a paid program as free, so ask that page to reload.
        if ('memberPrice' in body || 'nonMemberPrice' in body) {
            return apiError(STALE_PRICE_PAGE_MESSAGE, 400);
        }
        const { leadMentorId, startAt, endAt, appliesToYear, orgMemberOnly, publiclyVisible, minAge, maxAge, orgMemberPrice, nonOrgMemberPrice, maxParticipants } = body;

        const parsedName = parseProgramName(body.name ?? "");
        if (!parsedName.ok) return apiError(parsedName.message, 400);
        const { name } = parsedName;

        let copySource: CopySource | null = null;
        if (body.copyFromProgramId != null) {
            const sourceId = Number(body.copyFromProgramId);
            copySource = Number.isInteger(sourceId) ? await loadCopySource(sourceId) : null;
            if (!copySource) return apiError("The program to copy was not found", 404);
        }

        if (!leadMentorId) {
            return apiError("Program Leader is required", 400);
        }

        const mentorId = parseInt(leadMentorId, 10);
        const mentor = await prisma.person.findUnique({
            where: { id: mentorId },
            select: { dateOfBirth: true, isDeclaredAdult: true, householdId: true, lastBackgroundCheck: true, email: true },
        });
        if (!mentor) {
            return apiError("Program Leader not found", 400);
        }
        const today = await orgToday();
        if (!isLeaderAgeEligible(mentor, today)) {
            return apiError("Program Leader must be at least 23 years old", 400);
        }
        const noEmail = leaderEmailRefusal(mentor);
        if (noEmail) return apiError(noEmail, 400);
        // Nobody names themself or their household as a program's leader (Ethics Policy III.5).
        if (mentorId === auth.user.id || await hasHouseholdConflict(prisma, auth.user.id, mentor.householdId)) {
            await recordSelfGrantRefusal(prisma, {
                actorId: auth.user.id,
                affectedEntityId: mentorId,
                newData: { reason: "own_household", table: "Program", subject: { personId: mentorId, householdId: mentor.householdId }, attempted: { name, leadMentorId: mentorId } },
            });
            return apiError("Forbidden: You cannot make yourself or a member of your household a program lead", 403);
        }
        // Checked before any store product exists; the create re-checks under the household lock.
        if (!(await isLiveHousehold(mentor.householdId))) {
            return apiError(ARCHIVED_HOUSEHOLD_REFUSAL, 409);
        }

        if (!startAt) {
            return apiError("Start date is required", 400);
        }
        if (!endAt) {
            return apiError("End date is required", 400);
        }
        const startDate = parseDateOnly(startAt);
        const endDate = parseDateOnly(endAt);
        if (!startDate || !endDate || isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
            return apiError("Invalid start or end date", 400);
        }
        if (startDate > endDate) {
            return apiError("Start date must be on or before the end date", 400);
        }
        const year = await resolveProgramYear({
            startAt: startDate,
            endAt: endDate,
            supplied: appliesToYear,
            current: null,
            isBoardMember: auth.user.isBoardMember,
        });
        if (!year.ok) return apiError(year.message, year.refusal === "forbidden" ? 403 : 400);
        const ineligible = await programLeaderIneligibility(mentorId, mentor, year.appliesToYear);
        if (ineligible) return apiError(ineligible, 400);

        const maxPart = maxParticipants != null ? parseInt(maxParticipants, 10) : null;
        if (maxPart == null || isNaN(maxPart) || maxPart < 1) {
            return apiError("Max participants is required and must be at least 1", 400);
        }

        const ageErr = validateProgramAgeBounds(minAge, maxAge);
        if (ageErr) {
            return apiError(ageErr, 400);
        }

        // Client sends a raw dollar string; tolerate a number too. Convert to cents here.
        const orgMemberCents = dollarsToCentsOrNull(orgMemberPrice != null ? String(orgMemberPrice) : undefined);
        const nonOrgMemberCents = fullPriceToSave({
            orgMemberOnly: Boolean(orgMemberOnly),
            orgMemberPriceCents: orgMemberCents,
            nonOrgMemberPriceCents: dollarsToCentsOrNull(nonOrgMemberPrice != null ? String(nonOrgMemberPrice) : undefined),
        });
        // A create page from an older build sends no Free choice, so its unpriced program
        // could be free or a paid one missing its price; ask that page to reload.
        if (typeof body.free !== 'boolean' && orgMemberCents == null && nonOrgMemberCents == null) {
            return apiError(STALE_PRICE_PAGE_MESSAGE, 400);
        }
        const priceRefusal = programPriceRefusal({ free: body.free, orgMemberCents, nonOrgMemberCents, orgMemberOnly: Boolean(orgMemberOnly) });
        if (priceRefusal) return apiError(priceRefusal, 400);
        if (copySource) {
            if (await refuseCopiedVolunteers(auth.user.id, copySource)) return apiError(SELF_GRANT_REFUSAL_MESSAGE, 403);
            const lapsed = await countLapsedChecks(copySource.volunteers, today);
            if (lapsed > 0 && body.acknowledgeCheck !== true) {
                return NextResponse.json({ error: lapsedCheckMessage(lapsed), code: CHECK_ACKNOWLEDGEMENT_CODE }, { status: 409 });
            }
        }
        const copiedVolunteers = copySource?.volunteers ?? [];

        // Single-pool model: ONE Shopify variant, priced at the base/non-member
        // rate; member pricing is a checkout-time discount code, not a second
        // variant. The member price is never sent to the store: with no full
        // price there is no store product (sync-shopify mints it once one is set).
        const basePriceCents = nonOrgMemberCents;

        // The row commits before any store product exists, so a create refused as a duplicate name leaves nothing in Shopify.
        const { created: createdProgram, ackIds: copyAckIds, emails } = await prisma.$transaction(async (tx) => {
            await lockLiveHouseholdsOf(tx, [mentorId, ...copiedVolunteers.map((v) => v.personId)]);
            await assertMayTakePosition(tx, mentorId);
            const created = await tx.program.create({
                data: {
                    ...programNameFields(name),
                    leadMentorId: mentorId,
                    startAt: startDate,
                    endAt: endDate,
                    appliesToYear: year.appliesToYear,
                    orgMemberOnly: orgMemberOnly || false,
                    // publiclyVisible only has meaning for a members-only program; a
                    // public one is already visible. Clamp so the nonsense state
                    // (not members-only, yet flagged publiclyVisible) can't be stored.
                    publiclyVisible: (orgMemberOnly || false) && (publiclyVisible || false),
                    minAge: minAge ?? null,
                    maxAge: maxAge ?? null,
                    orgMemberPriceCents: orgMemberCents,
                    nonOrgMemberPriceCents: nonOrgMemberCents,
                    maxParticipants: maxPart,
                    announceOnOpen: copySource?.announceOnOpen ?? false,
                }
            });
            await recordAudit(tx, personActor(auth.user.id), {
                action: 'CREATE',
                tableName: 'Program',
                affectedEntityId: created.id,
                newData: copySource ? { ...created, copiedFromProgramId: copySource.id } : created
            });
            const ackIds = await copyVolunteers(tx, created.id, copiedVolunteers, auth.user.id, body.acknowledgeCheck === true, today);
            const emails = [...await enqueueNewProgramLeader(tx, created), ...await enqueueCopiedCoreVolunteers(tx, created, copiedVolunteers)];
            return { created, ackIds, emails };
        });
        newProgram = createdProgram;
        await openPersonAgreementOnEngage(mentorId);
        for (const v of copiedVolunteers) await openPersonAgreementOnEngage(v.personId);
        for (const ackId of copyAckIds) await emailAfterAssignment([ackId], auth.user.id);
        await deliverOutbox(emails);

        // Stable handles, so a Sync to Shopify run after a failure here finds these products instead of minting twice.
        if (basePriceCents && basePriceCents > 0) {
            shopifyData = await createShopifySingleVariantProgram(name, basePriceCents, maxPart, programProductHandle(createdProgram, "public"), !(await isProgramStoreClosed()));
            // Without it checkout falls back to the public variant; the board can mint it later via sync-shopify.
            if (shopifyData) claimantData = await createClaimantProduct(name, basePriceCents, programProductHandle(createdProgram, "claimant"));
            if (shopifyData) {
                const ids = { ...shopifyData, ...claimantData };
                newProgram = await prisma.$transaction(async (tx) => {
                    const updated = await tx.program.update({ where: { id: createdProgram.id }, data: ids });
                    await recordAudit(tx, personActor(auth.user.id), {
                        action: 'EDIT',
                        tableName: 'Program',
                        affectedEntityId: updated.id,
                        oldData: createdProgram,
                        newData: updated,
                    });
                    return updated;
                });
            }
        }

        // A new capped variant starts sold out (0 available); lift it to capacity.
        const stockOk = !shopifyData || await adjustProgramInventory(newProgram, maxPart, "initial-stock", { inRequest: true });

        const responseObj: Record<string, unknown> = { success: true, program: newProgram };
        if (((orgMemberCents && orgMemberCents > 0) || (nonOrgMemberCents && nonOrgMemberCents > 0)) && !shopifyData) {
            responseObj.warning = "Program created, but Shopify integration failed or is not configured. Payment links will not work.";
        } else if (shopifyData && !claimantData) {
            responseObj.warning = "Program created, but its Shopify reserved-seat product failed, so payment links will not work. Run Sync to Shopify to retry.";
        } else if (!stockOk) {
            responseObj.warning = "Program created, but setting its Shopify stock failed, so it may show as sold out. Check System Status > Link Status.";
        }

        const skipped = copySource?.skippedVolunteerIds.length ?? 0;
        const demoted = copySource?.demotedCoreIds.length ?? 0;
        const notices = [
            skipped > 0 && `${skipped} volunteer${skipped === 1 ? " was" : "s were"} not copied because their household is archived.`,
            demoted > 0 && `${demoted} core volunteer${demoted === 1 ? " was" : "s were"} copied as ${demoted === 1 ? "a plain volunteer" : "plain volunteers"}: a core volunteer must be an adult.`,
        ].filter(Boolean);
        if (notices.length > 0) responseObj.copyNotice = notices.join(" ");

        return NextResponse.json(responseObj);
    } catch (error: unknown) {
        if (newProgram) {
            await logBackendError(error, `POST /api/programs: program ${newProgram.id} created, a later step failed`);
            return NextResponse.json({ success: true, program: newProgram, warning: newProgram.shopifyVariantId && newProgram.claimantShopifyVariantId ? LINKED_BUT_UNFINISHED : CREATED_BUT_UNFINISHED });
        }
        if (isProgramNameTaken(error)) return apiError(PROGRAM_NAME_TAKEN, 409);
        if (error instanceof ServiceError) return apiError(error.message, error.status);
        await logBackendError(error, "POST /api/programs");
        return apiError("Failed to create program", 500);
    }
});
