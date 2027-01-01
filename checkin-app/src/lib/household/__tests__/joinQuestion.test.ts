/**
 * @jest-environment node
 *
 * Answering the household question: a no rechecks the emergency contacts of the household
 * the account leaves. The whole answer runs against a real database in
 * householdQuestion.integration.test.ts.
 */
import prisma from "@/lib/prisma";
import { answerHouseholdQuestion } from "@/lib/household/joinQuestion";
import { lockHouseholdRows } from "@/lib/household/archiveGuard";
import { leavesNoLeadWithEmail } from "@/lib/household/leads";
import { lockAndFindDeniedHousehold } from "@/lib/membership/householdStatus";
import { leadsUnfinishedProgram } from "@/lib/programs/leaderEligibility";
import { reconcileHouseholdConflicts } from "@/lib/emergencyContacts/service";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));
jest.mock("@/lib/appSettings", () => ({ orgToday: jest.fn(async () => new Date("2026-08-02")) }));
jest.mock("@/lib/membership/householdStatus", () => ({ lockAndFindDeniedHousehold: jest.fn() }));
jest.mock("@/lib/household/archiveGuard", () => ({ lockHouseholdRows: jest.fn(), lockLiveHouseholds: jest.fn() }));
jest.mock("@/lib/household/leads", () => ({ leavesNoLeadWithEmail: jest.fn() }));
jest.mock("@/lib/programs/leaderEligibility", () => ({ leadsUnfinishedProgram: jest.fn() }));
jest.mock("@/lib/person/mailAliases", () => ({ removeAliasesForSignInEmail: jest.fn() }));
jest.mock("@/lib/person/ownHousehold", () => ({ createInOwnHousehold: jest.fn(async () => ({ id: 99 })) }));
jest.mock("@/lib/emergencyContacts/service", () => ({ reconcileHouseholdConflicts: jest.fn() }));

const PERSON = 5;
const HOUSEHOLD = 7;

const tx = {
    person: { findUnique: jest.fn(), updateMany: jest.fn() },
    account: { findFirst: jest.fn(), updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
};

const onFile = {
    householdId: HOUSEHOLD, email: "added@example.com", dateOfBirth: null, isDeclaredAdult: true, ageToCome: null, householdJoinPending: true,
};

beforeEach(() => {
    jest.clearAllMocks();
    (prisma.$transaction as jest.Mock).mockImplementation((run: (client: typeof tx) => Promise<unknown>) => run(tx));
    tx.person.findUnique.mockResolvedValue(onFile);
    tx.person.updateMany.mockResolvedValue({ count: 1 });
    tx.account.findFirst.mockResolvedValue(null);
    jest.mocked(lockAndFindDeniedHousehold).mockResolvedValue(null);
    jest.mocked(leadsUnfinishedProgram).mockResolvedValue(false);
    jest.mocked(leavesNoLeadWithEmail).mockResolvedValue(false);
});

describe("a no", () => {
    it("rechecks the old household's emergency contacts once, under its lock and after the address is cleared", async () => {
        await answerHouseholdQuestion(PERSON, false);

        expect(tx.person.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: null }) }));
        expect(reconcileHouseholdConflicts).toHaveBeenCalledTimes(1);
        expect(reconcileHouseholdConflicts).toHaveBeenCalledWith(tx, HOUSEHOLD);
        const [locked] = jest.mocked(lockHouseholdRows).mock.invocationCallOrder;
        const [cleared] = tx.person.updateMany.mock.invocationCallOrder;
        const [rechecked] = jest.mocked(reconcileHouseholdConflicts).mock.invocationCallOrder;
        expect(locked).toBeLessThan(cleared);
        expect(cleared).toBeLessThan(rechecked);
    });

    it.each<[string, string, () => void]>([
        ["no question is open", "not_pending", () => { tx.person.findUnique.mockResolvedValue({ ...onFile, householdJoinPending: false }); }],
        ["they are a youth", "youth", () => { tx.person.findUnique.mockResolvedValue({ ...onFile, isDeclaredAdult: false, dateOfBirth: new Date("2016-08-02") }); }],
        ["the household is denied", "denied", () => { jest.mocked(lockAndFindDeniedHousehold).mockResolvedValue(HOUSEHOLD); }],
        ["they lead an unfinished program", "leads_program", () => { jest.mocked(leadsUnfinishedProgram).mockResolvedValue(true); }],
        ["they are the only lead with an email", "lead_email", () => { jest.mocked(leavesNoLeadWithEmail).mockResolvedValue(true); }],
        ["another answer landed first", "not_pending", () => { tx.person.updateMany.mockResolvedValue({ count: 0 }); }],
    ])("rechecks nothing when refused because %s", async (_why, refusal, arrange) => {
        arrange();
        await expect(answerHouseholdQuestion(PERSON, false)).rejects.toMatchObject({ refusal });
        expect(reconcileHouseholdConflicts).not.toHaveBeenCalled();
    });
});

describe("a yes", () => {
    it("rechecks nothing", async () => {
        await answerHouseholdQuestion(PERSON, true);
        expect(tx.person.updateMany).toHaveBeenCalledTimes(1);
        expect(reconcileHouseholdConflicts).not.toHaveBeenCalled();
    });
});
