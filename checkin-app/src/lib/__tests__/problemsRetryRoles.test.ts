import { settledOnPage } from "@/lib/problemsLines";
import { mayRetry } from "@/lib/problemsRetryRoles";

/** Library, step, whether a sysadmin may retry it, and whether a person settles it on a page of its own. */
const STEPS: [library: string, step: string, sysadminRetries: boolean, settled: boolean][] = [
    ["receipt", "flow", true, false],
    ["receipt", "push to mapping", true, false],
    ["receipt", "donor sync", true, false],
    ["receipt", "mail message", false, false],
    ["receipt", "outcome email", true, false],
    ["receipt", "mail history expired", true, false],
    ["receipt", "mail backlog growing", true, false],
    ["workflow mapping", "apply", true, false],
    ["workflow mapping", "catalog event", true, false],
    ["expense", "intake", true, false],
    ["expense", "catalog event", true, false],
    ["expense", "QuickBooks processing", false, true],
    ["expense", "QuickBooks posting", false, true],
    ["expense", "outcome email", true, false],
    ["gifts", "QuickBooks posting", false, true],
    ["gifts", "capital asset registration", true, false],
    ["gifts", "donor letter", true, false],
    ["income", "QuickBooks posting", false, true],
    ["income", "QuickBooks posting over cap", false, true],
    ["local inventory", "inventory delta", true, false],
    ["local inventory", "catalog event", true, false],
    ["local inventory", "provisional item", true, false],
    // Pairs the tables do not name, inherited property names among them.
    ["expense", "no such step", true, false],
    ["no such library", "QuickBooks posting", true, false],
    ["expense", "toString", true, false],
    ["toString", "toString", true, false],
];

describe.each(STEPS)("%s: %s", (library, step, sysadminRetries, settled) => {
    it("is retried by the Board, by a sysadmin where the step allows, and by nobody else", () => {
        expect(mayRetry({ isBoardMember: true }, { library, step })).toBe(true);
        expect(mayRetry({ isSysadmin: true, isBoardMember: true }, { library, step })).toBe(true);
        expect(mayRetry({ isSysadmin: true }, { library, step })).toBe(sysadminRetries);
        expect(mayRetry({}, { library, step })).toBe(false);
        expect(mayRetry(null, { library, step })).toBe(false);
    });

    it("is settled on its own page where the step or the item says so", () => {
        expect(settledOnPage({ library, step })).toBe(settled);
        expect(settledOnPage({ library, step, settledOnPage: true })).toBe(true);
    });
});
