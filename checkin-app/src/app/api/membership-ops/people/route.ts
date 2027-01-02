import { NextResponse } from "next/server";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { orgToday } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import type { AgeToCome } from "@/generated/prisma/client";
import { withAuth } from "@/lib/auth";
import { logBackendError } from "@/lib/logger";
import { isEmailInUseError } from "@/lib/household/emailInUse";
import { HouseholdLeadLimitError, HouseholdLeadYouthError } from "@/lib/household/leads";
import { type EmergencyContactWarning, reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { InvalidDobError, normalizeAdultDob } from "@/lib/person/adultDob";
import { createInOwnHousehold, type OwnHouseholdPerson } from "@/lib/person/ownHousehold";
import { addPersonToHousehold, createPersonInHousehold } from "@/lib/person/householdCommands";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { personActor, recordAudit } from "@/lib/auditActor";
import { type DbClient, type TxClient, withTx } from "@/lib/db-client";
import { apiError } from "@/lib/api-response";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { findSelfGrantRefusal, recordSelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { checkBoardDestination } from "@/lib/membership/boardDestination";
import { raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { type AddPersonBody, type AddPersonRefusal, EMAIL_ON_FILE_REFUSAL, judgeAddPerson, judgeAddRequest, judgeNewParent, PARENT_JUST_ADDED_REFUSAL } from "@/lib/membership/rules/addPerson";
import type { DestinationRefusal } from "@/lib/membership/rules/boardDestination";
import { ArchivedHouseholdError } from "@/lib/household/archiveGuard";
import { TREEHOUSE_HOUSEHOLD_REFUSAL, TreehouseHouseholdError, TreehouseSignInError } from "@/lib/household/treehouseAccount";

/** The household the person would join can't take them, found under its lock; answered after the rollback. */
class AddRefusedError extends Error {
    constructor(public readonly refusal: DestinationRefusal) {
        super(`add refused: ${refusal.code}`);
    }
}

const OWN_HOUSEHOLD_ADD = "You cannot add someone to your own household — someone outside your household must.";

const refused = ({ status, ...body }: AddPersonRefusal) => NextResponse.json(body, { status });

/** Records and answers a refusal found in the transaction, once it has rolled back. */
async function answerRefusedAdd(refusal: DestinationRefusal): Promise<NextResponse> {
    switch (refusal.code) {
        case "denied":
            await raiseDeniedHouseholdActivity({ householdId: refusal.householdId, what: "participant add refused" });
            return apiError("This household has been denied membership, so no one can be added to it.", 409);
        case "treehouse_account":
            return apiError(TREEHOUSE_HOUSEHOLD_REFUSAL, 409);
        case "own_household":
            await recordSelfGrantRefusal(prisma, refusal.selfGrant);
            return apiError(OWN_HOUSEHOLD_ADD, 403);
        case "same_name": {
            const who = refusal.people.map((p) => `${p.name} (${[`#${p.id}`, p.email].filter(Boolean).join(", ")})`).join("; ");
            return NextResponse.json({ error: `Already in this household with this name: ${who}. Add a new person only if this is someone else.`, code: SAME_NAME_CODE }, { status: 409 });
        }
        case "no_lead":
            return apiError("That household has no lead, so no one can be added to it. Choose a household that has a lead, or add this person in a household of their own.", 409);
    }
}

/** Why a save lost an address to someone just added, or null. The database error doesn't say which address collided. */
async function findEmailTakenRefusal(email: string | undefined, newParentEmail: string | undefined): Promise<AddPersonRefusal | null> {
    if (email && await prisma.person.findUnique({ where: { email: normalizeEmail(email) }, select: { id: true } })) return EMAIL_ON_FILE_REFUSAL;
    return newParentEmail ? PARENT_JUST_ADDED_REFUSAL : null;
}

type AddedPerson = { id: number; householdId: number; email: string | null; name: string; ageToCome: AgeToCome | null };

/** Audits the staff add of `person`, in the shape a household lead's add uses, plus any age group recorded for them. */
async function auditAdd<T extends AddedPerson>(tx: TxClient, actorId: number, person: T): Promise<T> {
    await recordAudit(tx, personActor(actorId), {
        action: "EDIT",
        tableName: "Person",
        affectedEntityId: person.id,
        newData: {
            householdId: person.householdId,
            email: person.email,
            name: person.name,
            ...(person.ageToCome && { ageToCome: person.ageToCome }),
        },
    });
    return person;
}

export const POST = withAuth({ roles: ['isSysadmin', 'isBoardMember'] }, async (req, auth) => {
    let requestedEmail: string | undefined;
    let newParentEmail: string | undefined;
    try {
        const body: AddPersonBody = await req.json();
        const { email, parentEmail, parentDob, parentOver25, dob, over25, householdId } = body;
        requestedEmail = email;

        const requested = judgeAddRequest(body);
        if ("refusal" in requested) return refused(requested.refusal);
        const personName = requested.name;

        const existingUser = email ? await prisma.person.findUnique({ where: { email: normalizeEmail(email) } }) : null;
        const isBoard = auth.user.isBoardMember === true;
        const allowed = judgeAddPerson(body, { emailOnFile: !!existingUser, isBoard });
        if ("refusal" in allowed) return refused(allowed.refusal);
        const { ageToCome } = allowed;

        // Every participant must belong to a household, so resolve it before
        // creating: the parent's household, the household given, or a new household
        // of their own. A parent and a household given together must agree.
        let existingHouseholdId: number | null = null;
        let newParent: (OwnHouseholdPerson & { email: string }) | null = null;

        const today = await orgToday();
        const age = ageToCome ? { ageToCome } : normalizeAdultDob(dob, today, !!over25);
        if (parentEmail) {
            // Reads are not normalized by the client extension, so a case variant of a
            // stored address must still find that parent and their household.
            const parent = await prisma.person.findUnique({
                where: { email: normalizeEmail(parentEmail) }
            });

            if (householdId && parent?.householdId !== Number(householdId)) {
                const reason = parent
                    ? "The parent with this email is in a different household from the one chosen."
                    : "No one on file has this parent's email, so they aren't in the household chosen.";
                return NextResponse.json({ error: `${reason} Clear the parent's email or the household, then try again.`, fields: ["parentEmail"] }, { status: 409 });
            }

            if (!parent) {
                // Validate before the transaction opens — a 400 must not
                // hold the counter row lock.
                const judged = judgeNewParent(body, isBoard);
                if ("refusal" in judged) return refused(judged.refusal);
                const parentAge = judged.ageToCome ? { ageToCome: judged.ageToCome } : normalizeAdultDob(parentDob, today, !!parentOver25);
                newParentEmail = parentEmail;
                newParent = { email: parentEmail, name: judged.name, ...parentAge };
            } else {
                existingHouseholdId = parent.householdId;
            }
        } else if (householdId) {
            existingHouseholdId = householdId;
        }

        // Adding someone to the actor's own household would get around the own-household
        // rule on grants, since an active household's members are members.
        const joinAttempt = { table: "Person" as const, attempted: { householdId: existingHouseholdId, name: personName } };
        const ownHouseholdRefusal = (db: DbClient, householdId: number) =>
            findSelfGrantRefusal(db, auth.user.id, { householdId }, joinAttempt);
        const selfGrant = existingHouseholdId ? await ownHouseholdRefusal(prisma, existingHouseholdId) : null;
        if (selfGrant) {
            await recordSelfGrantRefusal(prisma, selfGrant);
            return apiError(OWN_HOUSEHOLD_ADD, 403);
        }

        let newParticipant;
        let warning: EmergencyContactWarning | null = null;
        if (existingHouseholdId) {
            const targetHouseholdId = existingHouseholdId;
            ({ person: newParticipant, warning } = await withTx(prisma, async (tx) => {
                const refusal = await checkBoardDestination(tx, {
                    from: null,
                    to: targetHouseholdId,
                    findSelfGrant: (db) => ownHouseholdRefusal(db, targetHouseholdId),
                    newName: body.acknowledgeSameName === true ? null : personName,
                });
                if (refusal) throw new AddRefusedError(refusal);
                const person = await auditAdd(tx, auth.user.id, await addPersonToHousehold(tx, targetHouseholdId, {
                    email: email || null,
                    details: () => ({ name: personName, ...age }),
                    by: { actor: personActor(auth.user.id), cause: "participant_add" },
                }));
                // The new person may be one of the household's emergency contacts: flag that contact and warn.
                return { person, warning: await reconcileAndWarn(tx, targetHouseholdId) };
            }));
        } else if (newParent) {
            const parentData = newParent;
            // One transaction, so a child who can't be saved leaves no parent or household behind.
            newParticipant = await withTx(prisma, async (tx) => {
                // Both address locks come before the first create, which locks the person id counter.
                await removeAliasesForSignInEmail(tx, parentData.email, personActor(auth.user.id), "participant_add");
                if (email) await removeAliasesForSignInEmail(tx, email, personActor(auth.user.id), "participant_add");
                const parent = await auditAdd(tx, auth.user.id, await createInOwnHousehold(tx, parentData));
                return auditAdd(tx, auth.user.id, await createPersonInHousehold(tx, parent.householdId, {
                    name: personName,
                    ...(email && { email }),
                    ...age,
                }));
            });
        } else {
            newParticipant = await withTx(prisma, async (tx) => {
                if (email) await removeAliasesForSignInEmail(tx, email, personActor(auth.user.id), "participant_add");
                return auditAdd(tx, auth.user.id, await createInOwnHousehold(tx, {
                    name: personName,
                    ...(email && { email }),
                    ...age,
                }));
            });
        }


        return NextResponse.json({ success: true, participant: newParticipant, warning });
    } catch (error: unknown) {
        if (error instanceof InvalidDobError) {
            return apiError(error.message, 400);
        }
        if (error instanceof AddRefusedError) return await answerRefusedAdd(error.refusal);
        // Either the person or a new parent is under 18, and each would lead a household of their own.
        if (error instanceof HouseholdLeadYouthError) {
            return apiError("Someone under 18 can't have a household of their own. Enter the email of a parent or guardian who is 18 or over, or choose a household to join.", 400);
        }
        if (error instanceof HouseholdLeadLimitError) {
            return apiError(error.message, 400);
        }
        if (error instanceof ArchivedHouseholdError || error instanceof TreehouseHouseholdError || error instanceof TreehouseSignInError) {
            return apiError(error.message, error.status);
        }
        if (isEmailInUseError(error, requestedEmail || newParentEmail)) {
            const taken = await findEmailTakenRefusal(requestedEmail, newParentEmail);
            if (taken) return refused(taken);
        }
        await logBackendError(error, "POST /api/membership-ops/people");
        return apiError(`Failed to create participant`, 500);
    }
});
