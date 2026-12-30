import { randomInt } from "node:crypto";
import { db } from "./db";
import { parseBenevityCsv } from "./lib/csv-parser";
import { uploadedFileService } from "./services/uploadedFileService";
import { accountMapService } from "./services/accountMapService";
import { manualInKindService } from "./services/manualInKindService";

// The dev seed's donations: one Benevity file in each layout, from synthetic companies and
// donors; account rules for three companies and none for a fourth, so its gifts hold; a donor
// comment that directs a gift to a program; and a gift of goods given without a receipt.
// The host passes the QuickBooks account ids, the bucket the comment names, the GTINs and the
// acting person; the caller gates the environment. Each step skips what an earlier run wrote, so a
// re-run finishes a partial seed. Ids differ from prisma/seed.ts so both can seed one org.
// Disbursement ids carry a per-run suffix: each keys the deposit income posts to the QuickBooks
// sandbox, and the sandbox keeps what an earlier reset's seed posted.

export interface BulkDonationSeed {
    accounts: { individual: string; matching: string; volunteering: string };
    commentBucketId: number;
    goods: { gtin13: string; quantity: number; description: string; suggestedValueCents: number }[];
    actor: { id: number; name: string };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);

const COMMENT = "For the robotics team";

function flatExport(run: string): string {
    const header = "Company Name,Corporate / Peer Campaign,Disbursement ID,Disbursement Date,Transaction ID,Donation Date,Donation Amount,Match Amount,Cause Support Fee,Merchant Fee,Check Fee,Donor First Name,Donor Last Name,Donor Comment";
    const rows = [
        `Seed Software Inc,Giving Season,DEV-D1-${run},${day(40)},dev-tx-1,${day(55)},100.00,100.00,0.00,2.50,0.00,Priya,Raman,`,
        `Seed Software Inc,Giving Season,DEV-D1-${run},${day(40)},dev-tx-2,${day(52)},25.00,25.00,0.00,0.75,0.00,Tomas,Varga,${COMMENT}`,
        `Seed Retail Group,Match Month,DEV-D2-${run},${day(40)},dev-tx-3,${day(50)},50.00,50.00,0.00,1.25,0.00,Grace,Mbeki,`,
    ];
    return [header, ...rows].join("\n");
}

function donationsReport(run: string): string {
    const header = [
        "Company", "Project", "Donation Date", "Donor First Name", "Donor Last Name", "Email", "Address", "City", "State/Province", "Postal Code",
        "Activity", "Comment", "Transaction ID", "Donation Frequency", "Currency", "Project Remote ID", "Source", "Reason",
        "Total Donation to be Acknowledged", "Match Amount", "Cause Support Fee", "Merchant Fee", "Fee Comment",
    ].join(",");
    const hidden = "Not shared by donor,Not shared by donor,Not shared by donor,Not shared by donor,00000";
    const gift = (company: string, date: string, first: string, last: string, activity: string, comment: string, txn: string, source: string, reason: string, gross: string, match: string) =>
        `${company},Treehouse,${date},${first},${last},${hidden},${activity},${comment},${txn},One Time,USD,,${source},${reason},${gross},${match},0.00,0.00,`;
    return [
        "Donations Report,",
        '"#-------------------------------------------",',
        "Charity Name,Treehouse",
        "Charity ID,000-000000000",
        `Period Ending,${day(10)}`,
        "Currency,USD",
        "Payment Method,EFT",
        `Disbursement ID,DEV-D3-${run}`,
        "Note,Synthetic report for the dev seed.",
        '"#-------------------------------------------",',
        "",
        header,
        gift("Seed Health Co", `${day(30)}T15:00:00Z`, "Lena", "Okoro", "", "", "dev-tx-4", "Donation", "User Donation", "200.00", "0.00"),
        gift("Seed Health Co", `${day(30)}T15:00:00Z`, "Lena", "Okoro", "", "", "dev-tx-5", "Donation", "Match", "0.00", "200.00"),
        gift("Seed Logistics", `${day(25)}T12:00:00Z`, "Arjun", "Mehta", "Volunteering", "", "dev-tx-6", "Volunteer", "Match", "150.00", "0.00"),
        gift("Seed Health Co", `${day(20)}T09:00:00Z`, "Sofia", "Lindgren", "", COMMENT, "dev-tx-7", "Donation", "User Donation", "75.00", "0.00"),
        "Totals,,,,,,,,,,,,,,,,,,425.00,200.00,0.00,0.00",
        "Total Donations (Gross),625.00",
        "Check Fee,0.00",
        "Net Total Payment,625.00",
        "",
    ].join("\r\n");
}

export async function seedBulkDonation(orgId: string, seed: BulkDonationSeed): Promise<void> {
    const actor = { userId: seed.actor.id, username: seed.actor.name, correlationId: null };
    const { individual, matching, volunteering } = seed.accounts;
    const rule = async (companyName: string, donationAccountId: string, matchAccountId: string) => {
        if (await db.accountMap.findFirst({ where: { orgId, companyName } })) return;
        await accountMapService.createAccountMap(orgId, { companyName, corporatePeerCampaign: "*", donationAccountId, matchAccountId }, actor);
    };
    await rule("Seed Software Inc", individual, matching);
    await rule("Seed Health Co", individual, matching);
    await rule("Seed Logistics", volunteering, volunteering);

    if (!(await db.transactionCommentRule.findFirst({ where: { orgId, comment: COMMENT } }))) {
        await db.transactionCommentRule.create({ data: { orgId, comment: COMMENT, budgetOwnerId: seed.commentBucketId, createdByUserId: seed.actor.id } });
    }

    const run = randomInt(36 ** 4).toString(36).padStart(4, "0");
    for (const [name, text] of [["seed-benevity-export.csv", flatExport(run)], ["seed-donations-report.csv", donationsReport(run)]] as const) {
        if (await db.uploadedFile.findFirst({ where: { orgId, originalFilename: name } })) continue;
        const buffer = Buffer.from(text);
        await uploadedFileService.processUpload(orgId, seed.actor.id, seed.actor.name, name, buffer, parseBenevityCsv(buffer), null);
    }

    const donor = { firstName: "Hannah", lastName: "Kowalczyk", companyName: "Seed Makerspace Supply", email: null, noEmail: true };
    const existing = await db.manualInKindDonation.findFirst({ where: { orgId, donorCompanyName: donor.companyName } });
    const giftId = existing?.id ?? (await manualInKindService.record(orgId, {
        donor,
        donationDate: day(14),
        lines: seed.goods,
    }, { actorUserId: seed.actor.id, actorUsername: seed.actor.name })).id;
    const turnedAway = existing?.decisionOutcome === "REFUSED" || existing?.decisionOutcome === "RETURNED";
    if (!existing?.inventoryLoadedAt && !turnedAway) await manualInKindService.loadInventory(orgId, giftId);
}
