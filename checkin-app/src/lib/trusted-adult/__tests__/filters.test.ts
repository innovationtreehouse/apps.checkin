import { authorizedReview, expiringApprovals, isAuthorizedApproval, reviewDay, type ApprovalExpiry } from "@/lib/trusted-adult/filters";

// Pure, DB-free unit coverage for the "expiring per adult" collapse. The integration
// tests exercise it end to end; these pin the boundary and tie-break logic directly.
describe("expiringApprovals", () => {
    const now = new Date("2026-09-12T00:00:00.000Z");
    const day = 86400000;
    const at = (days: number) => new Date(now.getTime() + days * day);
    const warnThreshold = at(30);

    const run = (rows: ApprovalExpiry[]) => expiringApprovals(rows, now, warnThreshold, "America/Chicago");

    it("reports an adult whose only approval is inside the window", () => {
        expect(run([{ trustedAdultId: 1, reviewBy: at(10) }])).toHaveLength(1);
    });

    it("suppresses a stale in-window row when a later approval outlives it", () => {
        const out = run([
            { trustedAdultId: 1, reviewBy: at(10) }, // stale, in window
            { trustedAdultId: 1, reviewBy: at(300) }, // live renewal, far out
        ]);
        expect(out).toHaveLength(0);
    });

    it("keeps the latest approval when it too is inside the window", () => {
        const out = run([
            { trustedAdultId: 1, reviewBy: at(5) },
            { trustedAdultId: 1, reviewBy: at(20) },
        ]);
        expect(out.map((r) => r.reviewBy)).toEqual([at(20)]);
    });

    it("skips rows with a null reviewBy", () => {
        expect(run([{ trustedAdultId: 1, reviewBy: null }])).toHaveLength(0);
    });

    it("excludes the boundaries the sweep excludes: an approval whose day ended is out, reviewBy == warnThreshold is in", () => {
        const chicagoDayStart = new Date("2026-09-11T05:00:00.000Z");
        expect(run([{ trustedAdultId: 1, reviewBy: chicagoDayStart }])).toHaveLength(1); // ends tonight
        expect(run([{ trustedAdultId: 1, reviewBy: new Date(chicagoDayStart.getTime() - 1) }])).toHaveLength(0); // ended last night
        expect(run([{ trustedAdultId: 2, reviewBy: at(-1) }])).toHaveLength(0); // already lapsed
        expect(run([{ trustedAdultId: 3, reviewBy: warnThreshold }])).toHaveLength(1); // <= threshold
        expect(run([{ trustedAdultId: 4, reviewBy: at(31) }])).toHaveLength(0); // past threshold
    });

    it("collapses per adult independently", () => {
        const out = run([
            { trustedAdultId: 1, reviewBy: at(10) }, // expiring
            { trustedAdultId: 2, reviewBy: at(10) }, // stale
            { trustedAdultId: 2, reviewBy: at(300) }, // renewed
        ]);
        expect(out.map((r) => r.trustedAdultId)).toEqual([1]);
    });

    it("breaks a reviewBy tie by input order (first wins) so an id-asc caller is deterministic", () => {
        type Row = ApprovalExpiry & { id: number };
        const rows: Row[] = [
            { id: 7, trustedAdultId: 1, reviewBy: at(10) },
            { id: 9, trustedAdultId: 1, reviewBy: at(10) },
        ];
        const out = expiringApprovals(rows, now, warnThreshold, "America/Chicago");
        expect(out).toHaveLength(1);
        expect(out[0].id).toBe(7);
    });

    it("returns nothing for empty input", () => {
        expect(run([])).toHaveLength(0);
    });
});

// Chicago is UTC-6 in winter and UTC-5 from 14 March 2027.
describe.each([
    ["a morning end", "2027-03-10T16:00:00.000Z", "2027-03-10", "2027-03-11T05:59:59.999Z"],
    ["an evening end, already the next day in UTC", "2027-03-11T02:00:00.000Z", "2027-03-10", "2027-03-11T05:59:59.999Z"],
    ["the day the clocks change", "2027-03-14T16:00:00.000Z", "2027-03-14", "2027-03-15T04:59:59.999Z"],
])("an approval holds through the day it prints: %s", (_label, reviewBy, printed, lastInstant) => {
    const zone = "America/Chicago";
    const review = { status: "APPROVED", reviewBy };
    const last = new Date(lastInstant);
    const after = new Date(last.getTime() + 1);

    it("prints the organisation's day", () => {
        expect(reviewDay(reviewBy, zone)).toBe(printed);
    });

    it("is authorized until that day ends, and not a moment longer", () => {
        expect(isAuthorizedApproval(review, last, zone)).toBe(true);
        expect(isAuthorizedApproval(review, after, zone)).toBe(false);
    });

    it("gives the database filter the same boundary", () => {
        const cutoff = (now: Date) => (authorizedReview(now, zone).reviewBy as { gte: Date }).gte;
        expect(new Date(reviewBy) >= cutoff(last)).toBe(true);
        expect(new Date(reviewBy) >= cutoff(after)).toBe(false);
    });
});
