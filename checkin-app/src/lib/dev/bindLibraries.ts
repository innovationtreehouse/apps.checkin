import { configureCatalogRuntime } from "@/lib/catalog/configure";
import { configureLocalInventoryRuntime } from "@/lib/localInventory/configure";
import { configureRuntime as configureBulkDonationRuntime } from "@/lib/bulkDonation/configure";
import { configureRuntime as configureExpenseRuntime } from "@/lib/expense/configure";
import { configureRuntime as configureIncomeRuntime } from "@/lib/income/configure";
import { configureRuntime as configureWorkflowMappingRuntime } from "@/lib/workflowMapping/configure";
import { configureRuntime as configureReceiptRuntime } from "@/lib/receipt/configure";

/** Binds the libraries seedLibraries and seedPipeline call into, as instrumentation.ts does at server boot, for the CLI seed. */
export function bindLibraryRuntimes(): void {
    configureCatalogRuntime();
    configureLocalInventoryRuntime();
    configureBulkDonationRuntime();
    configureExpenseRuntime();
    configureIncomeRuntime();
    configureWorkflowMappingRuntime();
    configureReceiptRuntime();
}
