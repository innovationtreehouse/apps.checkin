import { membershipMergeBlock, type MergeKeeperMembership } from "../guard";

const aloneInActive = { status: "ACTIVE", liveOthers: 0 } as const;
const adviceFor = (keep: MergeKeeperMembership) => membershipMergeBlock(keep, aloneInActive);

describe("membershipMergeBlock advice when the merged-away record is alone in an ACTIVE household", () => {
    it.each<[string, MergeKeeperMembership]>([
        ["alone in a household with no membership", { status: "NONE", liveOthers: 0, isHouseholdLead: true }],
        ["in a household it does not lead", { status: "NONE", liveOthers: 2, isHouseholdLead: false }],
        ["in an ACTIVE household it does not lead", { status: "ACTIVE", liveOthers: 2, isHouseholdLead: false }],
    ])("says only to swap when the kept record is %s", (_label, keep) => {
        expect(adviceFor(keep)).toMatch(/with nobody in it\. Swap which record is kept, then merge\.$/);
    });

    it("says to free the kept record of its household before swapping when it leads others", () => {
        const advice = adviceFor({ status: "NONE", liveOthers: 1, isHouseholdLead: true });
        expect(advice).toContain("can't be merged away either until that changes");
        expect(advice).toContain("remove the kept record as lead, or assign the other members to the merged-away record's household");
        expect(advice).toMatch(/Then swap which record is kept, and merge\.$/);
    });

    it("sends the memberships to the Board when the kept record is alone in its own ACTIVE household", () => {
        const advice = adviceFor({ status: "ACTIVE", liveOthers: 0, isHouseholdLead: true });
        expect(advice).toContain("Swapping which record is kept doesn't help");
        expect(advice).toContain("The Board must settle the two memberships first: revoke the merged-away record's household's membership");
    });

    it("offers a new lead or the Board when the kept record leads others in an ACTIVE household", () => {
        const advice = adviceFor({ status: "ACTIVE", liveOthers: 1, isHouseholdLead: true });
        expect(advice?.endsWith("with nobody in it. The kept record leads a household with other members, so it can't be merged away either until that changes. To keep both memberships, make someone else the lead of the kept record's household and remove the kept record as its lead from the People page, swap which record is kept, then merge. To keep only the kept record's household's membership, the Board must revoke the merged-away record's household's membership on the Households page, then assign the merged-away record to the kept record's household from the People page, then merge.")).toBe(true);
    });

    it("allows the swapped merge once another lead of the ACTIVE household takes over", () => {
        expect(membershipMergeBlock({ ...aloneInActive, isHouseholdLead: true }, { status: "ACTIVE", liveOthers: 1 })).toBeNull();
    });

    it("allows the merge when others stay in the merged-away record's household", () => {
        expect(membershipMergeBlock({ status: "NONE", liveOthers: 0, isHouseholdLead: true }, { status: "ACTIVE", liveOthers: 1 })).toBeNull();
    });
});
