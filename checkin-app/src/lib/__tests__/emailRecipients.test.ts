import prisma from "@/lib/prisma";
import { sendTemplated } from "@/lib/email-templates/send";
import { logBackendError } from "@/lib/logger";
import { emailAlert, emailList, type EmailList } from "@/lib/emailRecipients";

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { person: { findMany: jest.fn() }, boardSettings: { findUnique: jest.fn() } } }));
jest.mock("@/lib/email-templates/send", () => ({ sendTemplated: jest.fn() }));
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));

const findPeople = prisma.person.findMany as jest.Mock;
const findSettings = prisma.boardSettings.findUnique as jest.Mock;
const send = jest.mocked(sendTemplated);
const CTX = { programName: "Robots", names: "A Kid", actionLink: "https://example.com/p/1" };
const ALL_LISTS = {
    financeAlertEmailAddress: "finance@example.com",
    boardEmailAddress: "board@example.com",
    sysadminEmailAddress: "sysadmins@example.com",
    bgReviewerEmailAddress: "reviewers@example.com",
};

beforeEach(() => jest.clearAllMocks());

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
        await expect(emailList("sysadmin", "lifecycle.driftDigest", { newCount: "1", stillPresentCount: "0", newList: "x", stillPresentList: "", actionLink: "l" })).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(findPeople).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "emailList", { list: "sysadmin", key: "lifecycle.driftDigest" });
    });

    it("sends nothing and logs when there is no settings row", async () => {
        findSettings.mockResolvedValue(null);
        await expect(emailList("board", "board.unpaidClaims", CTX)).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "emailList", { list: "board", key: "board.unpaidClaims" });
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

describe("emailAlert", () => {
    const ALERT_CTX = { since: "2026-10-01", actionLink: "https://example.com/income" };

    it("sends to the finance list", async () => {
        findSettings.mockResolvedValue(ALL_LISTS);
        send.mockResolvedValue(true);
        await expect(emailAlert("finance.incomeSweepIncomplete", ALERT_CTX)).resolves.toBe(true);
        expect(send).toHaveBeenCalledWith("finance.incomeSweepIncomplete", "finance@example.com", ALERT_CTX);
    });

    it("sends nothing when the finance list is unset", async () => {
        findSettings.mockResolvedValue({ ...ALL_LISTS, financeAlertEmailAddress: null });
        await expect(emailAlert("finance.incomeSweepIncomplete", ALERT_CTX)).resolves.toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(logBackendError).toHaveBeenCalledWith(expect.any(Error), "emailList", { list: "finance", key: "finance.incomeSweepIncomplete" });
    });
});
