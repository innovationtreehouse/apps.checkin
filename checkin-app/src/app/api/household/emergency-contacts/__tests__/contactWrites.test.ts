/**
 * @jest-environment node
 */
/** What a lead is told when an emergency contact cannot be saved. */
import { getServerSession } from "next-auth/next";
import { POST } from "@/app/api/household/emergency-contacts/route";
import { PATCH } from "@/app/api/household/emergency-contacts/[contactId]/route";
import { createContact, updateContact } from "@/lib/emergencyContacts/service";
import { ARCHIVED_HOUSEHOLD_REFUSAL, ArchivedHouseholdError } from "@/lib/household/archiveGuard";

jest.mock("next-auth/next", () => ({ getServerSession: jest.fn() }));
jest.mock("@/lib/household/leads", () => ({ leadHousehold: jest.fn().mockResolvedValue(7) }));
jest.mock("@/lib/logger", () => ({ logger: { error: jest.fn() }, logBackendError: jest.fn() }));
jest.mock("@/lib/emergencyContacts/service", () => ({
    ...jest.requireActual("@/lib/emergencyContacts/service"),
    createContact: jest.fn(),
    updateContact: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn({})) },
}));

const request = (method: string) => new Request("http://localhost/api/household/emergency-contacts", {
    method,
    body: JSON.stringify({ name: "Aunt May", phone: "555-555-2000" }),
});
const add = () => POST(request("POST"));
const edit = () => PATCH(request("PATCH"), { params: Promise.resolve({ contactId: "3" }) });

beforeEach(() => {
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 5 } });
});

it("says an archived household can't take a new contact", async () => {
    jest.mocked(createContact).mockRejectedValueOnce(new ArchivedHouseholdError());
    const res = await add();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(ARCHIVED_HOUSEHOLD_REFUSAL);
});

it("answers an unexpected failure to add a contact without its details", async () => {
    jest.mocked(createContact).mockRejectedValueOnce(new Error("database went away"));
    const res = await add();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Server Error" });
});

it("answers an unexpected failure to edit a contact without its details", async () => {
    jest.mocked(updateContact).mockRejectedValueOnce(new Error("database went away"));
    const res = await edit();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Server Error" });
});
