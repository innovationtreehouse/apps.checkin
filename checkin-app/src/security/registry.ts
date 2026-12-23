/**
 * THE security policy. One entry per API endpoint and one per outbound surface.
 *
 * Every change here is a change to what data leaves the server, to which
 * role, through which channel. CODEOWNERS-gated, and boundary changes must
 * ship in their OWN PR (enforced by security-boundary-isolation.yml) so a
 * widening/narrowing is always an isolated, reviewable unit.
 *
 * This layer exists to make the policy easy to AUDIT — it is not a substitute
 * for careful route management. Handlers still owe tight selects and
 * deliberate response shapes; the stripper is the declared-policy backstop,
 * not the first line.
 *
 * orderedView is walked top-to-bottom; the first role the caller satisfies
 * decides the view. Order matters — treat reorders as policy changes.
 *
 * Each vendored library keeps its route entries in its own
 * `registry/<lib>.ts` module, registered by the side-effect imports below.
 * Importing this file registers the whole policy.
 */
import { defineRoute, defineOutbound, type OrderedViewEntry } from './core';
import './registry/catalog';
import './registry/inventory';
import './registry/expense';
import './registry/income';
import './registry/donation';
import './registry/workflow';
import './registry/receipt';
import './registry/budgetOwner';
import './registry/shopifyRead';

// ─── Routes ────────────────────────────────────────────────────────────────

defineRoute({
    endpoint: 'GET /api/profile',
    authorize: 'self',
    envelope: 'profile',
    // Bag: { Person } with nested visits (Visit) → event (Event).
    returns: ['Person', 'Visit', 'Event'],
    orderedView: [
        [
            'authenticated',
            ['their_own:pii', 'their_own:personal', 'their_own:internal', 'public'],
        ],
    ],
});

// Self-correction of a visit the caller may act for: PATCH edits the times,
// DELETE tombstones the row. `[id]` is a Visit id, NOT a person id, so 'self'
// cannot express the gate — it compares the id param against auth.user.id.
// Subject ownership is enforced in the route body, which 404s any id the caller
// may not act for; the two per-row tokens are the field backstop for the two
// legitimate subjects:
//   their_own      — Visit.personId === caller (a member editing their own row)
//   led_households — Visit.personId is in a household the caller LEADS (the
//                    lead is the responsible adult for members who
//                    cannot self-serve). Lead-only, not household-wide: a
//                    non-lead sibling holds neither token and sees nothing.
// Both are needed — under led_households a plain member editing their own visit
// is not a household match, so their_own is what keeps self-correction working.
// The grant stops at 'personal' (arrivedAt/departedAt); 'internal' tombstone
// fields stay stripped.
defineRoute({
    endpoint: 'PATCH /api/attendance/manual/[id]',
    authorize: 'authenticated',
    envelope: 'visit',
    // Bag: { Visit }.
    returns: ['Visit'],
    orderedView: [
        ['authenticated', ['their_own:personal', 'led_households:personal', 'public']],
    ],
});

defineRoute({
    endpoint: 'DELETE /api/attendance/manual/[id]',
    authorize: 'authenticated',
    // No bag — response is {}, no model data. Tokens are inert over an empty bag.
    envelope: null,
    orderedView: [],
});

// Staff insert of a past visit for ANOTHER person — the walk-in
// neither the kiosk (live only, personId from the badge) nor the event roster
// mark (program-scoped, event window) can record. Unlike the self-service
// routes above, the target personId comes from the REQUEST BODY, so the role
// gate is the entire subject boundary — there is no 'their_own' leg to fall
// back on and no scope resolver in play. Sysadmin and board only: the same set
// the sibling GET/PATCH/DELETE on /api/facility/visits carry and the same set
// facility-ops/visits gates the page on, which must stay equal. Not
// isOperations: operations' reach into attendance is aggregate only (the
// trends, printing ID badges), so one
// person's visit record stays outside it.
//
// Its own endpoint rather than a POST on /api/facility/visits: adding a verb to
// an existing legacy route file cannot satisfy this registry's own lints in any
// PR ordering — registry-first trips `orphan-registry` (the file exports no such
// verb yet), route-first trips `new-route-old-authz`, and shipping both together
// trips boundary isolation. A new path has no route file, which is exactly the
// register-first state `orphan-registry` warns for.
//
// The response echoes the single Visit just created, so everyones:internal
// covers the tombstone columns the model carries (deletedAt/deletedById — both
// null on a fresh row, declared rather than accidentally stripped).
defineRoute({
    endpoint: 'POST /api/facility/visits/insert',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'visit',
    // Bag: { Visit }.
    returns: ['Visit'],
    orderedView: [
        ['isSysadmin',    ['everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Restore a removed visit: clears the tombstone that DELETE /api/facility/visits
// or DELETE /api/attendance/manual/[id] set, so the visit counts again, and
// audits who restored it. The visit id comes from the request body, so the role
// gate is the whole boundary: sysadmin and board, the same set as the sibling
// DELETE. No bag: the response is `{}`, so the entry is an admission gate only.
defineRoute({
    endpoint: 'POST /api/facility/visits/restore',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    orderedView: [],
});

// Board/sysadmin review of recent attendance-correction activity.
// The handler does not query Visit directly — it reads AuditLog rows
// where tableName === 'Visit' and SYNTHESIZES a Visit view per row from the
// audit blob (arrivedAt/departedAt/arrivedVia/departedVia extracted from
// newData). stripValue (stripper.ts) copies any field present on an object
// without checking provenance, so a synthesized row strips exactly like a
// real one — that is what makes this legal, not an exception to it.
//
// 'everyones:personal' is required: Visit.arrivedAt/departedAt are
// personal-tier and this is a review-scope surface, not a self-scope one, so
// no <scope>:<tier> row token applies. 'everyones:internal' is required for
// AuditLog itself — every field on it (id, timestamp, actorId, action, …) is
// internal-tier. 'pii' and 'member' are deliberately NOT granted: no field on
// AuditLog, Person, or Visit needs either for this view.
//
// AuditLog.newData is REBUILT by the handler to { type, significance } before
// it reaches this layer; raw oldData/newData (arbitrary blob shape) must never
// leave the route. Neither obligation is enforceable HERE: 'everyones:internal'
// permits both fields wholesale and a tier does not reach inside a JSON blob,
// so a handler that passed oldData straight through would ship a whole-row
// snapshot with every suite green. correctionsAPI.integration.test.ts carries
// the assertion instead. No pagination — nothing else here would
// give total/page/pageSize a legal home under any envelope value (handler.ts
// strips before the envelope wraps), so the handler caps rows and over-fetches
// by one to signal "more" instead.
//
// How a before/after pair crosses the boundary: a separate bag key is not expressible
// — stripBag drops any top-level key that is not a model name, so there can be
// exactly one Visit key — and a before row and its after row share a Visit.id,
// so no field distinguishes them. Array position is the only discriminator, and
// it survives because stripValue maps arrays element-wise and preserves order.
//
// Served by src/app/api/facility/corrections/route.ts. Its flagged-only default
// view is complete only once every Visit audit write persists
// newData.significance — an unscored write never surfaces.
defineRoute({
    endpoint: 'GET /api/facility/corrections',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { AuditLog, Person, Visit } — Visit synthesized from AuditLog blobs,
    // not queried. Handler always emits all three keys, even empty: handler.ts
    // unwraps a single-key bag to a bare value.
    returns: ['AuditLog', 'Person', 'Visit'],
    orderedView: [
        ['isSysadmin',    ['everyones:personal', 'everyones:internal', 'public']],
        ['isBoardMember', ['everyones:personal', 'everyones:internal', 'public']],
    ],
});

// The public program catalog. Anonymous and signed-in callers alike get the
// Program columns of tier `public` and why enrollment is closed; the route
// decides which rows (drafts and hidden members-only programs) each caller sees.
// Bag: { ProgramCatalogRow } with _count of participants, volunteers and events.
defineRoute({
    endpoint: 'GET /api/programs',
    authorize: 'public',
    envelope: null,
    returns: ['ProgramCatalogRow'],
    orderedView: [
        ['anyone', ['public']],
    ],
});

defineRoute({
    endpoint: 'GET /api/programs/[id]',
    authorize: 'public',
    envelope: null,
    // Bag: { Program } with volunteers (ProgramVolunteer → participant Person),
    // participants (ProgramParticipant → participant Person → household Household
    // → emergencyContacts EmergencyContact), events (Event), leadMentor (Person);
    // { ProgramRosterAge }, each roster person's age at the program's start;
    // { ProgramReservationSetup }, whether the reminder schedule is saved; and
    // { ProgramStaffCheck }, whether each volunteer's and administrator's check has lapsed.
    returns: ['Program', 'ProgramParticipant', 'ProgramVolunteer', 'Person', 'Household', 'EmergencyContact', 'Event', 'ProgramRosterAge', 'ProgramReservationSetup', 'ProgramStaffCheck'],
    // Each roster row says who is enrolled, though its fields are public tier:
    // only staff and an enrolled household receive these rows. The catalog fields and
    // _count (spots remaining) stay public.
    rosterModels: ['ProgramParticipant', 'ProgramVolunteer', 'ProgramRosterAge', 'ProgramStaffCheck'],
    orderedView: [
        ['isSysadmin',             ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public', 'roster']],
        ['isBoardMember',          ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public', 'roster']],
        // Finance reads every roster to enroll places paid outside the store:
        // the Board's view less 'internal', which the
        // roster does not show (Person.isDeclaredAdult is the only such field here).
        ['isFinance',              ['everyones:pii', 'everyones:personal', 'member', 'public', 'roster']],
        // their_program_households delivers the household band leads operationally
        // need: the family's emergency contacts (personal) and the parents' own
        // contact details (pii). Person binds this scope ONLY on isHouseholdLead
        // rows, so the pii grant reaches the two adults a lead would call and no
        // one else — siblings and other household members hold nothing.
        //
        // The route's volunteer and lead-mentor Person selects (id, name, email)
        // carry neither householdId nor isHouseholdLead, so this scope fails closed
        // on those rows. Adding either column to those selects widens what a
        // lead/core-vol receives for a parent volunteer.
        //
        // Still out of reach: the family's home address (Household.line1..postalCode
        // are 'internal', above every token here).
        // their_led_program_staff:internal: the leader sees which of their own
        // run's staff have a lapsed background check, as a yes or no.
        ['programLeadMentor',    ['their_program_participants:pii',
                                  'their_program_participants:personal',
                                  'their_program_households:pii',
                                  'their_program_households:personal',
                                  'their_led_program_staff:internal',
                                  'member', 'public', 'roster']],
        ['programCoreVolunteer', ['their_program_participants:pii',
                                  'their_program_participants:personal',
                                  'their_program_households:pii',
                                  'their_program_households:personal',
                                  'member', 'public', 'roster']],
        // An administrator chases families who have not confirmed: the roster, and
        // the contact details (pii) of each participant's household leads. No
        // participant's own pii, so a child's email never reaches them; none of the
        // leader's personal band (dates of birth, emergency contacts) and no field
        // on how anyone pays.
        ['programAdministrator', ['their_administered_households:pii',
                                  'member', 'public', 'roster']],
        ['programEnrolledHousehold', ['their_own:pii', 'their_own:personal', 'public', 'roster']],
        ['authenticated',        ['their_own:pii', 'their_own:personal', 'public']],
        ['anyone',               ['public']],
    ],
});

// Edit program [id]: its lead mentor, a sysadmin or a board member.
// lib/programs/update.ts decides which fields each of them may change. No
// Program row ships back; the form reloads through the GET.
// Bag: { ProgramSaved }.
defineRoute({
    endpoint: 'PATCH /api/programs/[id]',
    authorize: 'program-lead-mentor',
    envelope: null,
    returns: ['ProgramSaved'],
    orderedView: [
        ['isSysadmin',        ['public']],
        ['isBoardMember',     ['public']],
        ['programLeadMentor', ['public']],
    ],
});

// Event roster — embeds participant contact pii (name/email/phone) AND
// personal-tier data (dob, incl. youth) for everyone enrolled in / RSVP'd to
// the program. This route is FAIL-CLOSED,
// staff-only: the handler fn (events/[id]/route.ts) does an inline event->program
// lead/core-vol/admin gate and answers 404 to everyone else, the same answer as a
// missing event, so non-staff never receive the roster nor learn the event
// exists. That gate is NOT here in `authorize` because the
// roster's identities (name/id, and the existence of each enrollment/RSVP/Visit
// row) are tier 'public', so per-field stripping cannot hide the "who attends"
// association — only admission can; and the event->program check can't be
// expressed in the program-scoped `authorize` grammar (this [id] is an EVENT id;
// resolveAccess keys those on a PROGRAM id). The orderedView below is therefore
// defense-in-depth over the staff tiers only: admin -> everyones:*, and this
// event's lead/core-vol -> their_program_participants:* via the per-row scope
// resolver (mirrors 'GET /api/trusted-adults/operational'). That scope stops at
// personal: the two staff-only fields the session page renders
// (Event.attendanceConfirmedAt, ProgramVolunteer.isCore) are personal, and every
// internal ProgramParticipant field says how a family pays, which is not a
// program leader's.
defineRoute({
    endpoint: 'GET /api/events/[id]',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { Event } with program (Program → volunteers ProgramVolunteer → participant
    // Person; participants ProgramParticipant → participant Person), visits
    // (Visit), rsvps (RSVP → participant Person), attendanceConfirmedBy (Person).
    returns: ['Event', 'Program', 'ProgramVolunteer', 'ProgramParticipant', 'Person', 'Visit', 'RSVP'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['authenticated', ['their_program_participants:pii',
                           'their_program_participants:personal',
                           'their_own:pii',
                           'their_own:personal',
                           'public']],
    ],
});

// Staff directory SEARCH for un-enrolled participants to add to a program.
// Admission ('program-roster-staff': the program's lead mentor or administrators,
// who reserve from it, sysadmin, board, or finance, which enrolls from the roster)
// is the real boundary. The search returns names only (owner ruling)
// as EligibleCandidate rows: id, name and a computed
// age-fit label, all public. Person is not in the bag, so no email or date of
// birth can leave even if the query over-selects.
defineRoute({
    endpoint: 'GET /api/programs/[id]/eligible-participants',
    authorize: 'program-roster-staff',
    envelope: 'members',
    // Bag: { EligibleCandidate }.
    returns: ['EligibleCandidate'],
    orderedView: [
        ['isSysadmin',        ['public']],
        ['isBoardMember',     ['public']],
        ['isFinance',         ['public']],
        ['programLeadMentor', ['public']],
        ['programAdministrator', ['public']],
    ],
});

// ─── Program rollover and reservations ───

const BOARD_PROGRAM_VIEW: readonly OrderedViewEntry[] = [
    ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public']],
    ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public']],
];

// Every response model on the reservation staff routes is public; admission to
// the run's reservation staff (leader, administrators, sysadmin, board) is the
// boundary.
const RESERVATION_STAFF_VIEW: readonly OrderedViewEntry[] = [
    ['isSysadmin',           ['public']],
    ['isBoardMember',        ['public']],
    ['programLeadMentor',    ['public']],
    ['programAdministrator', ['public']],
];

// "Start next run": the Board creates the run that follows program [id].
// Bag: { ProgramCopyNotice }, the new run's id and what the copy left out.
defineRoute({
    endpoint: 'POST /api/programs/[id]/next-run',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    returns: ['ProgramCopyNotice'],
    orderedView: BOARD_PROGRAM_VIEW,
});

// Reserve one person, or the ticked carry-over list, on run [id].
// Bag: { ReservationBatch }.
defineRoute({
    endpoint: 'POST /api/programs/[id]/reservations',
    authorize: 'program-reservation-staff',
    envelope: null,
    returns: ['ReservationBatch'],
    orderedView: RESERVATION_STAFF_VIEW,
});

// The previous run's roster with a verdict per person against run [id]. The
// handler reads the previous run only through [id]'s previousRunId, so a leader
// or administrator of [id] never names another run.
// Bag: { CarryOverCandidate }.
defineRoute({
    endpoint: 'GET /api/programs/[id]/carry-over',
    authorize: 'program-reservation-staff',
    envelope: 'candidates',
    returns: ['CarryOverCandidate'],
    orderedView: RESERVATION_STAFF_VIEW,
});

// Unreserve: removes a RESERVED row only; a confirmed or paid place stays on the
// leave path. No bag: the response carries no model data.
defineRoute({
    endpoint: 'DELETE /api/programs/[id]/reservations/[personId]',
    authorize: 'program-reservation-staff',
    envelope: null,
    orderedView: RESERVATION_STAFF_VIEW,
});

// Move: reserve person [personId] on run [id] and remove their reservation on the
// run the body's fromProgramId names. The caller is reservation staff on both runs.
// Bag: { ReservationBatch }, the place on run [id].
defineRoute({
    endpoint: 'POST /api/programs/[id]/reservations/[personId]/move',
    authorize: { programReservationStaff: { andProgram: { body: 'fromProgramId' } } },
    envelope: null,
    returns: ['ReservationBatch'],
    orderedView: RESERVATION_STAFF_VIEW,
});

// The runs the caller may reserve on, for the roster's "Move to…" picker: the
// runs they lead or administer, or every run for the Board and sysadmins. Any
// session is admitted; the handler narrows the rows with reservationStaffRuns
// (access-resolvers), the predicate the reservation staff gates admit by.
// Bag: { Program } rows of id, name, phase, reservationsEnabled and
// confirmationDeadline, and { ProgramReservationSetup } rows of programId and
// remindersSaved, all public; the picker lists a run only when reservationRefusal
// admits it, which needs the reminder schedule saved.
defineRoute({
    endpoint: 'GET /api/programs/reservation-staffed',
    authorize: 'authenticated',
    envelope: 'programs',
    returns: ['Program', 'ProgramReservationSetup'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// A program's administrators: the leader appoints and removes them, and the Board
// and sysadmins may too. Bag: { ProgramAdministrator } with person (Person). The
// leader sees names; the Board's view adds contact details.
const ADMINISTRATORS_VIEW: readonly OrderedViewEntry[] = [
    ['isSysadmin',        ['everyones:pii', 'public']],
    ['isBoardMember',     ['everyones:pii', 'public']],
    ['programLeadMentor', ['public']],
];
defineRoute({
    endpoint: 'GET /api/programs/[id]/administrators',
    authorize: 'program-lead-mentor',
    envelope: 'administrators',
    returns: ['ProgramAdministrator', 'Person'],
    orderedView: ADMINISTRATORS_VIEW,
});
defineRoute({
    endpoint: 'POST /api/programs/[id]/administrators',
    authorize: 'program-lead-mentor',
    envelope: 'administrator',
    returns: ['ProgramAdministrator', 'Person'],
    orderedView: ADMINISTRATORS_VIEW,
});
defineRoute({
    endpoint: 'DELETE /api/programs/[id]/administrators',
    authorize: 'program-lead-mentor',
    envelope: null,
    orderedView: ADMINISTRATORS_VIEW,
});

// The family confirms or declines a reservation: the person, if an adult, or a
// lead of their household (no Board or sysadmin admit; confirming is the family's
// enrollment). Confirm's bag is { ProgramParticipant }, the place now PENDING or
// ACTIVE; decline removes the row and returns no model data.
defineRoute({
    endpoint: 'POST /api/programs/[id]/reservations/[personId]/confirm',
    authorize: 'person-or-household-lead',
    envelope: 'participant',
    returns: ['ProgramParticipant'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});
defineRoute({
    endpoint: 'POST /api/programs/[id]/reservations/[personId]/decline',
    authorize: 'person-or-household-lead',
    envelope: null,
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// Emergency board contact sheet for the front desk. Board email + phone to
// keyholders is DELIBERATE and owner-confirmed: a keyholder on shift needs to
// reach a board member, and this is the sheet they reach for. That makes the
// 'pii' grant an operational one exactly as core.ts describes it ("routinely
// grantable to operational roles: program leads, keyholders"), not a leak.
// Declared here so the recurring audit finding on this route resolves to
// policy instead of being re-litigated each sweep — same move as
// GET /api/shop/certifications below.
//
// Written as 'keyholders:pii' (bound flag-only on Person) rather than
// 'everyones:pii' so the grant reads as what it is. Both resolve identically
// under this route's role gate; the token is the audit signal.
//
// The route's Prisma select stays tight (id/name/email/phone) as defense in
// depth: dateOfBirth and googleId are 'personal'/'pii' on Person and must
// never enter this response even for sysadmin.
defineRoute({
    endpoint: 'GET /api/safety/board-contacts',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isKeyholder'] },
    envelope: 'members',
    // Bag: { Person }.
    returns: ['Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isKeyholder',   ['keyholders:pii', 'member', 'public']],
    ],
});

// Board opens an individual membership agreement for one adult child.
// The response echoes only the obligation it just opened — the route selects
// id/kind/status and nothing else, so no person, household or Zoho field is in
// the bag to begin with. `status` is the sole internal-tier field, hence a grant
// that stops at internal with no pii/personal band: this endpoint has no reason
// to name anyone. Who currently owes an agreement is a different question, asked
// through the compliance dashboard's own entry.
defineRoute({
    endpoint: 'POST /api/membership-audit/person-agreement',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'process',
    // Bag: { OrgMembershipProcess }, no relations.
    returns: ['OrgMembershipProcess'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Board records a membership refund already made in Shopify. Board-only: a refund
// is a money decision the policy gives the board, and sysadmin has no counterpart
// there. The response echoes the application's id and new status and nothing
// else, so the grant stops at internal with no pii/personal band.
defineRoute({
    endpoint: 'POST /api/membership-ops/applications/refund',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: 'process',
    // Bag: { OrgMembershipProcess }, no relations.
    returns: ['OrgMembershipProcess'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Board's in-flight membership applications. Exposes every applicant household's
// PII (parents + children names/emails), so only isSysadmin/board may see it, and
// the field grant is explicit per role.
defineRoute({
    endpoint: 'GET /api/membership-ops/applications',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'processes',
    // Bag: { MembershipApplicationRow } with attestations (BackgroundCheckAttestation),
    // subjectPerson (Person), membership (OrgMembership → household Household →
    // householdMembers Person, leads flagged isHouseholdLead), and a person-level
    // review's requestedForHousehold (Household, same shape).
    returns: ['MembershipApplicationRow', 'BackgroundCheckAttestation', 'OrgMembership', 'Household', 'Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Each running membership year whose Shopify product families with an unpaid
// application for that year can't pay through, for the Board's error chip on the
// applications and membership settings pages. Names a year and a cause, never a
// household or person, so the grant stops at internal.
defineRoute({
    endpoint: 'GET /api/membership-ops/membership-products',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'problems',
    returns: ['MembershipProductProblem'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Board's volunteer roster: households on volunteer dues + the emails designated
// ahead of signup. Exposes household leads' addresses and the designated
// addresses (VolunteerRosterRow.email and VolunteerRosterDesignation.email are
// 'pii'), so only isSysadmin/board may see it.
//
// The grant deliberately stops short of 'personal'. The roster is standing +
// contact data — household name, lead names, one email, memberSince, the
// designations — and no personal-tier field (dateOfBirth, allergies,
// notificationSettings) belongs in it. 'internal' IS granted: a row's status
// is derived from OrgMembershipProcess.status, so a blocked or in-flight
// application is observable in the response even though the column itself
// never reaches the wire.
defineRoute({
    endpoint: 'GET /api/membership-ops/volunteer-memberships',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'rows',
    // Bag: { VolunteerRosterRow } with designations (VolunteerRosterDesignation),
    // assembled by the route from OrgMembership, Household, Person,
    // OrgMembershipProcess and VolunteerDesignation.
    returns: ['VolunteerRosterRow'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:internal', 'member', 'public']],
    ],
});

// Board downloads current members' addresses as CSV text. Board-only: the list
// is every current member's email and name. The bag is { MembersExport }, the
// CSV text (pii) and its row count, sent unwrapped. The route ships in a
// follow-up PR; until then the entry is inert.
defineRoute({
    endpoint: 'GET /api/membership-ops/members/export',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    returns: ['MembersExport'],
    orderedView: [
        ['isBoardMember', ['everyones:pii', 'everyones:internal', 'public']],
    ],
});

// The Roles screen: every person in a live household or holding a role, with
// their email, role flags, youth flag and Key Volunteer Agreement standing.
// Sysadmin and board only, the set that grants and revokes roles. 'personal'
// is granted for isYouth alone; the date of birth it is derived from never
// leaves.
defineRoute({
    endpoint: 'GET /api/roles',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'people',
    // Bag: { RoleHolder }, assembled by the route from Person, PersonRole and
    // OrgMembershipProcess.
    returns: ['RoleHolder'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Grant or revoke one person's roles, or (sysadmin only, checked in the route)
// their staging access. The target comes from the request body, so the role
// gate is the whole subject boundary. Returns the target's updated RoleHolder
// row without isYouth or the agreement standing, so no 'personal' grant.
defineRoute({
    endpoint: 'PATCH /api/roles',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'user',
    // Bag: { RoleHolder }.
    returns: ['RoleHolder'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:internal', 'member', 'public']],
    ],
});

// Board-only cleanup path for a BackgroundCheckAttestation the participant-
// merge refuses to carry forward: its collision check ("Both attested the
// same background check") means the same human reviewed
// under two Person identities. Board-only, NOT sysadmin — removing a review
// is a membership decision. No bag: the response
// is { success: true }, no model data.
defineRoute({
    endpoint: 'DELETE /api/membership-ops/bg-attestations/[id]',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    orderedView: [
        ['isBoardMember', ['public']],
    ],
});

// Board archives or unarchives a household.
// Board only, NOT sysadmin: archival is a membership decision. The bag is
// { Household }, the updated row; the view keeps id, name and archivedAt and
// drops the address and intake note, which the action's caller does not need.
defineRoute({
    endpoint: 'POST /api/membership-ops/households/[id]/archive',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: 'household',
    returns: ['Household'],
    orderedView: [
        ['isBoardMember', ['public']],
    ],
});
defineRoute({
    endpoint: 'POST /api/membership-ops/households/[id]/unarchive',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: 'household',
    returns: ['Household'],
    orderedView: [
        ['isBoardMember', ['public']],
    ],
});

// A reviewer withdraws their own approval while the review still waits on its
// second reviewer; the service enforces ownership, APPROVE-only and phase. Same
// admission band as the queue. No bag: the response is {}, no model data.
defineRoute({
    endpoint: 'POST /api/membership/reviews/undo',
    authorize: { anyRole: ['isBackgroundCheckReviewer', 'isBoardMember'] },
    envelope: null,
    orderedView: [],
});

// A reviewer or Board member dismisses a check review opened by mistake: it
// undoes a "check started" mark and decides nothing about anyone. Same
// admission band as undo; a sysadmin who is neither cannot dismiss. No bag.
defineRoute({
    endpoint: 'POST /api/membership/reviews/dismiss',
    authorize: { anyRole: ['isBackgroundCheckReviewer', 'isBoardMember'] },
    envelope: null,
    orderedView: [],
});

// The family path for marking a background check started: GET lists the rows
// the caller may mark, POST marks one and returns the refreshed rows. Any
// signed-in person is admitted; the handler narrows the subject to the caller
// and, for a household lead, the other adults of the household they lead. The
// row's `state` reaches only those two scopes, so a non-lead sibling or anyone
// else keeps personId and name alone.
const CHECK_STARTED_VIEW: readonly OrderedViewEntry[] = [
    ['authenticated', ['their_own:internal', 'led_households:internal', 'public']],
];

defineRoute({
    endpoint: 'GET /api/membership/check-started',
    authorize: 'authenticated',
    envelope: 'rows',
    returns: ['CheckStartedRow'],
    orderedView: CHECK_STARTED_VIEW,
});

defineRoute({
    endpoint: 'POST /api/membership/check-started',
    authorize: 'authenticated',
    envelope: 'rows',
    returns: ['CheckStartedRow'],
    orderedView: CHECK_STARTED_VIEW,
});

// The caller's own Key Volunteer Agreement: its status, the embedded sign URL
// (the first click creates the Zoho request) and the return-from-signing status
// pull. Each resolves the caller's own open agreement, so the grant is
// their_own; a row for anyone else keeps only its public personId.
const KEY_VOLUNTEER_SELF_VIEW: readonly OrderedViewEntry[] = [
    ['authenticated', ['their_own:internal', 'public']],
];

defineRoute({
    endpoint: 'GET /api/membership/key-volunteer',
    authorize: 'authenticated',
    envelope: null,
    returns: ['KeyVolunteerSelfStatus'],
    orderedView: KEY_VOLUNTEER_SELF_VIEW,
});

defineRoute({
    endpoint: 'POST /api/membership/key-volunteer/sign',
    authorize: 'authenticated',
    envelope: null,
    returns: ['KeyVolunteerSigning'],
    orderedView: KEY_VOLUNTEER_SELF_VIEW,
});

defineRoute({
    endpoint: 'POST /api/membership/key-volunteer/sync',
    authorize: 'authenticated',
    envelope: null,
    returns: ['KeyVolunteerSelfStatus'],
    orderedView: KEY_VOLUNTEER_SELF_VIEW,
});

// Background-check reviewers' queue. Reviewers must see applicant parents' names
// + emails (to look them up on Averity) but NOT internal/personal fields — so the
// grant is deliberately limited to pii + public. Board members are implicit
// reviewers (canReviewBackgroundChecks) and get the same limited band.
defineRoute({
    endpoint: 'GET /api/membership/reviews',
    authorize: { anyRole: ['isBackgroundCheckReviewer', 'isBoardMember'] },
    envelope: 'queue',
    // Bag: { OrgMembershipProcess } with membership (OrgMembership → household Household
    // → householdMembers Person, leads flagged isHouseholdLead) and the process's
    // attestations. Reviewers attest PER ADULT, so the card shows each lead's own
    // approval count; the route selects `subjectPersonId` alone off each attestation.
    // Widening that select is a policy decision, not a convenience: `reviewerId` is
    // public-tier and would tell reviewer B that reviewer A already signed off, which
    // the deliberate `_count`-only shape exists to prevent.
    returns: ['OrgMembershipProcess', 'OrgMembership', 'Household', 'Person', 'BackgroundCheckAttestation'],
    orderedView: [
        ['isBackgroundCheckReviewer', ['everyones:pii', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'member', 'public']],
    ],
});

// The caller's household trusted adults. Household-scoped: members/leads see
// the family context (internal — narrative safeguarding band; the family
// authored it and the renew form prefills it) + the adult's contact + the
// board's shared note (personal) + status/dates. The their_households:internal
// grant nominally also covers TrustedAdultReview.decision/decisionNote (the
// board's private notes) — those are kept out by the handler's SELECT, which
// is pinned by trustedAdultAPI.integration.test.ts ("the family sees
// familyContext + the board shared note, not internal fields"). Do not widen
// that select.
defineRoute({
    endpoint: 'GET /api/trusted-adults/mine',
    authorize: 'household-member',
    envelope: 'trustedAdults',
    // Bag: { TrustedAdult } with reviews (TrustedAdultReview).
    returns: ['TrustedAdult', 'TrustedAdultReview'],
    orderedView: [
        ['authenticated', ['their_households:pii', 'their_households:personal', 'their_households:internal', 'public']],
    ],
});

// Board's trusted-adult review queue. Full visibility incl. familyContext
// (internal — narrative band) and the board's internal decision notes.
defineRoute({
    endpoint: 'GET /api/safety/trusted-adults',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'trustedAdults',
    // Bag: { TrustedAdult } with household (Household → householdMembers Person,
    // leads flagged isHouseholdLead), trustedAdultPerson (Person), reviews (TrustedAdultReview).
    returns: ['TrustedAdult', 'Household', 'Person', 'TrustedAdultReview'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Whether the conflict-of-interest rule bars the viewer from each link in the
// board's queue, decided on the server from the viewer's own household contacts.
defineRoute({
    endpoint: 'GET /api/safety/trusted-adults/conflicts',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'conflicts',
    // Bag: { TrustedAdultViewerConflict }.
    returns: ['TrustedAdultViewerConflict'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Operational pickup view for keyholders (global) and program leads (the
// households whose kids they oversee). They get the board's shared note + the
// adult's name/contact (personal), but NOT the family's board-facing context
// or the board's internal notes (both internal — the strict narrative band
// their personal-only grants never reach). Household address is also internal,
// so the nested Household rows expose name only. The handler restricts which
// rows are returned; this view is the field-level backstop.
defineRoute({
    endpoint: 'GET /api/trusted-adults/operational',
    authorize: 'authenticated',
    envelope: 'trustedAdults',
    // Bag: { TrustedAdult } with household (Household), reviews (TrustedAdultReview).
    returns: ['TrustedAdult', 'Household', 'TrustedAdultReview'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isKeyholder',   ['keyholders:personal', 'their_program_households:personal', 'their_households:personal', 'member', 'public']],
        // Catch-all: program leads (and household members) match here. Scopes are
        // per-row, so a caller only receives 'personal' on rows where they hold
        // their_program_households (a kid in their program) or their_households.
        ['authenticated', ['their_program_households:personal', 'their_households:personal', 'public']],
    ],
});

// Board's payment-plan approval queue. Returns pending ProgramParticipant rows
// with the full participant + program nested, plus the participant's
// household/orgMembership (so the board can see CURRENT membership while
// deciding — wasOrgMemberAtApproval is only stamped on approval). Board/finance
// only, no sysadmin, and they hold everyones:* so they see every field — the win
// is the declared policy: any role later added to this view is field-stripped
// automatically. everyones:hardship is the request itself; only Board and
// finance views hold it.
defineRoute({
    endpoint: 'GET /api/finance-ops/payment-plans',
    authorize: 'finance-or-board',
    envelope: null,
    returns: ['ProgramParticipant', 'Person', 'Program', 'Household', 'OrgMembership', 'BoardSettings'],
    orderedView: [
        ['isFinance',     ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
    ],
    financeView: { records: [{ key: 'ProgramParticipant', id: ['programId', 'personId'], model: 'ProgramParticipant' }] },
});

// The payment-plan queue's Past view: approved and refused requests, one
// ProgramPaymentPlanDecision row each. Same audience and grants as the queue.
defineRoute({
    endpoint: 'GET /api/finance-ops/payment-plans/past',
    authorize: 'finance-or-board',
    envelope: null,
    returns: ['ProgramPaymentPlanDecision'],
    orderedView: [
        ['isFinance',     ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
    ],
    financeView: { records: [{ key: 'ProgramPaymentPlanDecision', id: ['programId', 'personId'], model: 'ProgramParticipant' }], query: ['page', 'archived'] },
});

// The "who is 18 as of the member-year start" roster (Membership Audit). Ships
// the CLASSIFIED INPUTS, not a verdict: dateOfBirth plus the board's year
// boundary, so the two as-of ages are derived client-side — the stripper drops
// ad-hoc computed fields, same reason GET /api/finance-ops/payment-plans ships
// startAt + boundary instead of a next-year boolean.
//
// The grant is deliberately NARROWER than the sibling audit views' everyones:*:
// this response needs exactly dateOfBirth ('personal') on top of public identity
// (name, household name, program name). No email/phone, so no ':pii'; no
// lastBackgroundCheck, so no ':internal'. A later widening has to show up here.
//
// ProgramParticipant and ProgramVolunteer ride along to mark which of these people
// have a place in a program or volunteer on one; ProgramAdministrator and
// ProgramInstance, who administers a program or leads one of its runs. Row
// EXISTENCE is the sensitive part of every edge, so admission is the real
// boundary, and this view is board/sysadmin only. The route selects only each
// edge's program.
defineRoute({
    endpoint: 'GET /api/membership-audit/turning-18',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { Person } with household (Household), programParticipants
    // (ProgramParticipant → program Program), programVolunteers
    // (ProgramVolunteer → program Program), programsLed (Program),
    // programsAdministered (ProgramAdministrator → program Program) and
    // instancesLed (ProgramInstance → program Program), plus { BoardSettings }.
    returns: ['Person', 'Household', 'ProgramParticipant', 'ProgramVolunteer', 'ProgramAdministrator', 'ProgramInstance', 'Program', 'BoardSettings'],
    orderedView: [
        ['isSysadmin',    ['everyones:personal', 'member', 'public']],
        ['isBoardMember', ['everyones:personal', 'member', 'public']],
    ],
});

// Board-only attestation history: who reviewed whose background check, when, and
// the outcome. The bag is BackgroundCheckAttestation rows with the reviewer
// (Person), the subject (Person, nullable), and the process
// (OrgMembershipProcess) carrying its own subjectPerson and household context.
// `note` and `result` on the attestation are internal-tier; `reviewer.name` is
// public. Board/sysadmin hold everyones:internal, so they see everything.
defineRoute({
    endpoint: 'GET /api/membership-audit/bg-attestations',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    returns: ['BackgroundCheckAttestation', 'OrgMembershipProcess', 'Person', 'Household'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'everyones:personal', 'member', 'public']],
        ['isBoardMember', ['everyones:internal', 'everyones:personal', 'member', 'public']],
    ],
});

// Board compliance dashboard: households out of compliance with their leads'
// phone and email, the person lists (checks due, dates of birth missing,
// disputed checks, agreements owed), position holders, checks about to lapse,
// and check dates that trace to no named person. Sysadmin and board, the set withAuth admits today.
const MEMBERSHIP_OPS_TOKENS = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/membership-audit/compliance',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { CompliancePage } with its nine lists and upcomingLapses
    // (ComplianceUpcomingLapses → people ComplianceUpcomingLapse), from
    // membershipOpsSyntheticClassifications.ts.
    returns: ['CompliancePage', 'ComplianceHousehold', 'ComplianceLead', 'CompliancePerson', 'CompliancePositionHolder', 'ComplianceUpcomingLapses', 'ComplianceUpcomingLapse', 'ComplianceBlanketStamp', 'ComplianceStampedLead', 'ComplianceMergeInherited'],
    orderedView: [
        ['isSysadmin',    MEMBERSHIP_OPS_TOKENS],
        ['isBoardMember', MEMBERSHIP_OPS_TOKENS],
    ],
});

// Household ops: the searchable household list, or with ?id= one household's
// detail (address, members with check dates and dates of birth, membership,
// signing). Sysadmin and board, the set withAuth admits today.
defineRoute({
    endpoint: 'GET /api/membership-ops/households',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { OpsHouseholdsPage } with households or household (OpsHousehold →
    // householdMembers OpsHouseholdMember → programParticipants OpsMemberEnrollment
    // → program OpsEnrollmentProgram; orgMembership OpsHouseholdMembership;
    // householdLeads OpsHouseholdLeadRef) and signing (OpsHouseholdSigning).
    returns: ['OpsHouseholdsPage', 'OpsHousehold', 'OpsHouseholdMember', 'OpsMemberEnrollment', 'OpsEnrollmentProgram', 'OpsHouseholdMembership', 'OpsHouseholdLeadRef', 'OpsHouseholdSigning'],
    orderedView: [
        ['isSysadmin',    MEMBERSHIP_OPS_TOKENS],
        ['isBoardMember', MEMBERSHIP_OPS_TOKENS],
    ],
});

// Person-merge preview: both subjects' identity fields the picker compares,
// their households, the collisions that block a merge, and the check date a
// keeper would adopt. Sysadmin and board, the set withAuth admits today.
defineRoute({
    endpoint: 'GET /api/membership-ops/people/merge/analyze',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { MergeAnalysis } with participants (MergeSubject → household
    // MergeSubjectHousehold → orgMembership, householdMembers) and collisions
    // (MergeCollision).
    returns: ['MergeAnalysis', 'MergeSubject', 'MergeSubjectHousehold', 'MergeSubjectMembership', 'MergeSubjectHouseholdMember', 'MergeCollision'],
    orderedView: [
        ['isSysadmin',    MEMBERSHIP_OPS_TOKENS],
        ['isBoardMember', MEMBERSHIP_OPS_TOKENS],
    ],
});

// The needs-to-re-sign list on the membership compliance page: households and
// adults whose membership signature this cycle is below the minimum. It sits
// with the compliance page's other lists, sysadmin-or-board. Names, versions,
// whether a request is open and its process id, which the Board's "Record paper
// signature" posts; no contact detail, as the Board follows up in person.
defineRoute({
    endpoint: 'GET /api/membership-audit/agreement-resign',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'rows',
    returns: ['AgreementResignRow'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Board's membership payment-plan approval queue. Returns PENDING_PAYMENT
// OrgMembershipProcess rows the household asked to pay by plan, with the
// membership + household and each one's open PaymentPlanRequest nested, so a
// finance view names the application. Board/finance only, no sysadmin, and they
// hold everyones:* so they see every field — the win is the declared policy: any role
// later added to this view is field-stripped automatically. everyones:hardship is
// the request itself; only Board and finance views hold it. BoardSettings carries
// orgMembershipYearBoundary alone, the year cutoff after which approval is refused.
defineRoute({
    endpoint: 'GET /api/finance-ops/membership-payment-plans',
    authorize: 'finance-or-board',
    envelope: null,
    returns: ['OrgMembershipProcess', 'PaymentPlanRequest', 'OrgMembership', 'Household', 'Person', 'BoardSettings'],
    orderedView: [
        ['isFinance',     ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
    ],
});

// The membership payment-plan queue's Past view: approved and refused requests,
// one MembershipPaymentPlanDecision row each. Same audience and grants as the queue.
defineRoute({
    endpoint: 'GET /api/finance-ops/membership-payment-plans/past',
    authorize: 'finance-or-board',
    envelope: null,
    returns: ['MembershipPaymentPlanDecision'],
    orderedView: [
        ['isFinance',     ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'everyones:hardship', 'member', 'public']],
    ],
    financeView: { records: [{ key: 'MembershipPaymentPlanDecision', id: 'processId', model: 'OrgMembershipProcess' }], query: ['page', 'archived'] },
});

// Board's unconfirmed Shopify stock screen: programs whose stock write could not
// be confirmed (lib/shopify/stock.ts parks it in Program.shopifyStockParked;
// a program can also hold a parked sum in shopifyStockUnconfirmed), and the per-program settle action
// ("Shopify has it" / "doesn't have it"). Board only: no sysadmin, no finance.
// Rows are computed, all `internal`.
defineRoute({
    endpoint: 'GET /api/finance-ops/shopify-stock',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    returns: ['UnconfirmedStockRow'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});
defineRoute({
    endpoint: 'POST /api/finance-ops/shopify-stock/[id]',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    returns: ['UnconfirmedStockSettlement'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Shop member roster (for certifying tools). Admins/board see the full row incl.
// email (pii). Certifiers only need to NAME the member they certify, so they get
// name (public) + member-tier — NOT everyones:pii, so no certifier receives
// another member's email.
defineRoute({
    endpoint: 'GET /api/shop/org-members',
    authorize: 'certifier',
    // bag-key `Person` (model driving field-strip) vs envelope `orgMembers` (camelCase JSON key) vs path `org-members` (kebab URL) — divergence intentional.
    envelope: 'orgMembers',
    returns: ['Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['certifier',     ['member', 'public']],
    ],
});

// Shop tool certifications. PUBLIC BY DESIGN — cert status is physically posted
// in the shop, so any authenticated member may read who is certified on what
// (participantId/toolId/name = public, level = member tier). Admission is
// 'authenticated' (a logged-in member; denied households fail closed at
// authenticateRequest). The route selects only {id, name} (no client needs
// email), but this policy declares participant email as staff-only: if email is
// ever added to the select, only the staff view (everyones:pii) receives it;
// certifiers and members match 'authenticated' and see name + level only. This
// makes the endpoint's public intent machine-readable, so the recurring
// IDOR-shaped audit false-positive resolves to declared policy.
defineRoute({
    endpoint: 'GET /api/shop/certifications',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { ToolStatus } with tool (Tool) and participant (Person).
    returns: ['ToolStatus', 'Tool', 'Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        // Tool levels are public by design (posted in the shop), so every signed-in caller sees them.
        ['authenticated', ['member', 'public']],
    ],
});

// Standalone (one-time) events list — admin surface.
// The handler selects only public-tier Event columns (id/name/startAt/endAt/
// description). Declared public-only ON PURPOSE: the response is exact, not
// aspirational. If the select later grows to an internal field
// (attendanceConfirmedAt/ById, postEventEmailSent) the strip fails closed and
// forces a boundary PR + CODEOWNERS review, instead of the field shipping
// silently under a pre-granted band.
defineRoute({
    endpoint: 'GET /api/events',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    // Bag: { Event } — bare-array response (envelope null + single-key bag).
    returns: ['Event'],
    orderedView: [
        ['isSysadmin',    ['public']],
        ['isBoardMember', ['public']],
    ],
});

// Facility visit log (50 at a time, all people) — admin surface. Nested person carries email
// (pii) + role flags; the admin everyones band covers them, and the near-raw
// response makes the declared view exact.
defineRoute({
    endpoint: 'GET /api/facility/visits',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'visits',
    // Bag: { Visit } with person (Person), event (Event) naming the session
    // attended, and facilityClose (FacilityClose, whose closedBy is a Person)
    // naming who closed and when.
    returns: ['Visit', 'Person', 'Event', 'FacilityClose'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// How many visits match the visit log's search, dates and view, for its pager.
// Admits the log's own readers: a count under a name search says how often that
// person came.
defineRoute({
    endpoint: 'GET /api/facility/visits/count',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    returns: ['VisitCount'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal']],
        ['isBoardMember', ['everyones:internal']],
    ],
});

// Raw badge scan log (latest 200) — admin surface. RawBadgeLog rows are
// internal/personal tier; nested person name/email for display. Near-raw
// response, so the declared everyones band is exact.
defineRoute({
    endpoint: 'GET /api/facility/badges',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'badges',
    // Bag: { RawBadgeLog } with person (Person).
    returns: ['RawBadgeLog', 'Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Server error log (latest 100) — admin surface, all internal tier.
defineRoute({
    endpoint: 'GET /api/system-status/errors',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'errors',
    returns: ['ErrorLog'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Integration error log (latest 200) — admin surface, all internal tier.
// The response key is `errors` because LinkStatusPanel reads that key.
defineRoute({
    endpoint: 'GET /api/system-status/links',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'errors',
    returns: ['IntegrationErrorLog'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Finance view log (B11) — who viewed finance records. Board only: finance
// holders are most of the people it records, and sysadmins are kept out by
// least privilege; anyRole has no sysadmin auto-admit. The log carries no
// marked field, so reading it is not itself logged.
//
// FinanceViewLog has no relation to Person, so viewer names travel as a second
// bag key of { id, name } rows, both public-tier. The handler always emits both
// keys, even empty, since a single-key bag unwraps to a bare value. No
// total/page in the body: the stripper drops non-model keys, so the handler
// over-fetches by one to signal another page.
defineRoute({
    endpoint: 'GET /api/system-status/finance-views',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    // Bag: { FinanceViewLog, Person }.
    returns: ['FinanceViewLog', 'Person'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Parked kiosk scans awaiting review (kiosk
// resilience) — the
// RawBadgeLog rows a replay parked instead of toggling (reviewReason set,
// reviewedAt still null).
//
// Same everyones band as the sibling GET /api/facility/badges, MINUS pii:
// the panel names the person and nothing more, so the route selects person
// { id, name } only (both public-tier) and there is no email/phone in the
// bag for a pii grant to cover. Narrower than the sibling ON PURPOSE —
// widening it later is a boundary PR, which is the point. 'personal' is
// required for RawBadgeLog.timestamp (the "scanned 2:14pm" the row copy is
// built on) and location; 'internal' for the row's own bookkeeping —
// reviewReason, clientEventId, personId, and the reviewedAt/reviewedBy columns.
//
// Keyholders are admitted. isOperations stays out: the attendance rule
// puts operations at aggregate only — they do not read one person's raw
// badge events. The bag is already minimized, so the keyholder grant matches
// board's band rather than growing it.
defineRoute({
    endpoint: 'GET /api/system-status/unsynced-scans',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isKeyholder'] },
    envelope: 'scans',
    // Bag: { RawBadgeLog } with person (Person).
    returns: ['RawBadgeLog', 'Person'],
    orderedView: [
        ['isSysadmin',    ['everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isKeyholder',   ['everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Dismiss one parked scan — stamps reviewedAt/reviewedBy and nothing else. No
// bag: the response is `{}`, so the grant is inert by construction and the
// entry is an admission gate only (same shape as DELETE
// /api/attendance/manual/[id]). `[id]` is a RawBadgeLog id. Deliberately NOT a
// resolver: minting a Visit from a parked scan raises an open staleness
// question, so the panel's other action is a deep link to the manual-visit
// tool, which carries its own registered grant.
defineRoute({
    endpoint: 'POST /api/system-status/unsynced-scans/[id]',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isKeyholder'] },
    envelope: null,
    orderedView: [],
});

// Retry and Retry all on the Problems list: re-runs each named stuck item's
// step and answers whether it ran. Admits the people who see System Status;
// each step's own role check runs inside the route. No error text leaves (see
// problemsSyntheticClassifications.ts), so neither view needs a personal grant.
defineRoute({
    endpoint: 'POST /api/system-status/problems/retry',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'results',
    returns: ['ProblemRetryResult'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal']],
        ['isBoardMember', ['everyones:internal']],
    ],
});

// Dismiss on the Problems list: takes each named stuck item off the list and
// answers whether it left. Admits the people who see System Status; each
// step's own role check runs inside the route. No error text leaves (see
// problemsSyntheticClassifications.ts), so neither view needs a personal grant.
defineRoute({
    endpoint: 'POST /api/system-status/problems/dismiss',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'results',
    returns: ['ProblemDismissResult'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal']],
        ['isBoardMember', ['everyones:internal']],
    ],
});

// Daily QuickBooks expense posting (stranded recovery + outbox drain), a money
// write, so it answers only to its own secret, never the shared CRON_SECRET.
// Admission gate only: the response carries no rows.
defineRoute({
    endpoint: 'GET /api/cron/qbo-posting',
    authorize: { cronSecret: 'qbo-posting' },
    envelope: null,
    orderedView: [],
});

// Kiosk readings. SystemMetricLog rows are synthesized from in-memory task
// state (`kiosk_last_seen`, `kiosk_clock_skew`), so they vanish when the task
// restarts. KioskProtocolSeen rows are stored: one per kiosk key fingerprint,
// with the scan protocol version it last spoke and when.
defineRoute({
    endpoint: 'GET /api/system-status/kiosk-heartbeat',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'heartbeat',
    returns: ['SystemMetricLog', 'KioskProtocolSeen'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:internal', 'member', 'public']],
    ],
});

// QuickBooks fault codes seen: code, kind, count, dates, last lane. No finance
// content, so sysadmins read it too, and it is not an audited read.
defineRoute({
    endpoint: 'GET /api/quickbooks/fault-codes',
    authorize: { anyRole: ['isFinance', 'isBoardMember', 'isSysadmin'] },
    envelope: 'codes',
    returns: ['QboFaultCodeSeen'],
    orderedView: [
        ['isFinance',     ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
        ['isSysadmin',    ['everyones:internal', 'public']],
    ],
});

// Volunteer designations (dues-discount allowlist; email is pii) — admin
// surface. GET is a pure findMany (create/delete live on other HTTP methods).
defineRoute({
    endpoint: 'GET /api/settings/membership/volunteer-designations',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'designations',
    returns: ['VolunteerDesignation'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// The caller's own visit history (±7-day window). their_own:personal delivers
// arrivedAt/departedAt on the caller's rows — the Visit binding keys on
// row.personId, so the route's select MUST include personId or the scope fails
// closed and the timestamps strip. Nested event name is public.
defineRoute({
    endpoint: 'GET /api/profile/visits',
    authorize: 'authenticated',
    envelope: 'visits',
    // Bag: { Visit } with event (Event).
    returns: ['Visit', 'Event'],
    orderedView: [
        ['authenticated', ['their_own:personal', 'public']],
    ],
});

// The first-sign-in question: does this adult join the household that added
// them? Only Household.name leaves, and only to the person being asked.
defineRoute({
    endpoint: 'GET /api/profile/household-question',
    authorize: 'authenticated',
    allowJoinPending: true,
    envelope: 'household',
    // Bag: { Household }.
    returns: ['Household'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// Records the answer. The bag is empty; the status tells the client the outcome.
defineRoute({
    endpoint: 'POST /api/profile/household-question',
    authorize: 'authenticated',
    allowJoinPending: true,
    envelope: null,
    returns: ['Household'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// My Household: the caller's household, its members and its membership status.
// Any session is admitted, a caller with no household included (household null);
// every sensitive field is gated to the caller's own household. A peer's
// background-check status reaches only that person and a lead of their household
// (their_own / led_households on HouseholdPeerBgStatus). A sysadmin who is not a
// lead of the household does not read it.
defineRoute({
    endpoint: 'GET /api/household',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { HouseholdPage } with household (HouseholdPageHousehold →
    // householdMembers HouseholdPeer → bgStatus HouseholdPeerBgStatus,
    // orgMembership OrgMembership).
    returns: ['HouseholdPage', 'HouseholdPageHousehold', 'HouseholdPeer', 'HouseholdPeerBgStatus', 'OrgMembership'],
    orderedView: [
        // 'member' carries HouseholdPage.boardReplyTo, the address a locked email's help names.
        ['authenticated', ['their_households:pii', 'their_households:personal', 'their_households:internal', 'their_own:internal', 'led_households:internal', 'member', 'public']],
    ],
});

// A household lead adds a member. The route refuses staff accounts, a caller
// with no household and a non-lead; the view gates the new member and the
// emergency-contact warning to the caller's own household.
defineRoute({
    endpoint: 'PATCH /api/household',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { HouseholdMemberAdded } with member (HouseholdPeer) and warning
    // (EmergencyContactWarning, or null).
    returns: ['HouseholdMemberAdded', 'HouseholdPeer', 'EmergencyContactWarning'],
    orderedView: [
        ['authenticated', ['their_households:pii', 'their_households:personal', 'their_households:internal', 'member', 'public']],
    ],
});

// A household lead says the household won't renew into the year the next
// renewal run opens (POST), or takes that back (DELETE). Any session is
// admitted; the service refuses anyone but a lead of an active household. Each
// returns the household's OrgMembership under GET /api/household's view, minus
// the peer background-check status scopes.
const NOT_RENEWING_VIEW: readonly OrderedViewEntry[] = [
    ['authenticated', ['their_households:pii', 'their_households:personal', 'their_households:internal', 'member', 'public']],
];

defineRoute({
    endpoint: 'POST /api/membership/not-renewing',
    authorize: 'authenticated',
    envelope: null,
    returns: ['OrgMembership'],
    orderedView: NOT_RENEWING_VIEW,
});

defineRoute({
    endpoint: 'DELETE /api/membership/not-renewing',
    authorize: 'authenticated',
    envelope: null,
    returns: ['OrgMembership'],
    orderedView: NOT_RENEWING_VIEW,
});

// The membership fee, checkout link and finance contact for the caller's own
// household. A household lead only: no sysadmin or board member who isn't one.
// Every admitted caller is a lead, so the view is 'authenticated'; the row is
// the caller's own household's, and the route takes no household id.
defineRoute({
    endpoint: 'GET /api/membership/payment',
    authorize: 'household-lead-only',
    envelope: null,
    returns: ['MembershipPaymentLink'],
    orderedView: [
        ['authenticated', ['everyones:internal', 'public']],
    ],
});

// A family asks for a scholarship or payment plan on its application awaiting
// payment. Only a lead of that application's household, named by the body's
// processId: no sysadmin or board member who isn't one.
defineRoute({
    endpoint: 'POST /api/membership/request-payment-plan',
    authorize: { householdLeadOnly: { application: { body: 'processId' } } },
    envelope: null,
    returns: ['PaymentPlanRequestResult'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// App-localization singleton (timezone/locale) — sysadmin-only surface,
// wholly public-tier data; the gate is about who may see admin settings
// screens, not the fields. Declared public-only ON PURPOSE: AppSettings is the
// natural home for a future integration key / webhook secret, and a public-only
// view makes that field fail closed (forcing a boundary PR) instead of shipping
// to sysadmin through an entry nobody revisited.
defineRoute({
    endpoint: 'GET /api/admin/settings/localization',
    authorize: { anyRole: ['isSysadmin'] },
    envelope: 'settings',
    // Bag: { AppSettings } (singleton row).
    returns: ['AppSettings'],
    orderedView: [
        ['isSysadmin', ['public']],
    ],
});

// Email identity settings (From/Reply-To and the group addresses) — admin surface.
// BoardSettings singleton, narrow select in the handler.
defineRoute({
    endpoint: 'GET /api/settings/email',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'settings',
    returns: ['BoardSettings'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// The org registry row's name, which the donor letter states while no name is
// set on Settings → Email.
defineRoute({
    endpoint: 'GET /api/settings/email/org-name',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'org',
    returns: ['Org'],
    orderedView: [
        ['isSysadmin',    ['public']],
        ['isBoardMember', ['public']],
    ],
});

// Membership settings singleton (dues, year boundary, Shopify variant ids —
// internal tier) and the per-year variant rows — admin surface, full rows.
defineRoute({
    endpoint: 'GET /api/settings/membership',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'settings',
    returns: ['BoardSettings', 'MembershipYearVariant'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
        ['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'member', 'public']],
    ],
});

// Adopted versions of the membership agreement and the Key Volunteer Agreement.
// The list is the settings card's: membership settings is sysadmin-or-board, and
// a sysadmin places each file. Adoption is the Board's alone: the agreements are
// Board documents. A preview and a confirmed adoption share the response. No
// person leaves.
defineRoute({
    endpoint: 'GET /api/settings/membership/agreement-versions',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'versions',
    returns: ['AgreementVersion'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

defineRoute({
    endpoint: 'POST /api/settings/membership/agreement-versions',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    // Bag: { AgreementVersionAdoption } with its version (AgreementVersion).
    returns: ['AgreementVersionAdoption', 'AgreementVersion'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// The Board's raises of an agreement's minimum version without a new file.
// The list is the settings card's, sysadmin-or-board as the version list; the
// raise is the Board's alone, as adoption is. No person leaves.
defineRoute({
    endpoint: 'GET /api/settings/membership/agreement-minimum',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'changes',
    returns: ['AgreementMinimumChangeRow'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

defineRoute({
    endpoint: 'POST /api/settings/membership/agreement-minimum',
    authorize: { anyRole: ['isBoardMember'] },
    envelope: null,
    // Bag: { AgreementMinimumRaise } with its change (AgreementMinimumChangeRow).
    returns: ['AgreementMinimumRaise', 'AgreementMinimumChangeRow'],
    orderedView: [
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Email Templates tab: the Board's saved subject/body overrides. The list
// returns every saved row; a key with no row sends its registry default.
// Subject, body and the saver's Person id are internal; no person record leaves.
defineRoute({
    endpoint: 'GET /api/settings/templates',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'templates',
    returns: ['EmailTemplate'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Save one key's subject/body after token validation; `[key]` is a registry key.
// Returns the saved row, or null once a blank save removes it.
defineRoute({
    endpoint: 'PUT /api/settings/templates/[key]',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'template',
    returns: ['EmailTemplate'],
    orderedView: [
        ['isSysadmin',    ['everyones:internal', 'public']],
        ['isBoardMember', ['everyones:internal', 'public']],
    ],
});

// Send the editor's unsaved subject/body, filled from the key's sample values,
// to the caller's own address. Admission gate only: the response carries no rows.
defineRoute({
    endpoint: 'POST /api/settings/templates/[key]/test-send',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: null,
    orderedView: [],
});

// Attendance trends: per-period counts and hours, no person or visit row.
// Sysadmin, board and operations, the set withAuth admits today; operations'
// reach into attendance is aggregate, and this is that aggregate.
const FACILITY_TRENDS_TOKENS = ['everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/facility/trends',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isOperations'] },
    envelope: null,
    // Bag: { FacilityTrends } with buckets and totals (FacilityTrendBucket).
    returns: ['FacilityTrends', 'FacilityTrendBucket'],
    orderedView: [
        ['isSysadmin',    FACILITY_TRENDS_TOKENS],
        ['isBoardMember', FACILITY_TRENDS_TOKENS],
        ['isOperations',  FACILITY_TRENDS_TOKENS],
    ],
});

// Front-desk emergency contact sheet: every household with a member, its
// emergency contacts, its leads' phone and email, and who is in the building.
// Keyholders read it on shift, so they hold the same grant as the board:
// contacts are `personal`, lead phone and email `pii`, the kiosk link and a
// contact's `invalid` flag `internal`.
const SAFETY_CONTACTS_TOKENS = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/safety/emergency-contacts',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isKeyholder'] },
    envelope: null,
    // Bag: { SafetyContactSheet } with households (SafetyContactHousehold →
    // emergencyContacts SafetyEmergencyContact, householdMembers
    // SafetyHouseholdMember, leads HouseholdContactPerson) and building (BuildingLink).
    returns: ['SafetyContactSheet', 'SafetyContactHousehold', 'SafetyEmergencyContact', 'SafetyHouseholdMember', 'HouseholdContactPerson', 'BuildingLink'],
    orderedView: [
        ['isSysadmin',    SAFETY_CONTACTS_TOKENS],
        ['isBoardMember', SAFETY_CONTACTS_TOKENS],
        ['isKeyholder',   SAFETY_CONTACTS_TOKENS],
    ],
});

// Membership audit: households with no valid emergency contact, with the
// phone and email of the leads the board chases (`pii`), and why each contact
// on file isn't valid: its name and missing phone are `personal`, the household
// member it matches `internal`. Sysadmin and board.
const MISSING_CONTACT_TOKENS = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/membership-audit/households-missing-contact',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'households',
    // Bag: { MissingContactHousehold } with leads (HouseholdContactPerson) and
    // contacts (MissingContactReason).
    returns: ['MissingContactHousehold', 'HouseholdContactPerson', 'MissingContactReason'],
    orderedView: [
        ['isSysadmin',    MISSING_CONTACT_TOKENS],
        ['isBoardMember', MISSING_CONTACT_TOKENS],
    ],
});

// Membership audit: households no lead has claimed, or with no lead, and the
// email of each member who has one. Sysadmin and board.
defineRoute({
    endpoint: 'GET /api/membership-audit/unclaimed-households',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember'] },
    envelope: 'households',
    // Bag: { UnclaimedHousehold } with members (HouseholdContactPerson).
    returns: ['UnclaimedHousehold', 'HouseholdContactPerson'],
    orderedView: [
        ['isSysadmin',    ['everyones:pii', 'public']],
        ['isBoardMember', ['everyones:pii', 'public']],
    ],
});

// The login-time renewal banner: whether the caller's household has a renewal
// awaiting confirmation, when it is due and whether the household said it
// won't renew. Any session is admitted and the handler reads only the caller's
// own household. Renewal is lead-driven, so only a lead's view reaches the
// `internal` flags; anyone else keeps `public` alone, and the clients read a
// missing `renewalDue` as false.
defineRoute({
    endpoint: 'GET /api/membership/renewal-status',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { RenewalStatus }.
    returns: ['RenewalStatus'],
    orderedView: [
        ['householdLead', ['everyones:internal', 'public']],
        ['authenticated', ['public']],
    ],
});

// The caller's household emergency contacts, for the lead who manages them.
// Any session is admitted; the handler answers only a lead of the caller's
// household (leadHousehold). The view matches that: a lead sees their own
// household's contacts, and anyone else, a sysadmin who is not a lead included,
// is granted nothing, so every row reads as absent.
defineRoute({
    endpoint: 'GET /api/household/emergency-contacts',
    authorize: 'authenticated',
    envelope: 'contacts',
    // Bag: { LeadEmergencyContact }.
    returns: ['LeadEmergencyContact'],
    orderedView: [
        ['householdLead', ['their_households:personal', 'their_households:internal', 'public']],
    ],
});

// The household attendance page: the visits of the caller's household in a
// two-week window. Any session is admitted. Arrival and departure times reach
// the visitor themself and a lead of their household (Visit's their_own and
// led_households), the grant PATCH /api/attendance/manual/[id] holds.
defineRoute({
    endpoint: 'GET /api/household/visits',
    authorize: 'authenticated',
    envelope: 'visits',
    // Bag: { Visit } with person (Person) and event (Event).
    returns: ['Visit', 'Person', 'Event'],
    orderedView: [
        ['authenticated', ['their_own:personal', 'led_households:personal', 'public']],
    ],
});

// The staff people directory and the lead-mentor and badge pickers: every
// live person, with contact details, role flags and household. Sysadmin,
// board and operations, the set withAuth admits today. Operations holds the
// contacts view: names, contact details, role pills and the badge year, and
// no date of birth, age declaration, background-check date or anything else
// `internal`.
const PEOPLE_SEARCH_ADMIN_TOKENS = ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/people/search',
    authorize: { anyRole: ['isSysadmin', 'isBoardMember', 'isOperations'] },
    envelope: null,
    // Bag: { PeopleSearchPage } with people (PeopleSearchPerson → household
    // PeopleSearchHousehold → householdMembers PeopleSearchHouseholdMember,
    // orgMembership OrgMembership), or { PeopleRosterYears } for roster=years.
    returns: ['PeopleSearchPage', 'PeopleSearchPerson', 'PeopleSearchHousehold', 'PeopleSearchHouseholdMember', 'OrgMembership', 'PeopleRosterYears'],
    orderedView: [
        ['isSysadmin',    PEOPLE_SEARCH_ADMIN_TOKENS],
        ['isBoardMember', PEOPLE_SEARCH_ADMIN_TOKENS],
        ['isOperations',  ['everyones:pii', 'public']],
    ],
});

// The onboarding gate: whether the caller still owes a phone number or, as a
// lead, an emergency contact. Any session is admitted and the handler reads
// only the caller's own record and household.
defineRoute({
    endpoint: 'GET /api/profile/onboarding-status',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { OnboardingStatus }.
    returns: ['OnboardingStatus'],
    orderedView: [
        ['authenticated', ['their_own:pii', 'their_own:personal', 'public']],
    ],
});

// The membership intake state (lib/membership/intake.ts getIntakeState): the
// program first-time intake and the membership application page read the same
// shape. Any session is admitted and the handler reads only the caller and
// their own household. The caller's own state, agreement and check reach the
// caller (their_own); the household's name, address, application status and
// re-sign reach every member (their_households). Only a household lead's view carries
// the emergency contact, the payment-plan flag and each member's email, date
// of birth, age declaration and allergies; a sysadmin gets no lead rights. The
// payment-plan flag is marked; the page is always the caller's own, so no view
// of it is logged.
const INTAKE_MEMBER_TOKENS = [
    'their_own:personal', 'their_own:internal',
    'their_households:pii', 'their_households:internal',
    'public',
] as const;
const INTAKE_LEAD_TOKENS = [
    ...INTAKE_MEMBER_TOKENS,
    'their_households:personal', 'their_households:hardship',
    'led_households:pii', 'led_households:personal', 'led_households:internal',
] as const;
const INTAKE_STATE_VIEW: readonly OrderedViewEntry[] = [
    ['householdLead', INTAKE_LEAD_TOKENS],
    ['authenticated', INTAKE_MEMBER_TOKENS],
];
// Bag: { IntakeState } with household (IntakeHousehold), primaryParent,
// secondaryParent and children (IntakeMember), process (IntakeProcess),
// external (IntakeExternal), personAgreement (IntakePersonAgreement),
// householdResign (IntakeHouseholdResign) and ownBackgroundCheck
// (IntakeOwnBackgroundCheck).
const INTAKE_STATE_RETURNS = [
    'IntakeState', 'IntakeHousehold', 'IntakeMember', 'IntakeProcess',
    'IntakeExternal', 'IntakePersonAgreement', 'IntakeHouseholdResign',
    'IntakeOwnBackgroundCheck',
] as const;

defineRoute({
    endpoint: 'GET /api/household/intake',
    authorize: 'authenticated',
    envelope: null,
    returns: INTAKE_STATE_RETURNS,
    orderedView: INTAKE_STATE_VIEW,
    financeView: { records: [{ key: 'IntakeState', id: 'process.id', model: 'OrgMembershipProcess' }] },
});

defineRoute({
    endpoint: 'GET /api/membership',
    authorize: 'authenticated',
    envelope: null,
    returns: INTAKE_STATE_RETURNS,
    orderedView: INTAKE_STATE_VIEW,
    financeView: { records: [{ key: 'IntakeState', id: 'process.id', model: 'OrgMembershipProcess' }] },
});

// A program lead's overlapping-visit conflicts. Any session is admitted and
// the handler returns only clusters anchored to an event the caller leads, []
// for anyone else. A cluster's sibling visit carries no person key and often no
// event, so no scope binds it: the visit times ride everyones:personal and the
// handler's lead filter is the only row guard.
defineRoute({
    endpoint: 'GET /api/my-programs/conflicts',
    authorize: 'authenticated',
    envelope: 'conflicts',
    // Bag: { AttendanceConflict } with visits (ConflictVisit).
    returns: ['AttendanceConflict', 'ConflictVisit'],
    orderedView: [
        ['authenticated', ['everyones:personal', 'public']],
    ],
});

// The caller's enrollments, or a household lead's household's. Any session is
// admitted; the handler reads only the caller or the members of the household
// they lead. The view grants the payment-plan flag to any lead on their own
// household's rows; the handler ships it only to a lead who is a known adult
// (seesHouseholdPaymentStatus), which no role here can express.
defineRoute({
    endpoint: 'GET /api/programs/mine',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { MyProgramEnrollment } with person (ActivityPerson), program (ActivityProgram).
    returns: ['MyProgramEnrollment', 'ActivityPerson', 'ActivityProgram'],
    orderedView: [
        ['householdLead', ['led_households:hardship', 'public']],
        ['authenticated', ['public']],
    ],
});

// The caller's upcoming sessions, one row per participant: the caller, or each
// member of the household a lead leads. Any session is admitted and the handler
// reads only those people. Every field is public.
defineRoute({
    endpoint: 'GET /api/events/mine',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { MyEventRow } with program (ActivityProgram), participant (ActivityPerson).
    returns: ['MyEventRow', 'ActivityProgram', 'ActivityPerson'],
    orderedView: [
        ['authenticated', ['public']],
    ],
});

// The in-app red-dot counts. Any session is admitted and every session gets
// every count field, so the response keeps one shape; the handler zeroes each
// count the caller's roles don't reach and is the only guard on the values.
const NOTIFICATION_TOKENS = ['everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/notifications',
    authorize: 'authenticated',
    envelope: null,
    // Bag: { Notifications } with membership (MembershipNotificationCounts),
    // emergencyContacts (EmergencyContactNotificationCounts).
    returns: ['Notifications', 'MembershipNotificationCounts', 'EmergencyContactNotificationCounts'],
    orderedView: [
        ['authenticated', NOTIFICATION_TOKENS],
    ],
});

// The outreach send panel: the in-flight send and the last completed one, with
// per-status item counts. Board, sysadmin and operations, the set withAuth
// admits today.
const OUTREACH_STATUS_TOKENS = ['everyones:internal', 'public'] as const;

defineRoute({
    endpoint: 'GET /api/outreach/status',
    authorize: { anyRole: ['isBoardMember', 'isSysadmin', 'isOperations'] },
    envelope: null,
    // Bag: { OutreachStatus } with inFlight and lastCompleted (OutreachSend →
    // counts OutreachSendCounts).
    returns: ['OutreachStatus', 'OutreachSend', 'OutreachSendCounts'],
    orderedView: [
        ['isBoardMember', OUTREACH_STATUS_TOKENS],
        ['isSysadmin',    OUTREACH_STATUS_TOKENS],
        ['isOperations',  OUTREACH_STATUS_TOKENS],
    ],
});

// ─── Outbound surfaces ─────────────────────────────────────────────────────
// A surface's tiers are enforced only for a caller that goes through
// outboundCall(), and an entry's comment says when that is so. Every other
// entry is an inventory, not a guarantee: its tiers state what the code sends
// today, and changing them changes nothing on the wire.

// src/lib/shopify/ surfaces → <SHOPIFY_STORE_DOMAIN> Admin API. Every caller of
// these write surfaces goes through outboundCall(); each entry names its callers.

defineOutbound({
    surface: 'shopify.product.create',
    // src/lib/shopify/products.ts: the public and reserved-seat product creates.
    // Program name, nonOrgMemberPriceCents and maxParticipants ('public'), plus a
    // handle built from the program's id and name.
    // Enforced: createShopifySingleVariantProgram and createClaimantProduct
    // (src/lib/shopify/products.ts) build the product request inside outboundCall(),
    // so the Program fields are stripped to these tiers.
    tiers: ['public'],
});

defineOutbound({
    surface: 'shopify.product.update',
    // src/lib/shopify/products.ts (unlist the reserved-seat product) and
    // src/lib/shopify/stock.ts (variant price sync, product off sale). Program
    // shopifyProductId / claimantShopifyProductId, shopifyVariantId /
    // claimantShopifyVariantId and nonOrgMemberPriceCents ('public').
    // Enforced: createClaimantProduct (src/lib/shopify/products.ts) and
    // syncProgramPrice and setProgramProductOffSale (src/lib/shopify/stock.ts)
    // build their requests inside outboundCall(), so the Program fields are
    // stripped to these tiers.
    tiers: ['public'],
});

defineOutbound({
    surface: 'shopify.inventory.activate',
    // src/lib/shopify/stock.ts inventoryActivate. Program id ('public') inside the
    // idempotency key, plus Shopify's own inventory item and location ids.
    // Enforced: drainStock (src/lib/shopify/stock.ts) builds the activate request
    // inside outboundCall(), so the Program id is stripped to these tiers.
    tiers: ['public'],
});

defineOutbound({
    surface: 'shopify.inventory.adjust',
    // src/lib/shopify/stock.ts inventoryAdjustQuantities. The bag carries the whole
    // Program.shopifyStockPendingWrite ('internal', a JSON string). The request takes
    // from it the idempotency key (program id and stock reason), the delta (a seat
    // count taken from shopifyStockCarry) and Shopify's inventory item and location
    // ids; its reason, owedPart and sentAt are not sent.
    // Enforced: sendStockWrite (src/lib/shopify/stock.ts) builds the adjust request
    // inside outboundCall() from the stripped pending write, so it is stripped to
    // these tiers.
    tiers: ['public', 'internal'],
});

defineOutbound({
    surface: 'shopify.discount.create',
    // src/lib/shopify/discounts.ts discountCodeBasicCreate. Program id and checkout
    // variant id, Household id ('public') in the code's prefix, and the member
    // discount (the gap between the two 'public' prices).
    // Enforced: mintMemberDiscountCode (src/lib/shopify/discounts.ts) builds the
    // discount request inside outboundCall(), so the Program and Household fields
    // are stripped to these tiers.
    tiers: ['public'],
});

defineOutbound({
    surface: 'email.admin-notify',
    // Email address is 'pii' tier; the address is the entire payload here.
    tiers: ['public', 'pii'],
});

// packages/* and *-function surfaces. These callers use fetch or an SDK
// directly, not outboundCall(), except where an entry says otherwise.
// check-route-coverage confines each surface to the files PACKAGE_EGRESS_FILES
// (egressAllowlist.ts) maps to it, and only for a host it can see in a literal
// or SDK import.

defineOutbound({
    surface: 'quickbooks.query',
    // packages/quickbooks/src/client.ts → (sandbox-)quickbooks.api.intuit.com.
    // Query literals: date windows, QBO ids, and account/class names ('public').
    // Vendor/Customer name lookups are quickbooks.vendor. Never an email, address or phone.
    tiers: ['public'],
});

defineOutbound({
    surface: 'quickbooks.create',
    // packages/quickbooks/src/client.ts → (sandbox-)quickbooks.api.intuit.com.
    // Purchase/Bill/Deposit only: amounts, dates, account/class/vendor ids, line
    // descriptions and memos ('internal'; memos may name a program participant,
    // accepted by the owner).
    // Enforced for one caller: packages/expense's poster builds its Purchase/Bill
    // inside outboundCall() (the expense `outbound` port, bound in
    // lib/expense/configure.ts), so its rows are stripped to these tiers. The
    // income and bulk-donation (Benevity) posters still call directly; for them
    // this entry is inventory.
    tiers: ['public', 'internal'],
});

defineOutbound({
    surface: 'quickbooks.vendor',
    // packages/quickbooks/src/client.ts → (sandbox-)quickbooks.api.intuit.com.
    // Vendor create and Vendor/Customer lookup carry the vendor display name only
    // ('public'). Never an email, address or phone.
    tiers: ['public'],
});

defineOutbound({
    surface: 'quickbooks.oauth',
    // packages/quickbooks/src/oauth.ts → oauth.platform.intuit.com. The app's client
    // credentials, an authorization code or a refresh token; no model data.
    tiers: [],
});

defineOutbound({
    surface: 'shopify.admin-read',
    // packages/s-ingest-core/src/config.ts builds the Admin GraphQL endpoint that
    // s-read-function calls. Read-only bulk/order queries and cursors; no model data.
    tiers: [],
});

defineOutbound({
    surface: 'shopify.oauth',
    // s-read-function/src/shopify/token.ts → <shop>.myshopify.com/admin/oauth/access_token.
    // The app's client credentials for a client-credentials grant; no model data.
    tiers: [],
});

defineOutbound({
    surface: 'anthropic.receipt-ocr',
    // packages/receipt/src/lib/ocr.ts → api.anthropic.com via @anthropic-ai/sdk.
    // The receipt file's bytes (Receipt.fileBlob, 'pii'): a receipt can show a
    // purchaser's name, address and partial card number. Bytes only, never a URL.
    tiers: ['pii'],
});

defineOutbound({
    surface: 'gmail.read',
    // packages/receipt/src/lib/gmail.ts → gmail.googleapis.com. Read-only by intent:
    // the token comes from gmail-refresher-function, whose consent CLI refuses any
    // scope but gmail.readonly. The app does not check the scope at runtime.
    // History, profile, list and get requests only: the stored history ID ('internal'),
    // a date-window query string and message ids. Mail read back is tiered by the
    // receipt models that store it.
    // createGmailProbe, used only by the vendor live checks (packages/receipt/live/),
    // also lists label ids and sends one label change naming no label, which a
    // gmail.readonly token is refused and which changes nothing if allowed. Its token
    // check goes to oauth2.googleapis.com under gmail.oauth.
    tiers: ['internal'],
});

defineOutbound({
    surface: 'gmail.oauth',
    // gmail-refresher-function/src/oauth.ts → accounts.google.com, oauth2.googleapis.com;
    // packages/receipt/src/lib/gmail.ts → oauth2.googleapis.com/tokeninfo (the vendor
    // live checks' scope check: an access token only).
    // The app's client credentials, an authorization code or a refresh token; no model
    // data. The consent URL also carries the mailbox address as login_hint: the org's
    // own mailbox, named by the operator running consent, not a model field, so no tier.
    tiers: [],
});

defineOutbound({
    surface: 'google.directory.group-members',
    // packages/google-workspace/src/client.ts → admin.googleapis.com Directory API,
    // groups/{groupKey}/members list, insert and delete. The group address and each
    // member's email address ('pii'); no names, ages or other model data.
    tiers: ['public', 'pii'],
});

defineOutbound({
    surface: 'google.oauth',
    // packages/google-workspace/src/client.ts → oauth2.googleapis.com/token. The app's
    // client credentials and a refresh token; no model data.
    tiers: [],
});
