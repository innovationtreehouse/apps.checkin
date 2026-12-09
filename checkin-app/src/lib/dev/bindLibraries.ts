import { configureCatalogRuntime } from "@/lib/catalog/configure";
import { configureLocalInventoryRuntime } from "@/lib/localInventory/configure";
import { configureRuntime as configureBulkDonationRuntime } from "@/lib/bulkDonation/configure";
import { configureRuntime as configureExpenseRuntime } from "@/lib/expense/configure";
import { configureRuntime as configureIncomeRuntime } from "@/lib/income/configure";

/** Binds the libraries seedLibraries calls into, as instrumentation.ts does at server boot, for the CLI seed. */
export function bindLibraryRuntimes(): void {
    configureCatalogRuntime();
    configureLocalInventoryRuntime();
    configureBulkDonationRuntime();
    configureExpenseRuntime();
    configureIncomeRuntime();
}
