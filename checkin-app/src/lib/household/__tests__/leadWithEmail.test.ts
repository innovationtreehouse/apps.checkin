/**
 * @jest-environment node
 *
 * A household keeps at least one lead with an email: leavesNoLeadWithEmail, and the
 * demote that consults it. The routes that call these run against a real database in
 * leadWithEmail.integration.test.ts.
 */
import type { DbClient, TxClient } from "@/lib/db-client";
import { leavesNoLeadWithEmail, removeHouseholdLead } from "@/lib/household/leads";

jest.mock("@/lib/household/archiveGuard", () => ({ lockLiveHouseholds: jest.fn() }));

const HH = 7;

function db(leads: { id: number; email: string | null }[], target?: { isHouseholdLead: boolean }) {
    const person = {
        findMany: jest.fn().mockResolvedValue(leads),
        findUnique: jest.fn().mockResolvedValue(target && { ...target, householdId: HH }),
        count: jest.fn().mockResolvedValue(leads.length),
        update: jest.fn(),
    };
    return { person } as unknown as DbClient & TxClient & { person: typeof person };
}

describe("leavesNoLeadWithEmail", () => {
    it.each([
        ["clearing the only lead email", [{ id: 1, email: "a@x.org" }, { id: 2, email: null }], 1, { email: null }, true],
        ["blanking it to whitespace", [{ id: 1, email: "a@x.org" }], 1, { email: "  " }, true],
        ["demoting the only lead with an email", [{ id: 1, email: "a@x.org" }, { id: 2, email: null }], 1, { isLead: false }, true],
        ["clearing one of two lead emails", [{ id: 1, email: "a@x.org" }, { id: 2, email: "b@x.org" }], 1, { email: null }, false],
        ["demoting the lead with no email", [{ id: 1, email: "a@x.org" }, { id: 2, email: null }], 2, { isLead: false }, false],
        ["changing the address to another", [{ id: 1, email: "a@x.org" }], 1, { email: "new@x.org" }, false],
        ["leaving the email alone", [{ id: 1, email: "a@x.org" }], 1, {}, false],
        ["a household with no lead email already", [{ id: 1, email: null }, { id: 2, email: "" }], 1, { email: null }, false],
    ])("%s", async (_name, leads, personId, after, expected) => {
        expect(await leavesNoLeadWithEmail(db(leads), HH, personId, after)).toBe(expected);
    });

    it("doesn't count another lead who goes in the same change", async () => {
        const leads = [{ id: 1, email: null }, { id: 2, email: "b@example.com" }];
        expect(await leavesNoLeadWithEmail(db(leads), HH, 1, { email: null }, 2)).toBe(true);
        expect(await leavesNoLeadWithEmail(db(leads), HH, 1, { email: "b@example.com" }, 2)).toBe(false);
    });
});

describe("removeHouseholdLead", () => {
    it("refuses to demote the only lead with an email", async () => {
        const client = db([{ id: 1, email: "a@x.org" }, { id: 2, email: null }], { isHouseholdLead: true });

        expect(await removeHouseholdLead(client, HH, 1)).toEqual({ removed: false, reason: "last_lead_with_email" });
        expect(client.person.update).not.toHaveBeenCalled();
    });

    it("demotes a lead when another lead has an email", async () => {
        const client = db([{ id: 1, email: "a@x.org" }, { id: 2, email: "b@x.org" }], { isHouseholdLead: true });

        expect(await removeHouseholdLead(client, HH, 1)).toEqual({ removed: true });
        expect(client.person.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { isHouseholdLead: false } });
    });
});
