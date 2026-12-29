import { reopenBar } from "@/lib/membership/rules/reopenApplication";

type Facts = Parameters<typeof reopenBar>[0];

// Boundary 1 August, so each renewal period starts on 1 June.
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const running: Facts = {
    kind: "INITIAL",
    membershipYear: 2026,
    boundary: day("2020-08-01"),
    today: day("2026-12-01"),
    membershipStatus: "NONE",
    siblingId: null,
};
const bar = (change: Partial<Facts> = {}) => reopenBar({ ...running, ...change });

const DENIED = "This household has been denied membership. Restore the household before reopening its application.";
const MEMBER = "This household is already an active Treehouse Member, so its joining application cannot be reopened.";
const SIBLING = "Another application (#44) is already open for this household. Resolve or close it first.";
const INITIAL_YEAR = "This application is for 2026-2027. The 2027-2028 renewal period has started, so it can't be reopened; start a new application.";
const RENEWAL_YEAR = "This application is for 2026-2027. The 2027-2028 renewal period has started, so it can't be reopened; use the new renewal.";
const AGREEMENT_YEAR = "This agreement is for 2026-2027, which has ended, so it can't be reopened.";

const KINDS = ["INITIAL", "RENEWAL", "PERSON_BG", "PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT", "MEMBERSHIP_RESIGN"] as const;

describe("reopenBar", () => {
    describe.each(KINDS)("%s, by the household's membership status", (kind) => {
        it.each([
            ["NONE", null],
            ["ACTIVE", kind === "INITIAL" ? MEMBER : null],
            ["REVOKED", null],
            ["DENIED", DENIED],
            [null, null],
        ] as const)("%s", (membershipStatus, expected) => {
            expect(bar({ kind, membershipStatus })).toBe(expected);
        });

        it("is refused while another application is open, with or without a household", () => {
            expect(bar({ kind, siblingId: 44 })).toBe(SIBLING);
            expect(bar({ kind, membershipStatus: null, siblingId: 44 })).toBe(SIBLING);
        });
    });

    describe("by the application's year", () => {
        it.each([
            ["INITIAL", "2027-05-31", null],
            ["INITIAL", "2027-06-01", INITIAL_YEAR],
            ["INITIAL", "2027-06-02", INITIAL_YEAR],
            ["RENEWAL", "2027-05-31", null],
            ["RENEWAL", "2027-06-01", RENEWAL_YEAR],
            ["RENEWAL", "2027-06-02", RENEWAL_YEAR],
            ["PERSON_AGREEMENT", "2027-06-02", null],
            ["PERSON_AGREEMENT", "2027-07-31", null],
            ["PERSON_AGREEMENT", "2027-08-01", AGREEMENT_YEAR],
            ["PERSON_AGREEMENT", "2027-08-02", AGREEMENT_YEAR],
            ["PERSON_BG", "2030-01-01", null],
            ["KEY_VOLUNTEER_AGREEMENT", "2030-01-01", null],
            ["MEMBERSHIP_RESIGN", "2030-01-01", null],
        ] as const)("%s on %s", (kind, today, expected) => {
            expect(bar({ kind, today: day(today) })).toBe(expected);
        });

        it.each(["INITIAL", "RENEWAL", "PERSON_AGREEMENT"] as const)("%s is not judged with no year or no boundary", (kind) => {
            const today = day("2030-01-01");
            expect(bar({ kind, today, membershipYear: null })).toBeNull();
            expect(bar({ kind, today, boundary: null })).toBeNull();
            expect(bar({ kind, today, boundary: undefined })).toBeNull();
        });
    });

    it("gives the first refusal that applies: the year, then the household's status, then the open application", () => {
        const today = day("2027-08-01");
        expect(bar({ today, membershipStatus: "DENIED", siblingId: 44 })).toBe(INITIAL_YEAR);
        expect(bar({ today, membershipStatus: "ACTIVE", siblingId: 44 })).toBe(INITIAL_YEAR);
        expect(bar({ kind: "PERSON_AGREEMENT", today, membershipStatus: "DENIED", siblingId: 44 })).toBe(AGREEMENT_YEAR);
        expect(bar({ membershipStatus: "DENIED", siblingId: 44 })).toBe(DENIED);
        expect(bar({ membershipStatus: "ACTIVE", siblingId: 44 })).toBe(MEMBER);
    });
});
