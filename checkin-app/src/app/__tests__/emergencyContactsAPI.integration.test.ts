/**
 * @jest-environment node
 */
/**
 * Integration tests for the household emergency-contact API, focused on the
 * "can't remove the last valid contact" prohibition and the lead gate, and for
 * the Board's edit of a household's contact.
 */
import { POST, GET } from "@/app/api/household/emergency-contacts/route";
import { DELETE, PATCH } from "@/app/api/household/emergency-contacts/[contactId]/route";
import { PATCH as householdPATCH } from "@/app/api/membership-ops/households/[id]/route";
import { findHouseholdsMissingValidContact } from "@/lib/emergencyContacts/service";
import prisma from "@/lib/prisma";
import { getServerSession } from "next-auth/next";
import { expectAuditRow, auditJson } from '@/test-helpers/expectAuditRow';
import { deleteMembershipsWithDependents } from '@/test-helpers/membershipCleanup';
import { fixtureClient } from "@/lib/dev/fixtureClient";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));

const TAG = "ec-api-test";

// The session carries the household claims the jwt callback re-reads from the person on each request.
function asUser(id: number) {
    (getServerSession as jest.Mock).mockImplementation(async () => {
        const person = await prisma.person.findUnique({ where: { id }, select: { householdId: true, isHouseholdLead: true } });
        return { user: { id, isSysadmin: false, householdId: person?.householdId ?? undefined, householdLead: person?.isHouseholdLead ?? false } };
    });
}
function postReq(body: unknown) {
    return new Request("http://localhost:4000/api/household/emergency-contacts", {
        method: "POST",
        body: JSON.stringify(body),
    }) as never;
}
const getReq = () => new Request("http://localhost:4000/api/household/emergency-contacts") as never;
function delCtx(contactId: number) {
    return { params: Promise.resolve({ contactId: String(contactId) }) } as never;
}
const delReq = () => new Request("http://localhost:4000/x", { method: "DELETE" }) as never;
function patchReq(body: unknown) {
    return new Request("http://localhost:4000/x", { method: "PATCH", body: JSON.stringify(body) }) as never;
}

async function wipe() {
    const hhs = await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } });
    const ids = hhs.map((h) => h.id);
    if (!ids.length) return;
    await prisma.emergencyContact.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { tableName: "EmergencyContact", secondaryAffectedEntity: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { tableName: "Household", affectedEntityId: { in: ids } } });
    await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: ids } });
    await prisma.person.deleteMany({ where: { householdId: { in: ids } } });
    await prisma.household.deleteMany({ where: { id: { in: ids } } });
}

describe("Emergency Contacts API — removal prohibition", () => {
    let leadId: number;

    beforeAll(async () => {
        await wipe();
        const lead = await fixtureClient.person.create({
            data: { email: `lead-${TAG}@example.com`, name: "Lead Person", isHouseholdLead: true, household: { create: { name: `HH ${TAG}` } } },
        });
        leadId = lead.id;
    });

    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it("rejects a contact with a malformed email — 400", async () => {
        asUser(leadId);
        const res = await POST(postReq({ name: "Bad Email", phone: "555-555-9000", email: "not-an-email" }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("Invalid email format");
    });

    it("refuses a member of the household as its contact, says why, and saves none", async () => {
        const { hhId, leadId: ownLead } = await makeHouseholdWithLead("own-member");
        asUser(ownLead);
        const res = await POST(postReq({ name: "Lead own-member", phone: "555-555-3000" }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain("is part of this household and can't be its emergency contact");
        expect(await prisma.emergencyContact.count({ where: { householdId: hhId } })).toBe(0);
    });

    it("blocks removing the only valid contact", async () => {
        asUser(leadId);
        const created = await (await POST(postReq({ name: "Aunt May", phone: "555-555-2000" }))).json();
        const res = await DELETE(delReq(), delCtx(created.contact.id));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/at least one valid emergency contact|second emergency contact/i);
        // contact still present
        const list = await (await GET(getReq())).json();
        expect(list.contacts.some((c: { id: number }) => c.id === created.contact.id)).toBe(true);
    });

    it("allows removal once a second valid contact exists", async () => {
        asUser(leadId);
        const a = await (await POST(postReq({ name: "Aunt May", phone: "555-555-2000" }))).json();
        await (await POST(postReq({ name: "Neighbor Bob", phone: "555-555-4000" }))).json();
        const res = await DELETE(delReq(), delCtx(a.contact.id));
        expect(res.status).toBe(200);
        const list = await (await GET(getReq())).json();
        expect(list.contacts.some((c: { id: number }) => c.id === a.contact.id)).toBe(false);
    });

    it("allows removing an already-invalid contact even if no valid one remains", async () => {
        asUser(leadId);
        // Fresh household to isolate state.
        const hh = await prisma.household.create({ data: { name: `HH2 ${TAG}` } });
        const p = await fixtureClient.person.create({ data: { email: `lead2-${TAG}@example.com`, name: "Lead Two", householdId: hh.id } });
        await prisma.person.update({ where: { id: p.id }, data: { isHouseholdLead: true } });
        // A contact that is flagged invalid (simulate a direction-B conflict).
        const member = await fixtureClient.person.create({ data: { name: "Clashy", householdId: hh.id } });
        const invalid = await prisma.emergencyContact.create({
            data: { householdId: hh.id, name: "Clashy", phone: "555-9000", phoneDigits: "5559000", conflictParticipantId: member.id, conflictedAt: new Date() },
        });
        asUser(p.id);
        const res = await DELETE(delReq(), delCtx(invalid.id));
        expect(res.status).toBe(200);
    });

    async function makeHouseholdWithLead(label: string) {
        const hh = await prisma.household.create({ data: { name: `HH ${label} ${TAG}` } });
        const lead = await fixtureClient.person.create({
            data: { email: `lead-${label}-${TAG}@example.com`, name: `Lead ${label}`, isHouseholdLead: true, householdId: hh.id },
        });
        return { hhId: hh.id, leadId: lead.id };
    }

    it("a lead cannot DELETE or PATCH a contact in another household — 404, contact untouched", async () => {
        const A = await makeHouseholdWithLead("boundaryA");
        const B = await makeHouseholdWithLead("boundaryB");

        asUser(B.leadId);
        const cB = await (await POST(postReq({ name: "B Contact", phone: "555-555-7000" }))).json();

        // Lead of A scopes to A's household; B's contact is invisible -> 404.
        asUser(A.leadId);
        expect((await DELETE(delReq(), delCtx(cB.contact.id))).status).toBe(404);
        expect((await PATCH(patchReq({ name: "Hacked", phone: "555-555-0000" }), delCtx(cB.contact.id))).status).toBe(404);

        const still = await prisma.emergencyContact.findUnique({ where: { id: cB.contact.id } });
        expect(still).not.toBeNull();
        expect(still?.name).toBe("B Contact"); // PATCH must not have leaked across the boundary
    });

    it("the owning lead's DELETE and PATCH each write an audit row with actor + household", async () => {
        const A = await makeHouseholdWithLead("audit");
        asUser(A.leadId);
        const c1 = await (await POST(postReq({ name: "May", phone: "555-555-1000" }))).json();
        const c2 = await (await POST(postReq({ name: "Bob", phone: "555-555-2000" }))).json();

        const pr = await PATCH(patchReq({ name: "May Updated", phone: "555-555-1111" }), delCtx(c1.contact.id));
        expect(pr.status).toBe(200);
        const patchLog = await expectAuditRow(prisma, { action: "EDIT", tableName: "EmergencyContact", affectedEntityId: c1.contact.id });
        expect(patchLog.actorId).toBe(A.leadId);
        expect(patchLog.secondaryAffectedEntity).toBe(A.hhId);
        expect(auditJson(patchLog.newData).name).toBe("May Updated");

        // c1 is still a valid contact, so removing c2 is allowed.
        const dr = await DELETE(delReq(), delCtx(c2.contact.id));
        expect(dr.status).toBe(200);
        const delLog = await expectAuditRow(prisma, { action: "DELETE", tableName: "EmergencyContact", affectedEntityId: c2.contact.id });
        expect(delLog.actorId).toBe(A.leadId);
        expect(delLog.secondaryAffectedEntity).toBe(A.hhId);
    });
});

describe("PATCH /api/membership-ops/households/[id] — the Board enters a household's contact", () => {
    beforeAll(wipe);
    afterAll(async () => {
        await wipe();
        await prisma.$disconnect();
    });

    it("saves the contact with one audit row, and the household leaves the missing-contact list", async () => {
        const board = await fixtureClient.person.create({
            data: { email: `board-${TAG}@example.com`, name: "Board Person", isBoardMember: true, isHouseholdLead: true, household: { create: { name: `HH board ${TAG}` } } },
        });
        const family = await fixtureClient.person.create({
            data: { email: `family-${TAG}@example.com`, name: "Family Lead", isHouseholdLead: true, household: { create: { name: `HH family ${TAG}` } } },
        });
        const householdId = family.householdId;
        await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "ACTIVE" } });
        expect(await findHouseholdsMissingValidContact(prisma)).toContain(householdId);

        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: board.id, isBoardMember: true } });
        const res = await householdPATCH(
            patchReq({ emergencyContactName: "Aunt May", emergencyContactPhone: "555-555-2000" }),
            { params: Promise.resolve({ id: String(householdId) }) },
        );
        expect(res.status).toBe(200);

        const contacts = await prisma.emergencyContact.findMany({ where: { householdId } });
        expect(contacts).toHaveLength(1);
        expect(contacts[0]).toMatchObject({ name: "Aunt May", phone: "555-555-2000", conflictParticipantId: null });

        const logs = await prisma.auditLog.findMany({ where: { tableName: "Household", affectedEntityId: householdId } });
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ action: "EDIT", actorId: board.id });
        expect(auditJson(logs[0].oldData)).toMatchObject({ emergencyContactName: null, emergencyContactPhone: null });
        expect(auditJson(logs[0].newData)).toMatchObject({ emergencyContactName: "Aunt May", emergencyContactPhone: "555-555-2000" });

        expect(await findHouseholdsMissingValidContact(prisma)).not.toContain(householdId);
    });
});
