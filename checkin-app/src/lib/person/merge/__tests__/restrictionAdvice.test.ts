import { membershipMergeBlock, type MergeKeeperMembership, type MergeSubjectMembership } from "../guard";

type Status = MergeSubjectMembership["status"];
const lone = (status: Status): MergeKeeperMembership => ({ status, liveOthers: 0, leadGap: null });
const onlyLeadOfOthers = (status: Status): MergeKeeperMembership => ({ status, liveOthers: 2, leadGap: "NO_OTHER_LEAD" });
const oneOfTwoLeads = (status: Status): MergeKeeperMembership => ({ status, liveOthers: 2, leadGap: null });
const HAND_OVER = "make another adult a lead of the kept record's household from the People page, ";
const ASSIGN = "assign the merged-away record to the kept record's household from the People page, then merge.";
const ASSIGN_OR_SWAP = `${ASSIGN} If not, swap which record is kept to see how to merge the other way.`;

/** The refusal's text after the part that says why it refuses. */
function adviceFor(keep: MergeKeeperMembership, merge: MergeSubjectMembership): string | undefined {
    return membershipMergeBlock(keep, merge)?.split("which restriction applies to this person. ")[1];
}

const boardSettles = (other: string, restore: string) =>
    `The Board must settle this on the Households page, because nobody can be moved into or out of a denied household. If the denial stands, deny the ${other} record's household too, which stops everyone in it signing in, then merge. If it doesn't, restore the ${restore}`;

describe("membershipMergeBlock advice when one household is restricted", () => {
    it.each<[string, MergeKeeperMembership, MergeSubjectMembership, string]>([
        ["a denied merged-away side", lone("NONE"), lone("DENIED"), boardSettles("kept", "merged-away record's household, then merge.")],
        ["a denied kept side", lone("DENIED"), lone("NONE"), boardSettles("merged-away", "kept record's household, then merge.")],
        ["a denied kept side, others left in the ACTIVE one", lone("DENIED"), { status: "ACTIVE", liveOthers: 1 }, boardSettles("merged-away", "kept record's household, then merge.")],
        ["a denied kept side, nobody else in the ACTIVE one", lone("DENIED"), lone("ACTIVE"), boardSettles("merged-away", "kept record's household, swap which record is kept, then merge.")],
        ["a denied kept side with another adult lead, nobody else in the ACTIVE one", oneOfTwoLeads("DENIED"), lone("ACTIVE"), boardSettles("merged-away", "kept record's household, swap which record is kept, then merge.")],
        ["a denied kept side leading others alone, nobody else in the ACTIVE one", onlyLeadOfOthers("DENIED"), lone("ACTIVE"), boardSettles("merged-away", `kept record's household, ${HAND_OVER}swap which record is kept, then merge.`)],
        ["a revoked kept side and a denied merged-away one", lone("REVOKED"), lone("DENIED"), boardSettles("kept", `merged-away record's household, then, if this person belongs in the kept record's household, ${ASSIGN_OR_SWAP}`)],
        ["a denied kept side and a revoked merged-away one", lone("DENIED"), lone("REVOKED"), boardSettles("merged-away", `kept record's household, then, if this person belongs in the kept record's household, ${ASSIGN_OR_SWAP}`)],
    ])("sends %s to the Board", (_label, keep, merge, advice) => {
        expect(adviceFor(keep, merge)).toBe(advice);
    });

    it.each<[MergeKeeperMembership, MergeSubjectMembership]>([
        [lone("NONE"), lone("REVOKED")],
        [onlyLeadOfOthers("ACTIVE"), lone("REVOKED")],
        [lone("REVOKED"), lone("NONE")],
        [lone("REVOKED"), { status: "ACTIVE", liveOthers: 1 }],
    ])("says to assign the merged-away record when it can move: %j, %j", (keep, merge) => {
        expect(adviceFor(keep, merge)).toBe(`If this person belongs in the kept record's household (${keep.status}), ${ASSIGN_OR_SWAP}`);
    });

    it.each<[string, MergeKeeperMembership, string]>([
        ["", lone("REVOKED"), ""],
        [", with another adult lead on the kept side", oneOfTwoLeads("REVOKED"), ""],
        [", naming another lead first", onlyLeadOfOthers("REVOKED"), HAND_OVER],
    ])("asks the Board which status to keep when the merged-away record is alone in an ACTIVE household%s", (_label, keep, handOver) => {
        expect(adviceFor(keep, lone("ACTIVE"))).toBe(`The Board must decide which status this person keeps. To keep REVOKED, revoke the merged-away record's household's membership on the Households page, then merge. To keep ACTIVE, ${handOver}swap which record is kept, assign the record now being merged away to the kept record's household from the People page, then merge.`);
    });

    it("allows two households at the same restricted status", () => {
        expect(membershipMergeBlock(lone("DENIED"), lone("DENIED"))).toBeNull();
        expect(membershipMergeBlock(lone("REVOKED"), lone("REVOKED"))).toBeNull();
    });
});
