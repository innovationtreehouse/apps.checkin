/**
 * @jest-environment node
 */
/** A role gives no extra power in its holder's own household: only its lead edits the address, the contacts and the members' ages. */
import { getServerSession } from "next-auth/next";
import prisma from "@/lib/prisma";
import { POST as addContact } from "@/app/api/household/emergency-contacts/route";
import { DELETE as deleteContact, PATCH as editContact } from "@/app/api/household/emergency-contacts/[contactId]/route";
import { PATCH as editMember } from "@/app/api/household/member/route";
import { PATCH as editSettings } from "@/app/api/household/settings/route";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { person: { findUnique: jest.fn() }, $transaction: jest.fn() },
}));

const ME = 1;
const CHILD = 4;
const CONTACTS_REFUSAL = "Only household leads can manage emergency contacts.";
const request = (method: string, body: unknown) => new Request("http://localhost/api/household", { method, body: JSON.stringify(body) });
const contact = { name: "Aunt May", phone: "555-555-2000" };
const contactId = () => ({ params: Promise.resolve({ contactId: "3" }) });

describe.each([
    ["a sysadmin", { isSysadmin: true }],
    ["a board member", { isBoardMember: true }],
    ["a keyholder", { isKeyholder: true }],
])("%s who is not a lead of their own household", (_who, roles) => {
    beforeEach(() => {
        jest.clearAllMocks();
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: ME, householdId: 10, ...roles } });
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: ME, ...roles, householdId: 10, isHouseholdLead: false });
    });

    it.each([
        ["change its address", () => editSettings(request("PATCH", { line1: "1 New St", city: "Anytown", state: "CA", postalCode: "90210" })), "Only household leads can edit household settings"],
        ["add an emergency contact", () => addContact(request("POST", contact)), CONTACTS_REFUSAL],
        ["edit an emergency contact", () => editContact(request("PATCH", contact), contactId()), CONTACTS_REFUSAL],
        ["delete an emergency contact", () => deleteContact(request("DELETE", {}), contactId()), CONTACTS_REFUSAL],
        ["change a member's age", () => editMember(request("PATCH", { personId: CHILD, dob: "2014-03-01" })), "Only household leads can edit household members"],
    ])("can't %s", async (_act, act, refusal) => {
        const res = await act();
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(refusal);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});
