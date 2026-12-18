/**
 * Temporary System Status row: rows whose `status` holds a value outside its column's allowed set.
 * STATUS_COLUMNS is the one list of allowed values; the enum migration that replaces this row uses it.
 */
import { getPrisma as bulkDonationDb } from "@checkin/bulk-donation";
import { getPrisma as expenseDb } from "@checkin/expense";
import { getPrisma as catalogDb } from "@checkin/global-catalog";
import { getPrisma as incomeDb } from "@checkin/income";
import { getPrisma as inventoryDb } from "@checkin/local-inventory";
import { getPrisma as receiptDb } from "@checkin/receipt";
import prisma from "@/lib/prisma";
import { message, withTimeout, type ConfigCheck } from "@/lib/configHealth";

const ID = "status-values-outside-allowed";
const LABEL = "Status values outside the allowed set";

type Strays = Promise<{ status: string; _count: { _all: number } }[]>;
type Column = { model: string; allowed: string[]; strays: (notIn: string[]) => Strays };
type Database = { name: string; envVar: string | null; columns: Column[] };

const PROPOSAL = ["pending", "approved", "rejected", "mapped_to_existing"];
const ORG_EVENT = ["pending", "processed", "failed"];

export const STATUS_COLUMNS: Database[] = [
    {
        name: "checkin",
        envVar: null,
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
    {
        name: "bulk-donation",
        envVar: "BULK_DONATION_DATABASE_URL",
        columns: [
            {
                model: "DisbursementHold",
                allowed: ["PENDING", "RELEASED", "RESOLVED"],
                strays: async (notIn) => {
                    const rows = await bulkDonationDb().disbursementHold.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
    {
        name: "expense",
        envVar: "EXPENSE_DATABASE_URL",
        columns: [
            {
                model: "LineItemOwnerApproval",
                allowed: ["pending", "approved", "exception_raised", "finance_assigned", "rejected"],
                strays: async (notIn) => {
                    const rows = await expenseDb().lineItemOwnerApproval.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ExpenseHold",
                allowed: ["PENDING", "RESOLVED"],
                strays: async (notIn) => {
                    const rows = await expenseDb().expenseHold.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ProvisionalItemMap",
                allowed: PROPOSAL,
                strays: async (notIn) => {
                    const rows = await expenseDb().provisionalItemMap.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ReceivedExpensePayload",
                allowed: ["received", "applied", "failed"],
                strays: async (notIn) => {
                    const rows = await expenseDb().receivedExpensePayload.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ExpenseReceivedOrgEvent",
                allowed: ORG_EVENT,
                strays: async (notIn) => {
                    const rows = await expenseDb().expenseReceivedOrgEvent.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "CapitalAsset",
                allowed: ["tracked"],
                strays: async (notIn) => {
                    const rows = await expenseDb().capitalAsset.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
    {
        name: "global-catalog",
        envVar: "CATALOG_DATABASE_URL",
        columns: [
            {
                model: "ItemReferenceProposal",
                allowed: ["pending", "approved", "rejected", "superseded"],
                strays: async (notIn) => {
                    const rows = await catalogDb().itemReferenceProposal.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ConversionChallenge",
                allowed: ["pending", "accepted", "rejected"],
                strays: async (notIn) => {
                    const rows = await catalogDb().conversionChallenge.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ProvisionalItem",
                allowed: PROPOSAL,
                strays: async (notIn) => {
                    const rows = await catalogDb().provisionalItem.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
    {
        name: "income",
        envVar: "INCOME_DATABASE_URL",
        columns: [
            {
                model: "PayoutReconciliation",
                allowed: ["WAITING", "OPEN", "MATCHED", "POSTED", "RESOLVED"],
                strays: async (notIn) => {
                    const rows = await incomeDb().payoutReconciliation.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
    {
        name: "local-inventory",
        envVar: "LOCAL_INVENTORY_DATABASE_URL",
        columns: [
            {
                model: "InventoryProvisionalItem",
                allowed: PROPOSAL,
                strays: async (notIn) => {
                    const rows = await inventoryDb().inventoryProvisionalItem.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "InventoryMergeConflict",
                allowed: ["pending", "resolved"],
                strays: async (notIn) => {
                    const rows = await inventoryDb().inventoryMergeConflict.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "InventoryReceivedOrgEvent",
                allowed: ORG_EVENT,
                strays: async (notIn) => {
                    const rows = await inventoryDb().inventoryReceivedOrgEvent.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
            {
                model: "ReceivedInventoryDelta",
                allowed: ["applied", "failed"],
                strays: async (notIn) => {
                    const rows = await inventoryDb().receivedInventoryDelta.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
                    return rows;
                },
            },
        ],
    },
    {
        name: "receipt",
        envVar: "RECEIPT_DATABASE_URL",
        columns: [
            {
                model: "ReceiptMailItem",
                allowed: ["held", "deferred", "assigned", "discarded", "refused"],
                strays: async (notIn) => {
                    const rows = await receiptDb().receiptMailItem.groupBy({ by: ["status"], where: { status: { notIn } }, _count: { _all: true } });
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

/** Green at 0; red naming each stray value and its count, each unreadable column and each database not configured. */
export async function statusValuesCheck(): Promise<ConfigCheck> {
    const total = STATUS_COLUMNS.reduce((n, d) => n + d.columns.length, 0);
    const lines = await Promise.all(
        STATUS_COLUMNS.map(async (database) => {
            if (database.envVar && !process.env[database.envVar]) return [`${database.name} database: not configured`];
            return (await Promise.all(database.columns.map(columnLine))).filter((l): l is string => l !== null);
        }),
    );
    const problems = lines.flat();
    return problems.length === 0
        ? { id: ID, label: LABEL, ok: true, detail: `0 in all ${total} columns.` }
        : { id: ID, label: LABEL, ok: false, detail: `${problems.join("; ")}.` };
}
