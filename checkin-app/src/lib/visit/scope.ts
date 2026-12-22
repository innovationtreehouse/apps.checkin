import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { lockLiveHouseholdsOf } from "@/lib/household/archiveGuard";
import { householdLeadship } from "@/lib/household/leads";
import { ServiceError } from "@checkin/component-kit";

export type VisitSubject = { id: number; isKeyholder: boolean };

/**
 * Resolve who the actor may write visits for on the self-service surface:
 * themselves always, and
 * — for a household lead — any member of their OWN household. The lead is the
 * responsible adult, so acting for a household member is self-equivalent; this
 * is the only way a minor's visit can be corrected at all.
 *
 * The scope comes from the server (the actor's own householdId), never from the
 * request: a subjectId off the body is only ever a target to check against it.
 * Returns null when the actor has no such claim — the caller turns that into a
 * 403 (an explicit target) or a 404 (a target reached through a visit id).
 */
export async function visitSubject(actorId: number, subjectId: number): Promise<VisitSubject | null> {
    const subject = await prisma.person.findFirst({
        where: { id: subjectId },
        select: { id: true, isKeyholder: true, householdId: true },
    });
    if (!subject) return null;
    if (actorId === subjectId) return subject;

    const lead = await householdLeadship(actorId);
    if (!lead?.isLead || lead.householdId !== subject.householdId) return null;
    return subject;
}

export const OWN_HOUSEHOLD_VISIT_REFUSAL =
    "You cannot change visits for yourself or your own household here. Use My Visits: you can fix your own there, and a household lead can fix a household member's. Or ask a Board member outside your household.";

/**
 * Refuses a staff change to a visit of someone in an archived household, or in the
 * actor's own. A family's own visits change in My Visits, which emails the Board
 * about a significant change. Runs in the change's transaction, after the person
 * lock; it locks the household, so neither answer can change before the commit.
 */
export async function assertStaffMayChangeVisitsOf(tx: TxClient, actorId: number, personId: number): Promise<void> {
    await lockLiveHouseholdsOf(tx, [personId]);
    const subject = await tx.person.findUnique({ where: { id: personId }, select: { householdId: true } });
    if (actorId === personId || await hasHouseholdConflict(tx, actorId, subject?.householdId)) {
        throw new ServiceError(403, OWN_HOUSEHOLD_VISIT_REFUSAL);
    }
}
