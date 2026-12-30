import type { Person } from "@/generated/prisma/client";
import type { FixtureClient } from "@/lib/dev/fixtureClient";
import type { AuthenticatedUser } from "@/types/auth";
import { withTx } from "@/lib/db-client";
import { normalizePhone } from "@/lib/phone";
import { mintPersonId } from "@/lib/person/mintId";
import { orgToday } from "@/lib/appSettings";
import { personActor } from "@/lib/auditActor";
import { apply } from "@/lib/lifecycle/machine";
import { ensureHouseholdMembership, HOUSEHOLD } from "@/lib/membership/householdStatus";
import { closeHouseholdApplications, lockOpenApplications, archiveApplication } from "@/lib/membership/archive";
import { notifyBoardOfDenial } from "@/lib/membership/denial";
import { deliverOutbox } from "@/lib/emailOutbox";
import { archiveHousehold } from "@/lib/household/archiveAction";
import { markNotRenewing } from "@/lib/membership/notRenewing";
import { startIntake } from "@/lib/membership/intake";
import { certifyPaymentPlan, activateByProcessId } from "@/lib/membership/payment";
import { beginRenewalForUser } from "@/lib/membership/renewal";
import { markContractSigned } from "@/lib/membership/external";
import { markCheckStarted } from "@/lib/membership/checkStarted";
import { attest } from "@/lib/membership/review";
import { openPersonAgreementForBoard } from "@/lib/membership/personAgreementTriggers";
import { setRoleFlag } from "@/lib/roles";
import { addFoundingHouseholdLead, addHouseholdLead } from "@/lib/household/leads";
import { reconcileHouseholdConflicts } from "@/lib/emergencyContacts/service";
import { prepareMerge, executeMerge } from "@/lib/person/merge/execute";
import { createTrustedAdult, decideReview, renewTrustedAdult, runExpirySweep } from "@/lib/trusted-adult/service";
import { startNextRun } from "@/lib/programs/nextRun";
import { updateProgram } from "@/lib/programs/update";
import { reservePlaces, confirmReservation } from "@/lib/programs/reservations";
import { enrollByHandIn } from "@/lib/programs/enrollByHand";
import { raiseReversalByOrderId } from "@/lib/finance/reconcile/reversals";
import { processCloseRequest, executePendingCloses } from "@/lib/attendance/close";
import { processVisitCheckout } from "@/lib/attendanceTransitions";
import { applyPresenceIntent } from "@/lib/presence/project";
import { computeRecipientSnapshot } from "@/lib/outreach/recipients";
import { createFamily, liveYear, seedMembership, DAY_MS, type FamilySpec } from "@/lib/dev/seedScenario";
import { seedSignIn, seedToday, type SeedProgram } from "@/lib/dev/seed-helpers";

// The states seedScenario's households do not reach: each household, person and program here
// stands for one more state a page can show. Reached through the app's own functions; the few
// written directly are the ones the app writes inline in a route or a webhook.

type Db = FixtureClient;
type Actors = { board: Person; reviewer: Person; lead: Person; keyholder: Person };
const REASON = "Dev seed";
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const isoDayAfter = (today: Date, days: number) => new Date(today.getTime() + days * DAY_MS).toISOString().slice(0, 10);

const family = (surname: string, n: number, membership: FamilySpec["membership"], bgMonthsAgo?: number): FamilySpec => ({
    name: `${surname} Family`,
    line1: `${10 + n} Seed Street`,
    membership,
    bgMonthsAgo,
    lead: { name: `Pat ${surname}`, email: `pat.${surname.toLowerCase()}@example.com`, age: 40, phone: `555-202-${String(n).padStart(4, "0")}` },
    others: [{ name: `Kit ${surname}`, age: 10 }],
});

const STATE_FAMILIES = {
    denied: family("Halloran", 1, { stage: "signature" }),
    restored: family("Fischer", 2, "none"),
    revoked: family("Ng", 3, "active", 4),
    archived: family("Lowe", 4, "none"),
    clearance: family("Mensah", 5, { stage: "bg_review" }),
    blocked: family("Rossi", 6, { stage: "bg_review" }),
    closed: family("Park", 7, { stage: "signature" }),
    renewalSigning: family("Silva", 8, "renewing", 6),
    renewalPaid: family("Byrne", 9, "renewing", 6),
    renewalUnpaid: family("Doyle", 11, "renewing", 6),
    refunded: family("Adeyemi", 10, { stage: "payment" }, 3),
};

export async function seedStates(prisma: Db): Promise<void> {
    if (await prisma.household.findFirst({ where: { name: STATE_FAMILIES.denied.name } })) return;
    const byEmail = (email: string) => prisma.person.findUniqueOrThrow({ where: { email } });
    const actors: Actors = {
        board: await byEmail("boardmember@example.com"),
        reviewer: await byEmail("bg.reviewer@example.com"),
        lead: await byEmail("program.lead@example.com"),
        keyholder: await byEmail("keyholder1@example.com"),
    };
    const leads = new Map<keyof typeof STATE_FAMILIES, Person>();
    for (const [key, spec] of Object.entries(STATE_FAMILIES) as [keyof typeof STATE_FAMILIES, FamilySpec][]) {
        const [lead] = await createFamily(prisma, spec);
        leads.set(key, lead);
        await seedMembership(prisma, spec, lead, { board: actors.board });
    }
    await seedHouseholdStates(prisma, leads, actors);
    await seedPersonStates(prisma, byEmail, actors);
    await seedProgramStates(prisma, byEmail, actors);
    await seedAttendanceStates(prisma, byEmail, actors);
    await seedCommsStates(prisma, actors);
}

async function seedHouseholdStates(prisma: Db, leads: Map<keyof typeof STATE_FAMILIES, Person>, { board, reviewer }: Actors): Promise<void> {
    const actor = personActor(board.id);
    const lead = (key: keyof typeof STATE_FAMILIES) => leads.get(key)!;
    const membershipOf = async (p: Person) => ensureHouseholdMembership(prisma, p.householdId!);

    // Denied, with its unsigned application closed, as the Board's deny does.
    const deny = async (p: Person) => {
        const emails = await withTx(prisma, async (tx) => {
            const membership = await ensureHouseholdMembership(tx, p.householdId!);
            const open = await lockOpenApplications(tx, membership.id);
            await apply(tx, HOUSEHOLD, { id: membership.id }, "deny", { actor, reason: REASON });
            await closeHouseholdApplications(tx, open, actor, "deny");
            return notifyBoardOfDenial(tx, p.householdId!);
        });
        await deliverOutbox(emails);
    };
    await deny(lead("denied"));
    await deny(lead("restored"));
    await apply(prisma, HOUSEHOLD, { id: (await membershipOf(lead("restored"))).id }, "restore", { actor, reason: REASON });

    await apply(prisma, HOUSEHOLD, { id: (await membershipOf(lead("revoked"))).id }, "revoke", { actor, reason: REASON });
    await archiveHousehold(lead("archived").householdId!, board.id);

    const open = async (p: Person) => (await prisma.orgMembershipProcess.findFirstOrThrow({
        where: { orgMembership: { householdId: p.householdId! }, kind: { in: ["INITIAL", "RENEWAL"] } },
        orderBy: { id: "desc" },
    })).id;
    // Paid with the check still under review: the application waits on clearance.
    await certifyPaymentPlan(await open(lead("clearance")), board.id, { year: await liveYear(prisma), reason: REASON });
    // A reviewer rejects the lead's check, which blocks the application.
    const check = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: "PERSON_BG", subjectPersonId: lead("blocked").id } });
    await attest(reviewer.id, check.id, { result: "REJECT", note: "The check came back with a disqualifying result." });
    await archiveApplication(await open(lead("closed")), board.id);

    // Renewals: one confirmed and waiting on its agreement, one signed and waiting on payment, one paid.
    await beginRenewalForUser(lead("renewalSigning").id);
    await beginRenewalForUser(lead("renewalPaid").id);
    await beginRenewalForUser(lead("renewalUnpaid").id);
    await markContractSigned(await open(lead("renewalUnpaid")));
    const renewal = await open(lead("renewalPaid"));
    await markContractSigned(renewal);
    await certifyPaymentPlan(renewal, board.id, { year: await liveYear(prisma), reason: REASON });

    // Paid in the store, then refunded there: the refund raises a reversal for finance.
    const orderId = `dev-seed-order-${lead("refunded").householdId}`;
    await activateByProcessId(await open(lead("refunded")), orderId, { appliesToYear: await liveYear(prisma) });
    await raiseReversalByOrderId(orderId, "REFUND");

    await markNotRenewing((await prisma.person.findUniqueOrThrow({ where: { email: "maja.lindqvist@example.com" } })).id);
    await startIntake((await prisma.person.findUniqueOrThrow({ where: { email: "rowan.ellis@example.com" } })).id);
}

async function seedPersonStates(prisma: Db, byEmail: (email: string) => Promise<Person>, { board, reviewer }: Actors): Promise<void> {
    const today = await seedToday(prisma);
    const year = await liveYear(prisma);
    const boardRole = { id: board.id, isBoardMember: true, isSysadmin: true };

    // An adult's own agreement: open for one, signed (recorded by the Board) for another.
    await openPersonAgreementForBoard((await byEmail("alexei.petrov@example.com")).id, board.id, year);
    const diego = await byEmail("diego.moreno@example.com");
    const agreement = await openPersonAgreementForBoard(diego.id, board.id, year);
    const agreementId = agreement && "id" in agreement ? agreement.id : (await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: "PERSON_AGREEMENT", subjectPersonId: diego.id } })).id;
    await markContractSigned(agreementId, board.id, true);

    // Key Volunteer granted, agreement not yet signed.
    const keyVolunteer = await byEmail("lucia.moreno@example.com");
    await seedSignIn(prisma, keyVolunteer.id);
    await setRoleFlag(prisma, keyVolunteer.id, "isKeyVolunteer", true, boardRole);

    // A volunteer's own check: one waiting for reviewers, one rejected.
    await markCheckStarted((await byEmail("kenji.nakamura@example.com")).id, board.id);
    const sam = await byEmail("sam.whitfield@example.com");
    const { processId } = await markCheckStarted(sam.id, board.id);
    if (processId) await attest(reviewer.id, processId, { result: "REJECT", note: "The check came back with a disqualifying result." });

    // A household with two leads, and an added adult who has not yet said whether they joined.
    const tunde = await byEmail("tunde.okafor@example.com");
    await addHouseholdLead(prisma, tunde.householdId!, tunde.id);
    await prisma.$transaction(async (tx) => tx.person.create({
        data: {
            id: await mintPersonId(tx), name: "Ife Okafor", email: "ife.okafor@example.com", phone: "555-203-0001",
            dateOfBirth: new Date(today.getTime() - Math.round(26 * 365.25) * DAY_MS), householdId: tunde.householdId, householdJoinPending: true,
        },
    }));

    // An emergency contact that is really a member of the household.
    const henrik = await byEmail("henrik.sorensen@example.com");
    await prisma.emergencyContact.create({ data: { householdId: henrik.householdId!, name: henrik.name, phone: henrik.phone!, phoneDigits: normalizePhone(henrik.phone!), relationship: "Self" } });
    await reconcileHouseholdConflicts(prisma, henrik.householdId!);

    // An email that bounced; the mail provider's webhook writes this.
    await prisma.person.update({ where: { email: "fiona.brennan@example.com" }, data: { emailUndeliverableAt: ago(2 * DAY_MS) } });

    // Two records for one person, merged.
    const rosa = await byEmail("rosa.delgado@example.com");
    const duplicate = await prisma.$transaction(async (tx) => {
        const own = await tx.household.create({ data: { name: "Rosa M. Delgado Household" } });
        const person = await tx.person.create({
            data: { id: await mintPersonId(tx), name: "Rosa M. Delgado", email: "rosa.m.delgado@example.com", phone: rosa.phone, isDeclaredAdult: true, householdId: own.id },
        });
        await addFoundingHouseholdLead(tx, own.id, person.id);
        return person;
    });
    const boardUser: AuthenticatedUser = { ...boardRole, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false };
    const prepared = await prepareMerge(boardUser, rosa.id, duplicate.id, { name: "keep", phone: "keep", dateOfBirth: "keep", identity: "keep" });
    if ("plan" in prepared) await executeMerge(prepared.plan, boardUser);
    else console.log(`merge refused: ${JSON.stringify(prepared.refused)}`);

    // Trusted adults: an approval that lapsed, and one replaced by its approved renewal.
    const lucia = await byEmail("lucia.moreno@example.com");
    const adaeze = await byEmail("adaeze.okafor@example.com");
    const approved = async (leadPerson: Person, name: string, phone: string) => {
        const created = await createTrustedAdult({
            householdId: leadPerson.householdId!, trustedAdultPersonId: null, trustedAdultName: name, trustedAdultPhone: phone,
            trustedAdultEmail: null, familyContext: "Occasional pickup.", disclosedById: leadPerson.id,
        });
        const reviewId = created.reviews[0].id;
        await decideReview(reviewId, board.id, { decision: "APPROVE", sharedNote: `${name} may pick up as described.` });
        return { id: created.id, reviewId };
    };
    const lapsed = await approved(lucia, "Pablo Castillo", "555-401-0007");
    await prisma.trustedAdultReview.update({ where: { id: lapsed.reviewId }, data: { reviewBy: ago(DAY_MS) } });
    await runExpirySweep(new Date());
    const replaced = await approved(adaeze, "Uche Okafor", "555-401-0008");
    await prisma.trustedAdultReview.update({ where: { id: replaced.reviewId }, data: { reviewBy: new Date(Date.now() + 10 * DAY_MS) } });
    await renewTrustedAdult(replaced.id, adaeze.id);
    const renewal = await prisma.trustedAdultReview.findFirstOrThrow({ where: { trustedAdultId: replaced.id, kind: "RENEWAL" } });
    await decideReview(renewal.id, board.id, { decision: "APPROVE", sharedNote: "Renewed." });
}

async function seedProgramStates(prisma: Db, byEmail: (email: string) => Promise<Person>, { board, lead }: Actors): Promise<void> {
    const editor = { id: board.id, isSysadmin: true, isBoardMember: true };
    const today = await seedToday(prisma);

    // Science Fair's next run, with places held for two of last run's families; one confirmed.
    const scienceFair = await prisma.program.findFirstOrThrow({ where: { name: "Science Fair" satisfies SeedProgram["name"] } });
    const { programId } = await startNextRun(scienceFair.id, { name: "Science Fair (next run)", startAt: isoDayAfter(today, 60), endAt: isoDayAfter(today, 90), free: true }, { id: board.id, isBoardMember: true });
    const nextRun = await prisma.program.findUniqueOrThrow({ where: { id: programId } });
    const update = await updateProgram(nextRun, { reservationsEnabled: true, confirmationDeadline: isoDayAfter(today, 21), confirmationReminderDays: [7, 2] }, editor);
    if (!update.ok) console.log(`next run settings refused: ${JSON.stringify(update)}`);
    const [chidi, sofia] = await Promise.all(["Chidi Okafor", "Sofia Moreno"].map((name) => prisma.person.findFirstOrThrow({ where: { name } })));
    await reservePlaces(programId, [chidi.id, sofia.id], lead.id);
    await confirmReservation(programId, chidi.id, { id: (await byEmail("adaeze.okafor@example.com")).id });

    // A free place, given by the Board on a claimed place.
    const arduino = await prisma.program.findFirstOrThrow({ where: { name: "Arduino Workshop" satisfies SeedProgram["name"] } });
    const layla = await prisma.person.findFirstOrThrow({ where: { name: "Layla Haddad" } });
    await prisma.programParticipant.create({ data: { programId: arduino.id, personId: layla.id, status: "PENDING" } });
    await withTx(prisma, (tx) => enrollByHandIn(tx, arduino, layla.id, "COMP", null, board.id, "Dev seed: free place", today));

    // RSVPs to FRC's next build night; the event page writes these inline.
    const frc = await prisma.program.findFirstOrThrow({ where: { name: "FRC Team" satisfies SeedProgram["name"] } });
    const event = await prisma.event.findFirstOrThrow({ where: { programId: frc.id, startAt: { gt: new Date() } }, orderBy: { startAt: "asc" } });
    const rsvp: [string, "ATTENDING" | "NOT_ATTENDING" | "MAYBE"][] = [["Oskar Lindqvist", "ATTENDING"], ["Mateo Moreno", "NOT_ATTENDING"], ["Sam Whitfield", "MAYBE"]];
    for (const [name, status] of rsvp) {
        const person = await prisma.person.findFirstOrThrow({ where: { name } });
        await prisma.rSVP.create({ data: { eventId: event.id, personId: person.id, status } });
    }
}

async function seedAttendanceStates(prisma: Db, byEmail: (email: string) => Promise<Person>, { keyholder }: Actors): Promise<void> {
    const visit = async (person: Person, arrive: Date, leave: Date | null) => {
        await applyPresenceIntent(prisma, { participant: person, direction: "IN", today: await orgToday(arrive), occurredAt: arrive, source: "TYPED" });
        if (leave) await applyPresenceIntent(prisma, { participant: person, direction: "OUT", today: await orgToday(leave), occurredAt: leave, source: "TYPED" });
    };

    // The keyholder closes the building at the kiosk, checking out someone who forgot.
    const closeAt = ago(2 * DAY_MS);
    await visit(keyholder, new Date(closeAt.getTime() - 4 * HOUR), null);
    await visit(await byEmail("mateo.moreno@example.com"), new Date(closeAt.getTime() - 3 * HOUR), null);
    await processCloseRequest(keyholder, prisma, closeAt, "dev-seed-kiosk-close", false);
    await executePendingCloses();

    // The nightly sweep checks out a visit left open; the cron writes its close row inline.
    const camila = await byEmail("camila.moreno@example.com");
    const arrive = ago(4 * DAY_MS);
    await visit(camila, arrive, null);
    const open = await prisma.visit.findFirstOrThrow({ where: { personId: camila.id, departedAt: null } });
    const sweep = await prisma.facilityClose.create({ data: { via: "NIGHTLY_SWEEP", closedAt: new Date(arrive.getTime() + 6 * HOUR) } });
    await processVisitCheckout(open.id, new Date(arrive.getTime() + 6 * HOUR), prisma, "AUTO_CLOSE", sweep.id);

    // Tool levels below certified; the certification page writes these inline.
    const tools = await prisma.tool.findMany({ select: { id: true, name: true } });
    const tool = (name: string) => tools.find((t) => t.name === name)!.id;
    const levels: [string, string, "BASIC" | "DOF" | "INSTRUCTOR"][] = [
        ["mateo.moreno@example.com", "Drill Press", "BASIC"],
        ["camila.moreno@example.com", "Table Saw", "DOF"],
        ["certified.adult@example.com", "Drill Press", "INSTRUCTOR"],
    ];
    for (const [email, toolName, level] of levels) {
        const person = await byEmail(email);
        await prisma.toolStatus.upsert({
            where: { personId_toolId: { personId: person.id, toolId: tool(toolName) } },
            create: { personId: person.id, toolId: tool(toolName), level },
            update: { level },
        });
    }
}

// A finished opening email to the members it reached; the outreach page writes these inline.
async function seedCommsStates(prisma: Db, { board }: Actors): Promise<void> {
    const snapshot = await computeRecipientSnapshot("opening");
    const sentAt = ago(3 * DAY_MS);
    await prisma.bulkSend.create({
        data: {
            emailType: "opening", audience: "opening", senderId: board.id, startedAt: sentAt, completedAt: sentAt,
            items: { create: snapshot.items.map((item) => ({ ...item, variant: "renew", status: "sent", sentAt })) },
        },
    });
}
