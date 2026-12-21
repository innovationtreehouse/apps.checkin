import type { BooksMapRole } from "@checkin/quickbooks";
// Relative imports only: packages/quickbooks/scripts/sandbox-setup.ts loads this file outside the app.
import { programProductSlug } from "../shopify/productSlug";

// The names the dev reset's link step looks up in the QuickBooks sandbox and the
// Shopify dev store, and that the one-time setup scripts create. The local
// stand-in lists carry the same names, so a local reset links too.

/** The sandbox's Classes by full name; a colon marks a sub-Class. */
export const DEV_SEED_CLASSES = [
    "Administrative",
    "AI CoP",
    "Capital",
    "Clearing",
    "Facility",
    "Free Member Programs",
    "Restricted Funds",
    "Shop",
    "Sponsored Programs",
    "Sponsored Programs:3D Printer Camp",
    "Sponsored Programs:Arduino Workshop",
    "Sponsored Programs:FLL",
    "Sponsored Programs:FLL Camp",
    "Sponsored Programs:FLL Explore",
    "Sponsored Programs:FRC Team",
    "Sponsored Programs:Informal Lego",
    "Sponsored Programs:Laser Cutter",
    "Sponsored Programs:Partner Programs",
    "Sponsored Programs:Rise Drone",
    "Sponsored Programs:Robolympics",
    "Sponsored Programs:Rollin Halloween",
    "Sponsored Programs:Science Fair",
    "Sponsored Programs:Science Programs",
    "Sponsored Programs:Summer Camp",
    "Sponsored Programs:Woodworking",
] as const;

/**
 * The sandbox's accounts by full name and QuickBooks account type; a colon marks a sub-account.
 * `accountSubType` is QuickBooks' detail type, set where its default for the type is refused.
 */
export const DEV_SEED_ACCOUNTS: readonly { name: string; accountType: string; accountSubType?: string }[] = [
    { name: "Cash", accountType: "Bank" },
    { name: "In-kind Clearing", accountType: "Bank" },
    { name: "CD", accountType: "Bank" },
    { name: "Checking", accountType: "Bank" },
    { name: "Money Market", accountType: "Bank" },
    { name: "Shopify Account", accountType: "Bank" },
    { name: "Stripe Account", accountType: "Bank" },
    { name: "Accounts Receivable (A/R)", accountType: "Accounts Receivable" },
    { name: "FIRST Grant Fund", accountType: "Other Current Asset" },
    { name: "Inventory Asset", accountType: "Other Current Asset" },
    { name: "Net Assets Released from Restriction", accountType: "Other Current Asset" },
    { name: "Payments to deposit", accountType: "Other Current Asset" },
    { name: "Prepaid expenses", accountType: "Other Current Asset" },
    { name: "Restricted Funds", accountType: "Other Current Asset" },
    { name: "Uncategorized Asset", accountType: "Other Current Asset" },
    { name: "Accumulated depreciation", accountType: "Fixed Asset", accountSubType: "AccumulatedDepreciation" },
    { name: "Fixed Asset Tools Equipment", accountType: "Fixed Asset", accountSubType: "MachineryAndEquipment" },
    { name: "Furniture & fixtures", accountType: "Fixed Asset", accountSubType: "FurnitureAndFixtures" },
    { name: "Improvements", accountType: "Fixed Asset", accountSubType: "LeaseholdImprovements" },
    { name: "Security deposits", accountType: "Other Asset" },
    { name: "Accounts Payable (A/P)", accountType: "Accounts Payable" },
    { name: "Credit Card", accountType: "Credit Card" },
    { name: "Customer prepayments", accountType: "Other Current Liability" },
    { name: "Net Assets with Donor Restriction", accountType: "Equity", accountSubType: "PartnersEquity" },
    { name: "Net Assets without Donor Restriction", accountType: "Equity", accountSubType: "PartnersEquity" },
    { name: "Opening balance equity", accountType: "Equity" },
    { name: "Retained Earnings", accountType: "Equity" },
    { name: "Billable Expenditure Revenue", accountType: "Income" },
    { name: "Contributed income", accountType: "Income" },
    { name: "Contributed income:Corporate & foundation grants", accountType: "Income" },
    { name: "Contributed income:Corporate & foundation grants:Matching Funds", accountType: "Income" },
    { name: "Contributed income:Corporate & foundation grants:Volunteering Match", accountType: "Income" },
    { name: "Contributed income:Donations directed by individuals", accountType: "Income" },
    { name: "Contributed income:Donations directed by individuals:Restricted Donations by individuals", accountType: "Income" },
    { name: "Contributed income:Government grants & contracts", accountType: "Income" },
    { name: "Contributed income:Grants from other nonprofits", accountType: "Income" },
    { name: "Contributed income:Grants from other nonprofits:Individual Donation (Indirect)", accountType: "Income" },
    { name: "Contributed income:In-kind donations", accountType: "Income" },
    { name: "Investment income", accountType: "Income" },
    { name: "Membership Fee", accountType: "Income" },
    { name: "Payment Plan", accountType: "Income" },
    { name: "Program Fees", accountType: "Income" },
    { name: "Reimbursement from Members", accountType: "Income" },
    { name: "Sales of Product Revenue", accountType: "Income" },
    { name: "Shipping Revenue", accountType: "Income" },
    { name: "Unapplied Cash Payment Revenue", accountType: "Income" },
    { name: "Uncategorized Income", accountType: "Income" },
    { name: "Cost of Goods Sold", accountType: "Cost of Goods Sold" },
    { name: "Advertising & marketing", accountType: "Expense" },
    { name: "Advertising & marketing:Listing fees", accountType: "Expense" },
    { name: "Advertising & marketing:Social media", accountType: "Expense" },
    { name: "Advertising & marketing:Website ads", accountType: "Expense" },
    { name: "Awards & grants to others", accountType: "Expense" },
    { name: "Bad Debt", accountType: "Expense" },
    { name: "Contract & professional fees", accountType: "Expense" },
    { name: "Contract & professional fees:Accounting fees", accountType: "Expense" },
    { name: "Contract & professional fees:Fundraising fees", accountType: "Expense" },
    { name: "Contract & professional fees:Investment management fees", accountType: "Expense" },
    { name: "Contract & professional fees:Legal fees", accountType: "Expense" },
    { name: "Information Technology", accountType: "Expense" },
    { name: "Information Technology:Hardware", accountType: "Expense" },
    { name: "Information Technology:Software & apps", accountType: "Expense" },
    { name: "Insurance", accountType: "Expense" },
    { name: "Insurance:Directors & officers insurance", accountType: "Expense" },
    { name: "Insurance:Liability insurance", accountType: "Expense" },
    { name: "Insurance:Property insurance", accountType: "Expense" },
    { name: "Interest paid", accountType: "Expense" },
    { name: "Occupancy", accountType: "Expense" },
    { name: "Occupancy:Cleaning", accountType: "Expense" },
    { name: "Occupancy:Facility Fees", accountType: "Expense" },
    { name: "Occupancy:Rent", accountType: "Expense" },
    { name: "Occupancy:Utilities", accountType: "Expense" },
    { name: "Office expenses", accountType: "Expense" },
    { name: "Office expenses:Bank fees & service charges", accountType: "Expense" },
    { name: "Office expenses:Equipment lease & maintenance", accountType: "Expense" },
    { name: "Office expenses:Expensed Furniture", accountType: "Expense" },
    { name: "Office expenses:Internet & TV services", accountType: "Expense" },
    { name: "Office expenses:Memberships & subscriptions", accountType: "Expense" },
    { name: "Office expenses:Merchant account fees", accountType: "Expense" },
    { name: "Office expenses:Office supplies", accountType: "Expense" },
    { name: "Office expenses:Printing & photocopying", accountType: "Expense" },
    { name: "Office expenses:Shipping & postage", accountType: "Expense" },
    { name: "Office expenses:Small tools & equipment", accountType: "Expense" },
    { name: "Office expenses:Small tools & equipment:Program Capital Expenses", accountType: "Expense" },
    { name: "Program Capital Expenses", accountType: "Expense" },
    { name: "Programs", accountType: "Expense" },
    { name: "Programs:Program Registration", accountType: "Expense" },
    { name: "Purchases", accountType: "Expense" },
    { name: "QuickBooks Payments Fees", accountType: "Expense" },
    { name: "Repairs & maintenance", accountType: "Expense" },
    { name: "Supplies", accountType: "Expense" },
    { name: "Supplies:Non-Robot Supplies", accountType: "Expense" },
    { name: "Supplies:Robot Competition Infratructure", accountType: "Expense" },
    { name: "Supplies:Robot Parts", accountType: "Expense" },
    { name: "Supplies:Supplies & materials", accountType: "Expense" },
    { name: "Travel", accountType: "Expense" },
    { name: "Travel:Airfare", accountType: "Expense" },
    { name: "Travel:Hotels", accountType: "Expense" },
    { name: "Travel:Taxis or shared rides", accountType: "Expense" },
    { name: "Travel:Travel Meals", accountType: "Expense" },
    { name: "Travel:Vehicle rental", accountType: "Expense" },
    { name: "Unapplied Cash Bill Payment Expenditure", accountType: "Expense" },
    { name: "Uncategorized Expense", accountType: "Expense" },
    { name: "Depreciation", accountType: "Other Expense" },
    { name: "Facility Allocation", accountType: "Other Expense" },
    { name: "Vehicle expenses", accountType: "Other Expense" },
    { name: "Vehicle expenses:Parking & tolls", accountType: "Other Expense" },
    { name: "Vehicle expenses:Vehicle fines & penalties", accountType: "Other Expense" },
    { name: "Vehicle expenses:Vehicle gas & fuel", accountType: "Other Expense" },
    { name: "Tips & gratuities", accountType: "Expense" },
];

/** The sandbox account each books-map role books to, by full name. */
export const DEV_SEED_ROLE_ACCOUNTS: Record<BooksMapRole, string> = {
    SHOPIFY_BANK: "Shopify Account",
    SHOPIFY_CHARGE_REMAINDER: "Customer prepayments",
    SHOPIFY_FEES: "Office expenses:Merchant account fees",
    SHOPIFY_ADJUSTMENTS: "Uncategorized Income",
    SHOPIFY_CUSTOM_ITEMS: "Sales of Product Revenue",
    BENEVITY_BANK: "Checking",
    EXPENSE_PAYMENT: "Credit Card",
    EXPENSE_TIP: "Tips & gratuities",
    EXPENSE_FEES: "Office expenses:Bank fees & service charges",
    INKIND_INCOME: "Contributed income:In-kind donations",
    INKIND_CLEARING: "In-kind Clearing",
};

const SPONSORED = "Sponsored Programs:";

/** The org-level buckets, each named as its Class. Capital, Clearing, Restricted Funds and the Sponsored Programs parent are Classes with no bucket. */
export const DEV_SEED_ORG_LEVEL_BUCKETS = ["Facility", "Shop", "Administrative", "Free Member Programs"] as const;

/** Each seeded bucket's sandbox Class: bucket name → the Class's full name. Woodworking's bucket keeps the flow tests' program name. */
export const DEV_SEED_BUCKET_CLASSES: Record<string, string> = Object.fromEntries([
    ...DEV_SEED_ORG_LEVEL_BUCKETS.map((name) => [name, name]),
    ["AI CoP", "AI CoP"],
    ...DEV_SEED_CLASSES.filter((c) => c.startsWith(SPONSORED)).map((c) => {
        const leaf = c.slice(SPONSORED.length);
        return [leaf === "Woodworking" ? "Woodworking 101" : leaf, c];
    }),
]);

/** The dev-store product that sells membership: one variant per membership year, titled with its opening year ("2026"). */
export const DEV_SEED_MEMBERSHIP_HANDLE = "dev-seed-membership";

/** The membership-year boundary the seed writes when none is set: 1 September. */
export const DEV_SEED_YEAR_BOUNDARY = new Date(Date.UTC(2000, 8, 1));

/** The dev-store discount code the link step writes to BoardSettings.volunteerFamilyDiscountCode. */
export const DEV_SEED_VOLUNTEER_DISCOUNT_CODE = "DEVSEEDVOLUNTEER";

/** The seeded programs, each with a public and a reserved-seat product in the dev store. */
export const DEV_SEED_PROGRAMS = [
    "Woodworking 101",
    "Science Fair",
    "FRC Team",
    "Arduino Workshop",
    "Laser Cutter",
    "Rollin Halloween",
    "Robolympics",
    "3D Printer Camp",
    "Summer Camp",
    "AI CoP",
    "FLL",
] as const;

/** The dev-store product handle for a seeded program's public product, or its reserved-seat product. */
export function devSeedProgramHandle(programName: string, kind: "public" | "claimant"): string {
    return `dev-seed-program-${programProductSlug(programName)}${kind === "claimant" ? "-reserved-seat" : ""}`;
}
