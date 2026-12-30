import prisma from "@/lib/prisma";
import { sendTemplated } from "@/lib/email-templates/send";
import { logBackendError } from "@/lib/logger";
import { clearedBounces, emailList, isListAddressField, listAddress, markListBounced, type EmailList } from "@/lib/emailRecipients";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { person: { findMany: jest.fn() }, boardSettings: { findUnique: jest.fn(), updateMany: jest.fn() } } }));
jest.mock("@/lib/email-templates/send", () => ({ sendTemplated: jest.fn() }));
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));

const findPeople = prisma.person.findMany as jest.Mock;
const findSettings = prisma.boardSettings.findUnique as jest.Mock;
const updateSettings = prisma.boardSettings.updateMany as jest.Mock;
const send = jest.mocked(sendTemplated);
const CTX = { programName: "Robots", names: "A Kid", actionLink: "https://example.com/p/1" };
const ALL_LISTS = {
    financeAlertEmailAddress: "finance@example.com",
    boardEmailAddress: "board@example.com",
    sysadminEmailAddress: "sysadmins@example.com",
    bgReviewerEmailAddress: "reviewers@example.com",
};

beforeEach(() => jest.clearAllMocks());

describe("listAddress", () => {
    it.each([
        ["the trimmed address", { ...ALL_LISTS, boardEmailAddress: " board@example.com " }, "board@example.com"],
        ["null for a blank address", { ...ALL_LISTS, boardEmailAddress: "  " }, null],
        ["null with no settings row", null, null],
    ])("answers %s", async (_what, settings, address) => {
        findSettings.mockResolvedValue(settings);
        await expect(listAddress("board")).resolves.toBe(address);
    });
});

describe("emailList", () => {
    it.each<[EmailList, string]>([
        ["finance", "finance@example.com"],
        ["board", "board@example.com"],
        ["sysadmin", "sysadmins@example.com"],
        ["bgReviewer", "reviewers@example.com"],
    ])("sends the %s list's email to its address alone, without looking up any person", async (list, to) => {
        findSettings.mockResolvedValue(ALL_LISTS);
        send.mockResolvedValue(true);
        await expect(emailList(list, "board.unpaidClaims", CTX)).resolves.toBe(true);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith("board.unpaidClaims", to, CTX);
        expect(findPeople).not.toHaveBeenCalled();
    });

    it("trims the stored address", async () => {
        findSettings.mockResolvedValue({ ...ALL_LISTS, boardEmailAddress: " board@example.com " });
        send.mockResolvedValue(true);
        await emailList("board", "board.unpaidClaims", CTX);
        expect(send).toHaveBeenCalledWith("board.unpaidClaims", "board@example.com", CTX);
    });

    it.each([[null], ["  "], [undefined]])("sends nothing, to no one else, and logs when the list is unset (%p)", async (value) => {
        findSettings.mockResolvedValue({ ...ALL_LISTS, sysadminEmailAddress: value });
        await expect(emailList("sysadmin", "ops.problemsDigest", { count: "1", items: "x", actionLink: "l" })).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(findPeople).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "emailList", { list: "sysadmin", key: "ops.problemsDigest" });
    });

    it("sends nothing and logs when there is no settings row", async () => {
        findSettings.mockResolvedValue(null);
        await expect(emailList("board", "board.unpaidClaims", CTX)).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "emailList", { list: "board", key: "board.unpaidClaims" });
    });

    it("sends nothing, to no one else, and logs that the list bounced while it is marked bounced", async () => {
        findSettings.mockResolvedValue({ ...ALL_LISTS, boardEmailBouncedAt: new Date() });
        await expect(emailList("board", "board.unpaidClaims", CTX)).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(findPeople).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(
            expect.objectContaining({ message: "Email not sent: The Board address bounced (Settings → Email)" }),
            "emailList",
            { list: "board", key: "board.unpaidClaims" },
        );
    });

    it("still sends to another list while one is marked bounced", async () => {
        findSettings.mockResolvedValue({ ...ALL_LISTS, boardEmailBouncedAt: new Date() });
        send.mockResolvedValue(true);
        await expect(emailList("finance", "board.unpaidClaims", CTX)).resolves.toBe(true);
        expect(send).toHaveBeenCalledWith("board.unpaidClaims", "finance@example.com", CTX);
    });

    it("resolves false when the provider refuses the send", async () => {
        findSettings.mockResolvedValue(ALL_LISTS);
        send.mockResolvedValue(false);
        await expect(emailList("board", "board.unpaidClaims", CTX)).resolves.toBe(false);
    });

    it("does not reject when the settings read fails", async () => {
        const logged = jest.spyOn(console, "error").mockImplementation();
        findSettings.mockRejectedValue(new Error("db down"));
        await expect(emailList("board", "board.unpaidClaims", CTX)).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        logged.mockRestore();
    });
});

describe("markListBounced", () => {
    const NOW = new Date("2026-12-14T12:00:00Z");

    it("marks each list in one write conditioned on its current address, matched without regard to case", async () => {
        await markListBounced(" Board@Example.com ", NOW);
        expect(updateSettings.mock.calls.map(([arg]) => arg)).toEqual([
            { where: { id: 1, financeAlertEmailAddress: { equals: "board@example.com", mode: "insensitive" } }, data: { financeAlertEmailBouncedAt: NOW } },
            { where: { id: 1, boardEmailAddress: { equals: "board@example.com", mode: "insensitive" } }, data: { boardEmailBouncedAt: NOW } },
            { where: { id: 1, sysadminEmailAddress: { equals: "board@example.com", mode: "insensitive" } }, data: { sysadminEmailBouncedAt: NOW } },
            { where: { id: 1, bgReviewerEmailAddress: { equals: "board@example.com", mode: "insensitive" } }, data: { bgReviewerEmailBouncedAt: NOW } },
        ]);
        expect(findSettings).not.toHaveBeenCalled();
    });

    it("writes nothing for an empty address", async () => {
        await markListBounced("  ", NOW);
        expect(updateSettings).not.toHaveBeenCalled();
    });
});

describe("isListAddressField", () => {
    it("is true for the four list address fields only", () => {
        expect(["financeAlertEmailAddress", "boardEmailAddress", "sysadminEmailAddress", "bgReviewerEmailAddress"].every(isListAddressField)).toBe(true);
        expect(["financeContactEmail", "emailFromAddress", "boardEmailBouncedAt"].some(isListAddressField)).toBe(false);
    });
});

describe("clearedBounces", () => {
    it("clears the mark of each saved list address and nothing for other fields", () => {
        expect(clearedBounces(["boardEmailAddress", "financeContactEmail", "emailFromAddress"])).toEqual({ boardEmailBouncedAt: null });
        expect(clearedBounces([])).toEqual({});
    });
});
