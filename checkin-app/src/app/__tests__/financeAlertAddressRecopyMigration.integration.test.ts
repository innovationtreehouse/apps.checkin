/**
 * @jest-environment node
 */
/**
 * Runs the committed finance-alert recopy migration against a settings row with its
 * alert address column restored, in one transaction that is rolled back.
 */
import { readFileSync } from "fs";
import { join } from "path";
import prisma from "@/lib/prisma";

const MIGRATION = join(__dirname, "../../../prisma/migrations/20261129120000_finance_alert_address_recopy/migration.sql");

class Rollback extends Error {}

afterAll(() => prisma.$disconnect());

function migrationStatements(): string[] {
    return readFileSync(MIGRATION, "utf8")
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

async function runWith(alert: string | null, finance: string | null): Promise<unknown> {
    let after: unknown;
    await expect(
        prisma.$transaction(
            async (tx) => {
                await tx.boardSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
                await tx.$executeRawUnsafe(`ALTER TABLE "BoardSettings" ADD COLUMN "alertEmailAddress" TEXT`);
                await tx.$executeRaw`UPDATE "BoardSettings" SET "alertEmailAddress" = ${alert}, "financeAlertEmailAddress" = ${finance} WHERE id = 1`;

                for (const stmt of migrationStatements()) await tx.$executeRawUnsafe(stmt);

                after = await tx.$queryRaw`SELECT "alertEmailAddress", "financeAlertEmailAddress" FROM "BoardSettings" WHERE id = 1`;
                throw new Rollback();
            },
            { timeout: 20_000 },
        ),
    ).rejects.toBeInstanceOf(Rollback);
    return after;
}

test("copies an alert address that differs from the finance list", async () => {
    await expect(runWith("new-alerts@example.com", "old-alerts@example.com")).resolves.toEqual([
        { alertEmailAddress: "new-alerts@example.com", financeAlertEmailAddress: "new-alerts@example.com" },
    ]);
});

test("copies an alert address into an unset finance list", async () => {
    await expect(runWith("alerts@example.com", null)).resolves.toEqual([
        { alertEmailAddress: "alerts@example.com", financeAlertEmailAddress: "alerts@example.com" },
    ]);
});

test("leaves a set finance list when the alert address is unset", async () => {
    await expect(runWith(null, "finance@example.com")).resolves.toEqual([
        { alertEmailAddress: null, financeAlertEmailAddress: "finance@example.com" },
    ]);
});

test("leaves a finance list that already matches", async () => {
    await expect(runWith("alerts@example.com", "alerts@example.com")).resolves.toEqual([
        { alertEmailAddress: "alerts@example.com", financeAlertEmailAddress: "alerts@example.com" },
    ]);
});
