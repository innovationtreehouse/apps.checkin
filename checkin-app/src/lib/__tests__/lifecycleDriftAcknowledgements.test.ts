/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { DRIFT_LIBRARY, withAcknowledgements, withApplications } from "@/lib/lifecycleDrift";
import type { LifecycleViolation } from "@/lib/lifecycleDrift";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: new Proxy<Record<string | symbol, unknown>>({}, {
        get: (models, key) => (models[key] ??= {}),
        set: (models, key, value) => {
            models[key] = value;
            return true;
        },
    }),
}));

const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const REPORTED = ago(400);
const violation: LifecycleViolation = { model: "OrgMembershipProcess", key: "process 12", status: "INTAKE", invariant: "intake-is-unpaid", tier: "invariant", title: "intake-is-unpaid", processIds: [12], programId: null };

beforeEach(() => {
    prisma.lifecycleDriftReport.findMany = jest.fn().mockResolvedValue([{ model: violation.model, key: violation.key, invariant: violation.invariant, firstReportedAt: REPORTED }]);
    prisma.person.findMany = jest.fn().mockResolvedValue([{ id: 5, name: "Pat Admin" }]);
});

const acknowledgedAt = (dismissedAt: Date) => {
    prisma.problemDismissal.findMany = jest.fn().mockResolvedValue([
        { library: DRIFT_LIBRARY, step: violation.invariant, itemId: violation.key, failedAt: REPORTED, dismissedById: 5, dismissedAt, note: "Known legacy row" },
    ]);
};
const nightlyStartedAt = (at: Date) => {
    prisma.cronRunLog.findFirst = jest.fn().mockResolvedValue({ startedAt: at });
};

describe("withAcknowledgements", () => {
    it("shows an acknowledgement made since the latest nightly run", async () => {
        acknowledgedAt(ago(2));
        nightlyStartedAt(ago(10));
        const [row] = await withAcknowledgements([violation]);
        expect(row.acknowledgement).toMatchObject({ by: "Pat Admin", note: "Known legacy row" });
    });

    it("drops an acknowledgement once a nightly run has started after it, as the Problems list lists the row again", async () => {
        acknowledgedAt(ago(2));
        nightlyStartedAt(ago(1));
        const [row] = await withAcknowledgements([violation]);
        expect(row.acknowledgement).toBeNull();
    });
});

describe("withApplications", () => {
    const household = (name: string) => ({ household: { name } });

    it("names each application by the subject's household, else the membership's, else the requested one", async () => {
        prisma.orgMembershipProcess.findMany = jest.fn().mockResolvedValue([
            { id: 1, subjectPerson: household("Subject"), orgMembership: household("Membership"), requestedForHousehold: { name: "Requested" } },
            { id: 2, subjectPerson: null, orgMembership: household("Membership"), requestedForHousehold: { name: "Requested" } },
            { id: 3, subjectPerson: null, orgMembership: null, requestedForHousehold: { name: "  " } },
        ]);
        const [row] = await withApplications([{ ...violation, processIds: [1, 2, 3, 4] }]);
        expect(row.applications).toEqual([
            { id: 1, household: "Subject" },
            { id: 2, household: "Membership" },
            { id: 3, household: null },
            { id: 4, household: null },
        ]);
        expect(row).not.toHaveProperty("processIds");
    });

    it("reads nothing when no finding names an application", async () => {
        prisma.orgMembershipProcess.findMany = jest.fn();
        const [row] = await withApplications([{ ...violation, model: "ProgramParticipant", processIds: [], programId: 3 }]);
        expect(row).toMatchObject({ programId: 3, applications: [] });
        expect(prisma.orgMembershipProcess.findMany).not.toHaveBeenCalled();
    });
});
