/**
 * Non-Prisma response models the caller's own activity reads ship through
 * handler() (the catalogSyntheticClassifications.ts pattern). They keep each
 * route's wire shape and list only the fields that leave.
 *
 * AttendanceConflict — GET /api/my-programs/conflicts: one overlapping-visit
 * cluster in a program the caller leads. participantId and eventId are the
 * `public` Visit.personId and Event.id; the two names are the `public`
 * Person.name and Event.name. Its `visits` are ConflictVisit rows.
 *
 * ConflictVisit — one visit in a conflict cluster: Visit's id, its `personal`
 * arrivedAt and departedAt, and its `public` arrivedVia, departedVia and
 * associatedEventId. It carries no person key, and a cluster's sibling visit
 * often has no event, so no scope can bind it.
 *
 * MyProgramEnrollment — GET /api/programs/mine: an enrollment of the caller or,
 * for a household lead, of a member of their household. ProgramParticipant's
 * `public` programId, personId and status and its `hardship`
 * isPaymentPlanRequested; `person` is an ActivityPerson and `program` an
 * ActivityProgram. The flag mirrors a finance-marked column but is not marked
 * here: it reaches a lead on their own household's rows only, which is an
 * own-record read, not a staff finance view.
 *
 * MyEventRow — GET /api/events/mine: one upcoming session for one participant
 * (the caller or a member of the household they lead). Event's `public` id,
 * name, description, startAt and endAt; `rsvp` is RSVP's `public` status;
 * `isVolunteer` says whether that participant is a Program Volunteer (the
 * existence of a ProgramVolunteer row); `isProgramLeader`, and its old name
 * `isLead`, whether they are the Program Leader (Program's `public`
 * leadMentorId). `program` is an ActivityProgram and `participant` an
 * ActivityPerson.
 *
 * ActivityPerson — the person a row belongs to: Person's `public` id and name.
 *
 * ActivityProgram — the program a row belongs to: Program's `public` id, name,
 * startAt and endAt. A row carries only the fields its route selects.
 *
 * Hand-authored, not generated: this describes an API response, not a table.
 * This is a security-boundary artifact — changes ship in a boundary PR.
 */
export const classifications = {
  AttendanceConflict: {
    participantId: "public",
    participantName: "public",
    eventId: "public",
    eventName: "public",
  },
  ConflictVisit: {
    id: "public",
    arrivedAt: "personal",
    departedAt: "personal",
    arrivedVia: "public",
    departedVia: "public",
    associatedEventId: "public",
  },
  MyProgramEnrollment: {
    programId: "public",
    personId: "public",
    status: "public",
    isPaymentPlanRequested: "hardship",
  },
  MyEventRow: {
    id: "public",
    name: "public",
    description: "public",
    startAt: "public",
    endAt: "public",
    rsvp: "public",
    isVolunteer: "public",
    isLead: "public",
    isProgramLeader: "public",
  },
  ActivityPerson: {
    id: "public",
    name: "public",
  },
  ActivityProgram: {
    id: "public",
    name: "public",
    startAt: "public",
    endAt: "public",
  },
} as const;

export const relations = {
  AttendanceConflict: {
    visits: { model: "ConflictVisit", isList: true },
  },
  MyProgramEnrollment: {
    person: { model: "ActivityPerson", isList: false },
    program: { model: "ActivityProgram", isList: false },
  },
  MyEventRow: {
    program: { model: "ActivityProgram", isList: false },
    participant: { model: "ActivityPerson", isList: false },
  },
} as const;

// Finance marks: the fields whose presence in a response makes it a logged finance view.
export const marks = {} as const;
