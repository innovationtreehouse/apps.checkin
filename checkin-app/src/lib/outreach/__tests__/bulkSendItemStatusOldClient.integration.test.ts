/**
 * @jest-environment node
 */
/**
 * During a rolling deploy the previous release keeps writing BulkSendItem after its status column
 * becomes an enum. These run the SQL that release's Prisma client emits, with plain string args and
 * no casts, through the same driver adapter against the migrated column.
 */
import prisma from '@/lib/prisma';
import { BulkSendItemStatus } from '@/generated/prisma/client';

const T = `"public"."BulkSendItem"`;

describe("BulkSendItem.status written by the previous release's client", () => {
    let bulkSendId: number;

    // Completed, so it is never the in-flight send another suite looks for.
    beforeAll(async () => {
        bulkSendId = (await prisma.bulkSend.create({ data: { emailType: 'opening', audience: 'opening', senderId: 0, completedAt: new Date() } })).id;
    });

    afterAll(async () => {
        await prisma.bulkSendItem.deleteMany({ where: { bulkSendId } });
        await prisma.bulkSend.delete({ where: { id: bulkSendId } });
        await prisma.$disconnect();
    });

    const insert = (status: string) =>
        prisma.$queryRawUnsafe<{ id: number; status: unknown }[]>(
            `INSERT INTO ${T} ("bulkSendId","personId","email","variant","status") VALUES ($1,$2,$3,$4,$5) RETURNING ${T}."id", ${T}."status"`,
            bulkSendId, 0, 'old-client@example.com', 'renew', status,
        );

    it('inserts, filters, updates and groups with plain string args, and reads the status back as a string', async () => {
        const [row] = await insert('queued');
        expect(row.status).toBe('queued');

        const found = await prisma.$queryRawUnsafe<{ id: number }[]>(
            `SELECT ${T}."id", ${T}."status" FROM ${T} WHERE (${T}."bulkSendId" = $1 AND ${T}."status" IN ($2,$3)) OFFSET $4`,
            bulkSendId, 'queued', 'sending', 0,
        );
        expect(found).toHaveLength(1);

        const updated = await prisma.$executeRawUnsafe(
            `UPDATE ${T} SET "status" = $1 WHERE (${T}."id" = $2 AND ${T}."status" = $3)`,
            'sending', row.id, 'queued',
        );
        expect(updated).toBe(1);

        const grouped = await prisma.$queryRawUnsafe<{ status: unknown }[]>(
            `SELECT COUNT(*) AS "_count$_all", ${T}."status" FROM ${T} WHERE (${T}."bulkSendId" = $1 AND ${T}."status" NOT IN ($2,$3)) GROUP BY ${T}."status" OFFSET $4`,
            bulkSendId, 'queued', 'sent', 0,
        );
        expect(grouped.map((r) => r.status)).toEqual(['sending']);

        expect((await prisma.bulkSendItem.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(BulkSendItemStatus.sending);
    });

    it('refuses a value outside the enum', async () => {
        await expect(insert('QUEUED')).rejects.toThrow();
    });
});
