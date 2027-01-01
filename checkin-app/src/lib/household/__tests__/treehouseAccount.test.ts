import { ORG_DOMAIN } from "@/lib/config";
import { holdsTreehouseAccount, isTreehouseHousehold, joinsWithTreehouseSignIn, refusesTreehouseSignIn } from "@/lib/household/treehouseAccount";
import type { DbClient } from "@/lib/db-client";

function dbWith(emails: (string | null)[]): DbClient {
    return { person: { findMany: jest.fn().mockResolvedValue(emails.map((email) => ({ email }))) } } as unknown as DbClient;
}

describe("holdsTreehouseAccount", () => {
    it("is true when anyone in the household has an org-domain email, in any case", () => {
        expect(holdsTreehouseAccount([{ email: "kid@example.com" }, { email: "Front-Desk@InnovationTreehouse.org" }])).toBe(true);
    });

    it("is false for a household of other addresses or none", () => {
        expect(holdsTreehouseAccount([{ email: "lead@example.com" }, { email: null }])).toBe(false);
        expect(holdsTreehouseAccount([])).toBe(false);
    });

    it("ignores spaces around an address", () => {
        expect(holdsTreehouseAccount([{ email: ` desk@${ORG_DOMAIN} ` }])).toBe(true);
        expect(holdsTreehouseAccount([{ email: " lead@example.com " }])).toBe(false);
    });

    it("does not count a lookalike domain", () => {
        expect(holdsTreehouseAccount([{ email: "someone@notinnovationtreehouse.org" }])).toBe(false);
    });
});

describe("joinsWithTreehouseSignIn", () => {
    it("ignores spaces around an address", () => {
        expect(joinsWithTreehouseSignIn(` desk@${ORG_DOMAIN} `)).toBe(true);
        expect(joinsWithTreehouseSignIn(" kid@example.com ")).toBe(false);
    });
});

describe("isTreehouseHousehold", () => {
    it("reads the household's people and applies the org-account check", async () => {
        await expect(isTreehouseHousehold(dbWith(["staff@innovationtreehouse.org"]), 5)).resolves.toBe(true);
        await expect(isTreehouseHousehold(dbWith(["lead@example.com"]), 5)).resolves.toBe(false);
    });
});

describe("refusesTreehouseSignIn", () => {
    function db(emails: (string | null)[], others: number): DbClient {
        return {
            person: {
                findMany: jest.fn().mockResolvedValue(emails.map((email) => ({ email }))),
                count: jest.fn().mockResolvedValue(others),
            },
        } as unknown as DbClient;
    }
    const person = { id: 1, householdId: 5 };
    const ORG = "desk@innovationtreehouse.org";

    it("refuses a Treehouse address for someone in a family's household", async () => {
        await expect(refusesTreehouseSignIn(db(["lead@example.com"], 2), person, ORG)).resolves.toBe(true);
    });

    it("ignores spaces around an address", async () => {
        await expect(refusesTreehouseSignIn(db(["lead@example.com"], 2), person, ` desk@${ORG_DOMAIN} `)).resolves.toBe(true);
        await expect(refusesTreehouseSignIn(db(["lead@example.com"], 2), person, " kid@example.com ")).resolves.toBe(false);
    });

    it("refuses one for someone alone in a household that isn't a Treehouse account's", async () => {
        await expect(refusesTreehouseSignIn(db([], 0), person, ORG)).resolves.toBe(true);
    });

    it("refuses a second one in a household that already holds a Treehouse account and others", async () => {
        await expect(refusesTreehouseSignIn(db(["staff@innovationtreehouse.org", "kid@example.com"], 2), person, ORG)).resolves.toBe(true);
    });

    it("allows the Treehouse account, alone in its own household, a new Treehouse address", async () => {
        await expect(refusesTreehouseSignIn(db(["staff@innovationtreehouse.org"], 0), person, ORG)).resolves.toBe(false);
    });

    it("allows an ordinary address or none, without reading the household", async () => {
        const client = db(["lead@example.com"], 2);
        await expect(refusesTreehouseSignIn(client, person, "new@example.com")).resolves.toBe(false);
        await expect(refusesTreehouseSignIn(client, person, null)).resolves.toBe(false);
        expect(client.person.count).not.toHaveBeenCalled();
    });
});
