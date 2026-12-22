import prisma from "@/lib/prisma";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import {
    seedBaseline,
    createFamily,
    createProgram,
    createEvent,
    createCheckins,
} from "@/lib/dev/seed-helpers";
import { truncateDevDatabases } from "@/lib/dev/reset";
import { toolNameKey } from "@/lib/shop/toolName";
import { classify, effectiveOffSaleAt, enrollmentClosedBy } from "@/lib/programs/saleState";
import { membershipYearOf, nextBoundary } from "@/lib/programYear";
import { orgToday } from "@/lib/appSettings";
import { LEADLESS_HOUSEHOLD_WHERE } from "@/lib/household/brokenCheck";

/**
 * Integration coverage for the dev seed/macro helpers + the reset truncate-and-reseed flow
 * (docs/ops/dev-instance.md, "Macros" + "Reset"). Opt-in (*.integration.test.ts) — needs a live Postgres and is
 * DESTRUCTIVE (it truncates the public schema), so it is excluded from the default CI run. Run with
 * `npm run test:integration` against a throwaway dev database.
 */

// Suite setup and teardown: empties checkin and restarts its ids.
async function truncateAll() {
    const rows = await prisma.$queryRaw<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename NOT IN ('_prisma_migrations', 'DevLedger')
    `;
    const tables = rows.map((r) => `"${r.tablename}"`).join(", ");
    if (tables) await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE;`);
}

const SPREAD = ["Science Fair", "FRC Team", "Arduino Workshop", "Laser Cutter", "Rollin Halloween", "Robolympics", "3D Printer Camp", "Summer Camp", "AI CoP", "FLL"];

describe("dev seed-helpers (integration)", () => {
    beforeAll(async () => {
        await truncateAll();
        await seedBaseline(fixtureClient);
    });

    afterAll(async () => {
        // This suite seeds the baseline personas — including a BOARD member — into the
        // DB every integration suite shares. Leaving them behind makes any later suite
        // that reasons about global role counts fail on ambient fixtures, so truncate
        // back to empty rather than just disconnecting.
        await truncateAll();
        // The truncate also wipes the Org row the org_registry migration inserts, which
        // later suites in this worker resolve through getOrg(); restore that baseline.
        await prisma.org.create({ data: { id: "treehouse", name: "Treehouse" } });
        await prisma.$disconnect();
    });

    it("seedBaseline creates the standard personas + sample program", async () => {
        const personas = await prisma.person.count();
        expect(personas).toBeGreaterThanOrEqual(9);
        expect(await prisma.program.count()).toBeGreaterThanOrEqual(1);
        expect(await prisma.person.findUnique({ where: { email: "boardmember@example.com" } })).not.toBeNull();
    });

    it("dates seeded days on the org's day when UTC is already on the next one", async () => {
        const dayOf = async (email: string) => prisma.person.findUniqueOrThrow({
            where: { email }, select: { lastBackgroundCheck: true, dateOfBirth: true },
        });
        // 7:30 PM on 15 January in the default zone.
        jest.useFakeTimers({
            now: new Date("2026-01-16T01:30:00.000Z"),
            doNotFake: ["nextTick", "queueMicrotask", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        });
        try {
            await seedBaseline(fixtureClient);
            const orgDay = new Date("2026-01-15T00:00:00.000Z");
            expect((await dayOf("boardmember@example.com")).lastBackgroundCheck).toEqual(orgDay);
            expect((await dayOf("program.lead@example.com")).lastBackgroundCheck).toEqual(orgDay);
            expect((await dayOf("child.family@example.com")).dateOfBirth).toEqual(new Date("2016-01-15T00:00:00.000Z"));
        } finally {
            jest.useRealTimers();
            await seedBaseline(fixtureClient);
        }
    });

    it("leaves no household with members but no lead", async () => {
        expect(await prisma.household.count({ where: LEADLESS_HOUSEHOLD_WHERE })).toBe(0);
    });

    it("keys every seeded tool by its name", async () => {
        const tools = await prisma.tool.findMany({ select: { name: true, nameKey: true } });
        expect(tools.length).toBeGreaterThan(0);
        for (const t of tools) expect(t.nameKey).toBe(toolNameKey(t.name));
    });

    it("seeded Board, BG reviewer and Finance holders are Key Volunteers with a signed agreement", async () => {
        for (const email of ["keyholder1@example.com"]) {
            const person = await prisma.person.findUniqueOrThrow({ where: { email }, select: { id: true } });
            expect(await prisma.personRole.count({ where: { personId: person.id, role: "KEY_VOLUNTEER" } })).toBe(0);
        }
        for (const email of ["boardmember@example.com", "bg.reviewer@example.com", "finance@example.com"]) {
            const person = await prisma.person.findUniqueOrThrow({ where: { email }, select: { id: true } });
            expect(await prisma.personRole.findUnique({ where: { personId_role: { personId: person.id, role: "KEY_VOLUNTEER" } } })).not.toBeNull();
            expect(await prisma.orgMembershipProcess.count({
                where: { subjectPersonId: person.id, kind: "KEY_VOLUNTEER_AGREEMENT", status: "ACTIVE" },
            })).toBe(1);
        }
        // Re-seeding opens nothing new.
        await seedBaseline(fixtureClient);
        expect(await prisma.orgMembershipProcess.count({ where: { kind: "KEY_VOLUNTEER_AGREEMENT", status: { not: "ACTIVE" } } })).toBe(0);
    });

    describe("seeded program spread", () => {
        const DAY = 24 * 60 * 60 * 1000;
        let today: Date;
        beforeAll(async () => { today = await orgToday(); });
        const byName = (name: string) =>
            prisma.program.findFirstOrThrow({
                where: { name },
                include: { participants: true, events: { include: { visits: true } } },
            });

        it("keeps Woodworking 101 for the flow tests", async () => {
            const program = await byName("Woodworking 101");
            expect(classify(program, today)).toBe("ON_SALE");
        });

        it.each([
            ["Science Fair", "FINISHED"],
            ["FRC Team", "SALE_ENDED"],
            ["Arduino Workshop", "ON_SALE"],
            ["Laser Cutter", "ON_SALE"],
            ["Rollin Halloween", "SALE_ENDED"],
            ["Robolympics", "NOT_ON_SALE"],
            ["3D Printer Camp", "ON_SALE"],
            ["Summer Camp", "ON_SALE"],
            ["AI CoP", "ON_SALE"],
            ["FLL", "ON_SALE"],
        ])("%s is in sale state %s with a lead and an event", async (name, state) => {
            const program = await byName(name);
            expect(classify(program, today)).toBe(state);
            expect(program.leadMentorId).not.toBeNull();
            expect(program.events.length).toBeGreaterThanOrEqual(1);
        });

        it("dates sit where each name says, relative to today", async () => {
            const finished = await byName("Science Fair");
            expect(finished.endAt.getTime()).toBeLessThan(today.getTime());

            const running = await byName("FRC Team");
            expect(running.phase).toBe("RUNNING");
            expect(running.startAt.getTime()).toBeLessThan(today.getTime());
            expect(running.endAt.getTime()).toBeGreaterThan(today.getTime());

            const upcoming = await byName("Arduino Workshop");
            expect(upcoming.phase).toBe("UPCOMING");
            expect(upcoming.startAt.getTime()).toBeGreaterThan(today.getTime());

            const nearOffSale = await byName("Laser Cutter");
            const offSaleIn = effectiveOffSaleAt(nearOffSale).getTime() - today.getTime();
            expect(offSaleIn).toBeGreaterThan(0);
            expect(offSaleIn).toBeLessThanOrEqual(2 * DAY);

            const offSale = await byName("Rollin Halloween");
            expect(offSale.phase).toBe("UPCOMING");
            expect(offSale.startAt.getTime()).toBeGreaterThan(today.getTime());
        });

        it("the full program is at capacity, so enrollment reads as full", async () => {
            const full = await byName("3D Printer Camp");
            const active = full.participants.filter((p) => p.status === "ACTIVE").length;
            expect(active).toBe(full.maxParticipants);
            expect(enrollmentClosedBy(full, active, today)).toBe("FULL");
        });

        it("the next-year program runs in the membership year after this one", async () => {
            const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
            const boundary = settings.orgMembershipYearBoundary!;
            const program = await byName("Summer Camp");
            expect(program.appliesToYear).toBe(membershipYearOf(boundary, today) + 1);
            expect(program.startAt.getTime()).toBeGreaterThanOrEqual(nextBoundary(boundary, today).getTime());
        });

        it("contract signing goes to the in-app mock", async () => {
            const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
            expect(settings.devSigningTarget).toBe("debug");
        });

        it("membership fees are $500, and $50 for volunteer families", async () => {
            const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
            expect([settings.standardMembershipFeeCents, settings.volunteerMembershipFeeCents]).toEqual([50000, 5000]);
        });

        it("the tax id is a placeholder no real EIN can be", async () => {
            const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
            expect(settings.taxIdNumber).toBe("00-1234567");
        });

        it("members-only and age-range programs carry their limits", async () => {
            expect((await byName("AI CoP")).orgMemberOnly).toBe(true);
            const ages = await byName("FLL");
            expect([ages.minAge, ages.maxAge]).toEqual([12, 17]);
        });

        it("finished and running programs have participants and attended events", async () => {
            for (const name of ["Science Fair", "FRC Team"]) {
                const program = await byName(name);
                expect(program.participants.length).toBeGreaterThan(0);
                const visits = program.events.flatMap((e) => e.visits);
                expect(visits.length).toBeGreaterThan(0);
                expect(visits.every((v) => v.departedAt !== null)).toBe(true);
            }
        });

        it("reseeding creates no duplicates", async () => {
            await seedBaseline(fixtureClient);
            const seeded = await prisma.program.groupBy({
                by: ["name"],
                where: { name: { in: [...SPREAD, "Woodworking 101"] } },
                _count: true,
            });
            expect(seeded).toHaveLength(11);
            expect(seeded.every((g) => g._count === 1)).toBe(true);
        });

        it("a program whose event fails to write is rolled back, so the next seed builds it whole", async () => {
            const name = "Arduino Workshop";
            const { id } = await prisma.program.findFirstOrThrow({ where: { name } });
            await prisma.event.deleteMany({ where: { programId: id } });
            await prisma.program.delete({ where: { id } });
            const dropFixture = () => prisma.$executeRawUnsafe(`ALTER TABLE "Event" DROP CONSTRAINT IF EXISTS seed_spread_fail`);
            try {
                await dropFixture();
                await prisma.$executeRawUnsafe(`ALTER TABLE "Event" ADD CONSTRAINT seed_spread_fail CHECK (name <> 'Arduino Workshop session')`);
                await expect(seedBaseline(fixtureClient)).rejects.toThrow();
            } finally {
                await dropFixture();
            }
            expect(await prisma.program.findFirst({ where: { name } })).toBeNull();

            await seedBaseline(fixtureClient);
            expect((await byName(name)).events).toHaveLength(1);
        });
    });

    it("+ Family adds a household with a lead, a partner, and a youth", async () => {
        const before = await prisma.person.count();
        const summary = await createFamily(fixtureClient);
        expect(summary).toMatch(/Test Family/);
        expect(await prisma.person.count()).toBe(before + 3);
        // The created household has exactly one lead.
        const household = await prisma.household.findFirst({
            where: { name: { startsWith: "Test Family" } },
            include: { householdMembers: true },
            orderBy: { id: "desc" },
        });
        expect(household?.householdMembers.filter((m) => m.isHouseholdLead).length).toBe(1);
        expect(household?.householdMembers.length).toBe(3);
    });

    it("+ Program adds a program led by a person with an email, with two participants", async () => {
        const summary = await createProgram(fixtureClient);
        expect(summary).toMatch(/Test Program/);
        const program = await prisma.program.findFirst({
            where: { name: { startsWith: "Test Program" } },
            include: { participants: true, leadMentor: { select: { email: true } } },
            orderBy: { id: "desc" },
        });
        expect(program?.participants.length).toBe(2);
        expect(program?.leadMentor.email).toBeTruthy();
    });

    it("+ Event adds an event with RSVPs", async () => {
        const summary = await createEvent(fixtureClient);
        expect(summary).toMatch(/Test Event/);
        const event = await prisma.event.findFirst({
            where: { name: { startsWith: "Test Event" } },
            include: { rsvps: true },
            orderBy: { id: "desc" },
        });
        expect(event?.rsvps.length).toBe(3);
    });

    it("+ Check-ins adds visits and badge events", async () => {
        const visitsBefore = await prisma.visit.count();
        const summary = await createCheckins(fixtureClient);
        expect(summary).toMatch(/check-ins/);
        expect(await prisma.visit.count()).toBeGreaterThan(visitsBefore);
        expect(await prisma.rawBadgeLog.count()).toBeGreaterThan(0);
    });

    it("reset (truncate + reseed) clears macro data, restores baseline, and preserves the ledger", async () => {
        // A ledger row written before a reset must survive it (it is the cross-tester memory).
        await prisma.devLedger.create({
            data: { action: "login", realActor: "tester@innovationtreehouse.org", detail: "pre-reset" },
        });
        const ledgerBefore = await prisma.devLedger.count();

        // The reset's own truncate, which keeps ids running, run twice so reseeding meets ids above the first seed's.
        const originalEnv = process.env.CHECKIN_ENV;
        process.env.CHECKIN_ENV = "local";
        try {
            await truncateDevDatabases(prisma, () => seedBaseline(fixtureClient), []);
            await truncateDevDatabases(prisma, () => seedBaseline(fixtureClient), []);
            await seedBaseline(fixtureClient);
        } finally {
            process.env.CHECKIN_ENV = originalEnv;
        }

        // Macro fixtures are gone…
        expect(await prisma.program.findFirst({ where: { name: { startsWith: "Test Program" } } })).toBeNull();
        expect(await prisma.household.findFirst({ where: { name: { startsWith: "Test Family" } } })).toBeNull();
        // …baseline is back…
        expect(await prisma.person.findUnique({ where: { email: "boardmember@example.com" } })).not.toBeNull();
        // …and the ledger survived the truncation.
        expect(await prisma.devLedger.count()).toBe(ledgerBefore);
        // …and a later seed finds the tools by name rather than adding a second set.
        const tools = await prisma.tool.groupBy({ by: ["name"], _count: true });
        expect(tools.map((t) => [t.name, t._count]).sort()).toEqual([["Drill Press", 1], ["Table Saw", 1]]);

        await prisma.devLedger.deleteMany({ where: { detail: "pre-reset" } });
    });
});
