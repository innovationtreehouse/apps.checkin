import type { Person } from "@/generated/prisma/client";
import {
    hasIdentity,
    parseFieldChoices,
    personPreImage,
    planKeeperUpdate,
    resolveKeeperUpdate,
    roleMirrors,
    valuesConflict,
    type MergeFields,
} from "../plan";

function fields(overrides: Partial<MergeFields> = {}): MergeFields {
    return {
        name: "Sam Rivera",
        phone: null,
        dateOfBirth: null,
        isDeclaredAdult: false,
        ageToCome: null,
        image: null,
        email: null,
        googleId: null,
        emailVerified: null,
        lastBackgroundCheck: null,
        lastWaiverSign: null,
        ...overrides,
    };
}

describe("valuesConflict", () => {
    it("is a conflict only when both sides are set and differ", () => {
        expect(valuesConflict("a", "b")).toBe(true);
        expect(valuesConflict("a", "a")).toBe(false);
        expect(valuesConflict(null, "b")).toBe(false);
        expect(valuesConflict("", "b")).toBe(false);
    });

    it("compares dates by instant", () => {
        expect(valuesConflict(new Date("2020-01-01"), new Date("2020-01-01"))).toBe(false);
        expect(valuesConflict(new Date("2020-01-01"), new Date("2021-01-01"))).toBe(true);
    });
});

describe("hasIdentity", () => {
    it("is true when either email or googleId is set", () => {
        expect(hasIdentity({ email: "a@example.com", googleId: null })).toBe(true);
        expect(hasIdentity({ email: null, googleId: "g1" })).toBe(true);
        expect(hasIdentity({ email: "", googleId: null })).toBe(false);
    });
});

describe("resolveKeeperUpdate", () => {
    it("backfills a field only the merged-away record has, image included", () => {
        const data = resolveKeeperUpdate(fields(), fields({ phone: "555-0100", image: "pic.png" }), {});
        expect(data).toEqual({ phone: "555-0100", image: "pic.png" });
    });

    it("writes a conflicting field only when the choice is 'merge'", () => {
        const keep = fields({ name: "Sam" });
        const merge = fields({ name: "Samuel" });
        expect(resolveKeeperUpdate(keep, merge, { name: "keep" })).toEqual({});
        expect(resolveKeeperUpdate(keep, merge, { name: "merge" })).toEqual({ name: "Samuel" });
    });

    it("never takes a conflicting image from the other side", () => {
        expect(resolveKeeperUpdate(fields({ image: "a.png" }), fields({ image: "b.png" }), {})).toEqual({});
    });

    it("moves the whole login identity as one unit", () => {
        const verified = new Date("2024-05-01");
        const keep = fields({ email: "old@example.com", googleId: "g-keep" });
        const bounced = new Date("2024-06-01");
        const merge = fields({ email: "new@example.com", googleId: null, emailVerified: verified, emailUndeliverableAt: bounced });
        expect(resolveKeeperUpdate(keep, merge, { identity: "merge" })).toEqual({
            email: "new@example.com",
            googleId: null,
            emailVerified: verified,
            emailUndeliverableAt: bounced,
        });
        expect(resolveKeeperUpdate(keep, merge, { identity: "keep" })).toEqual({});
    });

    it("adopts the merged-away identity when the keeper has none", () => {
        const data = resolveKeeperUpdate(fields(), fields({ googleId: "g-merge" }), {});
        expect(data).toMatchObject({ email: null, googleId: "g-merge" });
    });

    it("takes the newer compliance date and never an older one", () => {
        const older = new Date("2023-01-01");
        const newer = new Date("2024-01-01");
        expect(resolveKeeperUpdate(fields({ lastBackgroundCheck: older }), fields({ lastBackgroundCheck: newer }), {}))
            .toEqual({ lastBackgroundCheck: newer });
        expect(resolveKeeperUpdate(fields({ lastWaiverSign: newer }), fields({ lastWaiverSign: older }), {}))
            .toEqual({});
    });
});

describe("the age a merge leaves on the keeper", () => {
    const dateOfBirth = new Date("2015-05-01");
    const over25 = fields({ isDeclaredAdult: true });
    const dated = fields({ dateOfBirth });
    const adultOwed = fields({ ageToCome: "ADULT" });
    const childOwed = fields({ ageToCome: "CHILD" });

    it.each<[string, MergeFields, MergeFields, ReturnType<typeof resolveKeeperUpdate>]>([
        ["over 25 only on the merged-away record", fields(), over25, { isDeclaredAdult: true }],
        ["over 25 only on the keeper", over25, fields(), {}],
        ["over 25 on both", over25, over25, {}],
        ["a date on the keeper, over 25 on the merged-away record", dated, over25, {}],
        ["over 25 on the keeper, a date on the merged-away record", over25, dated, { dateOfBirth, isDeclaredAdult: false }],
        ["a keeper already holding both", fields({ dateOfBirth, isDeclaredAdult: true }), fields(), { isDeclaredAdult: false }],
        ["no age on either", fields(), fields(), {}],
        ["an age to come only on the merged-away record", fields(), childOwed, { ageToCome: "CHILD" }],
        ["the same age to come on both", childOwed, childOwed, {}],
        ["an age to come on the keeper, a date on the merged-away record", childOwed, dated, { dateOfBirth, ageToCome: null }],
        ["an age to come on the keeper, over 25 on the merged-away record", adultOwed, over25, { isDeclaredAdult: true, ageToCome: null }],
        ["a date on the keeper, an age to come on the merged-away record", dated, childOwed, {}],
    ])("%s", (_case, keep, merge, expected) => {
        expect(resolveKeeperUpdate(keep, merge, {})).toEqual(expected);
    });

    it("keeps the over-25 mark in the audit pre-image", () => {
        expect(personPreImage(over25 as Person)).toMatchObject({ isDeclaredAdult: true });
    });
});

describe("parseFieldChoices", () => {
    it("treats a missing fieldChoices as no choices", () => {
        expect(parseFieldChoices(fields(), fields(), undefined)).toEqual({ choices: {} });
    });

    it("refuses a non-object, an unknown key, or a value other than keep/merge", () => {
        expect(parseFieldChoices(fields(), fields(), [])).toEqual({ error: "Invalid fieldChoices" });
        expect(parseFieldChoices(fields(), fields(), "keep")).toEqual({ error: "Invalid fieldChoices" });
        expect(parseFieldChoices(fields(), fields(), { email: "keep" })).toEqual({ error: "Unknown field choice: email" });
        expect(parseFieldChoices(fields(), fields(), { name: "both" }))
            .toEqual({ error: "Invalid choice for name: must be 'keep' or 'merge'" });
    });

    it("requires a choice for every recomputed conflict", () => {
        expect(parseFieldChoices(fields({ phone: "1" }), fields({ phone: "2" }), {}))
            .toEqual({ error: "Choose a value for phone" });
        expect(parseFieldChoices(fields({ email: "a@example.com" }), fields({ googleId: "g" }), {}))
            .toEqual({ error: "Choose a value for identity" });
        expect(parseFieldChoices(fields({ phone: "1" }), fields({ phone: "2" }), { phone: "merge" }))
            .toEqual({ choices: { phone: "merge" } });
    });
});

describe("planKeeperUpdate", () => {
    it("returns the keeper update when a sign-in survives", () => {
        expect(planKeeperUpdate(fields({ email: "a@example.com" }), fields({ phone: "1" }), {}))
            .toEqual({ data: { phone: "1" } });
    });

    it("lets a merge with no login identity on either side through", () => {
        expect(planKeeperUpdate(fields(), fields(), {})).toEqual({ data: {} });
    });
});

describe("roleMirrors", () => {
    it("sets each legacy mirror from the held role set", () => {
        const none = roleMirrors(new Set());
        expect(Object.values(none).every(v => v === false)).toBe(true);
        expect(roleMirrors(new Set(["BOARD"]))).toMatchObject({ isBoardMember: true, isKeyholder: false });
    });
});
