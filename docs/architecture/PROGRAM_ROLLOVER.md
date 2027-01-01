# Program rollover and reservations

How one run of a program leads to the next, and how a program leader keeps a
place for a returning participant until the family confirms it. Paths are under
`checkin-app/src/` unless they start with `docs/`.

---

## 1. A chain of runs

Each run is its own `Program` row, with its own price, dates, capacity and
roster. A run records the run it follows:

```prisma
previousRunId          Int?      @unique   // → Program.id; a run has at most one successor
ongoing                Boolean   @default(false)  // a next run is expected
ongoingReminderSentAt  DateTime?                  // last "no next run" reminder to the Board and leader
```

Segments and years form one chain, and carry-over draws on the previous run's
roster only:

```
Fall Training 2026 → Competition 2026 → Championships 2026 → Summer 2026 → Fall Training 2027 → …
```

Segments in one year need distinct names. A program never splits: a run has at
most one successor, and a program running several parallel teams has one chain
per team. The rollover does not use the instance tier (`ProgramInstance`).

**Ongoing.** Links alone cannot tell a program finished for good from one whose
next run is not created yet, so the Board marks a run **ongoing** when a next run
is expected. Only the Board and sysadmins set it. "Start next run" copies it.

## 2. Starting the next run

"Start next run" (`POST api/programs/[id]/next-run`, Board and sysadmins;
`lib/programs/nextRun.ts`) creates the next `Program` and its link in one
transaction. The form takes the new run's dates and price the way the
new-program form does: a "Free" checkbox, or the member and non-member prices.

| Copied | Not copied | Reset |
|---|---|---|
| name, age band, `orgMemberOnly`, `publiclyVisible`, `maxParticipants`, `announceOnOpen`, `reservationsEnabled`, `ongoing`, `confirmationReminderDays`, the four Google group addresses (`participantsGoogleGroupEmail`, `parentsGoogleGroupEmail`, `mentorsGoogleGroupEmail`, `externalGoogleGroupEmail`) | prices (the form sets them), Shopify ids and every stock and sale-sweep column, `offSaleAt`, `confirmationDeadline` | `phase = PLANNING`, `enrollmentStatus = CLOSED`, dates and `appliesToYear` from the form, `announcedAt`, `ongoingReminderSentAt`, `confirmationRemindersSetAt` |
| program leader, program administrators, core and ordinary volunteers, as they stand | a volunteer or administrator whose household is archived | a core volunteer who is not now a known adult is copied as an ordinary volunteer |

The copy reports what it left out or changed to whoever ran it.

The next run is refused when its program leader has never signed in or has an
unanswered household question: leading a new run is a newly given position of
trust (`assertMayTakePosition`). Name another leader on the run first.

**Staff background checks are audited, never enforced by removal.** A lapsed
check removes nobody from the copy. The Board's compliance dashboard lists every
check-obligated adult without a fresh check (program administrators included,
through `bgObligatedWhere`), with every program they staff and their role on it.
That list is the Board's. A run's program leader sees a "check lapsed" badge
beside each of that run's volunteers and administrators whose check has lapsed,
and nothing more: no dates, no result.

## 3. Reservation settings

```prisma
reservationsEnabled         Boolean   @default(false)  // Board: places may be reserved
confirmationDeadline        DateTime? @db.Date         // one date for every reservation on the run
confirmationReminderDays    Int[]     @default([])     // leader: days before the deadline to remind
confirmationRemindersSetAt  DateTime?                  // leader saved a schedule; null = not yet
confirmationRemindersSent   Int[]     @default([])     // days-before already reminded
```

| Setting | Who sets it |
|---|---|
| `reservationsEnabled`, `confirmationDeadline`, `ongoing` | Board, sysadmin |
| `confirmationReminderDays` | the run's program leader; Board, sysadmin |

The rules, in `lib/programs/reservationRules.ts` and `lib/programs/update.ts`:

- A place may be reserved only with the switch on, a deadline in the future and
  a saved reminder schedule. A schedule has at least one day.
- A run with reservations on cannot open for enrollment or go on sale until its
  schedule is saved: the open path and the Shopify sync refuse with "Set the
  confirmation reminders first." "Start next run" copies the schedule but not
  `confirmationRemindersSetAt`, so the leader saves it again.
- The switch cannot be turned off while the run holds a `RESERVED` row.
- Outstanding reservations run to whatever the current deadline is. Moving the
  deadline, or changing the schedule, resets `confirmationRemindersSent` to the
  scheduled days whose reminder day is earlier than today under the new
  settings, so reminders count back from the new date and a day already past is
  not sent late. A reminder day that is today still sends that night. A schedule
  change that keeps the deadline also keeps every day already sent that stays in
  the schedule.
- A deadline edit warns before saving, and the editor confirms or cancels: a
  deadline moved to today or earlier releases the unconfirmed places tonight,
  and a scheduled reminder whose day has already passed under the new deadline
  will not be sent.
- Free runs take reservations like priced ones.

## 4. Reserving

A reservation is a `ProgramParticipant` with status `RESERVED`, plus who made it
(`reservedById`, `reservedAt`). It holds a seat and owes nothing: capacity counts
every status but `WITHDRAWN`, so a reservation counts under the same program
lock as any claim. `PENDING` means owed, so the unpaid chase, checkout and
payment views never see a reservation. Every reader of `status` handles
`RESERVED`; `lib/programs/enrollmentState.ts` checks its status union against
the enum at compile time.

A reserved person is on the roster, marked reserved. They may check in at the
kiosk for the program's sessions and sign up for sessions.

**Who reserves.** The run's program leader (their own household included), its
program administrators, the Board and sysadmins. Program administrators
(`ProgramAdministrator`, one row per program and person) may reserve, carry over
and unreserve on their program and nothing else. They meet a leader's
requirements (at least 23, a member, background check passed), checked at
appointment by the leader-eligibility code. The program leader, the Board and
sysadmins appoint and remove them. An administrator sees the previous and
current rosters with reserved, confirmed and paid/unpaid marks and household
contact details, never how anyone pays. They work from the program's own page,
`/program-ops/programs/[id]`, which shows them its Roster and Reservations tabs.

**What the reserve path checks.** The run's age check (age at the run's start)
and the capacity lock. The household's own checks (emergency contact,
membership covering the run's year) wait for confirmation, where the family is
acting. On a members-only run a person whose membership does not cover the run's
year is still reserved; confirming is refused until it does.

**Carry-over.** On a run with a `previousRunId`, the leader's screen lists the
previous run's roster with a verdict per person against the new run
(`carryOverCandidates` in `lib/programs/reservations.ts`). `ACTIVE` and `PENDING`
places start ticked, an unpaid one marked as such; withdrawn people show
unticked and may be ticked in. Reserving the ticked people is one transaction
under the capacity lock, refused if they would exceed capacity.

**Anyone else** the people picker (`GET api/programs/[id]/eligible-participants`)
returns may be reserved singly.

**Unreserving** removes a `RESERVED` row outright; the leader, an administrator,
the Board or a sysadmin may do it. A confirmed or paid place leaves through the
ordinary leave path. Moving someone's reserved place between parallel teams
(`POST api/programs/[id]/reservations/[personId]/move`) is one step: one
transaction reserves the new place, judged as any reservation is, and removes the
old one, which must still be `RESERVED`. A full or closed team refuses the move
and leaves the old place as it was.

**Late reservations are allowed.** A reservation made after the run's first
reminder day (`deadline − max(confirmationReminderDays)`) shows the reserver a
warning to dismiss, asking them to contact the family directly.

## 5. Confirming and declining

The person, if a known adult, or a known-adult lead of their household acts on a
reservation, from the program page or the email link. Nobody under 18 confirms
for themself. Who may act is read from the database, never the session.

- **Confirm** runs the family's enroll checks (an adult household lead, an
  emergency contact, membership on a members-only run) and moves the place to
  `PENDING` on a priced run or `ACTIVE` on a free one. From here it is an ordinary
  claim: the family has completed the registration and owes its fee. Refused
  after the deadline.
- **Decline** removes the row; the seat is free at once.

Scholarships and payment plans never carry from one run to the next. The family
asks again on the new run after confirming.

## 6. The nightly sweep

The nightly cron (`app/api/cron/nightly/route.ts`) runs four reservation steps in
this order (`lib/programs/reservationSweep.ts`). Each writes its emails to the
outbox in the same transaction that records the send, so a retried night sends
nothing twice. A step that fails is counted on the run and the rest still run.

1. **Summary.** Reserve and unreserve send nothing at the moment they happen.
   Each writes a `ReservationNotice` (`RESERVED` or `RELEASED`) in the same
   transaction; a deleted reservation leaves no row behind, so the notice is
   what lets the summary say what was removed. Each household with unsent
   notices gets one `program.reservation.changes` email, a line per person, and
   every notice read is stamped `sentAt`. Decline and the deadline release write
   no notice: the family acted, or is told by the release email.
2. **Reminders.** On the first night on or after each day the schedule names
   before the deadline, while the deadline is still ahead, every household still
   holding a reservation on the run gets one `program.reservation.reminder`,
   whose `{{daysLeft}}` counts from that night. Every unsent scheduled day on or
   before that night is pushed onto `confirmationRemindersSent` in the same
   transaction, so each day sends once and a night that does not run, or a step
   that fails, delays its reminder to the next night. Days that come due
   together send one reminder, not one each.
3. **Release.** Once a run's deadline has passed (the deadline day itself is
   still confirmable), every `RESERVED` row on it is removed through the exit
   path (`deleteAndReleaseHold`: audit row, future RSVPs cleared). The delete
   matches only while the deadline is still past under the program lock, so a
   deadline the Board moves meanwhile releases nothing more. Each released
   place's household gets `program.reservation.released`, written in the
   release's own transaction and saying it may still enroll if a seat is left;
   the run's leader and the Board list then get one
   `program.reservation.releasedSummary`.
4. **Ongoing run with no next run.** From 30 days before an ongoing run ends,
   and weekly after, until a next run exists or the Board turns ongoing off, the
   Board list and the run's leader get `program.ongoingNoNextRun`. A run with no
   leader, or a leader with no email, sends only the Board's copy; a leader whose
   address is the Board list's gets that one copy. `ongoingReminderSentAt` keeps the
   weekly cadence across a missed night.

**Netting** (`lib/programs/reservationNetting.ts`). For each person the unsent
notices, in `createdAt` order, reduce to the change from where the family last
stood to where it stands now. A run's first notice says whether the person held
it before; its last says whether they hold it now.

| Unsent notices for one person | Summary line |
|---|---|
| reserved A | reserved on A |
| released A | released from A |
| released A, reserved B | moved from A to B |
| released A, reserved B, released B, reserved C | moved from A to C |
| reserved A, released A | nothing |
| released A, reserved B, released B, reserved A | nothing |

One run lost and one gained reads as a move; anything else is listed run by
run. Carry-over is many "reserved" notices, so a household gets one email
listing everyone.

**Emails** (`lib/email-templates/registry.ts`; see
[EMAIL_TEMPLATES.md](EMAIL_TEMPLATES.md)):

| Key | To | Tokens |
|---|---|---|
| `program.reservation.changes` | household leads | `{{changes}}` (a line per person: reserved, moved or released, with run, price and deadline), `{{link}}` |
| `program.reservation.reminder` | household leads | `{{programName}}`, `{{people}}`, `{{price}}`, `{{deadline}}`, `{{daysLeft}}`, `{{link}}` |
| `program.reservation.released` | household leads | `{{programName}}`, `{{people}}`, `{{link}}` |
| `program.reservation.releasedSummary` | the run's leader and the Board list | `{{programName}}`, `{{count}}`, `{{people}}`, `{{link}}` |
| `program.ongoingNoNextRun` | the Board list and the run's leader | `{{programName}}`, `{{endDate}}`, `{{link}}` |

## 7. Routes

| Route | Who |
|---|---|
| `POST api/programs/[id]/next-run` | Board, sysadmin |
| `GET api/programs/[id]/carry-over` | the run's program leader or administrators; Board, sysadmin |
| `POST api/programs/[id]/reservations` (one person, or the carry-over list) | the run's program leader or administrators; Board, sysadmin |
| `DELETE api/programs/[id]/reservations/[personId]` (`RESERVED` rows only) | the run's program leader or administrators; Board, sysadmin |
| `POST api/programs/[id]/reservations/[personId]/move` (body `fromProgramId`, a `RESERVED` row) | the program leader or administrators of both runs; Board, sysadmin |
| `POST api/programs/[id]/reservations/[personId]/confirm`, `/decline` | the person (adult) or their household lead |
| `GET/POST/DELETE api/programs/[id]/administrators` | the run's program leader; Board, sysadmin |
| `PATCH api/programs/[id]` reservation fields | per §3 |

A leader's or administrator's grant on the carry-over route reads the previous
run's roster only through the link of a run they lead or administer.
