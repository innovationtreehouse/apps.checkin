import type { AgeToCome } from "@/generated/prisma/client";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { joinsWithTreehouseSignIn, TREEHOUSE_HOUSEHOLD_REFUSAL, TREEHOUSE_SIGN_IN_REFUSAL } from "@/lib/household/treehouseAccount";
import { isOrgAccount } from "@/lib/orgAccount";
import { acceptedAgeToCome, AGE_REQUIRED_REFUSAL } from "@/lib/person/adultDob";
import { nameWrite } from "@/lib/person/name";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";

/** The person the Board adds, as the request sends it. */
export type AddPersonBody = {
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

/** A refusal as the route answers it; `fields` names the inputs to mark. */
export type AddPersonRefusal = { status: number; error: string; fields?: string[] };
type Refused = { refusal: AddPersonRefusal };

const refuse = (status: number, error: string, fields?: string[]): Refused => ({ refusal: { status, error, ...(fields && { fields }) } });

export const SHARED_EMAIL_REFUSAL = "The participant and their parent can't share an email. If the participant doesn't have their own, leave theirs blank.";

/** The new person's address is on file. */
export const EMAIL_ON_FILE_REFUSAL: AddPersonRefusal = { status: 409, error: "A participant with this email already exists", fields: ["email"] };

/** The parent this add was creating was saved by someone else first, so a second try joins their household. */
export const PARENT_JUST_ADDED_REFUSAL: AddPersonRefusal = {
    status: 409,
    error: "Someone with this parent's email was just added. Try again to add the participant to their household.",
    fields: ["parentEmail"],
};

/** What the request must hold before anyone is looked up: the new person's name, or why it is refused. */
export function judgeAddRequest({ alreadyMember, name, email, parentEmail, householdId }: AddPersonBody): Refused | { name: string } {
    // Creating a participant never creates an OrgMembership: membership comes
    // only from an application or a board Grant, both of which require a
    // background check.
    if (alreadyMember) return refuse(400, "alreadyMember is not supported; use Grant to give a household membership");
    if (!email && !parentEmail && !householdId) return refuse(400, "Email, Parent Email, or Household assignment is required");
    const personName = nameWrite(name);
    if (!personName) return refuse(400, "Name is required");
    if (email && !isValidEmail(email)) return refuse(400, "Invalid email format");
    if (parentEmail && !isValidEmail(parentEmail)) return refuse(400, "Invalid parent email format");
    if (email && parentEmail && normalizeEmail(email) === normalizeEmail(parentEmail)) return refuse(400, SHARED_EMAIL_REFUSAL, ["parentEmail"]);
    return { name: personName };
}

/**
 * Whether this person may be added, once their email has been looked up: the age group
 * recorded while their age is owed (null when an age is given), or why they are refused.
 * Only the Board records an age group; a sysadmin off the Board gives an age.
 */
export function judgeAddPerson(
    { email, parentEmail, householdId, dob, over25, ageToCome }: AddPersonBody,
    { emailOnFile, isBoard }: { emailOnFile: boolean; isBoard: boolean },
): Refused | { ageToCome: AgeToCome | null } {
    if (emailOnFile) return { refusal: EMAIL_ON_FILE_REFUSAL };
    const group = dob || over25 ? null : acceptedAgeToCome(ageToCome, isBoard ? ["ADULT", "CHILD"] : []);
    if (!dob && !over25 && !group) return refuse(400, AGE_REQUIRED_REFUSAL, ["dob"]);
    // A Treehouse sign-in stays in a household of its own.
    if ((parentEmail || householdId) && joinsWithTreehouseSignIn(email)) return refuse(409, TREEHOUSE_SIGN_IN_REFUSAL, ["email"]);
    // A Treehouse account parent would make the participant a member of its household.
    if (parentEmail && isOrgAccount({ email: parentEmail })) return refuse(409, TREEHOUSE_HOUSEHOLD_REFUSAL, ["parentEmail"]);
    return { ageToCome: group };
}

/** The name and owed age group of a parent not on file, or why they can't be created. */
export function judgeNewParent(
    { parentName, parentDob, parentOver25, parentAgeToCome }: AddPersonBody,
    isBoard: boolean,
): Refused | { name: string; ageToCome: AgeToCome | null } {
    const name = parentName?.trim();
    if (!name) return refuse(400, "Parent name is required when creating a new parent");
    const ageToCome = parentDob || parentOver25 ? null : acceptedAgeToCome(parentAgeToCome, isBoard ? ["ADULT"] : []);
    if (!parentDob && !parentOver25 && !ageToCome) return refuse(400, AGE_REQUIRED_REFUSAL, ["parentDob"]);
    return { name, ageToCome };
}
