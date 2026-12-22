/**
 * @jest-environment node
 *
 * The saves onto a household's primary contact: the Board editor refuses a
 * half-filled contact, and a contact that doesn't count passes no email or
 * relationship on to the person who replaces it.
 */
import type { EmergencyContact } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db-client";
import { saveBoardContact, upsertPrimaryContact } from "@/lib/emergencyContacts/service";

jest.mock("@/lib/getFullAttendance", () => ({ invalidateAttendanceCache: jest.fn() }));

const MEMBER = { id: 4, name: "Aunt May", phone: null, email: "may@example.com" };

const may: EmergencyContact = {
    id: 1, householdId: 7, name: "Aunt May", phone: "555-555-2000", email: "may@example.com", relationship: "Aunt", priority: 0,
    phoneDigits: "5555552000", emailNorm: "may@example.com", conflictParticipantId: null, conflictedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0),
};
const flaggedMay: EmergencyContact = { ...may, conflictParticipantId: MEMBER.id, conflictedAt: new Date(0) };
const nameOnlyMay: EmergencyContact = { ...may, phone: "", phoneDigits: "" };

/** A household holding these contacts and members, in priority order. */
function household(contacts: EmergencyContact[], members: (typeof MEMBER)[] = []) {
    const emergencyContact = {
        findFirst: jest.fn(async () => contacts[0] ?? null),
        findMany: jest.fn(async () => contacts),
        create: jest.fn(async ({ data }: { data: Partial<EmergencyContact> }) => ({ id: 9, ...data })),
        update: jest.fn(async ({ where, data }: { where: { id: number }; data: Partial<EmergencyContact> }) => ({ ...contacts.find((c) => c.id === where.id), ...data })),
    };
    const tx = { $queryRaw: jest.fn(async () => [{ archivedAt: null }]), emergencyContact, person: { findMany: jest.fn(async () => members) } };
    const db = { $transaction: jest.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) } as unknown as DbClient;
    return { db, emergencyContact };
}

describe("saveBoardContact", () => {
    it.each([
        ["only a name", { name: "Uncle Ben", phone: "" }],
        ["only a phone", { name: " ", phone: "555-555-3000" }],
        ["a phone never sent", { name: "Uncle Ben" }],
    ])("refuses %s when no valid contact is on file", async (_label, fields) => {
        for (const contacts of [[], [flaggedMay], [nameOnlyMay]]) {
            const { db, emergencyContact } = household(contacts);
            await expect(saveBoardContact(db, 7, fields)).rejects.toMatchObject({ code: "incomplete" });
            expect(emergencyContact.create).not.toHaveBeenCalled();
            expect(emergencyContact.update).not.toHaveBeenCalled();
        }
    });

    it("writes nothing for the blank form of a household with no valid contact", async () => {
        for (const contacts of [[], [flaggedMay], [nameOnlyMay]]) {
            const { db, emergencyContact } = household(contacts);
            expect(await saveBoardContact(db, 7, { name: "", phone: "" })).toBeNull();
            expect(emergencyContact.update).not.toHaveBeenCalled();
        }
    });

    it("refuses blanking a valid contact", async () => {
        const { db } = household([may]);
        await expect(saveBoardContact(db, 7, { name: "", phone: "" })).rejects.toMatchObject({ code: "incomplete" });
    });

    it("replaces a contact that doesn't count without its email or relationship, and returns it as it was", async () => {
        const { db } = household([flaggedMay], [MEMBER]);
        const result = await saveBoardContact(db, 7, { name: "Uncle Ben", phone: "555-555-3000" });
        expect(result?.before).toEqual(flaggedMay);
        expect(result?.saved).toMatchObject({ id: 1, name: "Uncle Ben", email: null, emailNorm: null, relationship: null, conflictParticipantId: null });
    });

    it("edits the valid contact its form shows, not a flagged one ahead of it", async () => {
        const ben = { ...may, id: 2, name: "Uncle Ben", phone: "555-555-3000", email: "ben@example.com", priority: 1 };
        const { db } = household([flaggedMay, ben], [MEMBER]);
        const result = await saveBoardContact(db, 7, { name: "Uncle Ben", phone: "555-555-3001" });
        expect(result?.before).toEqual(ben);
        expect(result?.saved).toMatchObject({ id: 2, phone: "555-555-3001", email: "ben@example.com" });
    });

    it.each([
        ["changes the email", " Ben@Example.com ", { email: "Ben@Example.com", emailNorm: "ben@example.com" }],
        ["clears the email", "", { email: null, emailNorm: null }],
        ["keeps the email when it is left out", undefined, { email: "may@example.com", emailNorm: "may@example.com" }],
    ])("%s of a valid contact", async (_label, email, expected) => {
        const { db } = household([may]);
        const result = await saveBoardContact(db, 7, { name: "Uncle Ben", phone: "555-555-3000", email });
        expect(result?.before).toEqual(may);
        expect(result?.saved).toMatchObject({ id: 1, name: "Uncle Ben", ...expected });
    });

    it.each([
        ["a malformed email", "ben@example", { code: "incomplete", message: "Enter a valid email address." }],
        ["a household member's email", "MAY@example.com", { code: "is_member" }],
    ])("refuses %s", async (_label, email, error) => {
        const { db, emergencyContact } = household([{ ...may, name: "Uncle Ben", email: null, emailNorm: null }], [MEMBER]);
        await expect(saveBoardContact(db, 7, { name: "Uncle Ben", phone: "555-555-3000", email })).rejects.toMatchObject(error);
        expect(emergencyContact.update).not.toHaveBeenCalled();
    });

    it("lets a malformed email already on file through, but not another one", async () => {
        const stored = { ...may, email: "may@example", emailNorm: "may@example" };
        const { db } = household([stored]);
        const result = await saveBoardContact(db, 7, { name: "Aunt May", phone: "555-555-3001", email: "may@example" });
        expect(result?.saved).toMatchObject({ phone: "555-555-3001", email: "may@example" });
        await expect(saveBoardContact(db, 7, { name: "Aunt May", phone: "555-555-3001", email: "ben@example" })).rejects.toMatchObject({ code: "incomplete" });
    });

    it("refuses an email with no name or phone", async () => {
        const { db } = household([]);
        await expect(saveBoardContact(db, 7, { name: "", phone: "", email: "ben@example.com" })).rejects.toMatchObject({ code: "incomplete" });
    });
});

describe("upsertPrimaryContact over a contact that doesn't count", () => {
    it.each([["flagged", flaggedMay], ["incomplete", nameOnlyMay]])("passes nothing from a %s contact to a different person", async (_label, stored) => {
        const { db } = household([stored]);
        const saved = await upsertPrimaryContact(db, 7, { name: "Uncle Ben", phone: "555-555-3000" });
        expect(saved).toMatchObject({ name: "Uncle Ben", email: null, emailNorm: null, relationship: null });
    });

    it("keeps the email the caller sends", async () => {
        const { db } = household([flaggedMay]);
        const saved = await upsertPrimaryContact(db, 7, { name: "Uncle Ben", phone: "555-555-3000", email: "ben@example.com" });
        expect(saved).toMatchObject({ email: "ben@example.com", relationship: null });
    });

    it("keeps the email of a half-filled contact the family finishes", async () => {
        const { db } = household([nameOnlyMay]);
        const saved = await upsertPrimaryContact(db, 7, { name: "Aunt May", phone: "555-555-2000" });
        expect(saved).toMatchObject({ email: "may@example.com", relationship: "Aunt" });
    });
});
