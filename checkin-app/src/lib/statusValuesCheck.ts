/**
 * Temporary System Status row: rows whose `status` holds a value outside its column's allowed set.
 * STATUS_COLUMNS is the one list of allowed values; the enum migration that replaces this row uses it.
 */
import prisma from "@/lib/prisma";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";

const ID = "status-values-outside-allowed";
const LABEL = "Status values outside the allowed set";

type Strays = Promise<{ status: string; _count: { _all: number } }[]>;
type Column = { model: string; allowed: string[]; strays: (notIn: string[]) => Strays };
type Database = { name: string; columns: Column[] };

export const STATUS_COLUMNS: Database[] = [
    {
        name: "checkin",
        columns: [
            {
                model: "BulkSendItem",
                allowed: ["queued", "sending", "sent", "failed", "skipped_denied", "skipped_not_member", "skipped_not_audience"],
                strays: async (notIn) => {
                    const rows = await prisma.bulkSendItem.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
];

async function columnLine(column: Column): Promise<string | null> {
    try {
        const rows = await withTimeout(column.strays(column.allowed), `The ${column.model} read`);
        if (rows.length === 0) return null;
        return `${column.model}: ${rows.map((r) => `"${r.status}" ×${r._count._all}`).join(", ")}`;
    } catch (err) {
        return `${column.model}: could not read it (${message(err)})`;
    }
}

/** Green at 0; red naming each stray value and its count, and each unreadable column. */
export async function statusValuesCheck(): Promise<ConfigCheck> {
    const total = STATUS_COLUMNS.reduce((n, d) => n + d.columns.length, 0);
    const lines = await Promise.all(
        STATUS_COLUMNS.map(async (database) => {
            return (await Promise.all(database.columns.map(columnLine))).filter((l): l is string => l !== null);
        }),
    );
    const problems = lines.flat();
    return problems.length === 0
        ? { id: ID, label: LABEL, ok: true, detail: `0 in all ${total} columns.` }
        : { id: ID, label: LABEL, ok: false, detail: `${problems.join("; ")}.` };
}
