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

    it.each<[string, MergeKeeperMembership]>([
        ["alone in its own ACTIVE household", { status: "ACTIVE", liveOthers: 0, isHouseholdLead: true }],
        ["the lead of others in an ACTIVE household", { status: "ACTIVE", liveOthers: 1, isHouseholdLead: true }],
    ])("sends the memberships to the Board when the kept record is %s", (_label, keep) => {
        const advice = adviceFor(keep);
        expect(advice).toContain("Swapping which record is kept doesn't help");
        expect(advice).toContain("The Board must settle the two memberships first: revoke the merged-away record's household's membership");
    });

    it("allows the merge when others stay in the merged-away record's household", () => {
        expect(membershipMergeBlock({ status: "NONE", liveOthers: 0, isHouseholdLead: true }, { status: "ACTIVE", liveOthers: 1 })).toBeNull();
    });
});
