import { describe, expect, it } from "vitest";
import { NotWiredError, configureReceipt, ports } from "../../runtime";

describe("the conflict check's ports, unbound", () => {
  configureReceipt({
    auth: { getPrincipal: async () => null },
    org: async () => ({ id: "00000000-0000-0000-0000-000000000001", name: "Test Org" }),
    rawMailRetentionDays: 30,
    fiscalYearEndMonth: 6,
  });

  it("refuses a household lookup instead of answering an empty household", async () => {
    await expect(ports().households.householdOf([101])).rejects.toBeInstanceOf(NotWiredError);
  });

  it("refuses a person-id lookup instead of naming every id itself", async () => {
    await expect(ports().personIds.liveIds([101])).rejects.toBeInstanceOf(NotWiredError);
    await expect(ports().personIds.storedIdsOf(101)).rejects.toBeInstanceOf(NotWiredError);
  });
});
