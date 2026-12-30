/**
 * @jest-environment node
 */
/** Runs the committed migration that creates the BoardSettings row, in a transaction that is rolled back. */
import { readFileSync } from "fs";
import { join } from "path";
import type { BoardSettings } from "@/generated/prisma/client";
import { BOARD_SETTINGS_DEFAULTS } from "@/lib/boardSettings";
import type { TxClient } from "@/lib/db-client";
import prisma from "@/lib/prisma";

const MIGRATION = join(__dirname, "../../../prisma/migrations/20261222120000_board_settings_row/migration.sql");

class Rollback extends Error {}

afterAll(() => prisma.$disconnect());

function migrationStatements(): string[] {
    return readFileSync(MIGRATION, "utf8")
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

/** The settings rows after the migration runs on what `setUp` leaves in an empty table. */
async function rowsAfter(setUp: (tx: TxClient) => Promise<unknown>): Promise<BoardSettings[]> {
    let rows: BoardSettings[] = [];
    await expect(
        prisma.$transaction(async (tx) => {
            await tx.boardSettings.deleteMany();
            await setUp(tx);
            for (const stmt of migrationStatements()) await tx.$executeRawUnsafe(stmt);
            rows = await tx.boardSettings.findMany();
            throw new Rollback();
        }),
    ).rejects.toBeInstanceOf(Rollback);
    return rows;
}

test("creates a missing row with the column defaults", async () => {
    expect(await rowsAfter(async () => undefined)).toEqual([{ ...BOARD_SETTINGS_DEFAULTS, updatedAt: expect.any(Date) }]);
});

test("leaves an existing row as it is", async () => {
    const updatedAt = new Date("2026-01-01T00:00:00Z");
    const rows = await rowsAfter((tx) => tx.boardSettings.create({ data: { id: 1, bgRecheckMonths: 27, updatedAt } }));
    expect(rows).toEqual([{ ...BOARD_SETTINGS_DEFAULTS, bgRecheckMonths: 27, updatedAt }]);
});
