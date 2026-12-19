import type { DbClient } from "@/lib/db-client";
import { householdsOwingResign } from "@/lib/membership/householdResign";

type Process = { id: number; kind: string; status: string; agreementVersion: number | null; contractSignedAt: Date | null };

const dbWith = (processes: Process[]) => ({
  orgMembership: {
    findMany: jest.fn().mockResolvedValue([{ id: 1, householdId: 3, household: { name: "Rivera" }, processes }]),
  },
}) as unknown as DbClient;

const signed: Process = { id: 10, kind: "RENEWAL", status: "ACTIVE", agreementVersion: 7, contractSignedAt: new Date() };

describe("householdsOwingResign", () => {
  it("points at the open re-sign when an application is open beside it", async () => {
    const [row] = await householdsOwingResign(dbWith([
      signed,
      { id: 11, kind: "RENEWAL", status: "PENDING_EXTERNAL_ACTION", agreementVersion: null, contractSignedAt: null },
      { id: 12, kind: "MEMBERSHIP_RESIGN", status: "PENDING_EXTERNAL_ACTION", agreementVersion: null, contractSignedAt: null },
    ]), 8);
    expect(row).toMatchObject({ requestOpen: true, processId: 12 });
  });

  it("points at the open application when no re-sign is open, and at nothing when none is", async () => {
    const [withApp] = await householdsOwingResign(dbWith([
      signed,
      { id: 11, kind: "RENEWAL", status: "PENDING_EXTERNAL_ACTION", agreementVersion: null, contractSignedAt: null },
    ]), 8);
    expect(withApp.processId).toBe(11);
    const [none] = await householdsOwingResign(dbWith([signed]), 8);
    expect(none).toMatchObject({ requestOpen: false, processId: null });
  });
});
