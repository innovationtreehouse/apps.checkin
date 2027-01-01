import { NextResponse } from "next/server";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { orgToday } from "@/lib/appSettings";
import prisma from "@/lib/prisma";
import type { AgeToCome } from "@/generated/prisma/client";
import { withAuth } from "@/lib/auth";
import { logBackendError } from "@/lib/logger";
import { HouseholdLeadLimitError, HouseholdLeadYouthError, householdLeadsWhere } from "@/lib/household/leads";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { type EmergencyContactWarning, reconcileAndWarn } from "@/lib/emergencyContacts/service";
import { acceptedAgeToCome, AGE_REQUIRED_REFUSAL, InvalidDobError, normalizeAdultDob } from "@/lib/person/adultDob";
import { nameWrite } from "@/lib/person/name";
import { peopleNamed } from "@/lib/person/sameName";
import { createInOwnHousehold, type OwnHouseholdPerson } from "@/lib/person/ownHousehold";
import { addPersonToHousehold, createPersonInHousehold } from "@/lib/person/householdCommands";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { personActor, recordAudit } from "@/lib/auditActor";
import { type DbClient, type TxClient, withTx } from "@/lib/db-client";
import { apiError } from "@/lib/api-response";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { findSelfGrantRefusal, recordSelfGrantRefusal, type SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { lockBoardRoles } from "@/lib/roles";
import { lockAndFindDeniedHousehold, raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { ArchivedHouseholdError, lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { TREEHOUSE_HOUSEHOLD_REFUSAL, TREEHOUSE_SIGN_IN_REFUSAL, TreehouseHouseholdError, TreehouseSignInError, isTreehouseHousehold, joinsWithTreehouseSignIn } from "@/lib/household/treehouseAccount";
import { isOrgAccount } from "@/lib/orgAccount";

/** The household the person would join is DENIED. */
class DeniedHouseholdAddError extends Error {
    constructor(public readonly householdId: number) {
        super(`household ${householdId} is denied`);
    }
}

/** The household the person would join has no lead, so nobody may be added to it. */
class LeaderlessHouseholdAddError extends Error {}

/** The actor is in the household the person would join, found under its lock; recorded after the rollback. */
class SelfGrantAddError extends Error {
    constructor(public readonly refusal: SelfGrantRefusal) {
        super("own household");
    }
}

/** Someone in the household the person would join has their name, and the actor has not said to go ahead. */
class SameNameAddError extends Error {
    constructor(people: readonly { id: number; name: string; email: string | null }[]) {
        const who = people.map((p) => `${p.name} (${[`#${p.id}`, p.email].filter(Boolean).join(", ")})`).join("; ");
        super(`Already in this household with this name: ${who}. Add a new person only if this is someone else.`);
    }
}

const OWN_HOUSEHOLD_ADD = "You cannot add someone to your own household — someone outside your household must.";
const SHARED_EMAIL_REFUSAL = "The participant and their parent can't share an email. If the participant doesn't have their own, leave theirs blank.";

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

/** The person the Board adds, as the request sends it. */
type AddPersonBody = {
    name?: unknown;
    email?: string;
    parentEmail?: string;
    parentName?: string;
    parentDob?: string;
    parentOver25?: boolean;
    parentAgeToCome?: unknown;
    dob?: string;
    over25?: boolean;
    ageToCome?: unknown;
    householdId?: number;
    alreadyMember?: unknown;
    acknowledgeSameName?: unknown;
};

export const POST = withAuth({ roles: ['isSysadmin', 'isBoardMember'] }, async (req, auth) => {
    try {
        const body: AddPersonBody = await req.json();
        const { name, email, parentEmail, parentName, parentDob, parentOver25, dob, over25, householdId } = body;

        // Creating a participant never creates an OrgMembership: membership comes
        // only from an application or a board Grant, both of which require a
        // background check.
        if (body.alreadyMember) {
            return apiError("alreadyMember is not supported; use Grant to give a household membership", 400);
        }

        if (!email && !parentEmail && !householdId) {
            return apiError("Email, Parent Email, or Household assignment is required", 400);
        }

        const personName = nameWrite(name);
        if (!personName) {
            return apiError("Name is required", 400);
        }

        if (email && !isValidEmail(email)) {
             return apiError("Invalid email format", 400);
        }

        if (parentEmail && !isValidEmail(parentEmail)) {
             return apiError("Invalid parent email format", 400);
        }

        if (email && parentEmail && normalizeEmail(email) === normalizeEmail(parentEmail)) {
            return NextResponse.json({ error: SHARED_EMAIL_REFUSAL, fields: ["parentEmail"] }, { status: 400 });
        }

        if (email) {
            const existingUser = await prisma.person.findUnique({
                where: { email: normalizeEmail(email) }
            });

            if (existingUser) {
                return NextResponse.json({ error: "A participant with this email already exists", fields: ["email"] }, { status: 409 });
            }
        }

        // Only the Board records an age group with the age still owed; a sysadmin off the Board gives an age.
        const isBoard = auth.user.isBoardMember === true;
        const ageToCome = dob || over25 ? null : acceptedAgeToCome(body.ageToCome, isBoard ? ["ADULT", "CHILD"] : []);
        if (!dob && !over25 && !ageToCome) {
            return NextResponse.json({ error: AGE_REQUIRED_REFUSAL, fields: ["dob"] }, { status: 400 });
        }

        // A Treehouse sign-in stays in a household of its own.
        if ((parentEmail || householdId) && joinsWithTreehouseSignIn(email)) {
            return NextResponse.json({ error: TREEHOUSE_SIGN_IN_REFUSAL, fields: ["email"] }, { status: 409 });
        }

        // A Treehouse account parent would make the participant a member of its household.
        if (parentEmail && isOrgAccount({ email: parentEmail })) {
            return NextResponse.json({ error: TREEHOUSE_HOUSEHOLD_REFUSAL, fields: ["parentEmail"] }, { status: 409 });
        }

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
                if (!parentName?.trim()) {
                    return apiError("Parent name is required when creating a new parent", 400);
                }
                const parentToCome = parentDob || parentOver25 ? null : acceptedAgeToCome(body.parentAgeToCome, isBoard ? ["ADULT"] : []);
                if (!parentDob && !parentOver25 && !parentToCome) {
                    return NextResponse.json({ error: AGE_REQUIRED_REFUSAL, fields: ["parentDob"] }, { status: 400 });
                }
                const parentAge = parentToCome ? { ageToCome: parentToCome } : normalizeAdultDob(parentDob, today, !!parentOver25);
                newParent = { email: parentEmail, name: parentName.trim(), ...parentAge };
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
                // Nobody joins a DENIED household. The BOARD lock comes first, as a deny
                // takes it, so a deny of this household serializes with the add.
                await lockBoardRoles(tx);
                if (await lockAndFindDeniedHousehold(tx, [targetHouseholdId]) !== null) {
                    throw new DeniedHouseholdAddError(targetHouseholdId);
                }
                await lockLiveHouseholds(tx, [targetHouseholdId]);
                // addPersonToHousehold refuses this too; here it answers ahead of the own-household and no-lead refusals.
                if (await isTreehouseHousehold(tx, targetHouseholdId)) throw new TreehouseHouseholdError();
                // Re-read under the Household lock, so an actor who joined the household since the check above is refused.
                const lockedRefusal = await ownHouseholdRefusal(tx, targetHouseholdId);
                if (lockedRefusal) throw new SelfGrantAddError(lockedRefusal);
                // Under the Household lock, so a repeated save sees the person the first one added. A household
                // with no lead has no members, so nobody is asked about a name and then refused for want of a lead.
                const sameName = body.acknowledgeSameName === true ? [] : await peopleNamed(tx, personName, targetHouseholdId);
                if (sameName.length > 0) throw new SameNameAddError(sameName);
                // Read under the Household lock, the one a lead demote takes, so a demote can't empty it meanwhile.
                if (await tx.person.count({ where: householdLeadsWhere(targetHouseholdId) }) === 0) {
                    throw new LeaderlessHouseholdAddError();
                }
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
        if (error instanceof SelfGrantAddError) {
            await recordSelfGrantRefusal(prisma, error.refusal);
            return apiError(OWN_HOUSEHOLD_ADD, 403);
        }
        if (error instanceof SameNameAddError) {
            return NextResponse.json({ error: error.message, code: SAME_NAME_CODE }, { status: 409 });
        }
        if (error instanceof LeaderlessHouseholdAddError) {
            return apiError("That household has no lead, so no one can be added to it. Choose a household that has a lead, or add this person in a household of their own.", 409);
        }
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
        if (error instanceof DeniedHouseholdAddError) {
            await raiseDeniedHouseholdActivity({ householdId: error.householdId, what: "participant add refused" });
            return apiError("This household has been denied membership, so no one can be added to it.", 409);
        }
        await logBackendError(error, "POST /api/membership-ops/people");
        return apiError(`Failed to create participant`, 500);
    }
});
