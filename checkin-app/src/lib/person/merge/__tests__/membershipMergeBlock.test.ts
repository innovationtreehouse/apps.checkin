import { membershipMergeBlock, membershipSide, type LeadGap, type MergeKeeperMembership } from "../guard";

const aloneInActive = { status: "ACTIVE", liveOthers: 0 } as const;
const adviceFor = (keep: MergeKeeperMembership) => membershipMergeBlock(keep, aloneInActive);

describe("membershipMergeBlock advice when the merged-away record is alone in an ACTIVE household", () => {
    it.each<[string, MergeKeeperMembership]>([
        ["alone in a household with no membership", { status: "NONE", liveOthers: 0, leadGap: null }],
        ["in a household that keeps an adult lead without it", { status: "NONE", liveOthers: 2, leadGap: null }],
        ["in an ACTIVE household that keeps an adult lead without it", { status: "ACTIVE", liveOthers: 2, leadGap: null }],
    ])("says only to swap when the kept record is %s", (_label, keep) => {
        expect(adviceFor(keep)).toMatch(/with nobody in it\. Swap which record is kept, then merge\.$/);
    });

    it.each<[LeadGap, string, string]>([
        ["NO_OTHER_LEAD", "adult lead", "Make another adult a lead of the kept record's household from the People page"],
        ["OTHER_LEAD_NOT_ADULT", "adult lead", "Put an adult's age on file for the other lead of the kept record's household, or replace them with an adult lead, from the People page"],
        ["OTHER_LEAD_NO_EMAIL", "lead with an email", "Add an email to the other lead of the kept record's household from the People page"],
    ])("says to free the kept record of its household before swapping when that household needs it: %s", (leadGap, lacks, fix) => {
        const advice = adviceFor({ status: "NONE", liveOthers: 1, leadGap });
        expect(advice?.endsWith(`with nobody in it. The kept record can't be merged away either, because its household's other members would have no ${lacks}. ${fix}, or assign its other members to the merged-away record's household. Then swap which record is kept, and merge.`)).toBe(true);
    });

    it("sends the memberships to the Board when the kept record is alone in its own ACTIVE household", () => {
        const advice = adviceFor({ status: "ACTIVE", liveOthers: 0, leadGap: null });
        expect(advice).toContain("Swapping which record is kept doesn't help");
        expect(advice).toContain("The Board must settle the two memberships first: revoke the merged-away record's household's membership");
    });

    it("offers a new lead or the Board when the kept record is the only lead of others in an ACTIVE household", () => {
        const advice = adviceFor({ status: "ACTIVE", liveOthers: 1, leadGap: "NO_OTHER_LEAD" });
        expect(advice?.endsWith("with nobody in it. The kept record can't be merged away either, because its household's other members would have no adult lead. To keep both memberships, make another adult a lead of the kept record's household from the People page, swap which record is kept, then merge. To keep only the kept record's household's membership, the Board must revoke the merged-away record's household's membership on the Households page, then assign the merged-away record to the kept record's household from the People page, then merge.")).toBe(true);
    });

    it("allows the swapped merge once the ACTIVE household has another adult lead", () => {
        expect(membershipMergeBlock({ ...aloneInActive, leadGap: null }, { status: "ACTIVE", liveOthers: 1 })).toBeNull();
    });

    it("allows the merge when others stay in the merged-away record's household", () => {
        expect(membershipMergeBlock({ status: "NONE", liveOthers: 0, leadGap: null }, { status: "ACTIVE", liveOthers: 1 })).toBeNull();
    });
});

describe("membershipMergeBlock for two records in one household", () => {
    it.each(["NONE", "ACTIVE", "DENIED", "REVOKED"] as const)("never refuses in a %s household, since the kept record stays in it", (status) => {
        const household = { orgMembership: { status }, householdMembers: [{ id: 1 }, { id: 2 }] };
        expect(membershipMergeBlock({ ...membershipSide({ id: 1, household }), leadGap: null }, membershipSide({ id: 2, household }))).toBeNull();
    });
});
