import prisma from "@/lib/prisma";
import { refreshCheckGates } from "@/lib/membership/checkGate";
import { orgToday } from "@/lib/appSettings";
import { logger, logBackendError } from "@/lib/logger";
import { personActor } from "@/lib/auditActor";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { isPrismaError, uniqueViolationFields } from "@/lib/prismaUniqueViolation";
import { EMAIL_IN_USE_REFUSAL } from "@/lib/household/emailInUse";
import type { OrgMembershipProcess, Person } from "@/generated/prisma/client";
import { IN_FLIGHT_INITIAL_STATUSES } from "@/lib/membership/phases";
import { getExternalStatus, advanceExternalIfComplete } from "@/lib/membership/external";
import { getOwnBackgroundCheck } from "@/lib/membership/checkStarted";
import { householdApplicationOpenOrBlockedWhere } from "@/lib/membership/renewal";
import { liveMembershipYear, NO_MEMBERSHIP_YEAR_REFUSAL } from "@/lib/programYear";
import { renewalOffer } from "@/lib/membership/leadRenewal";
import { isMembershipLapsed } from "@/lib/membership/lapsed";
import { membershipValidThrough } from "@/lib/orgMembership";
import { ensureHouseholdMembership, lockAndFindDeniedHousehold, raiseDeniedHouseholdActivity } from "@/lib/membership/householdStatus";
import { fromWhere, openProcess } from "@/lib/membership/lifecycle";
import { findOpenPersonAgreement } from "@/lib/membership/personAgreementTriggers";
import { settleAfterEvent } from "@/lib/membership/settleHouseholdBg";
import { addHouseholdLead, householdHasAdultLead, householdLeadsWhere, HouseholdLeadAgeUnknownError, HouseholdLeadLimitError, HouseholdLeadDeniedError, HouseholdLeadYouthError, MAX_HOUSEHOLD_LEADS } from "@/lib/household/leads";
import { ADD_OWN_AGE_TO_APPLY, hasAdultLead, NO_ADULT_LEAD_REFUSAL } from "@/lib/household/adultLead";
import { ageBand, hasKnownAge, isYouthPerson } from "@/lib/programAge";
import { upsertPrimaryContact, reconcileAndWarn, type EmergencyContactWarning } from "@/lib/emergencyContacts/service";
import { normalizeAddressInput, pickAddress, type StructuredAddress } from "@/lib/address";
import { intakeRowProblem } from "@/lib/intake/rowProblem";
import { INTAKE_PROFILES, missingRequiredFields } from "@/lib/intake/profiles";
import { AGE_REQUIRED_REFUSAL, changesAge, leavesAgeUnknown, normalizeAdultDob, over25Refusal } from "@/lib/person/adultDob";
import { createPersonInHousehold } from "@/lib/person/householdCommands";
import { nameWrite } from "@/lib/person/name";
import type { TxClient } from "@/lib/db-client";
import { lockLiveHouseholds } from "@/lib/household/archiveGuard";
import { notifyBoardOfYouthLeads } from "@/lib/membership/boardAlerts";
import { deliverOutbox } from "@/lib/emailOutbox";
import { isDesignatedEmail, designatedEmailRefusalForBoard } from "@/lib/membership/volunteerDesignation";
import { STAFF_APPLICATION_REFUSAL, STAFF_IN_HOUSEHOLD_APPLICATION_REFUSAL, TREEHOUSE_HOUSEHOLD_REFUSAL, TREEHOUSE_SIGN_IN_REFUSAL, holdsTreehouseAccount, isTreehouseHousehold, joinsWithTreehouseSignIn } from "@/lib/household/treehouseAccount";
import { copySigningToRequests } from "@/lib/membership/signingRequestCopy";

/**
 * Membership intake service — the write/read model behind the "Join the
 * Treehouse" application flow. All mutations are scoped to the caller's own
 * household; callers must be a lead of that household (enforced here).
 *
 * Intake data lives in the real tables (Household + Participant), so the form
 * is naturally resumable: returning applicants are re-served their saved data.
 * A long-lived Membership (status NONE until paid) anchors the per-cycle
 * OrgMembershipProcess that tracks application progress.
 */

export class IntakeError extends Error {
    /**
     * @param fields  form field keys this error applies to, so the client can
     *                highlight the offending inputs (e.g. an `incomplete` submit).
     *                Keys match the intake form: "address", "emergencyContact",
     *                "primaryName".
     */
    constructor(
        public readonly code: "no_household" | "not_lead" | "already_member" | "denied" | "blocked" | "renewal_open" | "no_process" | "incomplete" | "lead_limit" | "name_required" | "email_designated" | "email_in_use" | "under_18_declared" | "age_required" | "treehouse_account" | "no_adult_lead" | "own_age_unknown" | "no_boundary" | "household_changed",
        message: string,
        public readonly fields?: string[],
    ) {
        super(message);
        this.name = "IntakeError";
    }
}

/**
 * A non-fatal thing the save couldn't do, reported back to the form so it can
 * tell the applicant exactly what did and didn't happen. The rest of the save
 * still goes through — partial saves are fine as long as they're transparent.
 */
export type IntakeRejection = {
    section: "primaryParent" | "secondaryParent" | "children";
    code: "lead_limit" | "name_required" | "household_denied" | "youth" | "age_unknown";
    message: string;
};

type ParentInput = { id?: number; name?: string; email?: string; dob?: string | null; over25?: boolean; allergies?: string | null };
type ChildInput = { id?: number; name?: string; email?: string | null; dob?: string | null; allergies?: string | null };

export interface IntakeSaveInput {
    household?: Partial<StructuredAddress> & { emergencyContactName?: string; emergencyContactPhone?: string; emergencyContactEmail?: string };
    primaryParent?: ParentInput;
    secondaryParent?: ParentInput | null;
    children?: ChildInput[];
}

/** What the under-18 rule reads of the caller: their age, and the details they can't change. */
type CallerOnFile = Pick<Person, "name" | "allergies" | "dateOfBirth" | "isDeclaredAdult" | "ageToCome">;

type AgeOnFile = { dateOfBirth: Date | null; isDeclaredAdult: boolean | null };

/** The age write for an existing person, refused when it would leave someone who has an age on file without one. */
function keepsAgeOnFile(age: ReturnType<typeof normalizeAdultDob>, onFile: AgeOnFile | undefined, field: string) {
    if (changesAge(age, onFile) && leavesAgeUnknown(age, onFile)) {
        throw new IntakeError("age_required", AGE_REQUIRED_REFUSAL, [field]);
    }
    return age;
}

/** The age write for a new person, refused when it gives them no age. */
function givesAge(age: ReturnType<typeof normalizeAdultDob>, field: string) {
    if (leavesAgeUnknown(age)) throw new IntakeError("age_required", AGE_REQUIRED_REFUSAL, [field]);
    return age;
}

async function loadUserWithHousehold(userId: number) {
    return prisma.person.findUnique({
        where: { id: userId },
        include: {
            household: {
                include: {
                    householdMembers: { orderBy: { id: "asc" } },
                    orgMembership: { include: { processes: true } },
                    emergencyContacts: { orderBy: [{ priority: "asc" }, { id: "asc" }] },
                },
            },
        },
    });
}

const notLead = () => new IntakeError("not_lead", "Only a household lead can manage the membership application.");

function assertLead(user: NonNullable<Awaited<ReturnType<typeof loadUserWithHousehold>>>) {
    if (!user.isHouseholdLead) throw notLead();
}

/** Read the caller's current membership/application state, prefilled for the form. */
export async function getIntakeState(userId: number) {
    const user = await loadUserWithHousehold(userId);
    if (!user) throw new IntakeError("no_household", "User not found.");

    const household = user.household;
    const membership = household?.orgMembership ?? null;
    // The current in-flight process of any kind (INITIAL or RENEWAL) — anything
    // not in a terminal status. During renewal the membership stays ACTIVE while
    // its RENEWAL process cycles, so we surface that here rather than the "you're
    // a member" card. ARCHIVED (board-disposed) is terminal like ACTIVE, so a
    // returning applicant sees a clean slate rather than resuming a ghost.
    const process = membership?.processes
        .filter((p) => p.kind !== "MEMBERSHIP_RESIGN" && openProcess.has(p))
        .sort((a, b) => b.id - a.id)[0] ?? null;
    // A lead's re-sign of a newly adopted version: separate from the application, and it blocks nothing.
    const householdResign = membership?.processes
        .filter((p) => p.kind === "MEMBERSHIP_RESIGN" && p.status === "PENDING_EXTERNAL_ACTION")
        .sort((a, b) => b.id - a.id)[0] ?? null;

    // Parents/guardians are the household leads; children are non-lead members.
    const members = household?.householdMembers ?? [];
    const leadIds = new Set(members.filter((p) => p.isHouseholdLead).map((p) => p.id));
    const parents = members.filter((p) => p.isHouseholdLead);
    const children = members.filter((p) => !p.isHouseholdLead);
    const primary = parents.find((p) => p.id === userId) ?? null;
    const secondary = parents.find((p) => p.id !== userId) ?? null;

    // A lead gets every detail back; another member gets names and the address only.
    const mayEdit = leadIds.has(userId);
    const contact = household?.emergencyContacts[0];

    const shape = (p: { id: number; name: string | null; email: string | null; dateOfBirth: Date | null; isDeclaredAdult: boolean; allergies: string | null }) => ({
        id: p.id,
        name: p.name,
        email: mayEdit ? p.email : null,
        dob: mayEdit && p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : null,
        over25: mayEdit && !p.dateOfBirth && !!p.isDeclaredAdult,
        allergies: mayEdit ? p.allergies : null,
    });

    const external = process ? await getExternalStatus(process) : null;
    const today = await orgToday();

    // The caller's own individual agreement, if they have one open. Person-scoped,
    // so it never appears in membership.processes above (orgMembershipId is null) and is
    // independent of the household's own application state — an adult child in a settled
    // member household still has one to sign.
    const ownAgreement = await findOpenPersonAgreement(userId);
    const ownBackgroundCheck = await getOwnBackgroundCheck(userId);
    const isLead = leadIds.has(userId);
    const offer = membership?.status === "ACTIVE" && !process ? await renewalOffer(membership.id, membership.householdId) : null;
    const membershipLapsed = membership?.status === "ACTIVE" && isMembershipLapsed(await membershipValidThrough(membership.householdId), today);

    // personId and householdId are the row keys the response boundary scopes each part by.
    const householdId = user.householdId;
    return {
        personId: userId,
        hasHousehold: !!household,
        isLead,
        hasAdultLead: hasAdultLead(parents, today),
        membershipStatus: membership?.status ?? null,
        membershipLapsed,
        mayOpenRenewal: isLead && !!offer?.openable,
        renewalNotOpenNotice: offer?.notOpenNotice ?? null,
        // Whether the household asked for a scholarship or payment plan is for its leads only.
        process: process ? { householdId, id: process.id, kind: process.kind, status: process.status, ...(isLead ? { isPaymentPlanRequested: process.isPaymentPlanRequested } : {}) } : null,
        external: external ? { householdId, ...external } : null,
        personAgreement: ownAgreement ? { personId: userId, id: ownAgreement.id, started: !!ownAgreement.zohoEnvelopeId, membershipYear: ownAgreement.membershipYear } : null,
        householdResign: householdResign ? { householdId, id: householdResign.id, started: !!householdResign.zohoEnvelopeId } : null,
        ownBackgroundCheck: { personId: userId, ...ownBackgroundCheck },
        hasEmergencyContact: !!(contact?.name?.trim() && contact?.phone?.trim()),
        household: household
            ? {
                  id: householdId,
                  name: household.name,
                  ...pickAddress(household),
                  // The primary (lowest-priority) contact backs the single-field
                  // form. Shown even when flagged invalid so the lead can fix it.
                  emergencyContactName: mayEdit ? contact?.name ?? null : null,
                  emergencyContactPhone: mayEdit ? contact?.phone ?? null : null,
                  emergencyContactEmail: mayEdit ? contact?.email ?? null : null,
              }
            : null,
        primaryParent: primary ? shape(primary) : null,
        secondaryParent: secondary ? shape(secondary) : null,
        children: children.map(shape),
    };
}

/**
 * Begin (or resume) an INITIAL application for the caller's household. Anchors a
 * Membership (∅→NONE via ensureHouseholdMembership) and opens an
 * OrgMembershipProcess at INTAKE. Idempotent: an in-flight INITIAL is returned as-is.
 *
 * Refused when the household is DENIED (raised to the board), ACTIVE (renewals
 * only), has a BLOCKED application (only the board moves it on), or has an open
 * renewal (one open household application at a time; a REVOKED household
 * continues that renewal instead), or when no membership-year boundary is set. A new
 * application is also refused while no lead of the household is known to be 18 or
 * over, unless the caller has no age on file: the application form asks for it, and
 * submitting checks again. A staff account's household opens no new application, but
 * continues one already open. The application is for the live year on the org's today,
 * stamped at creation.
 *
 * Every check runs inside a transaction holding a `SELECT ... FOR UPDATE` lock on
 * the Membership row, so overlapping starts, renewal opens and status changes
 * serialize here. The partial unique index `membership_one_inflight_initial` is
 * defense-in-depth.
 */
/** The live year on the org's today, which a new household application is for. Refused with no boundary set. */
async function openingMembershipYear(): Promise<number> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const year = liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday());
    if (year === null) throw new IntakeError("no_boundary", NO_MEMBERSHIP_YEAR_REFUSAL);
    return year;
}

export async function startIntake(userId: number) {
    const user = await loadUserWithHousehold(userId);
    if (!user) throw new IntakeError("no_household", "User not found.");

    assertLead(user);
    const householdId = user.householdId!;

    // With no membership row there is no application to continue, so refuse before one is created.
    if (!user.household?.orgMembership && holdsTreehouseAccount(user.household?.householdMembers ?? [])) {
        throw await startRefusal("treehouse_account", householdId, user);
    }

    const membershipYear = await openingMembershipYear();
    const membership = await ensureHouseholdMembership(prisma, householdId);
    const today = await orgToday();

    try {
        const outcome = await prisma.$transaction(async (tx): Promise<{ process: OrgMembershipProcess } | { refuse: StartRefusal }> => {
            const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "OrgMembership" WHERE id = ${membership.id} FOR UPDATE`;
            if (locked?.status === "DENIED") return { refuse: "denied" };
            if (locked?.status === "ACTIVE") return { refuse: "already_member" };
            await lockLiveHouseholds(tx, [householdId]);

            const open = await tx.orgMembershipProcess.findMany({
                where: { orgMembershipId: membership.id, ...householdApplicationOpenOrBlockedWhere },
                orderBy: { id: "desc" },
            });
            if (open.some((p) => p.status === "BLOCKED")) return { refuse: "blocked" };
            const existing = open.find((p) => p.kind === "INITIAL");
            if (existing) return { process: existing };
            if (open.length > 0) return { refuse: "renewal_open" };
            if (await isTreehouseHousehold(tx, householdId)) return { refuse: "treehouse_account" };
            if (ageBand(user, today) !== "unknown" && !(await householdHasAdultLead(tx, householdId, today))) return { refuse: "no_adult_lead" };

            const process = await tx.orgMembershipProcess.create({
                data: { orgMembershipId: membership.id, kind: "INITIAL", status: "INTAKE", membershipYear },
            });
            await copySigningToRequests(tx, [process.id]);
            await refreshCheckGates(tx, [householdId]);

            await tx.auditLog.create({
                data: {
                    actorId: userId,
                    action: "CREATE",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: process.id,
                    newData: { orgMembershipId: membership.id, kind: "INITIAL", status: "INTAKE", membershipYear },
                },
            });

            return { process };
        });
        if ("process" in outcome) return outcome.process;
        throw await startRefusal(outcome.refuse, householdId, user);
    } catch (e) {
        // An insert that didn't take this lock can race it — the
        // partial unique index then rejects the duplicate with P2002. Return the winner.
        if (isPrismaError(e, "P2002")) {
            const winner = await prisma.orgMembershipProcess.findFirst({
                where: { orgMembershipId: membership.id, kind: "INITIAL", status: { in: IN_FLIGHT_INITIAL_STATUSES } },
                orderBy: { id: "desc" },
            });
            if (winner) return winner;
        }
        throw e;
    }
}

type StartRefusal = "denied" | "already_member" | "blocked" | "renewal_open" | "treehouse_account" | "no_adult_lead";

async function startRefusal(code: StartRefusal, householdId: number, caller: { id: number; email: string | null }) {
    switch (code) {
        case "denied":
            await raiseDeniedHouseholdActivity({ householdId, personId: caller.id, what: "startIntake refused" });
            return new IntakeError("denied", "Your household can't start a membership application. Please contact the board.");
        case "already_member":
            return new IntakeError("already_member", "Your household is already an active member.");
        case "blocked":
            return new IntakeError("blocked", "Your household's application is with the board. Please contact the board.");
        case "renewal_open":
            return new IntakeError("renewal_open", "Your household has a renewal open. Continue the renewal instead.");
        case "treehouse_account":
            return new IntakeError("treehouse_account", holdsTreehouseAccount([caller]) ? STAFF_APPLICATION_REFUSAL : STAFF_IN_HOUSEHOLD_APPLICATION_REFUSAL);
        case "no_adult_lead":
            return new IntakeError("no_adult_lead", NO_ADULT_LEAD_REFUSAL);
    }
}

/**
 * Persist intake form data onto the caller's household + participants, all or
 * nothing: a thrown error means nothing was saved. Resumable; never deletes.
 * `state` is null when the save committed but re-reading the form's state failed.
 * `warning` names the emergency contacts the save flagged as household members.
 */
export async function saveIntake(userId: number, input: IntakeSaveInput) {
    const user = await loadUserWithHousehold(userId);
    if (!user) throw new IntakeError("no_household", "User not found.");
    assertLead(user);
    const householdId = user.householdId!;

    // Only a newly created person takes an email here.
    const isNew = (p: { id?: number }) => !p.id;
    const newPeople = [
        ...(input.secondaryParent && isNew(input.secondaryParent) ? [{ email: input.secondaryParent.email, field: "secondaryParent" }] : []),
        ...(input.children ?? []).filter(isNew).map((c) => ({ email: c.email, field: "children" })),
    ];
    for (const { email, field } of newPeople) {
        if (email && await isDesignatedEmail(prisma, email)) {
            throw new IntakeError("email_designated", await designatedEmailRefusalForBoard(), [field]);
        }
    }

    // Promote a guardian to household lead. The per-household cap is a
    // soft stop here, not a hard failure: the guardian's other details are still
    // saved (above), and the rest of the form (children) still saves below. We
    // collect the skipped promotion and hand it back so the form can say exactly
    // what happened, instead of failing the whole save with a single error.
    const today = await orgToday();
    const rejections: IntakeRejection[] = [];
    const deniedPromotions: HouseholdLeadDeniedError[] = [];
    // Several children can share one problem; the form needs its message once.
    const rejectChildName = (message: string) => {
        if (!rejections.some((r) => r.message === message)) rejections.push({ section: "children", code: "name_required", message });
    };
    // A youth's own record is read-only, under whichever section of the form names it.
    // The form resends it on every save, so only a changed value is reported, and once.
    let youthSelfEditReported = false;
    const differs = (submitted: string | null | undefined, stored: string | null | undefined) =>
        submitted !== undefined && (submitted || null) !== (stored || null);
    const isYouthSelfEdit = (caller: CallerOnFile | undefined, personId: number | undefined, submitted: Pick<ParentInput, "name" | "dob" | "over25" | "allergies">) => {
        if (personId !== userId || !caller || !isYouthPerson(caller, today)) return false;
        const changed = !!submitted.over25
            || differs(submitted.name ?? undefined, caller.name)
            || differs(submitted.dob, caller.dateOfBirth?.toISOString().slice(0, 10))
            || differs(submitted.allergies, caller.allergies);
        if (changed && !youthSelfEditReported) {
            youthSelfEditReported = true;
            rejections.push({
                section: "primaryParent",
                code: "youth",
                message: "We saved the rest of the form, but someone under 18 can't change their own details, so yours were left as they were.",
            });
        }
        return true;
    };
    const addLead = async (tx: TxClient, personId: number) => {
        try {
            await addHouseholdLead(tx, householdId, personId);
        } catch (e) {
            if (e instanceof HouseholdLeadLimitError) {
                rejections.push({
                    section: "secondaryParent",
                    code: "lead_limit",
                    message: `We saved this person's details, but your household already lists the maximum of ${MAX_HOUSEHOLD_LEADS} parents/guardians, so they weren't added as a second guardian. Update or remove an existing parent/guardian to change that.`,
                });
                return;
            }
            if (e instanceof HouseholdLeadDeniedError) {
                deniedPromotions.push(e);
                rejections.push({ section: "secondaryParent", code: "household_denied", message: `We saved this person's details, but ${e.message.charAt(0).toLowerCase()}${e.message.slice(1)}` });
                return;
            }
            if (e instanceof HouseholdLeadAgeUnknownError) {
                rejections.push({
                    section: "secondaryParent",
                    code: "age_unknown",
                    message: "We saved this person's details, but they need a date of birth, or to be confirmed as over 25, before they can be a parent/guardian, so they were added as a household member instead.",
                });
                return;
            }
            if (e instanceof HouseholdLeadYouthError) {
                rejections.push({
                    section: "secondaryParent",
                    code: "youth",
                    message: "We saved this person's details, but someone under 18 can't be a parent/guardian on the household, so they were added as a household member instead.",
                });
                return;
            }
            throw e;
        }
    };

    const emails: number[] = [];
    let warning: EmergencyContactWarning | null;
    try {
        warning = await prisma.$transaction(async (tx) => {
            // Lead promotion locks OrgMembership then Household, the order every
            // writer takes them in; the household update below would invert it.
            await lockAndFindDeniedHousehold(tx, [householdId]);
            await lockLiveHouseholds(tx, [householdId]);
            // Removing or moving a lead takes this lock too, so the caller's lead status holds until the save commits.
            if (!await tx.person.findFirst({ where: { id: userId, ...householdLeadsWhere(householdId) }, select: { id: true } })) throw notLead();
            // Someone the form names by id who isn't in the household is refused, not taken for a new
            // person: a form loaded before they moved away would create a second record for them.
            const onFile = new Map((await tx.person.findMany({
                where: { householdId },
                select: { id: true, name: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, allergies: true },
            })).map((p) => [p.id, p]));
            if ([input.secondaryParent, ...(input.children ?? [])].some((p) => p?.id && !onFile.has(p.id))) {
                throw new IntakeError("household_changed", "Someone on this form is no longer in your household. Reload and try again.");
            }
            const refuseTreehouseAdd = async () => {
                if (await isTreehouseHousehold(tx, householdId)) throw new IntakeError("treehouse_account", TREEHOUSE_HOUSEHOLD_REFUSAL);
            };

            if (input.household) {
                const householdData = normalizeAddressInput(input.household);
                if (Object.keys(householdData).length > 0) {
                    await tx.household.update({ where: { id: householdId }, data: householdData });
                }
                // Emergency contact lives in its own table; the single-field intake
                // form maps onto the household's primary contact. Tolerant of partial
                // saves; rejects a contact that is a household member.
                if (
                    input.household.emergencyContactName !== undefined ||
                    input.household.emergencyContactPhone !== undefined ||
                    input.household.emergencyContactEmail !== undefined
                ) {
                    await upsertPrimaryContact(tx, householdId, {
                        name: input.household.emergencyContactName,
                        phone: input.household.emergencyContactPhone,
                        email: input.household.emergencyContactEmail,
                    });
                }
            }

            const callerOnFile = onFile.get(userId);
            // Primary parent is always the caller.
            if (input.primaryParent && !isYouthSelfEdit(callerOnFile, userId, input.primaryParent)) {
                // A submitted-but-blank name is rejected rather than silently dropped
                // — this is the caller's own name, always required.
                if (input.primaryParent.name !== undefined && !nameWrite(input.primaryParent.name)) {
                    throw new IntakeError("name_required", "Your name is required.", ["primaryName"]);
                }
                // The primary applicant is already a household lead (set at startIntake).
                await tx.person.update({
                    where: { id: userId },
                    data: {
                        ...(input.primaryParent.name !== undefined && { name: nameWrite(input.primaryParent.name) }),
                        ...keepsAgeOnFile(normalizeAdultDob(input.primaryParent.dob, today, input.primaryParent.over25, callerOnFile?.dateOfBirth), callerOnFile, "primaryParent"),
                        ...(input.primaryParent.allergies !== undefined && { allergies: input.primaryParent.allergies }),
                    },
                });
            }

            // Secondary parent: update if the form names them by id, else create.
            if (input.secondaryParent && !isYouthSelfEdit(callerOnFile, input.secondaryParent.id, input.secondaryParent)) {
                const sp = input.secondaryParent;
                let spName: string | undefined;
                if (sp.id) {
                    // A submitted (non-null) but blank name is rejected, not silently
                    // dropped — same rule as the primary parent/children
                    // updates. `null` stays a no-op.
                    if (sp.name !== undefined && sp.name !== null && !nameWrite(sp.name)) {
                        throw new IntakeError("name_required", "A name is required for the second parent / guardian.", ["secondaryParent"]);
                    }
                    const spOnFile = onFile.get(sp.id);
                    const spDobOnFile = spOnFile?.dateOfBirth;
                    const declarationRefusal = over25Refusal(sp.dob, sp.over25, spOnFile, today);
                    if (declarationRefusal) throw new IntakeError("under_18_declared", declarationRefusal, ["secondaryParent"]);
                    await tx.person.update({
                        where: { id: sp.id },
                        data: {
                            ...(sp.name !== undefined && sp.name !== null && { name: nameWrite(sp.name) }),
                            ...keepsAgeOnFile(normalizeAdultDob(sp.dob, today, sp.over25, spDobOnFile), spOnFile, "secondaryParent"),
                            ...(sp.allergies !== undefined && { allergies: sp.allergies }),
                        },
                    });
                    // A second guardian is a household lead (parent).
                    await addLead(tx, sp.id);
                } else if ((spName = nameWrite(sp.name)) !== undefined) {
                    const newSpName: string = spName;
                    await refuseTreehouseAdd();
                    if (joinsWithTreehouseSignIn(sp.email)) throw new IntakeError("treehouse_account", TREEHOUSE_SIGN_IN_REFUSAL, ["secondaryParent"]);
                    if (sp.email) await removeAliasesForSignInEmail(tx, sp.email, personActor(userId), "intake_add_member");
                    const created = await createPersonInHousehold(tx, householdId, {
                        name: newSpName,
                        ...(sp.email && { email: sp.email.toLowerCase() }),
                        ...givesAge(normalizeAdultDob(sp.dob, today, sp.over25), "secondaryParent"),
                        allergies: sp.allergies ?? null,
                    });
                    await addLead(tx, created.id);
                } else if (intakeRowProblem(sp)) {
                    rejections.push({
                        section: "secondaryParent",
                        code: "name_required",
                        message: "A name is required for the second parent / guardian.",
                    });
                }
            }

            // Children are non-lead household members. Update those named by id,
            // create the rest. Never delete; never add a HouseholdLead row.
            for (const child of input.children ?? []) {
                if (isYouthSelfEdit(callerOnFile, child.id, child)) continue;
                let childName: string | undefined;
                if (child.id) {
                    const submittedName = nameWrite(child.name);
                    if (child.name !== undefined && intakeRowProblem(child)) {
                        rejectChildName("A name can't be blank, so the name on file was left as it was. The other details were saved.");
                    }
                    const childOnFile = onFile.get(child.id);
                    await tx.person.update({
                        where: { id: child.id },
                        data: {
                            ...(submittedName !== undefined && { name: submittedName }),
                            ...keepsAgeOnFile(normalizeAdultDob(child.dob, today), childOnFile, "children"),
                            ...(child.allergies !== undefined && { allergies: child.allergies }),
                        },
                    });
                } else if ((childName = nameWrite(child.name)) !== undefined) {
                    const newChildName: string = childName;
                    await refuseTreehouseAdd();
                    if (joinsWithTreehouseSignIn(child.email)) throw new IntakeError("treehouse_account", TREEHOUSE_SIGN_IN_REFUSAL, ["children"]);
                    if (child.email) await removeAliasesForSignInEmail(tx, child.email, personActor(userId), "intake_add_member");
                    await createPersonInHousehold(tx, householdId, {
                        name: newChildName,
                        ...(child.email && { email: child.email.toLowerCase() }),
                        ...givesAge(normalizeAdultDob(child.dob, today), "children"),
                        allergies: child.allergies ?? null,
                    });
                } else if (intakeRowProblem(child)) {
                    rejectChildName("Anyone listed without a name wasn't saved. Enter their name, then save again.");
                }
            }

            // Members added in this save (children / second parent) may collide with an
            // existing emergency contact — re-evaluate and flag (direction B).
            const contactWarning = await reconcileAndWarn(tx, householdId);
            emails.push(...await notifyBoardOfYouthLeads(tx, [...onFile.values()]));
            return contactWarning;
        }, { maxWait: 5_000, timeout: 15_000 });
    } catch (e) {
        // Which new person collided stays unsaid: every one given an email is marked.
        if (uniqueViolationFields(e)?.includes("email")) {
            const fields = [...new Set(newPeople.filter((p) => p.email).map((p) => p.field))];
            throw new IntakeError("email_in_use", EMAIL_IN_USE_REFUSAL, fields);
        }
        throw e;
    }

    await deliverOutbox(emails);
    // These write through the root client, so they wait for the commit: a person
    // created above isn't visible to another connection until then.
    for (const e of deniedPromotions) {
        const ref = { householdId: e.householdId, personId: e.personId, what: "intake lead promotion refused" };
        await afterSaveSettled("denied household raise", ref, () => raiseDeniedHouseholdActivity(ref));
    }

    return { state: await afterSaveSettled("state read", { userId }, () => getIntakeState(userId)), rejections, warning };
}

/**
 * Runs a step whose failure must not change what saveIntake reports: the save's
 * outcome is already settled. Logs to the console too, because the error log's
 * own write loses `context` when the database is down.
 */
async function afterSaveSettled<T>(step: string, context: object, run: () => Promise<T>): Promise<T | null> {
    try {
        return await run();
    } catch (error) {
        logger.error(`saveIntake ${step} failed:`, context, error);
        await logBackendError(error, `saveIntake ${step}`, context);
        return null;
    }
}

/**
 * Submit a completed intake: validate the minimum required data and advance the
 * in-flight INITIAL process from INTAKE to EXTERNAL (contract + BG consent).
 */
export async function submitIntake(userId: number) {
    const user = await loadUserWithHousehold(userId);
    if (!user) throw new IntakeError("no_household", "User not found.");
    assertLead(user);

    const household = user.household!;
    const process = household.orgMembership?.processes
        .filter((p) => p.kind === "INITIAL" && p.status === "INTAKE")
        .sort((a, b) => b.id - a.id)[0];
    if (!process) throw new IntakeError("no_process", "No application is awaiting your information.");

    // Required-field validation is driven by the membership-initial profile (one
    // declarative source of truth shared across intake surfaces), not inline
    // literals.
    const primary = household.householdMembers.find((p) => p.id === userId);
    const missing = missingRequiredFields(INTAKE_PROFILES["membership-initial"], {
        addressLine1: household.line1,
        addressCity: household.city,
        addressState: household.state,
        addressPostalCode: household.postalCode,
        emergencyContacts: household.emergencyContacts,
        primaryName: primary?.name,
        members: household.householdMembers,
    });
    if (missing.length) {
        throw new IntakeError(
            "incomplete",
            `Please complete: ${missing.map((m) => m.label).join(", ")}.`,
            missing.map((m) => m.field),
        );
    }

    const today = await orgToday();
    await prisma.$transaction(async (tx) => {
        if (!(await householdHasAdultLead(tx, household.id, today))) {
            throw hasKnownAge(user)
                ? new IntakeError("no_adult_lead", NO_ADULT_LEAD_REFUSAL)
                : new IntakeError("own_age_unknown", ADD_OWN_AGE_TO_APPLY, ["primaryParent"]);
        }
        const now = new Date();
        const { count } = await tx.orgMembershipProcess.updateMany({
            where: { id: process.id, ...fromWhere("INTAKE") },
            data: { status: "PENDING_EXTERNAL_ACTION", stageEnteredAt: now, submittedAt: now },
        });
        if (count !== 1) throw new IntakeError("no_process", "No application is awaiting your information.");

        await tx.auditLog.create({
            data: {
                actorId: userId,
                action: "EDIT",
                tableName: "OrgMembershipProcess",
                affectedEntityId: process.id,
                oldData: { status: "INTAKE" },
                newData: { status: "PENDING_EXTERNAL_ACTION" },
            },
        });
    });

    // A household that already qualifies on its people's checks is stamped cleared here,
    // so the applicant only signs and pays; one with a disputed adult is blocked.
    await settleAfterEvent(household.id, "intake", {}, { processId: process.id });

    // The external actions (contract sign, a lead's check started) can already be
    // satisfied the moment we land at PENDING_EXTERNAL_ACTION: settle stamps
    // bgClearedAt above, the board can pre-mark contractSignedAt on the INTAKE row
    // via the ops API, and a lead's check may be marked started at any time. advanceExternalIfComplete doesn't fire on those marks
    // (status isn't PENDING_EXTERNAL_ACTION yet), so without this the process would
    // strand here with its gate already met. Re-run the advance now — it's a no-op
    // (status guard, contract/BG checks) when the actions aren't actually done.
    return (await advanceExternalIfComplete(process.id)) ?? prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: process.id } });
}
