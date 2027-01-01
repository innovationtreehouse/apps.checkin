import type { JWT } from "next-auth/jwt";
import type { AgeToCome, OrgMembershipStatus, PersonRoleKind } from "@/generated/prisma/client";
import { orgMembershipStatusBlocksLogin, personRecordIsActiveOrgMember } from "@/lib/orgMembership";
import { mayDeclareAges } from "@/lib/person/adultDob";
import { ageBand, type PersonOwingAge } from "@/lib/programAge";
import { ROLE_FLAGS, rolesToFlags, type RoleFlag } from "@/lib/roles";
import { KEYHOLDER_VOID_STATUSES } from "@/lib/visit/filters";

/** The participant fields the JWT carries, plus the household membership the login gate reads. */
export type ClaimSourceParticipant = {
    id: number;
    name?: string | null;
    // Their first sign-in's household question is open (lib/household/joinQuestion.ts).
    householdJoinPending?: boolean;
    // They created a new household at sign-in; the age step shows while no age is on file and they may give it.
    ageStepPending?: boolean;
    // Their household's leads, who decide whether a non-lead may give their own age. Left out, a non-lead isn't asked.
    householdLeadIds?: readonly number[];
    // Source of truth for the five authority booleans (see lib/roles.ts rolesToFlags).
    roles: { role: PersonRoleKind }[];
    householdId: number;
    toolStatuses: { toolId: number; level: string }[];
    // Leadership of their own household. Single source of truth (a1) — supersedes
    // the former HouseholdLead join.
    isHouseholdLead: boolean;
    // Age inputs for the isKnownAdult claim. Both are plain Person scalars the
    // callback already loads; only the derived boolean reaches the token.
    dateOfBirth: Date | null;
    isDeclaredAdult: boolean;
    ageToCome: AgeToCome | null;
    // Programs this participant is the lead mentor of (Program.leadMentorId === id).
    // Makes the person a volunteer (lib/volunteer.ts); mirrors access-resolvers' programsLed.
    programsLed?: { id: number }[];
    // Any ProgramVolunteer row on an unfinished program makes this person a Program Volunteer; one is enough.
    programVolunteers?: unknown[];
    // householdMembers: the household's people with no age on file.
    household?: { orgMembership?: { status: OrgMembershipStatus; isVolunteerFamily?: boolean } | null; householdMembers?: PersonOwingAge[] } | null;
    // ops-stg access gate escape hatch — a plain Person column, NOT one of the
    // PersonRole-backed flags above (sysadmin-settable only; see lib/roles.ts).
    canAccessStaging: boolean;
};

/** The claims {@link participantClaims} derives: every field it sets on the token. */
export type ParticipantClaims = Pick<
    JWT,
    | "id" | "denied" | "householdJoinPending" | "name" | RoleFlag | "householdId" | "householdLead" | "ageBand"
    | "ageStepPending" | "householdAgeMissing" | "agesToCome" | "toolStatuses" | "programsLed" | "canAccessStaging"
    | "isProgramVolunteer" | "isVolunteerFamily" | "isActiveOrgMember"
>;

/**
 * A participant's authority claims, applying the household login gate. Reads its inputs and
 * changes none of them; `currentName` is the name the token already carries, kept when set.
 *
 * Single source of truth shared by both jwt-callback branches (fresh sign-in and per-request
 * refresh). When the household membership is DENIED the account is locked out: the id is kept
 * (so the session still resolves and the /access-denied gate can identify the state) but every
 * authority flag is forced false and tool statuses are cleared, so nothing downstream honors it.
 * A REVOKED household keeps app access but its keyholders lose keyholder authority (LIVE_KEYHOLDER).
 */
export function participantClaims(p: ClaimSourceParticipant, today: Date, currentName?: string | null): ParticipantClaims {
    const status = p.household?.orgMembership?.status;
    const denied = orgMembershipStatusBlocksLogin(status);
    const pending = p.householdJoinPending === true;
    const f = rolesToFlags(p.roles);
    if (status && KEYHOLDER_VOID_STATUSES.includes(status)) f.isKeyholder = false;
    // Nothing from the record reaches someone who has not said it is theirs.
    const locked = denied || pending;
    const flags = Object.fromEntries(ROLE_FLAGS.map((flag) => [flag, locked ? false : f[flag]])) as Record<RoleFlag, boolean>;
    // Only a lead sets ages in their household, so only a lead is told who owes one.
    const owing = !locked && p.isHouseholdLead ? (p.household?.householdMembers ?? []) : [];
    // Derived band, never the DOB itself. Not a role, so DENIED doesn't clear
    // it — age is a fact about the person, not an authority grant.
    const band = pending ? "unknown" : ageBand(p, today);
    const owesAgeFromSignUp = p.ageStepPending === true && p.householdLeadIds !== undefined && mayDeclareAges(p.id, p.householdLeadIds);
    return {
        id: p.id,
        denied,
        householdJoinPending: pending,
        name: pending ? null : (currentName ?? p.name),
        ...flags,
        householdId: pending ? null : p.householdId,
        householdLead: locked ? false : p.isHouseholdLead,
        ageBand: band,
        // Nobody is asked for an age the server would refuse from them; a household's leads get a notice instead.
        ageStepPending: !pending && band === "unknown" && (p.isHouseholdLead || owesAgeFromSignUp),
        householdAgeMissing: owing.some((m) => m.ageToCome === null),
        agesToCome: owing.flatMap(({ id, name, ageToCome }) => ageToCome ? [{ id, name, ageToCome }] : []),
        // A copy, so the token never shares the participant's array.
        toolStatuses: locked ? [] : [...p.toolStatuses],
        programsLed: locked ? [] : (p.programsLed?.map((prog) => prog.id) ?? []),
        // ops-stg access gate escape hatch — forced false on DENIED, same as every role flag.
        canAccessStaging: locked ? false : p.canAccessStaging,
        // Treehouse Volunteer inputs (lib/volunteer.ts), forced false on DENIED.
        isProgramVolunteer: !locked && (p.programVolunteers?.length ?? 0) > 0,
        isVolunteerFamily: !locked && p.household?.orgMembership?.isVolunteerFamily === true,
        isActiveOrgMember: !locked && personRecordIsActiveOrgMember(p),
    };
}

/**
 * Stamp a participant's authority claims onto the JWT the jwt callback owns and returns.
 * The one write is here; the claims themselves come from {@link participantClaims}.
 */
export function assignParticipantClaims(token: JWT, p: ClaimSourceParticipant, today: Date): void {
    Object.assign(token, participantClaims(p, today, token.name));
}
