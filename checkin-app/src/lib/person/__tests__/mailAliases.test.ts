import { addsPersonToHousehold, sourceFiles, writesPersonColumn } from "@/test-helpers/personWriters";

/**
 * Every source file that writes Person.email must call removeAliasesForSignInEmail, so a new
 * writer cannot leave an alias equal to someone's sign-in address. addPersonToHousehold makes the
 * call for the files that add a person through it.
 */
describe("sign-in email writers", () => {
    const writers = sourceFiles()
        .map(({ rel, src }) => ({ rel, src, writesItself: writesPersonColumn(src, ["email"]) }))
        .filter(({ src, writesItself }) => writesItself || addsPersonToHousehold(src));

    // The merge moves aliases itself (moveMailAliases). createInOwnHousehold's caller holds the call.
    const OWN_HANDLING = ["lib/person/merge/execute.ts", "lib/person/ownHousehold.ts"];

    it("finds the known writers", () => {
        expect(writers.map((w) => w.rel).sort()).toEqual([
            "app/api/household/member/route.ts",
            "app/api/household/route.ts",
            "app/api/membership-ops/people/[id]/route.ts",
            "app/api/membership-ops/people/route.ts",
            "lib/auth-options.ts",
            "lib/household/joinQuestion.ts",
            "lib/membership/intake.ts",
            "lib/person/householdCommands.ts",
            "lib/person/merge/execute.ts",
            "lib/person/ownHousehold.ts",
        ]);
    });

    it("leaves only the callers of addPersonToHousehold without a write of their own", () => {
        expect(writers.filter((w) => !w.writesItself).map((w) => w.rel).sort()).toEqual([
            "app/api/household/route.ts",
            "lib/membership/intake.ts",
        ]);
    });

    it.each(writers.filter((w) => w.writesItself && !OWN_HANDLING.includes(w.rel)).map((w) => [w.rel, w.src]))("%s calls removeAliasesForSignInEmail", (_rel, src) => {
        expect(src).toMatch(/\bremoveAliasesForSignInEmail\(/);
    });
});
