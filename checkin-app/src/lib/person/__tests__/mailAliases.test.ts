import { addsPersonToHousehold, changesSignInEmail, sourceFiles, writesPersonColumn } from "@/test-helpers/personWriters";

/**
 * Every source file that writes Person.email must call removeAliasesForSignInEmail, so a new
 * writer cannot leave an alias equal to someone's sign-in address. addPersonToHousehold and
 * changeSignInEmail make the call for the files that add a person, or change an email, through them.
 */
describe("sign-in email writers", () => {
    // Builds the email columns its caller writes, so the scan for a write doesn't see it.
    const EMAIL_CHANGE_STEP = "lib/emailChange.ts";

    const writers = sourceFiles()
        .map(({ rel, src }) => ({ rel, src, writesItself: rel === EMAIL_CHANGE_STEP || writesPersonColumn(src, ["email"]) }))
        .filter(({ src, writesItself }) => writesItself || addsPersonToHousehold(src) || changesSignInEmail(src));

    // The merge moves aliases itself (moveMailAliases). createInOwnHousehold's caller holds the call.
    const OWN_HANDLING = ["lib/person/merge/execute.ts", "lib/person/ownHousehold.ts"];

    it("finds the known writers", () => {
        expect(writers.map((w) => w.rel).sort()).toEqual([
            "app/api/household/member/route.ts",
            "app/api/household/route.ts",
            "app/api/membership-ops/people/[id]/route.ts",
            "app/api/membership-ops/people/route.ts",
            "lib/auth-options.ts",
            "lib/emailChange.ts",
            "lib/household/joinQuestion.ts",
            "lib/membership/intake.ts",
            "lib/person/householdCommands.ts",
            "lib/person/merge/execute.ts",
            "lib/person/ownHousehold.ts",
        ]);
    });

    it("leaves only the callers of a shared step without a write of their own", () => {
        expect(writers.filter((w) => !w.writesItself).map((w) => w.rel).sort()).toEqual([
            "app/api/household/member/route.ts",
            "app/api/household/route.ts",
            "lib/membership/intake.ts",
        ]);
    });

    it.each(writers.filter((w) => w.writesItself && !OWN_HANDLING.includes(w.rel)).map((w) => [w.rel, w.src]))("%s calls removeAliasesForSignInEmail, itself or through changeSignInEmail", (_rel, src) => {
        expect(/\bremoveAliasesForSignInEmail\(/.test(src) || changesSignInEmail(src)).toBe(true);
    });
});
