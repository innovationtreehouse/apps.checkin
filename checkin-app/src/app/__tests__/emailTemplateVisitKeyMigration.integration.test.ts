/**
 * @jest-environment node
 */
/**
 * Runs the committed check-in email key migration, then sends the email under its
 * new key, in one transaction that is rolled back.
 */
import { readFileSync } from "fs";
import { join } from "path";
import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { REGISTRY } from "@/lib/email-templates/registry";
import { renderTemplate, withDefaults } from "@/lib/email-templates/tokens";

const MIGRATION = join(__dirname, "../../../prisma/migrations/20261201130000_email_template_visit_key/migration.sql");
const OLD_KEY = "checkin.receipt";
const NEW_KEY = "checkin.visit";

class Rollback extends Error {}

afterAll(() => prisma.$disconnect());

function migrationStatements(): string[] {
    return readFileSync(MIGRATION, "utf8")
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s && s !== "BEGIN" && s !== "COMMIT");
}

type Row = { key: string; subject: string; body: string };

async function migrate(seed: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<Row[]> {
    let after: Row[] = [];
    await expect(
        prisma.$transaction(
            async (tx) => {
                await tx.emailTemplate.deleteMany({ where: { key: { in: [OLD_KEY, NEW_KEY] } } });
                await seed(tx);
                for (const stmt of migrationStatements()) await tx.$executeRawUnsafe(stmt);
                after = await tx.emailTemplate.findMany({
                    where: { key: { in: [OLD_KEY, NEW_KEY] } },
                    select: { key: true, subject: true, body: true },
                    orderBy: { key: "asc" },
                });
                throw new Rollback();
            },
            { timeout: 20_000 },
        ),
    ).rejects.toBeInstanceOf(Rollback);
    return after;
}

test("serves the Board's edit of the old key under the new key, keeping the old row", async () => {
    const edit = { subject: "{{name}} is here", body: "Hello from the Board, {{name}}." };
    const rows = await migrate((tx) => tx.emailTemplate.create({ data: { key: OLD_KEY, ...edit, updatedBy: 7 } }));

    expect(rows).toEqual([
        { key: OLD_KEY, ...edit },
        { key: NEW_KEY, ...edit },
    ]);

    const spec = REGISTRY[NEW_KEY];
    const copy = withDefaults(spec, rows.find((r) => r.key === NEW_KEY));
    const { subject, html } = renderTemplate(copy.subject, copy.body, spec.sampleCtx, spec.allowedTokens);
    expect(subject).toBe("Alex Rivera is here");
    expect(html).toContain("Hello from the Board, Alex Rivera.");
});

test("leaves a row already saved under the new key", async () => {
    const rows = await migrate(async (tx) => {
        await tx.emailTemplate.create({ data: { key: OLD_KEY, subject: "old", body: "old" } });
        await tx.emailTemplate.create({ data: { key: NEW_KEY, subject: "new", body: "new" } });
    });

    expect(rows.find((r) => r.key === NEW_KEY)).toEqual({ key: NEW_KEY, subject: "new", body: "new" });
});

test("adds nothing when the Board never edited the email", async () => {
    await expect(migrate(async () => undefined)).resolves.toEqual([]);
});
