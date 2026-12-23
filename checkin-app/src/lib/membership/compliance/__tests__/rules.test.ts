/**
 * @jest-environment node
 */
import { latestAdultFreeVisits } from "../agreements";
import { latestLeadCheck } from "../households";
import { contextProgram, servedYear, staffedPrograms, type ObligatedPerson } from "../people";
import { isBlanketStamp, mergeSourceIdentities, pickMergeSource, stampedLeads, type StampedLead } from "../unnamedChecks";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const program = (id: number, appliesToYear: number) => ({ id, name: `Program ${id}`, appliesToYear });
const NO_POSITIONS = { budgetOwnersOwned: 0, budgetOwnerTreasurerships: 0, toolStatuses: 0, roles: 0 };
const person = (over: Partial<ObligatedPerson> = {}): ObligatedPerson => ({
    programParticipants: [],
    programVolunteers: [],
    programsLed: [],
    instancesLed: [],
    programsAdministered: [],
    _count: NO_POSITIONS,
    ...over,
});

describe("servedYear", () => {
    it.each([
        ["program places only: the latest program year", person({ programParticipants: [{ program: program(1, 2025) }], programsLed: [program(2, 2027)] }), 2027],
        ["a role holder with no program: the live year", person({ _count: { ...NO_POSITIONS, roles: 1 } }), 2026],
        ["a program before the live year and a tool certifier: the live year wins", person({ programVolunteers: [{ isCore: false, program: program(6, 2025) }], _count: { ...NO_POSITIONS, toolStatuses: 1 } }), 2026],
        ["no attachment at all: the live year", person(), 2026],
        ["a program before the live year and a role: the live year wins", person({ instancesLed: [{ program: program(3, 2025) }], _count: { ...NO_POSITIONS, budgetOwnersOwned: 1 } }), 2026],
        ["an administered program's year counts", person({ programsAdministered: [{ program: program(5, 2027) }] }), 2027],
        ["a program after the live year and a role: the program year wins", person({ programVolunteers: [{ isCore: false, program: program(4, 2027) }], _count: { ...NO_POSITIONS, budgetOwnerTreasurerships: 1 } }), 2027],
    ])("%s", (_case, p, year) => {
        expect(servedYear(p, 2026)).toBe(year);
    });
});

describe("contextProgram", () => {
    const participant = { program: program(1, 2026) };
    const volunteer = { isCore: false, program: program(2, 2026) };
    const led = program(3, 2026);
    const instance = { program: program(4, 2026) };
    const administered = { program: program(5, 2026) };

    it.each([
        ["participant first", person({ programParticipants: [participant], programVolunteers: [volunteer], programsLed: [led], instancesLed: [instance] }), 1],
        ["then volunteer", person({ programVolunteers: [volunteer], programsLed: [led], instancesLed: [instance] }), 2],
        ["then program led", person({ programsLed: [led], instancesLed: [instance] }), 3],
        ["then run led", person({ instancesLed: [instance], programsAdministered: [administered] }), 4],
        ["then administered", person({ programsAdministered: [administered] }), 5],
    ])("%s", (_case, p, id) => {
        expect(contextProgram(p)?.id).toBe(id);
    });

    it("is null with no program attachment", () => {
        expect(contextProgram(person({ _count: { ...NO_POSITIONS, roles: 1 } }))).toBeNull();
    });
});

describe("staffedPrograms", () => {
    it("lists programs led, then administered, then volunteered on, each with the role; never one only attended", () => {
        expect(staffedPrograms(person({
            programParticipants: [{ program: program(1, 2026) }],
            programVolunteers: [{ isCore: true, program: program(4, 2026) }, { isCore: false, program: program(6, 2026) }],
            programsLed: [program(3, 2026)],
            programsAdministered: [{ program: program(9, 2027) }],
        }))).toEqual([
            { programId: 3, programName: "Program 3", role: "LEADER" },
            { programId: 9, programName: "Program 9", role: "ADMINISTRATOR" },
            { programId: 4, programName: "Program 4", role: "CORE_VOLUNTEER" },
            { programId: 6, programName: "Program 6", role: "VOLUNTEER" },
        ]);
    });
});

describe("latestLeadCheck", () => {
    it.each([
        ["no leads", [], null],
        ["no lead checked", [{ lastBackgroundCheck: null }], null],
        ["the most recent of several", [{ lastBackgroundCheck: day("2024-01-01") }, { lastBackgroundCheck: null }, { lastBackgroundCheck: day("2025-03-01") }], day("2025-03-01")],
    ])("%s", (_case, leads, expected) => {
        expect(latestLeadCheck(leads)).toEqual(expected);
    });
});

describe("stampedLeads and isBlanketStamp", () => {
    const CHICAGO = "America/Chicago";
    const EVENING = new Date("2026-12-23T01:30:00.000Z"); // 19:30 on 22 December in Chicago
    const lead = (id: number, lastBackgroundCheck: Date | null): StampedLead => ({ id, name: `Lead ${id}`, email: null, lastBackgroundCheck });
    const cleared = (bgClearedAt: Date | null, leads: StampedLead[], attestations: { subjectPersonId: number | null }[] = []) => ({
        bgClearedAt,
        attestations,
        orgMembership: { household: { householdMembers: leads } },
    });

    it("matches a @db.Date stamp to a 23:30 clearance on the same UTC day, and not the next day's", () => {
        const process = cleared(new Date("2025-02-01T23:30:00.000Z"), [lead(1, day("2025-02-01")), lead(2, day("2025-02-02")), lead(3, null)]);
        expect(stampedLeads(process, CHICAGO).map((l) => l.id)).toEqual([1]);
    });

    it("matches leads stamped with the org's day of an evening clearance", () => {
        const process = cleared(EVENING, [lead(1, day("2026-12-22")), lead(2, day("2026-12-22")), lead(3, day("2026-12-21"))]);
        expect(stampedLeads(process, CHICAGO).map((l) => l.id)).toEqual([1, 2]);
    });

    it("still matches leads stored with the UTC day of an evening clearance", () => {
        const process = cleared(EVENING, [lead(1, day("2026-12-23")), lead(2, day("2026-12-23")), lead(3, day("2026-12-22"))]);
        expect(stampedLeads(process, CHICAGO).map((l) => l.id)).toEqual([1, 2]);
    });

    it("does not combine one lead on the org's day with another on the UTC day", () => {
        const process = cleared(EVENING, [lead(1, day("2026-12-22")), lead(2, day("2026-12-23"))]);
        expect(isBlanketStamp(process, stampedLeads(process, CHICAGO))).toBe(false);
    });

    it("finds nothing without a clearance or a household", () => {
        expect(stampedLeads(cleared(null, [lead(1, day("2025-02-01"))]), CHICAGO)).toEqual([]);
        expect(stampedLeads({ bgClearedAt: day("2025-02-01"), attestations: [], orgMembership: { household: null } }, CHICAGO)).toEqual([]);
        expect(stampedLeads({ bgClearedAt: day("2025-02-01"), attestations: [], orgMembership: null }, CHICAGO)).toEqual([]);
    });

    it("is a blanket stamp with two stamped leads and no subject-named attestation", () => {
        const process = cleared(day("2025-02-01"), [lead(1, day("2025-02-01")), lead(2, day("2025-02-01"))], [{ subjectPersonId: null }]);
        expect(isBlanketStamp(process, stampedLeads(process, CHICAGO))).toBe(true);
    });

    it("is not a blanket stamp with one stamped lead", () => {
        const process = cleared(day("2025-02-01"), [lead(1, day("2025-02-01")), lead(2, day("2024-02-01"))]);
        expect(isBlanketStamp(process, stampedLeads(process, CHICAGO))).toBe(false);
    });

    it("is not a blanket stamp when an attestation names its subject", () => {
        const process = cleared(day("2025-02-01"), [lead(1, day("2025-02-01")), lead(2, day("2025-02-01"))], [{ subjectPersonId: null }, { subjectPersonId: 1 }]);
        expect(isBlanketStamp(process, stampedLeads(process, CHICAGO))).toBe(false);
    });
});

describe("mergeSourceIdentities", () => {
    it("reads the name and check date from each snapshot, and nulls from a null snapshot", () => {
        expect(mergeSourceIdentities({
            mergedArchive: [
                { fromId: 30, snapshot: { name: "L. Rivera", lastBackgroundCheck: "2025-02-01T00:00:00.000Z" } },
                { fromId: 31, snapshot: null },
                { fromId: 32, snapshot: { name: null, lastBackgroundCheck: null } },
            ],
        })).toEqual([
            { id: 30, name: "L. Rivera", lastBackgroundCheck: day("2025-02-01") },
            { id: 31, name: null, lastBackgroundCheck: null },
            { id: 32, name: null, lastBackgroundCheck: null },
        ]);
    });
});

describe("pickMergeSource", () => {
    const source = (id: number) => ({ id, name: `Record ${id}`, lastBackgroundCheck: day("2025-02-01") });
    const chain = [source(30), source(31), source(32)];

    it("names the earliest-merged record whose check cleared", () => {
        expect(pickMergeSource(chain, new Set([32, 31]))?.id).toBe(31);
    });

    it("names the earliest match when none cleared", () => {
        expect(pickMergeSource(chain, new Set())?.id).toBe(30);
    });

    it("names nobody with no match", () => {
        expect(pickMergeSource([], new Set([30]))).toBeUndefined();
    });
});

describe("latestAdultFreeVisits", () => {
    const TODAY = day("2026-11-30");
    const visit = (personId: number, arrivedAt: string, dateOfBirth: Date | null, isDeclaredAdult = false) => ({
        arrivedAt: new Date(arrivedAt),
        person: { id: personId, dateOfBirth, isDeclaredAdult, ageToCome: null },
    });

    it("keeps each adult's newest visit, drops a minor, and keeps first-seen order", () => {
        const visits = [
            visit(1, "2026-11-20T18:00:00.000Z", day("1990-01-01")),
            visit(2, "2026-11-19T18:00:00.000Z", day("2016-01-01")),
            visit(3, "2026-11-18T18:00:00.000Z", null, true),
            visit(1, "2026-10-01T18:00:00.000Z", day("1990-01-01")),
        ];
        expect(latestAdultFreeVisits(visits, TODAY)).toEqual([visits[0], visits[2]]);
    });

    it("keeps the newest visit when the visits come oldest first", () => {
        const older = visit(1, "2026-10-01T18:00:00.000Z", day("1990-01-01"));
        const newer = visit(1, "2026-11-20T18:00:00.000Z", day("1990-01-01"));
        expect(latestAdultFreeVisits([older, newer], TODAY)).toEqual([newer]);
    });
});
