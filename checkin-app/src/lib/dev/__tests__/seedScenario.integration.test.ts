import prisma from "@/lib/prisma";
import { runDevDataCheck } from "@/lib/dev/dataCheck";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { seedBaseline } from "@/lib/dev/seed-helpers";
import { seedScenario } from "@/lib/dev/seedScenario";
import { seedStates } from "@/lib/dev/seedStates";
import { LEADLESS_HOUSEHOLD_WHERE } from "@/lib/household/brokenCheck";

/**
 * The dashboard reset's scenario and states seeds against Postgres: each runs through the app's own
 * functions, so a changed guard in one of them fails here rather than on the dev reset.
 */

async function truncateAll() {
    const rows = await prisma.$queryRaw<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename NOT IN ('_prisma_migrations', 'DevLedger')
    `;
    const tables = rows.map((r) => `"${r.tablename}"`).join(", ");
    if (tables) await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE;`);
}

describe("dev scenario and states seeds (integration)", () => {
    beforeAll(async () => {
        await truncateAll();
        await seedBaseline(fixtureClient);
        await seedScenario(fixtureClient);
        await seedStates(fixtureClient);
    });

    afterAll(async () => {
        // Later suites in this worker resolve the Org row the truncate removes.
        await truncateAll();
        await prisma.org.create({ data: { id: "treehouse", name: "Treehouse" } });
        await prisma.$disconnect();
    });

    it("writes the scenario's and the states' households", async () => {
        for (const name of ["Okafor Family", "Petrov Family", "Halloran Family", "Adeyemi Family"]) {
            expect(await prisma.household.findFirst({ where: { name } })).not.toBeNull();
        }
    });

    it("enrolls the running program and gives it a bucket and staff", async () => {
        const frc = await prisma.program.findFirstOrThrow({ where: { name: "FRC Team" }, include: { participants: true, volunteers: true } });
        expect(frc.participants.length).toBeGreaterThanOrEqual(3);
        expect(frc.volunteers.length).toBe(2);
        expect(await prisma.budgetOwner.findFirst({ where: { name: "FRC Team" } })).not.toBeNull();
    });

    it("leaves no household with members but no lead", async () => {
        expect(await prisma.household.count({ where: LEADLESS_HOUSEHOLD_WHERE })).toBe(0);
    });

    it("passes the strict dev data check", async () => {
        const originalEnv = process.env.CHECKIN_ENV;
        process.env.CHECKIN_ENV = "local";
        try {
            const report = await runDevDataCheck(prisma);
            expect(report.people.notSeeded).toBe(0);
            expect(report.households.notSeeded).toBe(0);
            expect(report.linkedRows).toEqual([]);
        } finally {
            process.env.CHECKIN_ENV = originalEnv;
        }
    });

    it("a second run adds nothing", async () => {
        const before = await prisma.household.count();
        await seedScenario(fixtureClient);
        await seedStates(fixtureClient);
        expect(await prisma.household.count()).toBe(before);
    });
});
