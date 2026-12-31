import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { orgToday } from "@/lib/appSettings";
import { personActor } from "@/lib/auditActor";
import { backgroundCheckProvider } from "@/lib/membership/background-check/manual-adapter";
import { checkValidForApplication, checkValidForLiveYear } from "@/lib/membership/checkStanding";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { advanceExternalIfComplete, ExternalError } from "@/lib/membership/external";
import { fromWhere, openProcess, personBgOpen } from "@/lib/membership/lifecycle";
import { canReviewBackgroundChecks, notifyReviewers } from "@/lib/membership/review";
import { checkStartedPlan, isKnownMinor, markRefusal } from "@/lib/membership/rules/checkStarted";
import { deliverOutbox } from "@/lib/emailOutbox";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";
import { rolesToFlags } from "@/lib/roles";

/**
 * "Check started": someone marks that a person's background check was started in
 * the outside tool, which puts that person's own check review in the reviewers'
 * queue. It is
 * recorded only on the person's PERSON_BG review, never on a household application,
 * and it approves nothing.
 */

export type CheckStartedState = "NEEDS_MARKING" | "NOTHING_TO_DO";

export interface CheckStartedRow {
    personId: number;
    name: string | null;
    state: CheckStartedState;
}

/**
 * Marks `subjectPersonId`'s check started. The subject themself, a household lead
 * of the subject's household, a sysadmin or any background-check reviewer (Board
 * members included) may mark it; no own-household bar applies, since marking
 * decides nothing. A known minor, and a person in a DENIED household, are refused.
 *
 * Under the Person row lock: a subject whose household changed since it was read is
 * refused, writing nothing; a BLOCKED review is left as it is and nothing else
 * runs; an open PENDING_BG_REVIEW review is reused, its requested household filled
 * in when empty; otherwise a review naming the subject is created. The flag is
 * stamped once, with one audit row naming the actor, and the reviewers are told on
 * that first stamp. Filling in the household of a review already stamped writes its
 * own audit row. The subject's household is then settled and its open
 * application offered the advance to payment.
 */
export async function markCheckStarted(subjectPersonId: number, actorId: number): Promise<{ processId: number | null }> {
    const [actorRow, subject] = await Promise.all([
        prisma.person.findUnique({ where: { id: actorId }, select: { id: true, householdId: true, isHouseholdLead: true, roles: { select: { role: true } } } }),
        prisma.person.findUnique({ where: { id: subjectPersonId }, select: { id: true, householdId: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true } }),
    ]);
    const roles = rolesToFlags(actorRow?.roles ?? []);
    const actor = actorRow && { ...actorRow, marksAnyone: roles.isSysadmin || canReviewBackgroundChecks(roles) };
    const now = new Date();
    const refusal = markRefusal(actor, subject, await orgToday(now));
    if (refusal) throw new ExternalError(refusal.code, refusal.message);
    const householdId = subject?.householdId ?? null;

    const emails: number[] = [];
    const outcome = await prisma.$transaction(async (tx) => {
        // The membership row before the person: the order lib/lockOrder.ts states.
        if (householdId !== null) {
            const [membership] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "OrgMembership" WHERE "householdId" = ${householdId} FOR UPDATE`;
            if (membership?.status === "DENIED") throw new ExternalError("wrong_phase", "This household has been denied membership. Restore the household before marking a check started.");
        }
        await tx.$queryRaw`SELECT id FROM "Person" WHERE id = ${subjectPersonId} FOR UPDATE`;
        // Refused rather than followed: the new household's membership row would have to be locked before the person.
        const locked = await tx.person.findUnique({ where: { id: subjectPersonId }, select: { householdId: true } });
        if (locked?.householdId !== householdId) throw new ExternalError("wrong_phase", "This person changed household while you were marking their check started. Reload and try again.");
        const open = await tx.orgMembershipProcess.findMany({
            where: { kind: "PERSON_BG", subjectPersonId, ...personBgOpen.where },
            orderBy: { id: "desc" },
            select: { id: true, status: true, bgConsentAt: true, requestedForHouseholdId: true },
        });
        const plan = checkStartedPlan(open, householdId);
        if (plan.action === "leave") return { processId: plan.reviewId, stamped: false, settles: false };

        if (plan.action === "create") {
            const created = await tx.orgMembershipProcess.create({
                data: { kind: "PERSON_BG", status: "PENDING_BG_REVIEW", subjectPersonId, requestedForHouseholdId: householdId, bgConsentAt: now, stageEnteredAt: now },
            });
            await tx.auditLog.create({
                data: {
                    ...personActor(actorId),
                    action: "CREATE",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: created.id,
                    secondaryAffectedEntity: householdId,
                    newData: { kind: "PERSON_BG", status: "PENDING_BG_REVIEW", subjectPersonId, requestedForHouseholdId: householdId, checkStarted: true },
                },
            });
            emails.push(...await notifyReviewers(tx));
            await refreshCheckGates(tx, [householdId]);
            return { processId: created.id, stamped: true, settles: true };
        }

        const { reviewId, fillsHousehold } = plan;
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: reviewId, bgConsentAt: null, ...fromWhere("PENDING_BG_REVIEW") },
            data: { bgConsentAt: now, ...(fillsHousehold ? { requestedForHouseholdId: householdId } : {}) },
        });
        if (count === 1) {
            await tx.auditLog.create({
                data: {
                    ...personActor(actorId),
                    action: "EDIT",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: reviewId,
                    newData: { checkStarted: true, ...(fillsHousehold ? { requestedForHouseholdId: householdId } : {}) },
                },
            });
            emails.push(...await notifyReviewers(tx));
        } else if (fillsHousehold) {
            const filled = await tx.orgMembershipProcess.updateMany({ where: { id: reviewId, requestedForHouseholdId: null }, data: { requestedForHouseholdId: householdId } });
            if (filled.count === 1) {
                await tx.auditLog.create({
                    data: {
                        ...personActor(actorId),
                        action: "EDIT",
                        tableName: "OrgMembershipProcess",
                        affectedEntityId: reviewId,
                        newData: { requestedForHouseholdId: householdId },
                    },
                });
            }
        }
        await refreshCheckGates(tx, [householdId]);
        return { processId: reviewId, stamped: count === 1, settles: true };
    });

    await deliverOutbox(emails);
    if (outcome.settles && householdId !== null) {
        await settleAfterEvent(householdId, "check started", {}, { processId: outcome.processId });
        const app = await prisma.orgMembershipProcess.findFirst({
            where: { orgMembership: { householdId }, kind: { in: ["INITIAL", "RENEWAL"] }, ...openProcess.where },
            orderBy: { id: "desc" },
            select: { id: true },
        });
        if (app) await advanceExternalIfComplete(app.id);
    }
    return { processId: outcome.processId };
}

/**
 * The open reviews that cover these people's checks: one naming any of them with the
 * check started, or one requested for `householdId` that names nobody yet, which
 * stands for its leads (`reviewCountsToward` on the applications page).
 */
function startedReviewsWhere(personIds: number[], householdId: number | null): Prisma.OrgMembershipProcessWhereInput[] {
    const named: Prisma.OrgMembershipProcessWhereInput = { subjectPersonId: { in: personIds }, bgConsentAt: { not: null } };
    return householdId === null ? [named] : [named, { subjectPersonId: null, requestedForHouseholdId: householdId }];
}

/**
 * The rows /membership offers for marking: the caller's own, and for a household
 * lead each other member of their household who is not a known minor. A row needs
 * marking while none of its person's open or blocked reviews has the check started,
 * it is not a lead's row in a household with an open review not yet naming anyone,
 * and they hold no clearance valid at the start of the year their household
 * application is for (the live year when none is open); anything
 * else, including a known minor's own row, is "nothing to do".
 */
export async function checkStartedRows(callerId: number): Promise<CheckStartedRow[]> {
    const personSelect = { id: true, name: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, isHouseholdLead: true, lastBackgroundCheck: true } as const;
    const caller = await prisma.person.findUnique({ where: { id: callerId }, select: { ...personSelect, householdId: true } });
    if (!caller) return [];
    const today = await orgToday();
    const others = caller.isHouseholdLead && caller.householdId !== null
        ? (await prisma.person.findMany({ where: { householdId: caller.householdId, id: { not: callerId } }, orderBy: { id: "asc" }, select: personSelect })).filter((p) => !isKnownMinor(p, today))
        : [];
    const people = [caller, ...others];
    const app = caller.householdId === null ? null : await prisma.orgMembershipProcess.findFirst({
        where: { orgMembership: { householdId: caller.householdId }, kind: { in: ["INITIAL", "RENEWAL"] }, ...openProcess.where },
        orderBy: { id: "desc" },
        select: { id: true, kind: true, appliesToYear: true, membershipYear: true },
    });
    const [threshold, flagged] = await Promise.all([
        app ? checkValidForApplication(app) : checkValidForLiveYear(today),
        prisma.orgMembershipProcess.findMany({
            where: { kind: "PERSON_BG", ...personBgOpen.where, OR: startedReviewsWhere(people.map((p) => p.id), caller.householdId) },
            select: { subjectPersonId: true },
        }),
    ]);
    const started = new Set(flagged.map((r) => r.subjectPersonId));
    const leadReviewUnnamed = started.has(null);
    return people.map((p) => {
        const cleared = !!threshold && !!p.lastBackgroundCheck && p.lastBackgroundCheck >= threshold;
        const covered = started.has(p.id) || (leadReviewUnnamed && p.isHouseholdLead);
        const needs = !covered && !cleared && !isKnownMinor(p, today);
        return { personId: p.id, name: p.name, state: needs ? "NEEDS_MARKING" : "NOTHING_TO_DO" };
    });
}

export interface OwnBackgroundCheck {
    /** The caller's own open review has the check started. */
    checkStarted: boolean;
    /** The outside background-check tool's link, where consent is given. */
    deepLinkUrl: string | null;
}

/**
 * The caller's own check as the /membership Background checks panel shows it. A lead's
 * check counts as started while their household's review waits to be named.
 */
export async function getOwnBackgroundCheck(personId: number): Promise<OwnBackgroundCheck> {
    const person = await prisma.person.findUnique({ where: { id: personId }, select: { householdId: true, isHouseholdLead: true } });
    const leadsHousehold = person?.isHouseholdLead ? person.householdId : null;
    const started = await prisma.orgMembershipProcess.count({
        where: { kind: "PERSON_BG", ...personBgOpen.where, OR: startedReviewsWhere([personId], leadsHousehold) },
    });
    return { checkStarted: started > 0, deepLinkUrl: await backgroundCheckProvider.getConsentDeepLink() };
}
