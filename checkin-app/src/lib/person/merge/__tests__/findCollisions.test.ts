import type { ToolLevel } from "@/generated/prisma/client";
import { AGE_GROUP_COLLISION, findCollisions, type KeepSubject, type MergeSubject } from "../plan";

type ToolRow = { toolId: number; level: ToolLevel; name: string };

function subject(id: number, tools: ToolRow[]) {
    return {
        id,
        programParticipants: [],
        programVolunteers: [],
        rsvps: [],
        toolStatuses: tools.map(t => ({ personId: id, toolId: t.toolId, level: t.level, tool: { name: t.name } })),
        bgAttestations: [],
        bgAttestationsAsSubject: [],
        corporationLeads: [],
        corporationMembers: [],
        roles: [],
    };
}

function collide(keepTools: ToolRow[], mergeTools: ToolRow[]) {
    const keep = subject(1, keepTools) as unknown as KeepSubject;
    const merge = subject(2, mergeTools) as unknown as MergeSubject;
    return findCollisions(keep, merge, { keep: false, merge: false }, new Date());
}

describe("findCollisions — tool certifications", () => {
    it("lets a same-tool, same-level pair through", () => {
        expect(collide(
            [{ toolId: 7, level: "CERTIFIED", name: "Lathe" }],
            [{ toolId: 7, level: "CERTIFIED", name: "Lathe" }],
        )).toEqual([]);
    });

    it("refuses a same-tool pair at different levels", () => {
        expect(collide(
            [{ toolId: 7, level: "BASIC", name: "Lathe" }],
            [{ toolId: 7, level: "INSTRUCTOR", name: "Lathe" }],
        )).toEqual([{ type: "toolStatus", message: "Both hold a Lathe certification at different levels. Remove one first." }]);
    });

    it("lets certifications on different tools through", () => {
        expect(collide(
            [{ toolId: 7, level: "BASIC", name: "Lathe" }],
            [{ toolId: 8, level: "INSTRUCTOR", name: "Bandsaw" }],
        )).toEqual([]);
    });
});

describe("findCollisions — age groups still owed", () => {
    const owed = { dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, isHouseholdLead: false };
    const child = { ...owed, ageToCome: "CHILD" };
    const adult = { ...owed, ageToCome: "ADULT" };
    const lead = { ...owed, isHouseholdLead: true };

    it.each([
        ["a child and an adult", child, adult, true],
        ["a child and a household lead with no age", child, lead, true],
        ["two children", child, child, false],
        ["an adult and a household lead", adult, lead, false],
        ["a child and someone with no age", child, owed, false],
        ["a child and an adult over 25", child, { ...lead, isDeclaredAdult: true }, false],
        ["a child and an adult with a date of birth", child, { ...lead, dateOfBirth: new Date("2005-01-01") }, false],
    ])("%s, whichever is kept", (_case, a, b, refused) => {
        const collisions = (keep: object, merge: object) => findCollisions(
            { ...subject(1, []), ...keep } as unknown as KeepSubject,
            { ...subject(2, []), ...merge } as unknown as MergeSubject,
            { keep: false, merge: false },
            new Date(),
        );
        const expected = refused ? [AGE_GROUP_COLLISION] : [];
        expect(collisions(a, b)).toEqual(expected);
        expect(collisions(b, a)).toEqual(expected);
    });
});

describe("findCollisions — shared background-check reviews", () => {
    const row = (id: number, reviewerId: number, subjectPersonId: number | null, bgClearedAt: Date | null) =>
        ({ id, processId: 7, reviewerId, subjectPersonId, process: { bgClearedAt } });
    type Row = ReturnType<typeof row>;
    const run = (rows: Row[]) => {
        const side = (id: number) => ({
            ...subject(id, []),
            bgAttestations: rows.filter(r => r.reviewerId === id),
            bgAttestationsAsSubject: rows.filter(r => r.subjectPersonId === id),
        });
        return findCollisions(side(1) as unknown as KeepSubject, side(2) as unknown as MergeSubject, { keep: false, merge: false }, new Date());
    };
    const cases: [string, (cleared: Date | null) => Row[]][] = [
        ["bgAttestation", c => [row(1, 1, 50, c), row(2, 2, 50, c)]],
        ["bgAttestationCrossRole", c => [row(1, 1, 2, c)]],
        ["bgAttestationSubject", c => [row(1, 9, 1, c), row(2, 9, 2, c)]],
    ];

    it.each(cases)("%s: a review that has not cleared refuses the merge and names the reset", (type, rows) => {
        const [only, ...rest] = run(rows(null));
        expect(rest).toEqual([]);
        expect(only.type).toBe(type);
        expect(only.message).toContain("has not cleared (review #7). The Board must reset that review");
    });

    it.each(cases)("%s: a cleared check does not stop the merge", (_type, rows) => {
        expect(run(rows(new Date("2026-06-01")))).toEqual([]);
    });
});
