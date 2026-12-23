import type { Person } from "@/generated/prisma/client";
import type { FixtureClient } from "@/lib/dev/fixtureClient";
import { addHouseholdLead } from "@/lib/household/leads";
import { mintPersonId } from "@/lib/person/mintId";
import { normalizePhone } from "@/lib/phone";
import { liveMembershipYear } from "@/lib/programYear";
import { startIntake, saveIntake, submitIntake } from "@/lib/membership/intake";
import { markContractSigned } from "@/lib/membership/external";
import { markCheckStarted } from "@/lib/membership/checkStarted";
import { certifyPaymentPlan } from "@/lib/membership/payment";
import { createRenewalProcess } from "@/lib/membership/renewal";
import { fromWhere } from "@/lib/membership/lifecycle";
import { ENROLLMENT } from "@/lib/programs/enrollmentState";
import { applyPresenceIntent } from "@/lib/presence/project";
import { orgToday } from "@/lib/appSettings";
import { setBucketOwner, setBucketTreasurer } from "@/lib/finance/budgetOwners";
import { createTrustedAdult, decideReview, revokeReview, renewTrustedAdult } from "@/lib/trusted-adult/service";
import { DEV_SEED_BUCKET_CLASSES, DEV_SEED_ORG_LEVEL_BUCKETS } from "@/lib/dev/linkNames";
import type { ScholarshipRequestKind } from "@/generated/prisma/client";
import { seedSignIn, seedToday, type SeedProgram } from "@/lib/dev/seed-helpers";

// The dev scenario on top of seedBaseline: households in each membership state, program staff,
// buckets for every Class the seed links, enrollments with payment-plan requests, and attendance.
// Each state is reached through the app's own functions where one exists, so the rows are the
// ones the app writes. One example per state: the point is coverage, not volume.

type Db = FixtureClient;
export type Stage = "intake" | "signature" | "bg_review" | "payment" | "active";
export type Membership = "none" | "active" | "volunteer" | "lapsed" | "renewing" | { stage: Stage; request?: ScholarshipRequestKind; approved?: boolean };

export interface PersonSpec { name: string; email?: string; age: number; phone?: string }
export interface FamilySpec {
    name: string;
    line1: string;
    lead: PersonSpec;
    others: PersonSpec[];
    membership: Membership;
    emergencyContact?: boolean;
    /** Months since the adults' last background check; absent means none on file. */
    bgMonthsAgo?: number;
    /** Ages the adults' checks past the recheck window once the membership is paid, so the household shows an expired check. */
    bgExpiredAfter?: boolean;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
const yearsBefore = (today: Date, years: number, extraDays = 0) => new Date(today.getTime() - Math.round(years * 365.25 + extraDays) * DAY_MS);
const monthsBefore = (today: Date, months: number) => new Date(today.getTime() - Math.round(months * 30.4) * DAY_MS);

const FAMILIES: FamilySpec[] = [
    {
        name: "Okafor Family", line1: "12 Juniper Court", membership: "active", bgMonthsAgo: 2,
        lead: { name: "Adaeze Okafor", email: "adaeze.okafor@example.com", age: 41, phone: "555-201-0001" },
        others: [{ name: "Tunde Okafor", email: "tunde.okafor@example.com", age: 43 }, { name: "Chidi Okafor", age: 9 }, { name: "Ngozi Okafor", age: 13 }],
    },
    {
        name: "Lindqvist Family", line1: "48 Alder Road", membership: "active", bgMonthsAgo: 16,
        lead: { name: "Maja Lindqvist", email: "maja.lindqvist@example.com", age: 46, phone: "555-201-0002" },
        others: [{ name: "Elin Lindqvist", age: 15 }, { name: "Oskar Lindqvist", age: 17 }],
    },
    {
        name: "Moreno Family", line1: "7 Cedar Bend", membership: "active", bgMonthsAgo: 6,
        lead: { name: "Lucia Moreno", email: "lucia.moreno@example.com", age: 50, phone: "555-201-0003" },
        others: [
            { name: "Diego Moreno", email: "diego.moreno@example.com", age: 52 },
            { name: "Sofia Moreno", age: 11 },
            { name: "Mateo Moreno", email: "mateo.moreno@example.com", age: 19 },
            { name: "Camila Moreno", email: "camila.moreno@example.com", age: 23 },
        ],
    },
    {
        name: "Haddad Family", line1: "230 Birch Hollow", membership: "volunteer", bgMonthsAgo: 4,
        lead: { name: "Rami Haddad", email: "rami.haddad@example.com", age: 39, phone: "555-201-0004" },
        others: [{ name: "Layla Haddad", age: 12 }],
    },
    {
        name: "Nakamura Family", line1: "9 Willow Lane", membership: "lapsed", bgMonthsAgo: 6, bgExpiredAfter: true,
        lead: { name: "Kenji Nakamura", email: "kenji.nakamura@example.com", age: 44, phone: "555-201-0005" },
        others: [{ name: "Yui Nakamura", age: 8 }],
    },
    {
        name: "Petrov Family", line1: "315 Aspen Drive", membership: "renewing", bgMonthsAgo: 11,
        lead: { name: "Irina Petrov", email: "irina.petrov@example.com", age: 42, phone: "555-201-0006" },
        others: [{ name: "Alexei Petrov", email: "alexei.petrov@example.com", age: 45 }, { name: "Nadia Petrov", age: 14 }],
    },
    {
        name: "Brennan Family", line1: "64 Hawthorn Way", membership: { stage: "signature" },
        lead: { name: "Fiona Brennan", email: "fiona.brennan@example.com", age: 37, phone: "555-201-0007" },
        others: [{ name: "Liam Brennan", age: 10 }],
    },
    {
        name: "Achebe Family", line1: "18 Poplar Street", membership: { stage: "bg_review" },
        lead: { name: "Obi Achebe", email: "obi.achebe@example.com", age: 40, phone: "555-201-0008" },
        others: [{ name: "Ada Achebe", age: 7 }],
    },
    {
        name: "Sorensen Family", line1: "5 Linden Place", membership: { stage: "payment", request: "PAYMENT_PLAN" }, bgMonthsAgo: 3,
        lead: { name: "Henrik Sorensen", email: "henrik.sorensen@example.com", age: 38, phone: "555-201-0009" },
        others: [{ name: "Freja Sorensen", age: 12 }],
    },
    {
        name: "Ito Family", line1: "77 Magnolia Circle", membership: { stage: "payment", request: "SCHOLARSHIP" }, bgMonthsAgo: 3,
        lead: { name: "Haruka Ito", email: "haruka.ito@example.com", age: 35, phone: "555-201-0010" },
        others: [{ name: "Sora Ito", age: 9 }],
    },
    {
        name: "Kowalski Family", line1: "142 Sycamore Run", membership: { stage: "payment", request: "PAYMENT_PLAN", approved: true }, bgMonthsAgo: 5,
        lead: { name: "Marta Kowalski", email: "marta.kowalski@example.com", age: 47, phone: "555-201-0011" },
        others: [{ name: "Jan Kowalski", age: 16 }],
    },
    {
        name: "Delgado Family", line1: "3 Redbud Terrace", membership: "none", emergencyContact: false,
        lead: { name: "Rosa Delgado", email: "rosa.delgado@example.com", age: 33, phone: "555-201-0012" },
        others: [{ name: "Marco Delgado", age: 9 }],
    },
    {
        name: "Quinn Household", line1: "88 Elm Row", membership: "active", bgMonthsAgo: 8,
        lead: { name: "Avery Quinn", email: "avery.quinn@example.com", age: 29, phone: "555-201-0013" }, others: [],
    },
    {
        name: "Ellis Household", line1: "21 Chestnut Lane", membership: "none",
        lead: { name: "Rowan Ellis", email: "rowan.ellis@example.com", age: 34, phone: "555-201-0014" }, others: [],
    },
    {
        name: "Whitfield Household", line1: "402 Spruce Court", membership: "active", bgMonthsAgo: 1,
        lead: { name: "Sam Whitfield", email: "sam.whitfield@example.com", age: 20, phone: "555-201-0015" }, others: [],
    },
];

/** Program → [family, first name] enrolled, and the requests made on those places. */
const ENROLLMENTS = {
    "Science Fair": ["Chidi Okafor", "Sofia Moreno", "Yui Nakamura"],
    "FRC Team": ["Oskar Lindqvist", "Mateo Moreno", "Sam Whitfield"],
    "Arduino Workshop": ["Liam Brennan", "Freja Sorensen", "Sora Ito", "Marco Delgado"],
    "Laser Cutter": ["Elin Lindqvist", "Jan Kowalski", "Avery Quinn"],
    "Rollin Halloween": ["Chidi Okafor", "Layla Haddad", "Nadia Petrov"],
    "Summer Camp": ["Ada Achebe", "Yui Nakamura", "Chidi Okafor"],
    "AI CoP": ["Avery Quinn", "Mateo Moreno", "Lucia Moreno"],
    FLL: ["Ngozi Okafor", "Layla Haddad", "Freja Sorensen", "Nadia Petrov"],
} satisfies Partial<Record<SeedProgram["name"], string[]>>;

/** Places left PENDING, by person: a request of each kind, a denial, an approval, and one unpaid for a week. */
const PENDING_PLACES: { program: SeedProgram["name"]; person: string; request?: ScholarshipRequestKind; then?: "approve" | "deny"; unpaidDays?: number }[] = [
    { program: "Arduino Workshop", person: "Liam Brennan", request: "SCHOLARSHIP" },
    { program: "Arduino Workshop", person: "Freja Sorensen", request: "PAYMENT_PLAN" },
    { program: "Arduino Workshop", person: "Sora Ito", request: "UNSURE" },
    { program: "Arduino Workshop", person: "Marco Delgado", unpaidDays: 6 },
    { program: "Laser Cutter", person: "Jan Kowalski", request: "PAYMENT_PLAN", then: "approve" },
    { program: "FLL", person: "Freja Sorensen", request: "PAYMENT_PLAN", then: "deny" },
];

const WITHDRAWN: { program: SeedProgram["name"]; person: string }[] = [{ program: "Science Fair", person: "Yui Nakamura" }];

export async function seedScenario(prisma: Db): Promise<void> {
    const board = await prisma.person.findUniqueOrThrow({ where: { email: "boardmember@example.com" } });
    const lead = await prisma.person.findUniqueOrThrow({ where: { email: "program.lead@example.com" } });

    // The recheck window production uses; the default 0 would count every check stale.
    await prisma.boardSettings.updateMany({ where: { id: 1, bgRecheckMonths: 0 }, data: { bgRecheckMonths: 27 } });

    const people = new Map<string, Person>();
    for (const family of FAMILIES) {
        if (await prisma.household.findFirst({ where: { name: family.name } })) continue;
        const members = await createFamily(prisma, family);
        for (const p of members) people.set(p.name, p);
        await seedMembership(prisma, family, members[0], { board });
    }
    if (people.size === 0) return;

    await seedBuckets(prisma, board.id, lead.id, people);
    await seedProgramStaff(prisma, people);
    await seedEnrollments(prisma, people);
    await seedAttendance(prisma, people);
    await seedTrustedAdults(prisma, board.id, people);
}

export async function createFamily(prisma: Db, family: FamilySpec): Promise<Person[]> {
    const today = await seedToday(prisma);
    const personData = (spec: PersonSpec, householdId: number) => ({
        name: spec.name,
        email: spec.email ?? null,
        phone: spec.phone ?? null,
        dateOfBirth: yearsBefore(today, spec.age, spec.age === 17 ? -21 : 40),
        householdId,
        lastBackgroundCheck: spec.age >= 18 && family.bgMonthsAgo !== undefined ? monthsBefore(today, family.bgMonthsAgo) : null,
    });
    // The household, its lead and the lead flag commit together, so the household never has members but no lead.
    const lead = await prisma.$transaction(async (tx) => {
        const { id: householdId } = await tx.household.create({
            data: { name: family.name, line1: family.line1, city: "Austin", state: "TX", postalCode: "78701" },
        });
        const person = await tx.person.create({ data: { id: await mintPersonId(tx), ...personData(family.lead, householdId) } });
        await addHouseholdLead(tx, householdId, person.id);
        return person;
    });
    const household = { id: lead.householdId };
    const created: Person[] = [lead];
    for (const spec of family.others) {
        created.push(await prisma.$transaction(async (tx) => tx.person.create({
            data: { id: await mintPersonId(tx), ...personData(spec, household.id) },
        })));
    }
    if (family.emergencyContact !== false) {
        const phone = `555-301-${String(household.id).padStart(4, "0")}`;
        await prisma.emergencyContact.create({
            data: { householdId: household.id, name: `${family.lead.name.split(" ")[1]} Neighbor`, phone, phoneDigits: normalizePhone(phone), relationship: "Neighbor" },
        });
    }
    return created;
}

export async function liveYear(prisma: Db): Promise<number> {
    const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    return liveMembershipYear(settings.orgMembershipYearBoundary, new Date())!;
}

// Drives an INITIAL application through the app's own steps up to `stage`.
async function applyUpTo(leadPerson: Person, stage: Stage, actors: { board: Person }): Promise<number> {
    await startIntake(leadPerson.id);
    await saveIntake(leadPerson.id, { primaryParent: { id: leadPerson.id, name: leadPerson.name, over25: true } });
    const process = await submitIntake(leadPerson.id);
    if (stage === "intake" || stage === "signature") return process.id;
    await markContractSigned(process.id);
    if (stage === "bg_review") await markCheckStarted(leadPerson.id, actors.board.id);
    return process.id;
}

export async function seedMembership(prisma: Db, family: FamilySpec, leadPerson: Person, actors: { board: Person }): Promise<void> {
    const m = family.membership;
    if (m === "none") return;
    const year = await liveYear(prisma);
    const reason = "Dev seed";
    if (typeof m === "object") {
        const processId = await applyUpTo(leadPerson, m.stage, actors);
        if (m.stage !== "payment") return;
        if (m.request) {
            await prisma.orgMembershipProcess.updateMany({
                where: { id: processId, ...fromWhere("PENDING_PAYMENT"), isPaymentPlanRequested: false },
                data: { isPaymentPlanRequested: true, paymentPlanYear: year, scholarshipRequestKind: m.request },
            });
        }
        if (m.approved) {
            const finance = await prisma.person.findUniqueOrThrow({ where: { email: "finance@example.com" } });
            await certifyPaymentPlan(processId, finance.id, { reason, requireRequested: true });
        }
        return;
    }
    const processId = await applyUpTo(leadPerson, "payment", actors);
    const paidYear = m === "lapsed" || m === "renewing" ? year - 1 : year;
    await certifyPaymentPlan(processId, actors.board.id, { reason, year: paidYear, acknowledgeYearMismatch: paidYear !== year });
    const membership = await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: leadPerson.householdId } });
    if (m === "volunteer") await prisma.orgMembership.update({ where: { id: membership.id }, data: { isVolunteerFamily: true } });
    if (m === "renewing") await createRenewalProcess(membership.id, year);
    if (family.bgExpiredAfter) {
        await prisma.person.updateMany({ where: { householdId: leadPerson.householdId, lastBackgroundCheck: { not: null } }, data: { lastBackgroundCheck: monthsBefore(await seedToday(prisma), 50) } });
    }
}

// Every bucket the link step maps to a Class; a program bucket's owner is the program lead,
// and FRC's also has a treasurer.
async function seedBuckets(prisma: Db, boardId: number, leadId: number, people: Map<string, Person>): Promise<void> {
    const orgLevel = new Set<string>(DEV_SEED_ORG_LEVEL_BUCKETS);
    for (const name of Object.keys(DEV_SEED_BUCKET_CLASSES)) {
        const bucket = (await prisma.budgetOwner.findFirst({ where: { name } }))
            ?? (await prisma.budgetOwner.create({ data: { name, isOrgLevel: orgLevel.has(name) } }));
        if (bucket.isOrgLevel || !(await prisma.program.findFirst({ where: { name } }))) continue;
        await setBucketOwner(boardId, bucket.id, leadId);
    }
    const frc = await prisma.budgetOwner.findFirstOrThrow({ where: { name: "FRC Team" } });
    const treasurerId = people.get("Maja Lindqvist")!.id;
    await seedSignIn(prisma, treasurerId);
    await setBucketTreasurer(boardId, frc.id, treasurerId, true);
}

async function seedProgramStaff(prisma: Db, people: Map<string, Person>): Promise<void> {
    const staff: [SeedProgram["name"], string, boolean][] = [
        ["FRC Team", "Tunde Okafor", true],
        ["FRC Team", "Diego Moreno", false],
        ["FLL", "Rami Haddad", false],
    ];
    for (const [programName, personName, isCore] of staff) {
        const program = await prisma.program.findFirstOrThrow({ where: { name: programName } });
        await prisma.programVolunteer.create({ data: { programId: program.id, personId: people.get(personName)!.id, isCore } });
    }
}

async function seedEnrollments(prisma: Db, people: Map<string, Person>): Promise<void> {
    const pending = new Map(PENDING_PLACES.map((p) => [`${p.program}|${p.person}`, p]));
    for (const [programName, names] of Object.entries(ENROLLMENTS)) {
        const program = await prisma.program.findFirstOrThrow({ where: { name: programName } });
        for (const name of names) {
            const personId = people.get(name)!.id;
            const place = pending.get(`${programName}|${name}`);
            await prisma.programParticipant.create({
                data: {
                    programId: program.id,
                    personId,
                    status: place ? "PENDING" : "ACTIVE",
                    pendingSince: place?.unpaidDays ? new Date(Date.now() - place.unpaidDays * DAY_MS) : undefined,
                },
            });
            if (place?.request) await requestHelp(prisma, program.id, personId, place.request, place.then);
        }
    }
    for (const { program: programName, person } of WITHDRAWN) {
        const program = await prisma.program.findFirstOrThrow({ where: { name: programName } });
        await prisma.programParticipant.updateMany({
            where: { programId: program.id, personId: people.get(person)!.id, ...ENROLLMENT.steps.withdraw.where },
            data: ENROLLMENT.steps.withdraw.data(new Date()),
        });
    }
}

// The request route's and the Board's writes on a place. Local programs have no Shopify variant,
// so the hold moves no stock.
async function requestHelp(prisma: Db, programId: number, personId: number, kind: ScholarshipRequestKind, then?: "approve" | "deny"): Promise<void> {
    const where = { programId, personId };
    const now = new Date();
    await prisma.programParticipant.updateMany({ where: { ...where, ...ENROLLMENT.steps.requestFlag.where }, data: ENROLLMENT.steps.requestFlag.data(now) });
    await prisma.programParticipant.updateMany({
        where: { ...where, ...ENROLLMENT.steps.takeHold.where },
        data: { ...ENROLLMENT.steps.takeHold.data(now), scholarshipRequestKind: kind },
    });
    if (then === "approve") {
        await prisma.programParticipant.updateMany({
            where: { ...where, ...ENROLLMENT.steps.approveHeld.where },
            data: { ...ENROLLMENT.steps.approveHeld.data(now), seatTakenWithoutSaleAt: now, wasOrgMemberAtApproval: true },
        });
    }
    if (then === "deny") {
        await prisma.programParticipant.updateMany({ where: { ...where, ...ENROLLMENT.steps.denyHeld.where }, data: ENROLLMENT.steps.denyHeld.data(now) });
    }
}

// Four weekly FRC sessions with about four in five attending, a few open-shop visits, two people
// in the building now, and one visit from yesterday never checked out.
async function seedAttendance(prisma: Db, people: Map<string, Person>): Promise<void> {
    const frc = await prisma.program.findFirstOrThrow({ where: { name: "FRC Team" satisfies SeedProgram["name"] } });
    const roster = ENROLLMENTS["FRC Team"].map((n) => people.get(n)!);
    const visit = async (person: Person, arrive: Date, leave: Date | null) => {
        await applyPresenceIntent(prisma, { participant: person, direction: "IN", today: await orgToday(arrive), occurredAt: arrive, source: "TYPED" });
        if (leave) await applyPresenceIntent(prisma, { participant: person, direction: "OUT", today: await orgToday(leave), occurredAt: leave, source: "TYPED" });
    };
    for (let week = 4; week >= 1; week--) {
        const startAt = new Date(Date.now() - week * 7 * DAY_MS);
        startAt.setUTCHours(23, 0, 0, 0);
        const endAt = new Date(startAt.getTime() + 2 * 60 * 60 * 1000);
        await prisma.event.create({ data: { name: "FRC Team build night", programId: frc.id, startAt, endAt } });
        for (const [i, person] of roster.entries()) {
            if ((i + week) % 5 === 0) continue;
            await visit(person, new Date(startAt.getTime() + i * 5 * 60 * 1000), endAt);
        }
    }
    const openShop: [string, number][] = [["Avery Quinn", 3], ["Lucia Moreno", 5], ["Adaeze Okafor", 9]];
    for (const [name, daysAgo] of openShop) {
        const arrive = new Date(Date.now() - daysAgo * DAY_MS);
        await visit(people.get(name)!, arrive, new Date(arrive.getTime() + 3 * 60 * 60 * 1000));
    }
    const hour = 60 * 60 * 1000;
    await visit(people.get("Avery Quinn")!, new Date(Date.now() - 2 * hour), null);
    await visit(people.get("Tunde Okafor")!, new Date(Date.now() - hour), null);
    await visit(people.get("Rowan Ellis")!, new Date(Date.now() - DAY_MS - 4 * hour), null);
}

type TrustedAdultEnd = "pending" | "approved" | "info_requested" | "denied" | "revoked" | "renewing";

// One trusted adult per review outcome, disclosed by the household's lead and decided by the Board.
const TRUSTED_ADULTS: { lead: string; name: string; phone?: string; email?: string; person?: string; context: string; end: TrustedAdultEnd }[] = [
    { lead: "Adaeze Okafor", name: "Nkem Okafor", phone: "555-401-0001", context: "Grandmother; picks up Chidi and Ngozi on Tuesdays and Thursdays.", end: "approved" },
    { lead: "Maja Lindqvist", name: "Avery Quinn", email: "avery.quinn@example.com", person: "Avery Quinn", context: "Family friend and member; may drive Elin home after build nights.", end: "pending" },
    { lead: "Lucia Moreno", name: "Ines Castillo", email: "ines.castillo@example.com", context: "Aunt; occasional pickup for Sofia.", end: "info_requested" },
    { lead: "Irina Petrov", name: "Dmitri Volkov", phone: "555-401-0004", context: "Neighbor; wants to supervise Nadia in the shop.", end: "denied" },
    { lead: "Marta Kowalski", name: "Piotr Nowak", phone: "555-401-0005", context: "Former carpool driver for Jan.", end: "revoked" },
    { lead: "Rami Haddad", name: "Samira Haddad", phone: "555-401-0006", context: "Grandmother; picks up Layla on weekends.", end: "renewing" },
];

async function seedTrustedAdults(prisma: Db, boardId: number, people: Map<string, Person>): Promise<void> {
    for (const t of TRUSTED_ADULTS) {
        const lead = people.get(t.lead)!;
        const created = await createTrustedAdult({
            householdId: lead.householdId!,
            trustedAdultPersonId: t.person ? people.get(t.person)!.id : null,
            trustedAdultName: t.name,
            trustedAdultPhone: t.phone ?? null,
            trustedAdultEmail: t.email ?? null,
            familyContext: t.context,
            disclosedById: lead.id,
        });
        const reviewId = created.reviews[0].id;
        if (t.end === "pending") continue;
        if (t.end === "info_requested") {
            await decideReview(reviewId, boardId, { decision: "REQUEST_INFO", note: "Which days, and is this pickup only or supervision too?" });
            continue;
        }
        if (t.end === "denied") {
            await decideReview(reviewId, boardId, { decision: "DENY", note: "Supervising in the shop needs a background check." });
            continue;
        }
        await decideReview(reviewId, boardId, { decision: "APPROVE", sharedNote: `${t.name} may pick up as described.` });
        if (t.end === "revoked") await revokeReview(reviewId, boardId);
        if (t.end === "renewing") {
            // Brings the approval inside its expiry warning window, where a lead may renew it.
            await prisma.trustedAdultReview.update({ where: { id: reviewId }, data: { reviewBy: new Date(Date.now() + 10 * DAY_MS) } });
            await renewTrustedAdult(created.id, lead.id);
        }
    }
}
