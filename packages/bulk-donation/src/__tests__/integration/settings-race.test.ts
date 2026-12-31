/** Each save of the donated-goods posting limit is judged against the limit saved last, including one saved while it waits. */
import { beforeEach, expect, it } from "vitest";
import { backendPid, waitersBehind } from "@checkin/pg-test-harness";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID } from "../helpers/factories";
import { getPrisma } from "../../db";
import { updateDonationSettings } from "../../services/settingsService";

const orgId = TEST_ORG_ID;
const FINANCE = { isFinance: true, isBoard: false };
const ACTOR = { actorUserId: 10, actorUsername: "finance", correlationId: null };
const limit = async () => (await getPrisma().donationOrgSettings.findUniqueOrThrow({ where: { orgId } })).qbMaxCreatesPerRun;

describeDb("two saves of the donation limit at once", () => {
  beforeEach(async () => {
    await getPrisma().donationOrgSettings.deleteMany();
    await getPrisma().donationOrgSettings.create({ data: { orgId, qbMaxCreatesPerRun: 80 } });
  });

  it("control: one after the other, finance is refused a raise from 10 to 50", async () => {
    await getPrisma().donationOrgSettings.update({ where: { orgId }, data: { qbMaxCreatesPerRun: 10 } });
    await expect(updateDonationSettings(orgId, { qbMaxCreatesPerRun: 50 }, FINANCE, ACTOR)).rejects.toMatchObject({ status: 403 });
  });

  it("the Board lowers the limit from 80 to 10 while finance saves 50, and it stays 10", async () => {
    let saving: Promise<unknown> = Promise.resolve();
    await getPrisma().$transaction(
      async (tx) => {
        await tx.donationOrgSettings.update({ where: { orgId }, data: { qbMaxCreatesPerRun: 10 } });
        const pid = await backendPid(tx);
        saving = updateDonationSettings(orgId, { qbMaxCreatesPerRun: 50 }, FINANCE, ACTOR).catch(() => null);
        await waitersBehind(getPrisma(), pid);
      },
      { timeout: 15_000 },
    );
    await saving;
    expect(await limit()).toBe(10);
  });

  it("first saves: the Board's 10 is saved while finance saves 20, and it stays 10", async () => {
    await getPrisma().donationOrgSettings.deleteMany();
    let saving: Promise<unknown> = Promise.resolve();
    await getPrisma().$transaction(
      async (tx) => {
        await tx.donationOrgSettings.create({ data: { orgId, qbMaxCreatesPerRun: 10 } });
        const pid = await backendPid(tx);
        saving = updateDonationSettings(orgId, { qbMaxCreatesPerRun: 20 }, FINANCE, ACTOR).catch(() => null);
        await waitersBehind(getPrisma(), pid);
      },
      { timeout: 15_000 },
    );
    await saving;
    expect(await limit()).toBe(10);
  });
});
