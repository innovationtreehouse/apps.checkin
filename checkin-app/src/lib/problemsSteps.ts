import type { GiftStuckStep } from "@checkin/bulk-donation";
import type { ExpenseStuckStep } from "@checkin/expense";
import type { IncomeStuckStep } from "@checkin/income";
import type { InventoryStuckStep } from "@checkin/local-inventory";
import type { ReceiptStuckStep } from "@checkin/receipt";
import type { MappingStuckStep } from "@checkin/workflow-mapping";

/** The steps each library reports, by the library's name on the Problems list. */
interface LibrarySteps {
    receipt: ReceiptStuckStep;
    "workflow mapping": MappingStuckStep;
    expense: ExpenseStuckStep;
    gifts: GiftStuckStep;
    income: IncomeStuckStep;
    "local inventory": InventoryStuckStep;
}

/** A package library's name on the Problems list. */
export type LibraryName = keyof LibrarySteps;

/** A value for every step of every library; one with a step missing does not compile. */
export type StepTable<V> = { [L in LibraryName]: Record<LibrarySteps[L], V> };

/** The table's value for an item's step, or undefined for a library or step the table does not name. */
export function stepEntry<V>(table: StepTable<V>, { library, step }: { library: string; step: string }): V | undefined {
    const libraries: Record<string, Record<string, V>> = table;
    if (!Object.hasOwn(libraries, library)) return undefined;
    const steps = libraries[library];
    return Object.hasOwn(steps, step) ? steps[step] : undefined;
}
