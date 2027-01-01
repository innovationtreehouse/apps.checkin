import type { AgeToCome, OrgMembershipStatus } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { LEAD_WITH_EMAIL_REQUIRED } from "@/lib/household/leads";
import { CHOSEN_AGE_REFUSAL, chosenAgeBlock, judgeLeads, type LeadSubject } from "../leadBlock";
import { HOUSEHOLD_LEAD_WITH_OTHERS_CODE } from "../mergeRefusalCodes";

jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn(async () => new Date("2026-06-01T00:00:00Z")) }));

type Row = { id: number; householdId: number; isHouseholdLead: boolean; email: string | null; dateOfBirth: Date | null; isDeclaredAdult: boolean; ageToCome: AgeToCome | null };

const KEEP = 1;
const MERGE = 2;
const SPOUSE = 3;
const CHILD = 4;
const HOME = 10;
const OTHER = 20;
const ADULT_DOB = new Date("1980-01-01T00:00:00Z");
const YOUTH_DOB = new Date("2012-01-01T00:00:00Z");

const person = (id: number, householdId: number, extra: Partial<Row> = {}): Row =>
    ({ id, householdId, isHouseholdLead: false, email: `p${id}@example.com`, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, ...extra });
const lead = (id: number, householdId: number, extra: Partial<Row> = {}) => person(id, householdId, { isHouseholdLead: true, isDeclaredAdult: true, ...extra });
const child = (id: number, householdId: number) => person(id, householdId, { dateOfBirth: YOUTH_DOB, email: null });
const NO_AGE = { isDeclaredAdult: false };
const YOUTH = { ...NO_AGE, dateOfBirth: YOUTH_DOB };

type Opts = { statuses?: Record<number, OrgMembershipStatus>; openApplicationIn?: number };

function world(rows: Row[], opts: Opts = {}) {
    const db = {
        person: {
            findMany: async ({ where }: { where: { householdId: number; isHouseholdLead?: boolean } }) =>
                rows.filter((r) => r.householdId === where.householdId && (where.isHouseholdLead === undefined || r.isHouseholdLead)),
            findUniqueOrThrow: async ({ where }: { where: { id: number } }) => rows.find((r) => r.id === where.id)!,
        },
        orgMembershipProcess: {
            findFirst: async ({ where }: { where: { orgMembership: { householdId: number } } }) =>
                where.orgMembership.householdId === opts.openApplicationIn ? { id: 7, status: "INTAKE", paidAt: null } : null,
        },
    } as unknown as DbClient;
    const subject = (id: number): LeadSubject & { householdId: number } => {
        const { householdId } = rows.find((r) => r.id === id)!;
        const status = opts.statuses?.[householdId];
        return { id, householdId, household: { id: householdId, orgMembership: status ? { status } : null, householdMembers: rows.filter((r) => r.householdId === householdId) } };
    };
    return { db, keep: subject(KEEP), merge: subject(MERGE) };
}

function judge(rows: Row[], opts?: Opts) {
    const { db, keep, merge } = world(rows, opts);
    return judgeLeads(db, keep, merge);
}

const NO_ADULT_LEAD = "Cannot merge: the merged-away record leads a household with other members, and the merge would leave them with no adult lead. ";
const MAKE_LEAD = "Make another adult a lead of that household from the People page first.";
const FIX_AGE = "Put an adult's age on file for the other lead of that household, or replace them with an adult lead, from the People page first.";
const SWAP = " Or swap which record is kept, then merge.";

describe("judgeLeads allows the merge", () => {
    it.each<[string, Row[]]>([
        ["when both records lead the same household", [lead(KEEP, HOME), lead(MERGE, HOME), child(CHILD, HOME)]],
        ["when an adult spouse still leads the other household", [lead(KEEP, HOME), lead(MERGE, OTHER), lead(SPOUSE, OTHER), child(CHILD, OTHER)]],
        ["when both lead others and a spouse remains in the merged-away one", [lead(KEEP, HOME), child(5, HOME), lead(MERGE, OTHER), lead(SPOUSE, OTHER)]],
        ["when the merged-away record is not a lead", [lead(KEEP, HOME), person(MERGE, OTHER), lead(SPOUSE, OTHER, NO_AGE)]],
        ["when the merged-away lead is alone", [lead(KEEP, HOME), lead(MERGE, OTHER)]],
        ["when the two records of no known age are alone in the household", [lead(KEEP, HOME, NO_AGE), lead(MERGE, HOME, NO_AGE)]],
        ["when the kept lead becomes an adult by the merge", [lead(KEEP, HOME, NO_AGE), lead(MERGE, HOME), child(CHILD, HOME)]],
        ["when either date of birth makes the kept lead an adult", [lead(KEEP, HOME, { ...NO_AGE, dateOfBirth: YOUTH_DOB }), lead(MERGE, HOME, { ...NO_AGE, dateOfBirth: ADULT_DOB }), child(CHILD, HOME)]],
        ["when a youth's date of birth reaches a kept lead beside another adult lead", [lead(KEEP, HOME), lead(SPOUSE, HOME), person(MERGE, HOME, YOUTH)]],
        ["when a youth's date of birth reaches a kept lead with nobody else in the household", [lead(KEEP, HOME), person(MERGE, HOME, YOUTH)]],
        ["when the kept record's household has no adult lead already", [lead(KEEP, HOME, YOUTH), child(CHILD, HOME), person(MERGE, OTHER)]],
        ["when the household never had a lead with an email", [lead(KEEP, HOME), lead(MERGE, OTHER, { email: null }), lead(SPOUSE, OTHER, { email: null })]],
    ])("%s", async (_label, rows) => {
        expect((await judge(rows)).block).toBeNull();
    });
});

describe("judgeLeads refuses the merge", () => {
    it.each<[string, Row[], string]>([
        ["when no lead remains, and offers the swap that works", [lead(KEEP, HOME), lead(MERGE, OTHER), child(CHILD, OTHER)], MAKE_LEAD + SWAP],
        ["when no lead remains and the kept record's household needs it too", [lead(KEEP, HOME), child(5, HOME), lead(MERGE, OTHER), child(CHILD, OTHER)], MAKE_LEAD],
        ["when only the merged-away record leads the shared household", [person(KEEP, HOME, { isDeclaredAdult: true }), lead(MERGE, HOME), child(CHILD, HOME)], MAKE_LEAD + SWAP],
        ["when the remaining lead is a youth", [lead(KEEP, HOME), lead(MERGE, OTHER), lead(SPOUSE, OTHER, { ...NO_AGE, dateOfBirth: YOUTH_DOB })], FIX_AGE + SWAP],
        ["when the remaining lead's age is unknown", [lead(KEEP, HOME), lead(MERGE, OTHER), lead(SPOUSE, OTHER, NO_AGE)], FIX_AGE + SWAP],
        ["when neither shared lead has a known age", [lead(KEEP, HOME, NO_AGE), lead(MERGE, HOME, NO_AGE), child(CHILD, HOME)], FIX_AGE],
    ])("%s", async (_label, rows, advice) => {
        expect((await judge(rows)).block).toEqual({ status: 400, code: HOUSEHOLD_LEAD_WITH_OTHERS_CODE, error: NO_ADULT_LEAD + advice });
    });

    const KEPT_YOUTH = "Cannot merge: the merge would leave the kept record with an age under 18, and the other members of its household would have no adult lead. Correct the age on file";

    it.each<[string, Row[]]>([
        ["a non-lead in the same household", [lead(KEEP, HOME), child(CHILD, HOME), person(MERGE, HOME, YOUTH)]],
        ["a non-lead in another household", [lead(KEEP, HOME), child(CHILD, HOME), person(MERGE, OTHER, YOUTH), lead(SPOUSE, OTHER)]],
        ["the other lead of the same household", [lead(KEEP, HOME), child(CHILD, HOME), lead(MERGE, HOME, YOUTH)]],
    ])("when the only adult lead is kept and takes a youth's date of birth from %s", async (_label, rows) => {
        expect((await judge(rows)).block).toEqual({ status: 400, code: HOUSEHOLD_LEAD_WITH_OTHERS_CODE, error: `${KEPT_YOUTH}, or give that household another adult lead, from the People page first.` });
        expect((await judge(rows, { statuses: { [HOME]: "DENIED" } })).block?.error).toBe(`${KEPT_YOUTH} from the People page first.`);
    });

    it("without offering a swap that would turn the merged-away lead into a youth", async () => {
        const { block } = await judge([person(KEEP, HOME, YOUTH), lead(SPOUSE, HOME), lead(MERGE, OTHER), child(CHILD, OTHER)]);
        expect(block?.error).toBe(NO_ADULT_LEAD + MAKE_LEAD);
    });

    it("when the remaining adult lead has no email", async () => {
        const { block } = await judge([lead(KEEP, HOME), lead(MERGE, OTHER), lead(SPOUSE, OTHER, { email: null })]);
        expect(block).toEqual({ status: 409, error: LEAD_WITH_EMAIL_REQUIRED });
    });

    const soleLead = [lead(KEEP, HOME), lead(MERGE, OTHER), child(CHILD, OTHER)];

    it.each<[string, Opts]>([
        ["ACTIVE membership", { statuses: { [HOME]: "ACTIVE" } }],
        ["open application", { statuses: { [HOME]: "NONE" }, openApplicationIn: HOME }],
    ])("without offering a swap that would strand the kept record's %s", async (_label, opts) => {
        expect((await judge(soleLead, opts)).block?.error).toBe(NO_ADULT_LEAD + MAKE_LEAD);
    });

    it("and says a denied household is restored before it gets a new lead", async () => {
        const { block } = await judge(soleLead, { statuses: { [OTHER]: "DENIED" } });
        expect(block?.error).toBe(`${NO_ADULT_LEAD}Nobody can be made a lead of a denied household, so the Board must restore it on the Households page first. Then make another adult a lead of that household from the People page.`);
    });
});

describe("judgeLeads reports what the kept record's household would lack", () => {
    it.each<[string, Row[], string | null]>([
        ["nothing when a spouse leads it too", [lead(KEEP, HOME), lead(SPOUSE, HOME), lead(MERGE, OTHER)], null],
        ["a lead", [lead(KEEP, HOME), child(CHILD, HOME), lead(MERGE, OTHER)], "NO_OTHER_LEAD"],
        ["an adult lead", [lead(KEEP, HOME), lead(SPOUSE, HOME, NO_AGE), lead(MERGE, OTHER)], "OTHER_LEAD_NOT_ADULT"],
        ["a lead with an email", [lead(KEEP, HOME), lead(SPOUSE, HOME, { email: null }), lead(MERGE, OTHER)], "OTHER_LEAD_NO_EMAIL"],
    ])("%s", async (_label, rows, gap) => {
        expect((await judge(rows)).keepGap).toBe(gap);
    });
});

describe("chosenAgeBlock", () => {
    it("refuses the date of birth that leaves the shared household with no adult lead, and allows the other", async () => {
        const { db, keep, merge } = world([
            lead(KEEP, HOME, { ...NO_AGE, dateOfBirth: YOUTH_DOB }), lead(MERGE, HOME, { ...NO_AGE, dateOfBirth: ADULT_DOB }), child(CHILD, HOME),
        ]);
        expect(await chosenAgeBlock(db, keep, merge, "keep")).toBe(CHOSEN_AGE_REFUSAL);
        expect(await chosenAgeBlock(db, keep, merge, "merge")).toBeNull();
    });

    it("refuses a merged-away non-lead's date of birth that makes the only adult lead a youth, and allows the kept one", async () => {
        const { db, keep, merge } = world([lead(KEEP, HOME, { ...NO_AGE, dateOfBirth: ADULT_DOB }), child(CHILD, HOME), person(MERGE, OTHER, YOUTH)]);
        expect(await chosenAgeBlock(db, keep, merge, "merge")).toBe(CHOSEN_AGE_REFUSAL);
        expect(await chosenAgeBlock(db, keep, merge, "keep")).toBeNull();
    });
});
