import { matchingVolunteerDesignations } from "@/lib/membership/review";

/**
 * Volunteer-designation match drives Membership.isVolunteerFamily, which drives the membership fee.
 * These lock canonicalizeEmail's Gmail rules: a +tag is dropped, and dots are
 * ignored only on Gmail.
 */
const matched = (parents: string[], designations: string[]) =>
    matchingVolunteerDesignations(parents, designations.map((email) => ({ email }))).map((d) => d.email);

describe("matchingVolunteerDesignations", () => {
    it("matches a Gmail +tag parent against the un-tagged designation", () => {
        expect(matched(["foo+vol@gmail.com"], ["foo@gmail.com"])).toEqual(["foo@gmail.com"]);
    });

    it("does NOT match distinct non-Gmail addresses that differ only by dots", () => {
        expect(matched(["foo.bar@outlook.com"], ["foobar@outlook.com"])).toEqual([]);
    });

    it("still matches Gmail dot-variants and googlemail", () => {
        expect(matched(["Foo.Bar@GoogleMail.com"], ["foobar@gmail.com"])).toEqual(["foobar@gmail.com"]);
    });

    it("returns every variant of a lead's address, so marking uses them all up", () => {
        expect(matched(["foobar@gmail.com"], ["foo.bar@gmail.com", "foobar+x@gmail.com", "other@gmail.com"])).toEqual(["foo.bar@gmail.com", "foobar+x@gmail.com"]);
    });

    it("no match when no parent emails", () => {
        expect(matched([], ["foo@gmail.com"])).toEqual([]);
    });

    it("plain non-matching addresses stay unmatched", () => {
        expect(matched(["parent@example.com"], ["someone@else.com"])).toEqual([]);
    });
});
