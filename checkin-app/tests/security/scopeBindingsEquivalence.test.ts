/**
 * The equivalence gate: the data-driven resolver (`scopesHeld`, scopeBindings.ts)
 * is SET-EQUAL to a frozen imperative oracle (`referenceScopesHeld`, below), plus
 * its listed deltas, for every combination of:
 *   - 8 caller personas (anonymous … sysadmin),
 *   - every model in SCOPE_BINDINGS plus unbound + unknown models,
 *   - representative rows: caller's own / another's / in-program /
 *     out-of-program / active-visit / departed-visit / missing-key / non-object.
 *
 * Pure unit test — no DB, no seed. Both resolvers are pure functions of
 * (modelName, row, ctx), so hand-built CallerContexts are a complete and
 * deterministic proof: if the two diverge it is the binding, not the ctx.
 *
 * On a mismatch the BINDING is wrong — fix scopeBindings.ts, never this test.
 * EXCEPTION: a binding the oracle deliberately lacks (e.g. AuditLog) is encoded
 * as an explicit expected delta in `expectedFromSnapshot`, not by editing the
 * frozen oracle below.
 *
 * `referenceScopesHeld` is FROZEN and independent of scopeBindings.ts, so any
 * change to scopeBindings.ts that diverges from the intended behavior fails here.
 *
 * RSVP has no programId column: both the resolver and the oracle grant
 * `their_program_participants` on RSVP via eventId → ctx.eventIdsInScopePrograms.
 */
import { type CallerContext } from '@/security/access-resolvers';
import { scopesHeld, SCOPE_BINDINGS } from '@/security/scopeBindings';
import type { Scope } from '@/security/core';

// ─── FROZEN reference oracle ───────────────────────────────────────────────────
// Do NOT "simplify" or sync this to scopeBindings.ts — its whole value is being
// an independent statement of the intended behavior.
const ROW_SCOPE_KEY: Record<string, string> = { EmergencyContact: 'householdId' };

function referenceScopesHeld(
    modelName: string,
    row: Record<string, unknown> | null | undefined,
    ctx: CallerContext,
): Set<Scope> {
    if (!row || typeof row !== 'object') {
        return modelName in ROW_SCOPE_KEY ? new Set<Scope>() : new Set<Scope>(['everyones']);
    }
    const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
    const scopeKey = ROW_SCOPE_KEY[modelName];
    if (scopeKey !== undefined && num(row[scopeKey]) === undefined) {
        return new Set<Scope>();
    }
    const scopes = new Set<Scope>(['everyones']);
    switch (modelName) {
        case 'Person': {
            const id = num(row.id);
            const householdId = num(row.householdId);
            if (id !== undefined && id === ctx.selfId) scopes.add('their_own');
            if (householdId !== undefined && householdId === ctx.householdId) scopes.add('their_households');
            if (id !== undefined && ctx.participantIdsInScopePrograms.has(id)) scopes.add('their_program_participants');
            if (id !== undefined && ctx.isKeyholder && ctx.activeVisitorIds.has(id)) scopes.add('all_current_visitors');
            break;
        }
        case 'Household': {
            const id = num(row.id);
            if (id !== undefined && id === ctx.householdId) scopes.add('their_households');
            break;
        }
        case 'EmergencyContact': {
            // their_program_households mirrors TrustedAdult: a program lead/core-vol
            // overseeing a child's household sees the emergency contacts on
            // GET /api/programs/[id].
            const householdId = num(row.householdId);
            if (householdId !== undefined && householdId === ctx.householdId) scopes.add('their_households');
            if (householdId !== undefined && ctx.householdIdsInScopePrograms.has(householdId)) scopes.add('their_program_households');
            break;
        }
        case 'OrgMembership': {
            const householdId = num(row.householdId);
            if (householdId !== undefined && householdId === ctx.householdId) scopes.add('their_households');
            break;
        }
        case 'Program': {
            const id = num(row.id);
            if (id !== undefined && (ctx.programsLed.has(id) || ctx.programsCoreVolIn.has(id))) scopes.add('their_program_participants');
            break;
        }
        case 'ProgramParticipant':
        case 'ProgramVolunteer': {
            const programId = num(row.programId);
            const participantId = num(row.participantId);
            if (programId !== undefined && (ctx.programsLed.has(programId) || ctx.programsCoreVolIn.has(programId))) scopes.add('their_program_participants');
            if (participantId !== undefined && participantId === ctx.selfId) scopes.add('their_own');
            break;
        }
        // RSVP has no programId column; the program-lead grant resolves via
        // eventId → eventIdsInScopePrograms.
        case 'RSVP': {
            const eventId = num(row.eventId);
            const participantId = num(row.participantId);
            if (eventId !== undefined && ctx.eventIdsInScopePrograms.has(eventId)) scopes.add('their_program_participants');
            if (participantId !== undefined && participantId === ctx.selfId) scopes.add('their_own');
            break;
        }
        case 'Event': {
            const programId = num(row.programId);
            if (programId !== undefined && (ctx.programsLed.has(programId) || ctx.programsCoreVolIn.has(programId))) scopes.add('their_program_participants');
            break;
        }
        case 'Visit': {
            const personId = num(row.personId);
            if (personId !== undefined && personId === ctx.selfId) scopes.add('their_own');
            if (ctx.isKeyholder && row.departedAt == null) scopes.add('all_current_visitors');
            break;
        }
        case 'RawBadgeLog': {
            const personId = num(row.personId);
            if (personId !== undefined && personId === ctx.selfId) scopes.add('their_own');
            break;
        }
        case 'ToolStatus': {
            const personId = num(row.personId);
            if (personId !== undefined && personId === ctx.selfId) scopes.add('their_own');
            break;
        }
        case 'Account':
        case 'Session': {
            const userId = num(row.userId);
            if (userId !== undefined && userId === ctx.selfId) scopes.add('their_own');
            break;
        }
        case 'TrustedAdult':
        case 'TrustedAdultReview': {
            const householdId = num(row.householdId);
            if (householdId !== undefined && householdId === ctx.householdId) scopes.add('their_households');
            if (householdId !== undefined && ctx.householdIdsInScopePrograms.has(householdId)) scopes.add('their_program_households');
            if (ctx.isKeyholder) scopes.add('keyholders');
            break;
        }
    }
    return scopes;
}

function ctx(opts: Partial<CallerContext> = {}): CallerContext {
    return {
        selfId: undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
        ...opts,
    };
}

const PERSONAS: Record<string, CallerContext> = {
    anonymous: ctx(),
    selfOnlyMember: ctx({ selfId: 5, householdId: 2 }),
    householdCoMember: ctx({ selfId: 6, householdId: 2 }),
    // Lead of household 2 — the only persona with a non-empty led roster, which
    // is what makes led_households strictly narrower than their_households:
    // householdCoMember above shares household 2 and holds neither.
    householdLead: ctx({
        selfId: 6,
        householdId: 2,
        ledHouseholdMemberIds: new Set([5, 6, 9]),
    }),
    programLead: ctx({
        selfId: 10,
        householdId: 4,
        programsLed: new Set([100]),
        participantIdsInScopePrograms: new Set([9, 5]),
        householdIdsInScopePrograms: new Set([2]),
        eventIdsInScopePrograms: new Set([200]),
    }),
    coreVolunteer: ctx({
        selfId: 11,
        householdId: 5,
        programsCoreVolIn: new Set([101]),
        participantIdsInScopePrograms: new Set([9]),
        householdIdsInScopePrograms: new Set([2]),
        eventIdsInScopePrograms: new Set([201]),
    }),
    // Administers program 101: participant 9, whose household 2 has lead 6.
    programAdministrator: ctx({
        selfId: 15,
        householdId: 9,
        programsAdministered: new Set([101]),
        participantIdsInAdministeredPrograms: new Set([9]),
        householdIdsInAdministeredPrograms: new Set([2]),
    }),
    keyholder: ctx({
        selfId: 12,
        householdId: 6,
        isKeyholder: true,
        activeVisitorIds: new Set([9, 5]),
    }),
    // board/sysadmin privilege lives in the Role/view layer, not CallerContext —
    // to the per-row resolver they are plain authenticated members.
    boardMember: ctx({ selfId: 13, householdId: 7 }),
    sysadmin: ctx({ selfId: 14, householdId: 8 }),
};

// Representative rows. Each carries every field any binding matches on, so one
// row exercises all models. Includes the fail-closed / non-object cases.
const ROWS: Array<{ label: string; row: unknown }> = [
    { label: 'null', row: null },
    { label: 'undefined', row: undefined },
    { label: 'number (non-object)', row: 42 },
    { label: 'string (non-object)', row: 'nope' },
    { label: 'empty object', row: {} },
    { label: 'present but no scope keys', row: { id: 1, name: 'X' } },
    {
        label: "caller-5 own / in-program / active",
        row: { id: 5, householdId: 2, participantId: 5, personId: 5, programId: 100, eventId: 200, userId: 5, actorId: 5, reimburseePersonId: 5, departedAt: null },
    },
    {
        // isHouseholdLead exercises Person.their_program_households (hh 2 is in
        // the lead's/core-vol's scope). Row id 9 below is the same household
        // WITHOUT the flag, and row id 7 carries the flag in an out-of-scope
        // household — together the positive and both negatives.
        label: 'household co-member + household lead (hh 2)',
        row: { id: 6, householdId: 2, isHouseholdLead: true, participantId: 6, personId: 6, programId: 100, eventId: 200, userId: 6, actorId: 6, reimburseePersonId: 6, departedAt: null },
    },
    {
        label: 'program participant / coreVol prog / active visitor',
        row: { id: 9, householdId: 2, participantId: 9, personId: 9, programId: 101, eventId: 201, userId: 9, actorId: 9, reimburseePersonId: 9, departedAt: null },
    },
    {
        label: "another's / out-of-program / departed / household lead",
        row: { id: 7, householdId: 99, isHouseholdLead: true, participantId: 7, personId: 7, programId: 88, eventId: 88, userId: 7, actorId: 7, reimburseePersonId: 7, departedAt: new Date() },
    },
    {
        label: "lead's own program (Program row id 100)",
        row: { id: 100, householdId: 4, participantId: 10, personId: 10, programId: 100, eventId: 200, userId: 10, actorId: 10, uploadedByUserId: 10, reimburseePersonId: 10, departedAt: null },
    },
];

const MODELS = [
    ...Object.keys(SCOPE_BINDINGS), // includes AuditLog
    // unbound-but-sensitive, structurally-unscopable, and unknown — all must
    // resolve identically (everyones-only, or {} via fail-closed) under both.
    'Tool',
    'BoardSettings',
    'OrgMembershipProcess',
    'UnknownModelXYZ',
];

function eq(a: Set<string>, b: Set<string>): boolean {
    if (a.size !== b.size) return false;
    for (const x of a) if (!b.has(x)) return false;
    return true;
}

/**
 * The bindings the frozen oracle deliberately lacks. This wraps the oracle with
 * those intentional, documented deltas so the test stays an explicit contract
 * (not a silenced mismatch).
 *
 * AuditLog.their_own: the oracle has no AuditLog case, so it yields {everyones}.
 * AuditLog is bound `their_own: actorId` purely so the coverage validator passes —
 * runtime-inert (no route grants their_own:internal on AuditLog). On a row whose
 * actorId === selfId the resolver adds their_own.
 *
 * Person.keyholders: the oracle's Person case has no keyholders grant. Person is
 * bound `keyholders: { flag }` — an unconditional per-row grant mirroring
 * TrustedAdult — so that GET /api/safety/board-contacts can hand keyholders the
 * board's email/phone via a 'keyholders:pii' token instead of a blanket
 * 'everyones:pii'. On any object row, a keyholder caller holds 'keyholders'.
 *
 * Visit.led_households: the oracle's Visit case binds only their_own +
 * all_current_visitors. Without this grant a household lead holds nothing on a
 * member's visit, which would strip arrivedAt/departedAt from exactly the rows the
 * act-for-members capability returns. Visit carries no householdId, so the binding
 * matches personId against ctx.ledHouseholdMemberIds (populated only for leads). On
 * a Visit row whose personId is in that roster, a lead holds 'led_households'.
 *
 * Person.their_program_households: the oracle's Person case has no household-scoped
 * program grant. Person is bound `their_program_households` on (householdId ∈
 * householdIdsInScopePrograms AND isHouseholdLead), so GET /api/programs/[id] can
 * hand a program lead the parents' phone/email on the roster. On a household-lead
 * row in an in-scope household the resolver adds their_program_households.
 *
 * Receipt / ReceiptView / ReceiptLineView / ReceiptDuplicateNotice.their_own: the
 * oracle has no case for receipt models. Each is bound `their_own` on uploadedByUserId === selfId, so on
 * such a row the resolver adds their_own. Receipt, ReceiptView and ReceiptLineView also bind it on
 * reimburseePersonId === selfId.
 *
 * ReceiptConfirmationView / ReceiptConfirmationLineView / ReceiptReimbursedView.their_own:
 * the oracle has no case for the reimbursee's models. Each is bound `their_own` on
 * reimburseePersonId === selfId, so on such a row the resolver adds their_own.
 *
 * KeyVolunteerSelfStatus / KeyVolunteerSigning.their_own: the oracle has no case for
 * Key Volunteer Agreement models. Each is bound `their_own` on personId === selfId,
 * so on such a row the resolver adds their_own.
 *
 * CheckStartedRow / HouseholdPeerBgStatus.their_own / led_households: the oracle
 * has no case for the check-started rows or a household peer's background-check
 * status. Bound like Visit: their_own on personId === selfId, and
 * led_households on personId ∈ ctx.ledHouseholdMemberIds.
 *
 * MyProgramEnrollment.led_households: the oracle has no case for the caller's own
 * enrollments. Bound on personId ∈ ctx.ledHouseholdMemberIds.
 *
 * ProgramRosterAge.their_own / their_program_participants: the oracle has no case
 * for roster ages. Bound like Person on personId: their_own on personId === selfId,
 * and their_program_participants on personId ∈ ctx.participantIdsInScopePrograms.
 *
 * ProgramStaffCheck.their_led_program_staff: the oracle has no case for a run's
 * staff checks. Bound on programId ∈ ctx.programsLed.
 *
 * VolunteerRosterRow / ComplianceBlanketStamp / AgreementResignRow.their_households:
 * the oracle has no case for the volunteer roster row, the compliance
 * dashboard's blanket-stamp row or the needs-to-re-sign row. Each is bound for
 * coverage on householdId === ctx.householdId.
 *
 * OWNER_KEYS models.their_own: the oracle has no case for these finance and Board
 * models. Each is bound for coverage on its owner key === selfId.
 *
 * UnconfirmedStockRow / UnconfirmedStockSettlement.their_program_participants: the
 * oracle has no case for the stock screen. Bound for coverage like Event, on
 * programId in programsLed or programsCoreVolIn.
 *
 * HouseholdPageHousehold / HouseholdPeer / EmergencyContactWarning /
 * LeadEmergencyContact: the oracle has no case for the /api/household and
 * /api/household/emergency-contacts response models. Each is row-scoped on one key
 * (id, householdId, householdId, householdId): a non-object row or a row without a
 * numeric key holds nothing; otherwise everyones, plus their_households when the
 * key equals ctx.householdId.
 *
 * The administrator scopes: the oracle predates ProgramAdministrator. Person adds
 * their_administered_participants on id ∈ participantIdsInAdministeredPrograms,
 * and their_administered_households on a household-lead row whose householdId ∈
 * householdIdsInAdministeredPrograms. Program (on id) and ProgramParticipant (on
 * programId) add their_administered_participants when it is in
 * programsAdministered. ProgramAdministrator, which the oracle has no case for,
 * adds their_own on personId === selfId, their_program_participants on programId
 * in programsLed or programsCoreVolIn, and their_administered_participants on
 * programId in programsAdministered.
 *
 * OnboardingStatus / IntakeState / IntakePersonAgreement / IntakeOwnBackgroundCheck:
 * the oracle has no case for the onboarding-status answer or the caller's own
 * intake state. Each is row-scoped on personId: a non-object row or a row without
 * a numeric personId holds nothing; otherwise everyones, plus their_own when
 * personId equals ctx.selfId.
 *
 * IntakeHousehold / IntakeProcess / IntakeExternal / IntakeHouseholdResign: the
 * oracle has no case for the intake state's household, application and re-sign.
 * Each is row-scoped on one key (id, householdId, householdId, householdId), like
 * the /api/household models above.
 *
 * IntakeMember: the oracle has no case for an intake member. It is row-scoped on
 * id: a non-object row or a row without a numeric id holds nothing; otherwise
 * everyones, plus led_households when id ∈ ctx.ledHouseholdMemberIds.
 */
const HOUSEHOLD_ROUTE_KEYS: Record<string, string> = {
    HouseholdPageHousehold: 'id',
    HouseholdPeer: 'householdId',
    EmergencyContactWarning: 'householdId',
    LeadEmergencyContact: 'householdId',
    IntakeHousehold: 'id',
    IntakeProcess: 'householdId',
    IntakeExternal: 'householdId',
    IntakeHouseholdResign: 'householdId',
};

const OWN_PERSON_ROW_MODELS = new Set(['OnboardingStatus', 'IntakeState', 'IntakePersonAgreement', 'IntakeOwnBackgroundCheck']);

const OWNER_KEYS: Record<string, string> = {
    BudgetOwnerApprover: 'personId',
    BudgetOwnerTreasurer: 'personId',
    PersonMailAlias: 'personId',
    ExpenseReimburseeView: 'personId',
    FinanceViewLog: 'actorId',
    CompliancePerson: 'personId',
    CompliancePositionHolder: 'personId',
    ComplianceUpcomingLapse: 'personId',
    ComplianceStampedLead: 'personId',
    ComplianceMergeInherited: 'personId',
};

function expectedFromSnapshot(
    model: string,
    row: Record<string, unknown> | null | undefined,
    callerCtx: CallerContext,
): Set<Scope> {
    const expected = referenceScopesHeld(model, row, callerCtx);
    if (
        model === 'AuditLog' &&
        row &&
        typeof row === 'object' &&
        typeof row.actorId === 'number' &&
        row.actorId === callerCtx.selfId
    ) {
        expected.add('their_own');
    }
    if (model === 'Person' && row && typeof row === 'object' && callerCtx.isKeyholder) {
        expected.add('keyholders');
    }
    if (
        model === 'Visit' &&
        row &&
        typeof row === 'object' &&
        typeof row.personId === 'number' &&
        callerCtx.ledHouseholdMemberIds.has(row.personId)
    ) {
        expected.add('led_households');
    }
    if (
        model === 'Person' &&
        row &&
        typeof row === 'object' &&
        row.isHouseholdLead === true &&
        typeof row.householdId === 'number' &&
        callerCtx.householdIdsInScopePrograms.has(row.householdId)
    ) {
        expected.add('their_program_households');
    }
    if (
        (model === 'Receipt' || model === 'ReceiptView' || model === 'ReceiptLineView' || model === 'ReceiptDuplicateNotice') &&
        row &&
        typeof row === 'object' &&
        typeof row.uploadedByUserId === 'number' &&
        row.uploadedByUserId === callerCtx.selfId
    ) {
        expected.add('their_own');
    }
    if (
        (model === 'Receipt' || model === 'ReceiptView' || model === 'ReceiptLineView') &&
        row &&
        typeof row === 'object' &&
        typeof row.reimburseePersonId === 'number' &&
        row.reimburseePersonId === callerCtx.selfId
    ) {
        expected.add('their_own');
    }
    if (
        (model === 'ReceiptConfirmationView' || model === 'ReceiptConfirmationLineView' || model === 'ReceiptReimbursedView') &&
        row &&
        typeof row === 'object' &&
        typeof row.reimburseePersonId === 'number' &&
        row.reimburseePersonId === callerCtx.selfId
    ) {
        expected.add('their_own');
    }
    if (
        (model === 'KeyVolunteerSelfStatus' || model === 'KeyVolunteerSigning') &&
        row &&
        typeof row === 'object' &&
        typeof row.personId === 'number' &&
        row.personId === callerCtx.selfId
    ) {
        expected.add('their_own');
    }
    if ((model === 'CheckStartedRow' || model === 'HouseholdPeerBgStatus') && row && typeof row === 'object' && typeof row.personId === 'number') {
        if (row.personId === callerCtx.selfId) expected.add('their_own');
        if (callerCtx.ledHouseholdMemberIds.has(row.personId)) expected.add('led_households');
    }
    if (model === 'MyProgramEnrollment' && row && typeof row === 'object' && typeof row.personId === 'number' && callerCtx.ledHouseholdMemberIds.has(row.personId)) {
        expected.add('led_households');
    }
    if (model === 'ProgramRosterAge' && row && typeof row === 'object' && typeof row.personId === 'number') {
        if (row.personId === callerCtx.selfId) expected.add('their_own');
        if (callerCtx.participantIdsInScopePrograms.has(row.personId)) expected.add('their_program_participants');
    }
    if (model === 'ProgramStaffCheck' && row && typeof row === 'object' && typeof row.programId === 'number' && callerCtx.programsLed.has(row.programId)) {
        expected.add('their_led_program_staff');
    }
    if (
        (model === 'VolunteerRosterRow' || model === 'ComplianceBlanketStamp' || model === 'AgreementResignRow') &&
        row &&
        typeof row === 'object' &&
        typeof row.householdId === 'number' &&
        row.householdId === callerCtx.householdId
    ) {
        expected.add('their_households');
    }
    if (
        (model === 'UnconfirmedStockRow' || model === 'UnconfirmedStockSettlement') &&
        row &&
        typeof row === 'object' &&
        typeof row.programId === 'number' &&
        (callerCtx.programsLed.has(row.programId) || callerCtx.programsCoreVolIn.has(row.programId))
    ) {
        expected.add('their_program_participants');
    }
    if (row && typeof row === 'object') {
        const administered = (set: Set<number> | undefined, v: unknown) => typeof v === 'number' && set?.has(v) === true;
        if (model === 'Person') {
            if (administered(callerCtx.participantIdsInAdministeredPrograms, row.id)) expected.add('their_administered_participants');
            if (row.isHouseholdLead === true && administered(callerCtx.householdIdsInAdministeredPrograms, row.householdId)) {
                expected.add('their_administered_households');
            }
        }
        if (model === 'Program' && administered(callerCtx.programsAdministered, row.id)) expected.add('their_administered_participants');
        if ((model === 'ProgramParticipant' || model === 'ProgramAdministrator') && administered(callerCtx.programsAdministered, row.programId)) {
            expected.add('their_administered_participants');
        }
        if (model === 'ProgramAdministrator') {
            if (typeof row.personId === 'number' && row.personId === callerCtx.selfId) expected.add('their_own');
            if (typeof row.programId === 'number' && (callerCtx.programsLed.has(row.programId) || callerCtx.programsCoreVolIn.has(row.programId))) {
                expected.add('their_program_participants');
            }
        }
    }
    const ownerKey = OWNER_KEYS[model];
    if (ownerKey !== undefined && row && typeof row === 'object' && typeof row[ownerKey] === 'number' && row[ownerKey] === callerCtx.selfId) {
        expected.add('their_own');
    }
    const householdKey = HOUSEHOLD_ROUTE_KEYS[model];
    if (householdKey !== undefined) {
        const key = row && typeof row === 'object' ? row[householdKey] : undefined;
        if (typeof key !== 'number') return new Set<Scope>();
        const scopes = new Set<Scope>(['everyones']);
        if (key === callerCtx.householdId) scopes.add('their_households');
        return scopes;
    }
    if (OWN_PERSON_ROW_MODELS.has(model)) {
        const personId = row && typeof row === 'object' ? row.personId : undefined;
        if (typeof personId !== 'number') return new Set<Scope>();
        const scopes = new Set<Scope>(['everyones']);
        if (personId === callerCtx.selfId) scopes.add('their_own');
        return scopes;
    }
    if (model === 'IntakeMember') {
        const id = row && typeof row === 'object' ? row.id : undefined;
        if (typeof id !== 'number') return new Set<Scope>();
        const scopes = new Set<Scope>(['everyones']);
        if (callerCtx.ledHouseholdMemberIds.has(id)) scopes.add('led_households');
        return scopes;
    }
    return expected;
}

describe('scopesHeld ≡ frozen switch + intentional deltas (personas × models × rows)', () => {
    it('matches the snapshot (plus documented post-snapshot bindings)', () => {
        const mismatches: string[] = [];
        for (const [pName, pCtx] of Object.entries(PERSONAS)) {
            for (const model of MODELS) {
                for (const { label, row } of ROWS) {
                    const expected = expectedFromSnapshot(model, row as Record<string, unknown>, pCtx);
                    const next = scopesHeld(model, row as Record<string, unknown>, pCtx);
                    if (!eq(expected as Set<string>, next as Set<string>)) {
                        mismatches.push(
                            `${pName} / ${model} / ${label}: ` +
                                `expected={${[...expected].sort().join(',')}} table={${[...next].sort().join(',')}}`,
                        );
                    }
                }
            }
        }
        expect(mismatches).toEqual([]);
    });

    it('covers every bound model', () => {
        // Guard against the row set silently not exercising a model.
        expect(MODELS).toEqual(expect.arrayContaining(Object.keys(SCOPE_BINDINGS)));
        expect(Object.keys(SCOPE_BINDINGS).length).toBe(59);
    });
});
