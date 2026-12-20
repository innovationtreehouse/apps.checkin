import { createInOwnHousehold } from "@/lib/person/ownHousehold";
import { addFoundingHouseholdLead } from "@/lib/household/leads";
import { createPersonInHousehold } from "@/lib/person/householdCommands";
import type { DbClient } from "@/lib/db-client";

jest.mock("@/lib/household/leads", () => ({ addFoundingHouseholdLead: jest.fn() }));
jest.mock("@/lib/person/householdCommands", () => ({ createPersonInHousehold: jest.fn() }));

describe("createInOwnHousehold", () => {
    const tx = { household: { create: jest.fn().mockResolvedValue({ id: 71 }) } };
    const db = { $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) } as unknown as DbClient;

    beforeEach(() => {
        jest.clearAllMocks();
        (createPersonInHousehold as jest.Mock).mockResolvedValue({ id: 501, householdId: 71 });
    });

    it("adds the founding lead inside the transaction that creates the household", async () => {
        await createInOwnHousehold(db, { name: "Dana Field" });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(addFoundingHouseholdLead).toHaveBeenCalledWith(tx, 71, 501);
    });

    it("fails the whole transaction when the lead cannot be added", async () => {
        (addFoundingHouseholdLead as jest.Mock).mockRejectedValue(new Error("lead failed"));
        await expect(createInOwnHousehold(db, { name: "Dana Field" })).rejects.toThrow("lead failed");
        expect(addFoundingHouseholdLead).toHaveBeenCalledWith(tx, 71, 501);
    });
});
