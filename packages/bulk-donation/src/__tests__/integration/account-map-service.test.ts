/** Account map rules: org-scoped reads, and each write audited in its own transaction through the rules routes. */
import { it, expect, beforeEach } from "vitest";
import { describeDb } from "../helpers/db";
import { db } from "../../db";
import { rules } from "../../routes";
import { accountMapService } from "../../services/accountMapService";
import { configureTestRuntime, makeAccountMapRule, TEST_ORG_ID } from "../helpers/factories";

const orgId = TEST_ORG_ID;
const OTHER_ORG = "00000000-0000-0000-0000-000000000002";
const ACTOR = { userId: 1, username: "testfinance", correlationId: "corr-map-1" };

function send(method: string, body?: unknown, query = ""): Request {
  return new Request(`http://test/api/donations/account-map${query}`, {
    method,
    headers: { "content-type": "application/json", "x-correlation-id": "corr-map-1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const events = () => db.workflowEvent.findMany({ where: { orgId, entityType: "account_map" }, orderBy: { id: "asc" } });

beforeEach(async () => {
  await db.workflowEvent.deleteMany({});
  await db.accountMap.deleteMany({});
  configureTestRuntime();
});

describeDb("reading rules", () => {
  it("lists only the caller's org, in id order, one page at a time", async () => {
    const a = await makeAccountMapRule(orgId, { companyName: "A" });
    const b = await makeAccountMapRule(orgId, { companyName: "B" });
    await makeAccountMapRule(OTHER_ORG, { companyName: "Other" });

    const out = await rules.listAccountMap({ req: send("GET"), params: {} });
    expect((out.AccountMap as { id: number }[]).map((r) => r.id)).toEqual([a.id, b.id]);
    const second = await rules.listAccountMap({ req: send("GET", undefined, "?limit=1&page=2"), params: {} });
    expect((second.AccountMap as { id: number }[]).map((r) => r.id)).toEqual([b.id]);
  });

  it("finds a rule only within its org", async () => {
    const other = await makeAccountMapRule(OTHER_ORG);
    expect(await accountMapService.findAccountMap(orgId, other.id)).toBeNull();
    expect(await accountMapService.findAccountMap(OTHER_ORG, other.id)).toMatchObject({ id: other.id });
  });
});

describeDb("creating a rule", () => {
  it("stores the trimmed fields with blank legacy account names, and audits ACCOUNT_MAP_CREATED as the principal", async () => {
    const out = await rules.createAccountMap({
      req: send("POST", { companyName: "  Acme  ", corporatePeerCampaign: "*", donationMethod: "", donationType: "standard" }),
      params: {},
    });
    const created = out.AccountMap as { id: number };
    expect(await db.accountMap.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
      orgId,
      companyName: "Acme",
      corporatePeerCampaign: "*",
      donationMethod: null,
      donationType: "standard",
      donationAccount: "",
      matchAccount: "",
      donationAccountId: null,
      matchAccountId: null,
    });
    const [event] = await events();
    expect(event).toMatchObject({ entityId: String(created.id), eventType: "ACCOUNT_MAP_CREATED", actorUserId: 1, actorUsername: "testfinance", correlationId: "corr-map-1" });
  });

  it("refuses a rule without a company, or with an account id that is not digits, and writes nothing", async () => {
    await expect(rules.createAccountMap({ req: send("POST", { companyName: " ", corporatePeerCampaign: "*" }), params: {} })).rejects.toMatchObject({ status: 400 });
    await expect(
      rules.createAccountMap({ req: send("POST", { companyName: "Acme", corporatePeerCampaign: "*", donationAccountId: "Donations" }), params: {} }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await db.accountMap.count()).toBe(0);
    expect(await events()).toHaveLength(0);
  });
});

describeDb("updating a rule", () => {
  it("changes the matched fields and accounts, keeps the legacy names, and audits before and after", async () => {
    const rule = await makeAccountMapRule(orgId, { companyName: "Acme", donationAccount: "4000-Donations", donationAccountId: "60", matchAccountId: "61" });

    await rules.updateAccountMap({
      req: send("PUT", { companyName: "Acme", corporatePeerCampaign: "Spring", donationAccountId: "60", matchAccountId: null }),
      params: { id: String(rule.id) },
    });

    const row = await db.accountMap.findUniqueOrThrow({ where: { id: rule.id } });
    expect(row).toMatchObject({ corporatePeerCampaign: "Spring", donationMethod: null, donationType: null, donationAccountId: "60", matchAccountId: null, donationAccount: "4000-Donations" });
    const [event] = await events();
    expect(event).toMatchObject({ entityId: String(rule.id), eventType: "ACCOUNT_MAP_UPDATED", actorUserId: 1 });
    const payload = JSON.parse(event.payload ?? "{}");
    expect(payload.before).toMatchObject({ corporatePeerCampaign: "*", matchAccountId: "61" });
    expect(payload.after).toMatchObject({ corporatePeerCampaign: "Spring", matchAccountId: null });
  });

  it("answers another org's rule with 404 and leaves it unchanged", async () => {
    const other = await makeAccountMapRule(OTHER_ORG, { companyName: "Other" });
    await expect(
      rules.updateAccountMap({ req: send("PUT", { companyName: "Hijack", corporatePeerCampaign: "*" }), params: { id: String(other.id) } }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await db.accountMap.findUniqueOrThrow({ where: { id: other.id } })).companyName).toBe("Other");
    expect(await db.workflowEvent.count()).toBe(0);
  });
});

describeDb("deleting a rule", () => {
  it("removes the rule and audits ACCOUNT_MAP_DELETED with the deleted row", async () => {
    const rule = await makeAccountMapRule(orgId, { companyName: "Acme" });
    await rules.deleteAccountMap({ req: send("DELETE"), params: { id: String(rule.id) } });
    expect(await db.accountMap.count()).toBe(0);
    const [event] = await events();
    expect(event).toMatchObject({ entityId: String(rule.id), eventType: "ACCOUNT_MAP_DELETED", correlationId: "corr-map-1" });
    expect(JSON.parse(event.payload ?? "{}")).toMatchObject({ id: rule.id, companyName: "Acme" });
  });

  it("answers another org's rule with 404 and keeps it", async () => {
    const other = await makeAccountMapRule(OTHER_ORG);
    await expect(rules.deleteAccountMap({ req: send("DELETE"), params: { id: String(other.id) } })).rejects.toMatchObject({ status: 404 });
    await expect(accountMapService.deleteAccountMap(orgId, other.id, ACTOR)).rejects.toMatchObject({ status: 404 });
    expect(await db.accountMap.count()).toBe(1);
    expect(await db.workflowEvent.count()).toBe(0);
  });
});
