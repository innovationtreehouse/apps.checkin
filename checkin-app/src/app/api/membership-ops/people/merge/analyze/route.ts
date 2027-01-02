import { logger, logBackendError } from "@/lib/logger";
import prisma from "@/lib/prisma";
import { handler, ApiResponseError, badRequest, notFound } from "@/security/handler";
import { anyMergedAway } from "@/lib/person/archivedPeople";
import { bgSubjectKey, resetCheckFirst, bringsOthersIntoKeeperHousehold, membershipMergeBlock, membershipSide, TREEHOUSE_MERGE_REFUSAL, TREEHOUSE_SIGN_IN_MERGE_REFUSAL } from "@/lib/person/merge/guard";
import { applicationMergeBlock } from "@/lib/person/merge/applicationBlock";
import { judgeLeads } from "@/lib/person/merge/leadBlock";
import { positionMergeBlock } from "@/lib/person/merge/positionBlock";
import { isTreehouseHousehold, refusesTreehouseSignIn } from "@/lib/household/treehouseAccount";
import { AGE_GROUP_COLLISION, ageGroupsCollide, carriedComplianceDate, hasIdentity } from "@/lib/person/merge/plan";

export const dynamic = 'force-dynamic';

export const GET = handler(
    'GET /api/membership-ops/people/merge/analyze',
    async ({ req }) => {
        try {
            const url = new URL(req.url);
            const aId = parseInt(url.searchParams.get('a') || '0');
            const bId = parseInt(url.searchParams.get('b') || '0');

            if (!aId || !bId) {
                throw badRequest("Missing IDs");
            }

            const getParticipant = async (id: number) => {
                const p = await prisma.person.findUnique({
                    where: { id },
                    // Explicit select, not a bare include — an include returns the whole
                    // Person row (allergies, notificationSettings, emailVerified,
                    // lastBackgroundCheck, waiverSignedBy, ...) plus the whole Household
                    // (line1/city/state/postalCode), and a plain
                    // `householdMembers: true` returns full Person rows one level down for
                    // people who aren't even being merged.
                    // googleId/dateOfBirth ARE deliberately kept on the two merge subjects:
                    // the merge field-picker compares dateOfBirth and the googleId identity
                    // (see @/lib/person/merge/plan.ts), and googleIdIdentity() renders the account behind a
                    // googleId conflict. Stripping them silently breaks the picker.
                    // Household members get only id/name/isHouseholdLead — all the merge page
                    // renders (name, "(This)" self-marker, [Lead] marker, others-count and
                    // which household the preview says the person leaves).
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        phone: true,
                        googleId: true,
                        // Lets the merge picker label which side's identity is
                        // verified/controlled (the login identity resolves as one
                        // unit — see @/lib/person/merge/plan.ts). Kept explicit, not a bare include.
                        emailVerified: true,
                        dateOfBirth: true,
                        household: {
                            select: {
                                id: true,
                                name: true,
                                // Public-tier; feeds the membership warning the POST guard
                                // enforces (see @/lib/person/merge/guard.ts).
                                orgMembership: { select: { status: true } },
                                householdMembers: {
                                    // The same member set the POST reads, so the membership block matches it.
                                    select: { id: true, name: true, isHouseholdLead: true }
                                }
                            }
                        },
                        _count: {
                            select: {
                                rawBadgeLogs: true,
                                visits: true,
                                programParticipants: true,
                                programVolunteers: true
                            }
                        }
                    }
                });
                return p;
            };

            // Read apart from the select above, so the raw dates stay out of `participants`
            // and only a date the survivor would adopt leaves this route. The age facts only decide a collision.
            const getBgSubject = (id: number) => prisma.person.findUnique({
                where: { id },
                select: { lastBackgroundCheck: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, isHouseholdLead: true },
            });

            const [pA, pB, bgA, bgB] = await Promise.all([getParticipant(aId), getParticipant(bId), getBgSubject(aId), getBgSubject(bId)]);

            if (!pA || !pB || !bgA || !bgB) {
                if (await anyMergedAway(prisma, [aId, bId])) {
                    throw new ApiResponseError(409, "Cannot analyze: one of these participants has already been merged.");
                }
                throw notFound("Participant not found");
            }

            // Mirrors the POST guard so the picker warns before the operator commits.
            // The rule is asymmetric (it turns on which record is merged away) and the
            // keeper isn't fixed until the UI scores and the operator swaps, so both
            // directions are reported and the page applies the live one.
            const a = membershipSide(pA);
            const b = membershipSide(pB);
            const [aLeads, bLeads] = await Promise.all([judgeLeads(prisma, pA, pB), judgeLeads(prisma, pB, pA)]);
            const sameHousehold = pA.household?.id === pB.household?.id;
            const treehouseBlock = async (keep: typeof pA, merge: typeof a) =>
                keep.household && bringsOthersIntoKeeperHousehold({ sameHousehold, liveOthers: merge.liveOthers })
                    && await isTreehouseHousehold(prisma, keep.household.id) ? TREEHOUSE_MERGE_REFUSAL : null;
            // A keeper with no sign-in of its own always takes the other side's; one with its own takes it only by choice, which the POST refuses.
            const signInBlock = async (keep: typeof pA, merge: typeof pA) =>
                keep.household && !hasIdentity(keep) && await refusesTreehouseSignIn(prisma, { id: keep.id, householdId: keep.household.id }, merge.email)
                    ? TREEHOUSE_SIGN_IN_MERGE_REFUSAL : null;
            const [aApplication, bApplication, aTreehouse, bTreehouse, aSignIn, bSignIn, aPosition, bPosition] = await Promise.all([
                applicationMergeBlock(prisma, pA.household?.id, pB, aLeads.keepGap), applicationMergeBlock(prisma, pB.household?.id, pA, bLeads.keepGap),
                treehouseBlock(pA, b), treehouseBlock(pB, a), signInBlock(pA, pB), signInBlock(pB, pA),
                positionMergeBlock(prisma, aId, bId), positionMergeBlock(prisma, bId, aId),
            ]);

            // Collision detection — direction-independent (collisions block either way).
            // A background-check collision names its attestation ids so a sysadmin can find the rows.
            const collisions: Array<{ type: string; message: string; attestationIds?: number[] }> = [];
            const now = new Date();

            const [sharedPrograms, sharedTools, sharedFutureEvents, attestations, aOpen, bOpen] = await Promise.all([
                prisma.program.findMany({
                    where: {
                        AND: [
                            { participants: { some: { personId: aId } } },
                            { participants: { some: { personId: bId } } },
                        ],
                    },
                    select: { name: true },
                }),
                prisma.tool.findMany({
                    where: {
                        AND: [
                            { toolStatuses: { some: { personId: aId } } },
                            { toolStatuses: { some: { personId: bId } } },
                        ],
                    },
                    select: { name: true, toolStatuses: { where: { personId: { in: [aId, bId] } }, select: { level: true } } },
                }),
                prisma.event.findMany({
                    where: {
                        startAt: { gt: now },
                        AND: [
                            { rsvps: { some: { personId: aId } } },
                            { rsvps: { some: { personId: bId } } },
                        ],
                    },
                    select: { name: true },
                }),
                prisma.backgroundCheckAttestation.findMany({
                    // A cleared check stands through a merge, so only the others can collide.
                    where: { process: { bgClearedAt: null }, OR: [{ reviewerId: { in: [aId, bId] } }, { subjectPersonId: { in: [aId, bId] } }] },
                    select: { id: true, processId: true, reviewerId: true, subjectPersonId: true },
                    orderBy: { id: 'asc' },
                }),
                prisma.visit.findFirst({ where: { personId: aId, departedAt: null, deletedAt: null }, select: { id: true } }),
                prisma.visit.findFirst({ where: { personId: bId, departedAt: null, deletedAt: null }, select: { id: true } }),
            ]);

            if (ageGroupsCollide(bgA, bgB)) collisions.push(AGE_GROUP_COLLISION);
            for (const p of sharedPrograms) {
                collisions.push({ type: 'programParticipant', message: `Both enrolled in ${p.name}. Unenroll one first.` });
            }
            // A same-level pair is a duplicate the merge dedupes, not a collision.
            for (const t of sharedTools.filter(t => new Set(t.toolStatuses.map(s => s.level)).size > 1)) {
                collisions.push({ type: 'toolStatus', message: `Both hold a ${t.name} certification at different levels. Remove one first.` });
            }
            // Reviewer side: both records attested under the same process.
            const aReviewedProcesses = new Set(attestations.filter(x => x.reviewerId === aId).map(x => x.processId));
            const sharedProcesses = new Set(attestations.filter(x => x.reviewerId === bId && aReviewedProcesses.has(x.processId)).map(x => x.processId));
            if (sharedProcesses.size > 0) {
                const n = sharedProcesses.size;
                collisions.push({
                    type: 'bgAttestation',
                    message: `Both attested the same background check (${n} shared review${n > 1 ? 's' : ''}). ${resetCheckFirst(sharedProcesses)}`,
                    attestationIds: attestations.filter(x => (x.reviewerId === aId || x.reviewerId === bId) && sharedProcesses.has(x.processId)).map(x => x.id),
                });
            }
            // Cross-role: one record reviewed an attestation naming the other as
            // subject. Only one row exists, so no unique fires — the repoint would
            // quietly turn it into a self-review that still counts toward clearance.
            const crossRole = attestations.filter(x =>
                (x.subjectPersonId === aId && x.reviewerId === bId) || (x.subjectPersonId === bId && x.reviewerId === aId)
            );
            if (crossRole.length > 0) {
                const n = crossRole.length;
                collisions.push({
                    type: 'bgAttestationCrossRole',
                    message: `One record reviewed a background check naming the other as its subject (${n} attestation${n > 1 ? 's' : ''}). Merging would make the survivor the reviewer of their own background check. ${resetCheckFirst(crossRole.map(x => x.processId))}`,
                    attestationIds: crossRole.map(x => x.id),
                });
            }
            // Subject side of @@unique([processId, reviewerId, subjectPersonId]): a repoint
            // collides only when ONE reviewer attested both records under the same process.
            const aSubjectKeys = new Set(attestations.filter(x => x.subjectPersonId === aId).map(bgSubjectKey));
            const sharedSubjectKeys = new Set(attestations.filter(x => x.subjectPersonId === bId && aSubjectKeys.has(bgSubjectKey(x))).map(bgSubjectKey));
            if (sharedSubjectKeys.size > 0) {
                const n = sharedSubjectKeys.size;
                const sharedSubject = attestations.filter(x => (x.subjectPersonId === aId || x.subjectPersonId === bId) && sharedSubjectKeys.has(bgSubjectKey(x)));
                collisions.push({
                    type: 'bgAttestationSubject',
                    message: `One reviewer attested both records as the subject of the same background check (${n} shared attestation${n > 1 ? 's' : ''}). ${resetCheckFirst(sharedSubject.map(x => x.processId))}`,
                    attestationIds: sharedSubject.map(x => x.id),
                });
            }
            for (const e of sharedFutureEvents) {
                collisions.push({ type: 'rsvp', message: `Both RSVP'd to ${e.name}. Remove one RSVP first.` });
            }
            if (aOpen && bOpen) {
                collisions.push({ type: 'openVisit', message: 'Both have an open building visit. Close one visit first.' });
            }

            // The date the keeper would adopt; whether the household then qualifies is settled after the merge.
            const bgNotice = (keep: typeof bgA, merged: typeof bgB) => {
                const date = carriedComplianceDate(keep.lastBackgroundCheck, merged.lastBackgroundCheck);
                return date ? { date } : null;
            };

            return { MergeAnalysis: {
                participants: [pA, pB],
                membershipBlock: {
                    aAsKeeper: aLeads.block?.error ?? membershipMergeBlock({ ...a, leadGap: aLeads.keepGap }, b) ?? aApplication ?? aTreehouse ?? aSignIn ?? aPosition,
                    bAsKeeper: bLeads.block?.error ?? membershipMergeBlock({ ...b, leadGap: bLeads.keepGap }, a) ?? bApplication ?? bTreehouse ?? bSignIn ?? bPosition,
                },
                bgNotice: { aAsKeeper: bgNotice(bgA, bgB), bAsKeeper: bgNotice(bgB, bgA) },
                collisions,
            } };
        } catch (error) {
            if (error instanceof ApiResponseError) throw error;
            logger.error("Failed to analyze participants:", error);
            await logBackendError(error, "GET /api/membership-ops/people/merge/analyze");
            throw new ApiResponseError(500, "Server error");
        }
    }
);
