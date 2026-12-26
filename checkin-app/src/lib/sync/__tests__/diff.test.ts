import { planTarget, type LedgerRow } from "../diff";
import type { DesiredMember } from "../desiredState";
import type { ListTargetKind } from "@/generated/prisma/client";

const m = (personId: number | null, email: string): DesiredMember => ({ personId, email, reasons: ["r"] });
const row = (personId: number | null, appliedEmail: string | null, lastIntent: LedgerRow["lastIntent"] = null): LedgerRow => ({
    personId, appliedEmail, appliedAt: appliedEmail ? new Date(0) : null, lastIntent,
});
const plan = (members: DesiredMember[], observed: string[], ledger: LedgerRow[], targetKind: ListTargetKind = "GOOGLE_GROUP") =>
    planTarget({ targetKind, members }, observed, ledger);

describe("planTarget", () => {
    it("the section 4 swap adds C and removes B_old, rebinding the shared address", () => {
        const p = plan(
            [m(1, "c@x.example"), m(2, "a_old@x.example")],
            ["a_old@x.example", "b_old@x.example"],
            [row(1, "a_old@x.example"), row(2, "b_old@x.example")],
        );
        expect(p.adds).toEqual([{ personId: 1, email: "c@x.example", reasons: ["r"] }]);
        expect(p.removes).toEqual([{ email: "b_old@x.example" }]);
        expect(p.rebinds).toEqual([{ personId: 2, email: "a_old@x.example" }]);
        expect(p.ghosts).toEqual([]);
    });

    it("compares addresses through canonicalizeEmail", () => {
        const p = plan([m(1, "a.b+x@gmail.com")], ["ab@gmail.com"], [row(1, "ab@gmail.com")]);
        expect(p).toEqual({ adds: [], removes: [], adopts: [], rebinds: [], ghosts: [] });
    });

    it("adopts a desired, present address with no ledger row, with no add", () => {
        const p = plan([m(1, "a@x.example")], ["a@x.example"], []);
        expect(p.adopts).toEqual([{ personId: 1, email: "a@x.example" }]);
        expect(p.adds).toEqual([]);
        expect(p.removes).toEqual([]);
    });

    it("an OUT intent suppresses the add", () => {
        expect(plan([m(1, "a@x.example")], [], [row(1, null, "OUT")]).adds).toEqual([]);
    });

    it("reports a ghost and never removes it", () => {
        const p = plan([], ["stranger@x.example"], []);
        expect(p.ghosts).toEqual(["stranger@x.example"]);
        expect(p.removes).toEqual([]);
    });

    it("removes an address the ledger applied once it is no longer desired", () => {
        expect(plan([], ["gone@x.example"], [row(3, "gone@x.example")]).removes).toEqual([{ email: "gone@x.example" }]);
    });

    it("the newsletter keeps an applied address that is no longer desired", () => {
        expect(plan([], ["gone@x.example"], [row(3, "gone@x.example")], "NEWSLETTER").removes).toEqual([]);
    });

    it("the newsletter removes an applied address on the person's own OUT", () => {
        const p = plan([m(3, "gone@x.example")], ["gone@x.example"], [row(3, "gone@x.example", "OUT")], "NEWSLETTER");
        expect(p.removes).toEqual([{ email: "gone@x.example" }]);
        expect(p.adopts).toEqual([]);
    });

    it("an email change removes the old address on the newsletter too (section 4)", () => {
        for (const kind of ["GOOGLE_GROUP", "NEWSLETTER"] as const) {
            const p = plan([m(1, "new@x.example")], ["old@x.example"], [row(1, "old@x.example")], kind);
            expect(p.adds.map((a) => a.email)).toEqual(["new@x.example"]);
            expect(p.removes).toEqual([{ email: "old@x.example" }]);
        }
        // A shared address stays while another person who is not OUT holds it.
        expect(plan([m(1, "new@x.example")], ["old@x.example"], [row(1, "old@x.example"), row(2, "old@x.example")], "NEWSLETTER").removes).toEqual([]);
    });

    it("removes a merged record's stale address instead of reporting a ghost", () => {
        for (const kind of ["GOOGLE_GROUP", "NEWSLETTER"] as const) {
            const p = plan([m(1, "a@x.example")], ["a@x.example", "b@x.example"], [{ ...row(1, "a@x.example"), staleEmails: ["b@x.example"] }], kind);
            expect(p.removes).toEqual([{ email: "b@x.example" }]);
            expect(p.ghosts).toEqual([]);
        }
    });

    it("an external contact's OUT is keyed by its address, applied or not", () => {
        const out: LedgerRow = { personId: null, externalEmail: "x@out.example", appliedEmail: null, appliedAt: null, lastIntent: "OUT" };
        expect(plan([m(null, "X@out.example")], [], [out]).adds).toEqual([]);
    });

    it("an external contact's OUT suppresses the add, and a removed contact comes off", () => {
        const ext = (email: string, intent: LedgerRow["lastIntent"] = null) => ({ ...row(null, email, intent), externalEmail: email });
        expect(plan([m(null, "x@out.example")], [], [ext("x@out.example", "OUT")]).adds).toEqual([]);
        expect(plan([], ["gone@out.example"], [ext("gone@out.example")]).removes).toEqual([{ email: "gone@out.example" }]);
        expect(plan([m(null, "new@out.example")], ["new@out.example"], []).adopts).toEqual([{ personId: null, email: "new@out.example" }]);
    });
});
