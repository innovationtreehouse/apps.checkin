import { addsPersonToHousehold, sourceFiles, writesPersonColumn } from "@/test-helpers/personWriters";

/**
 * An emergency contact who matches a household member by name, phone or email is not a valid
 * contact, so every source file that writes one of those, or a person's household, must recheck the
 * household's contacts.
 */
describe("writers of what an emergency contact is matched on", () => {
    const writers = sourceFiles().filter(({ src }) =>
        writesPersonColumn(src, ["name", "phone", "email", "householdId"]) || addsPersonToHousehold(src) || /\bmoveToHousehold\(/.test(src));

    const NO_RECHECK: Record<string, string> = {
        "lib/auth-options.ts": "a first sign-in founds a household, which has no contacts yet; updateUser saves the name the sign-in provider sends",
        "lib/household/joinQuestion.ts": "answering no clears the address of the record left behind, and founds a household for the account",
        "lib/person/householdCommands.ts": "each caller rechecks after its last write",
        "lib/person/ownHousehold.ts": "founds a household, which has no contacts yet",
    };

    it("finds the known writers", () => {
        expect(writers.map((w) => w.rel).sort()).toEqual([
            "app/api/household/member/route.ts",
            "app/api/household/route.ts",
            "app/api/membership-ops/people/[id]/household/route.ts",
            "app/api/membership-ops/people/[id]/route.ts",
            "app/api/membership-ops/people/route.ts",
            "app/api/profile/onboarding/route.ts",
            "app/api/profile/route.ts",
            "lib/auth-options.ts",
            "lib/household/joinQuestion.ts",
            "lib/membership/intake.ts",
            "lib/person/householdCommands.ts",
            "lib/person/merge/execute.ts",
            "lib/person/ownHousehold.ts",
        ]);
    });

    const rechecks = (src: string) => /\breconcile(AndWarn|HouseholdConflicts)\(/.test(src);

    it.each(writers.filter((w) => !(w.rel in NO_RECHECK)).map((w) => [w.rel, w.src]))("%s rechecks the household's emergency contacts", (_rel, src) => {
        expect(rechecks(src)).toBe(true);
    });

    it("exempts only writers that still make no recheck", () => {
        const exempt = writers.filter((w) => !rechecks(w.src)).map((w) => w.rel).sort();
        expect(exempt).toEqual(Object.keys(NO_RECHECK).sort());
    });
});
