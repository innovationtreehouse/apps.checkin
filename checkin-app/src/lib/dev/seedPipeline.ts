import type { FixtureClient } from "@/lib/dev/fixtureClient";
import { receiptRuntime, configureReceipt, fixtureOcr, readsInFlight, receiptService, orgSettingsService, db as receiptDb, type ReceiptPrincipal } from "@checkin/receipt";
import { workflowRuntime, configureWorkflowMapping, lineItemService, db as wmDb } from "@checkin/workflow-mapping";
import { db as expenseDb, expenseRuntime, configureExpense, checkAndProcessExpense, signLines, assignOwner, approveLine, raiseException, submitCapitalReview, getExpenseSettings, updateExpenseSettings, type ExpensePrincipal } from "@checkin/expense";
import { bulkDonationRuntime, configureBulkDonation, inKindAcceptService, db as bulkDonationDb } from "@checkin/bulk-donation";
import { db as catalogDb } from "@checkin/global-catalog";
import { getOrg } from "@/lib/components/host";
import { listQuickBooksAccounts } from "@/lib/finance/quickBooksLists";
import { isKnownAdult } from "@/lib/programAge";
import { parsePersonName } from "@/lib/person/name";

// Receipts into expense, stock and donations, after the library seeds. Receipts go in through the
// receipt library as the person who bought, and finance approves them as finance does, so the
// expense and stock that follow are the ones the pipeline writes. The caller gates the environment
// and binds the library runtimes; the seed swaps in the acting person and the fixture reader, and
// puts the caller's bindings back when it ends.

type Db = FixtureClient;
interface Actor { id: number; name: string; receipt: ReceiptPrincipal }

let acting: Actor | null = null;

async function actAs(prisma: Db, email: string): Promise<Actor> {
    const p = await prisma.person.findUniqueOrThrow({
        where: { email },
        select: { id: true, name: true, dateOfBirth: true, isDeclaredAdult: true, ageToCome: true, isBoardMember: true, roles: { select: { role: true } } },
    });
    const { given, surname } = parsePersonName(p.name);
    const roles = new Set(p.roles.map((r) => r.role));
    acting = {
        id: p.id,
        name: p.name,
        receipt: {
            id: p.id, name: p.name, firstName: given, lastName: surname ? surname.particles + surname.core : "", isAdult: isKnownAdult(p, new Date()),
            isBoardMember: p.isBoardMember, addsPeople: roles.has("FINANCE") || roles.has("OPERATIONS") || p.isBoardMember,
        },
    };
    return acting;
}

// ponytail: the swap is process-wide, so on the dashboard a request served during the seed acts as the seed's person; the reset owns dev for that minute.
async function withSeedBindings(run: () => Promise<void>): Promise<void> {
    const receipt = receiptRuntime.require();
    const workflow = workflowRuntime.require();
    const bulkDonation = bulkDonationRuntime.require();
    const principal = async () => (acting ? { id: acting.id, name: acting.name } : null);
    configureWorkflowMapping({ ...workflow, auth: { getPrincipal: principal } });
    configureBulkDonation({ ...bulkDonation, auth: { getPrincipal: principal } });
    configureReceipt({ ...receipt, ocr: fixtureOcr, auth: { getPrincipal: async () => acting?.receipt ?? null } });
    try {
        await run();
    } finally {
        acting = null;
        configureWorkflowMapping(workflow);
        configureBulkDonation(bulkDonation);
        configureReceipt(receipt);
    }
}

/** A one-page PDF naming the receipt, so the file viewer has something to show. */
function receiptPdf(lines: string[]): Buffer {
    const text = lines.map((l, i) => `BT /F1 12 Tf 50 ${750 - i * 18} Td (${l.replace(/[()\\]/g, "")}) Tj ET`).join("\n");
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let body = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((o, i) => {
        offsets.push(body.length);
        body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);

const LIBRARIES = ["receipt", "workflow_mapping", "expense"];
const STAFF = ["finance@example.com", "inventory.manager@example.com", "program.lead@example.com", "boardmember@example.com"];
const BUCKETS = ["Woodworking 101", "FRC Team", "Administrative", "Shop", "Laser Cutter", "FLL"];

/** Whether the scenario's people and buckets the pipeline names exist; only the dashboard reset seeds them. */
async function scenarioSeeded(prisma: Db): Promise<boolean> {
    const emails = [...new Set([...STAFF, ...RECEIPTS.map((r) => r.submitter)])];
    const [people, buckets] = await Promise.all([
        prisma.person.count({ where: { email: { in: emails } } }),
        prisma.budgetOwner.count({ where: { name: { in: BUCKETS } } }),
    ]);
    return people === emails.length && buckets === BUCKETS.length;
}

/** The CLI seed's pipeline step: runs it when the scenario is there, else says why not. */
export async function seedPipelineFromCli(prisma: Db): Promise<string> {
    if (!(await scenarioSeeded(prisma))) return "Receipt pipeline skipped: run the dashboard reset";
    const missing = await seedPipeline(prisma);
    return missing.length ? `Receipt pipeline skipped, no database for: ${missing.join(", ")}` : "Receipt pipeline seeded";
}

/** Seeds the pipeline once, or nothing and returns the libraries with no database URL. Runs after seedLibraries, and needs the scenario's people and buckets. */
export async function seedPipeline(prisma: Db): Promise<string[]> {
    const missing = LIBRARIES.filter((name) => !process.env[`${name.toUpperCase()}_DATABASE_URL`]);
    if (missing.length) return missing;
    // A second CLI seed on the same database would duplicate every receipt.
    if (await receiptDb.receipt.findFirst()) return [];
    const { id: orgId } = await getOrg();
    await withSeedBindings(async () => {
        // The org buys tax-exempt, so a receipt carrying tax goes to finance review.
        await actAs(prisma, "finance@example.com");
        await orgSettingsService.update({ taxExempt: true });
        const ids = new Map<string, string>();
        for (const spec of RECEIPTS) ids.set(spec.key, await seedReceipt(prisma, spec));
        await resolveMappingLines(prisma, ids);
        await moveExpenses(prisma, orgId, ids);
        await acceptCapitalGift(prisma, ids.get("in-kind-capital")!);
    });
    return [];
}

// Finance accepts the donated bandsaw; its value is over the capital threshold, so it waits on review.
async function acceptCapitalGift(prisma: Db, receiptId: string): Promise<void> {
    const finance = await prisma.person.findUniqueOrThrow({ where: { email: "finance@example.com" } });
    const shop = await prisma.budgetOwner.findFirstOrThrow({ where: { name: "Shop" } });
    const gift = await bulkDonationDb.inKindDonation.findFirstOrThrow({ where: { receiptId } });
    await inKindAcceptService.decide("receipt", gift.id, { outcome: "accept", bucketId: shop.id, confirmOutsideDonorHousehold: true, confirmGoodsReceived: true }, { actorUserId: finance.id, actorUsername: finance.name });
}

type Line = { description: string; partNumber?: string; manufacturer?: string; quantity: number; unitPrice: number; isDelayed?: boolean };
type Outcome = "finalize" | "finance_review" | "reject" | "discard" | "ocr_failed" | "submitter_review" | "as_uploaded";
interface ReceiptSpec {
    key: string;
    submitter: string;
    retailer: string;
    daysAgo: number;
    lines: Line[];
    tax?: number;
    /** A total that disagrees with the lines, for "Totals don't add up". */
    total?: number;
    reimburse?: boolean;
    donor?: { firstName: string; lastName: string; companyName: string | null };
    outcome: Outcome;
}

const HW = "Seed Hardware";
const RECEIPTS: ReceiptSpec[] = [
    // Finalized: each goes on to expense and, for catalog lines, to stock.
    { key: "owned", submitter: "adaeze.okafor@example.com", retailer: "TEST-Seed Hardware", daysAgo: 12, outcome: "finalize", lines: [
        { description: "Hex bolt 1/4-20 x 1in, box of 50", partNumber: "SH-HB1420", manufacturer: HW, quantity: 2, unitPrice: 11 },
        { description: "Wood glue 16oz", partNumber: "SH-WG16", manufacturer: HW, quantity: 1, unitPrice: 9.5, isDelayed: true },
    ] },
    { key: "new-local", submitter: "tunde.okafor@example.com", retailer: "TEST-Robot Parts Co", daysAgo: 9, outcome: "finalize", lines: [
        { description: "Servo motor, standard", partNumber: "SR-SV200", manufacturer: "Seed Robotics", quantity: 4, unitPrice: 18.75 },
    ] },
    { key: "unknown", submitter: "diego.moreno@example.com", retailer: "TEST-Electronics Depot", daysAgo: 8, outcome: "finalize", lines: [
        { description: "Soldering station 60W", partNumber: "ED-SS60", manufacturer: "Seed Tools", quantity: 1, unitPrice: 64 },
    ] },
    { key: "mixed", submitter: "rami.haddad@example.com", retailer: "TEST-Electronics Depot", daysAgo: 6, outcome: "finalize", lines: [
        { description: "Jumper wire kit", partNumber: "SE-JW120", manufacturer: "Seed Electronics", quantity: 2, unitPrice: 7.5 },
        { description: "Ultrasonic distance sensor", partNumber: "ED-US04", manufacturer: "Seed Sensors", quantity: 3, unitPrice: 4.25 },
    ] },
    { key: "non-inventory", submitter: "lucia.moreno@example.com", retailer: "TEST-Insurance Co", daysAgo: 20, outcome: "finalize", lines: [
        { description: "General liability premium, monthly", quantity: 1, unitPrice: 212 },
    ] },
    { key: "ready", submitter: "avery.quinn@example.com", retailer: "TEST-Seed Hardware", daysAgo: 18, outcome: "finalize", lines: [
        { description: "Wood screw #8 x 1-1/4in, box of 100", partNumber: "SH-WS8125", manufacturer: HW, quantity: 2, unitPrice: 9 },
    ] },
    { key: "post-error", submitter: "camila.moreno@example.com", retailer: "TEST-Seed Hardware", daysAgo: 16, outcome: "finalize", lines: [
        { description: "Wood glue 16oz", partNumber: "SH-WG16", manufacturer: HW, quantity: 3, unitPrice: 9.5 },
    ] },
    { key: "reimbursement", submitter: "lucia.moreno@example.com", retailer: "TEST-Craft Store", daysAgo: 4, reimburse: true, outcome: "finalize", lines: [
        { description: "Sandpaper assortment", partNumber: "SH-SPA", manufacturer: HW, quantity: 2, unitPrice: 8.99 },
        { description: "Safety glasses", partNumber: "SS-GL1", manufacturer: "Seed Safety", quantity: 4, unitPrice: 6.5 },
    ] },
    { key: "capital", submitter: "diego.moreno@example.com", retailer: "TEST-Laser Supply", daysAgo: 15, outcome: "finalize", lines: [
        { description: "Laser tube 80W replacement", quantity: 1, unitPrice: 1840 },
    ] },
    { key: "capital-period", submitter: "diego.moreno@example.com", retailer: "TEST-Machine Tools", daysAgo: 25, outcome: "finalize", lines: [
        { description: "Benchtop drill press", quantity: 1, unitPrice: 1295 },
    ] },
    { key: "exception", submitter: "rami.haddad@example.com", retailer: "TEST-Pizza Place", daysAgo: 3, outcome: "finalize", lines: [
        { description: "Team dinner, 12 pizzas", quantity: 12, unitPrice: 14 },
    ] },
    { key: "in-kind-capital", submitter: "tunde.okafor@example.com", retailer: "TEST-Seed Tool Supply", daysAgo: 11, outcome: "finalize",
        donor: { firstName: "Grace", lastName: "Hollis", companyName: "Seed Tool Supply" }, lines: [
            { description: "Bandsaw 14in, floor standing", quantity: 1, unitPrice: 1650 },
        ] },
    { key: "in-kind", submitter: "maja.lindqvist@example.com", retailer: "TEST-Seed Lumber", daysAgo: 10, outcome: "finalize",
        donor: { firstName: "Maja", lastName: "Lindqvist", companyName: null }, lines: [
            { description: "Birch plywood 1/2in sheet", partNumber: "SL-PLY12", manufacturer: "Seed Lumber", quantity: 6, unitPrice: 54 },
        ] },
    // One per state before finalizing.
    { key: "ocr-failed", submitter: "avery.quinn@example.com", retailer: "", daysAgo: 1, outcome: "ocr_failed", lines: [] },
    { key: "submitter-review", submitter: "henrik.sorensen@example.com", retailer: "", daysAgo: 1, outcome: "submitter_review", lines: [] },
    { key: "totals", submitter: "irina.petrov@example.com", retailer: "TEST-Seed Hardware", daysAgo: 2, total: 40, outcome: "as_uploaded", lines: [
        { description: "Wood screw #8 x 1-1/4in, box of 100", partNumber: "SH-WS8125", manufacturer: HW, quantity: 3, unitPrice: 9 },
    ] },
    { key: "duplicate", submitter: "lucia.moreno@example.com", retailer: "TEST-Seed Hardware", daysAgo: 12, outcome: "as_uploaded", lines: [
        { description: "Hex bolt 1/4-20 x 1in, box of 50", partNumber: "SH-HB1420", manufacturer: HW, quantity: 2, unitPrice: 11 },
        { description: "Wood glue 16oz", partNumber: "SH-WG16", manufacturer: HW, quantity: 1, unitPrice: 9.5 },
    ] },
    { key: "finance-review", submitter: "kenji.nakamura@example.com", retailer: "TEST-Electronics Depot", daysAgo: 5, tax: 3.2, outcome: "finance_review", lines: [
        { description: "Jumper wire kit", partNumber: "SE-JW120", manufacturer: "Seed Electronics", quantity: 5, unitPrice: 7.75 },
    ] },
    { key: "rejected", submitter: "marta.kowalski@example.com", retailer: "TEST-Coffee Shop", daysAgo: 7, tax: 1.1, outcome: "reject", lines: [
        { description: "Coffee for volunteers", quantity: 1, unitPrice: 13.4 },
    ] },
    { key: "discarded", submitter: "avery.quinn@example.com", retailer: "TEST-Seed Hardware", daysAgo: 2, total: 12, outcome: "discard", lines: [
        { description: "Wood glue 16oz", partNumber: "SH-WG16", manufacturer: HW, quantity: 1, unitPrice: 9.5 },
    ] },
];

const stateOf = async (id: string) => (await receiptDb.receiptDetail.findUniqueOrThrow({ where: { id } })).stage;

// The submitter confirms what they are asked to, then finance approves what it reviews.
async function finalize(prisma: Db, submitter: string, id: string): Promise<void> {
    if ((await stateOf(id)) === "submitter_review") {
        await actAs(prisma, submitter);
        await receiptService.submitterConfirm(id, await receiptService.get(id, "submitter"));
    }
    if ((await stateOf(id)) === "financial_review") {
        await actAs(prisma, "finance@example.com");
        await receiptService.approveFinancial(id, { shown: await receiptService.get(id, "finance") });
    }
}

const cents = (n: number) => Math.round(n * 100);
const dollars = (c: number) => (c / 100).toFixed(2);

async function seedReceipt(prisma: Db, spec: ReceiptSpec): Promise<string> {
    await actAs(prisma, spec.submitter);
    const lineCents = spec.lines.reduce((sum, l) => sum + cents(l.unitPrice) * l.quantity, 0);
    const total = spec.total !== undefined ? cents(spec.total) : lineCents + cents(spec.tax ?? 0);
    const pdf = receiptPdf([spec.retailer || `Store receipt ${spec.key}`, `Date ${daysAgo(spec.daysAgo)}`, ...spec.lines.map((l) => `${l.quantity} x ${l.description} @ ${l.unitPrice}`), `Total ${dollars(total)}`]);
    const read = spec.outcome === "ocr_failed" || spec.outcome === "submitter_review";
    const bound = receiptRuntime.require();
    if (spec.outcome === "ocr_failed") configureReceipt({ ...bound, ocr: { extract: async () => ({ success: false as const, kind: "data" as const, error: "The photo is too blurry to read" }) } });
    const uploaded = await receiptService.upload(pdf, "application/pdf", {
        ...(read ? {} : {
            details: {
                retailer: spec.retailer, receiptDate: daysAgo(spec.daysAgo), receiptTotal: dollars(total),
                ...(spec.tax ? { tax: spec.tax.toFixed(2) } : {}),
                lineItems: spec.lines.map((l) => ({ description: l.description, partNumber: l.partNumber ?? null, manufacturer: l.manufacturer ?? null, quantity: l.quantity, unitPrice: l.unitPrice, ...(l.isDelayed ? { isDelayed: true } : {}) })),
            },
        }),
        ...(spec.reimburse ? { needsReimbursement: true } : {}),
        ...(spec.donor ? { isInKind: true, donor: spec.donor } : {}),
    });
    // The upload reads its photo in the background; the seed waits for that read before going on.
    await Promise.all([...readsInFlight]).finally(() => configureReceipt(bound));
    if (spec.outcome === "discard") await receiptService.discard(uploaded.id, "submitter");
    if (spec.outcome === "finalize") await finalize(prisma, spec.submitter, uploaded.id);
    if (spec.outcome === "reject") {
        await actAs(prisma, "finance@example.com");
        await receiptService.rejectFinancial(uploaded.id, "Personal purchase, not reimbursable");
    }
    const after = await receiptDb.receipt.findUniqueOrThrow({ where: { id: uploaded.id }, include: { details: true } });
    console.log(`receipt ${spec.key}: ${after.details?.stage ?? "?"}`);
    return uploaded.id;
}

// The inventory manager's decisions on lines the catalog did not know: a new item for the
// soldering station, non-inventory for services and equipment; the mixed receipt's sensor waits.
async function resolveMappingLines(prisma: Db, ids: Map<string, string>): Promise<void> {
    await actAs(prisma, "inventory.manager@example.com");
    const received = async (key: string) => wmDb.receivedReceipt.findUniqueOrThrow({ where: { receiptId: ids.get(key)! }, include: { lineStatuses: true } });
    const electronics = await catalogDb.category.findFirstOrThrow({ where: { letter: "N" }, include: { subcategories: true } });

    const unknown = await received("unknown");
    await lineItemService.proposeProvisionalItem(unknown.id, unknown.lineStatuses[0].id, {
        proposedName: "Soldering station 60W", proposedCategoryId: electronics.id, proposedSubcategoryId: electronics.subcategories[0].id, proposedUsageBehavior: "Durable",
    });
    for (const key of ["non-inventory", "capital", "capital-period", "exception", "in-kind-capital"]) {
        const r = await received(key);
        for (const line of r.lineStatuses.filter((l) => l.recognitionStatus === "unrecognized")) await lineItemService.markNonInventory(r.id, line.id);
    }
}

/**
 * The capital-review thresholds, unless set, so expenses on dev and local route as they would with the Board's
 * values in place. Needs only the expense database: it runs before the library seeds, which stop on QuickBooks.
 */
export async function seedExpenseThresholds(prisma: Db): Promise<void> {
    if (!process.env.EXPENSE_DATABASE_URL) return;
    const { id: orgId } = await getOrg();
    const current = await getExpenseSettings(orgId);
    if (current.capitalTotalThresholdCents !== null || current.capitalLineItemThresholdCents !== null) return;
    await updateExpenseSettings(orgId, { capitalReviewEnabled: true, capitalTotalThresholdCents: 200000, capitalLineItemThresholdCents: 50000 }, await expensePrincipal(prisma, "boardmember@example.com"));
}

async function expensePrincipal(prisma: Db, email: string): Promise<ExpensePrincipal> {
    const p = await prisma.person.findUniqueOrThrow({ where: { email }, select: { id: true, name: true, isBoardMember: true, roles: { select: { role: true } } } });
    return { id: p.id, name: p.name, isFinance: p.roles.some((r) => r.role === "FINANCE"), isBoard: p.isBoardMember };
}

// Finance places each expense in a bucket and the bucket's owner decides, leaving one expense in
// each state the queues show. A line over the capital threshold (seedExpenseThresholds) goes to capital review.
async function moveExpenses(prisma: Db, orgId: string, ids: Map<string, string>): Promise<void> {
    const finance = await expensePrincipal(prisma, "finance@example.com");
    await seedExpenseAccounts(orgId);
    const owner = await expensePrincipal(prisma, "program.lead@example.com");
    const bucket = async (name: string) => (await prisma.budgetOwner.findFirstOrThrow({ where: { name } })).id;
    const approvals = async (key: string) => expenseDb.lineItemOwnerApproval.findMany({ where: { expenseId: ids.get(key)! }, orderBy: { id: "asc" } });
    const assign = async (key: string, bucketName: string) => {
        for (const a of await approvals(key)) await assignOwner(finance, ids.get(key)!, a.id, await bucket(bucketName));
    };

    await assign("owned", "Woodworking 101");
    await assign("new-local", "FRC Team");
    await assign("non-inventory", "Administrative");
    await assign("ready", "Shop");
    await assign("post-error", "Shop");
    await assign("capital", "Laser Cutter");
    await assign("capital-period", "Shop");
    await assign("exception", "FLL");

    for (const a of await approvals("capital")) await approveLine(owner, ids.get("capital")!, a.id);
    for (const a of await approvals("exception")) await raiseException(owner, ids.get("exception")!, a.id, "Team dinner was paid from the parents' fund, not the program");

    const drill = await expenseDb.expense.findUniqueOrThrow({ where: { id: ids.get("capital-period")! }, include: { lineItems: true } });
    if (drill.state === "capital_review") {
        await submitCapitalReview(finance, drill.id, { lineItems: drill.lineItems.map((li) => ({ lineItemId: li.id, isCapital: true })) });
    }
    // The Treasurer signs the two org-level expenses; account matching then holds the
    // non-inventory line and readies the screws to post.
    for (const key of ["non-inventory", "ready"]) {
        const id = ids.get(key)!;
        const lines = await expenseDb.expenseLineItem.findMany({ where: { expenseId: id }, select: { id: true } });
        await signLines(finance, id, lines.map((l) => l.id));
        await checkAndProcessExpense(orgId, id);
    }
    // A catalog that fails while the glue's account is resolved leaves that expense in error.
    // Signing the last seat runs account matching, so the failing catalog is bound first.
    const errorId = ids.get("post-error")!;
    const bound = expenseRuntime.require();
    configureExpense({ ...bound, catalog: { ...bound.catalog, lookupItems: async () => { throw new Error("The catalog did not answer"); } } });
    await signLines(finance, errorId, (await expenseDb.expenseLineItem.findMany({ where: { expenseId: errorId }, select: { id: true } })).map((l) => l.id))
        .then(() => checkAndProcessExpense(orgId, errorId))
        .finally(() => configureExpense(bound));
    for (const [key, id] of ids) {
        const e = await expenseDb.expense.findUnique({ where: { id }, select: { state: true } });
        if (e) console.log(`expense ${key}: ${e.state}`);
    }
}

// The accounts finance picks from for expenses, and the rules that book a catalog line by its
// category. Ids come from the app's QuickBooks list by name, so they are the sandbox's on dev.
async function seedExpenseAccounts(orgId: string): Promise<void> {
    if (await expenseDb.expenseQbAccount.findFirst({ where: { orgId } })) return;
    const accounts = (await listQuickBooksAccounts()).filter((a) => a.active);
    const id = (name: string) => {
        const found = accounts.find((a) => a.name === name);
        if (!found) throw new Error(`The receipt pipeline seed could not find QuickBooks account "${name}". Run the dev sandbox setup script.`);
        return found.id;
    };
    const picks = ["Supplies:Robot Parts", "Supplies:Supplies & materials", "Supplies:Non-Robot Supplies", "Insurance:Liability insurance", "Programs", "Office expenses:Small tools & equipment", "Fixed Asset Tools Equipment"];
    await expenseDb.expenseQbAccount.createMany({ data: picks.map((name) => ({ orgId, name, qbAccount: id(name) })) });
    const rule = (category: string, account: string, isCapital: boolean | null = null) => ({ orgId, category, subcategory: "*", partNumber: "*", isDelayed: null, isCapital, qbAccount: id(account) });
    await expenseDb.accountMapping.createMany({
        data: [
            rule("Electronics", "Supplies:Robot Parts", false),
            rule("Fasteners", "Supplies:Supplies & materials", false),
            rule("Wood and shop stock", "Supplies:Supplies & materials", false),
            rule("*", "Fixed Asset Tools Equipment", true),
        ],
    });
}
