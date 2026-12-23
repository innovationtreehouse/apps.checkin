/**
 * @jest-environment node
 */
import { receiptMailboxConfig } from "../mailboxConfig";

const KEYS = ["CHECKIN_ENV", "GMAIL_REFRESHER_FN", "RECEIPT_MAILBOX_ADDRESS", "RECEIPT_PROD_MAILBOX_ADDRESS", "NEXTAUTH_URL"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

const BOUND = { bound: true, functionName: "gmail-refresher", mailboxAddress: "receipts@example.org" };
const NOT_SET_UP = { bound: false, refused: null };
const OFF_PROD_REFUSAL = { bound: false, refused: "off prod, RECEIPT_PROD_MAILBOX_ADDRESS must be set and name a different mailbox" };

function setEnv(values: Partial<Record<(typeof KEYS)[number], string | undefined>>) {
  for (const key of KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Both intake values set; the other keys as given. */
function configured(values: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}) {
  setEnv({ GMAIL_REFRESHER_FN: "gmail-refresher", RECEIPT_MAILBOX_ADDRESS: "receipts@example.org", ...values });
}

afterAll(() => setEnv(saved));

describe("receiptMailboxConfig", () => {
  describe("local", () => {
    it("never binds, even with every value set", () => {
      configured({ CHECKIN_ENV: "local", RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(NOT_SET_UP);
    });
  });

  describe.each(["prod", "dev", "stg"])("%s with an intake value missing", (env) => {
    it("is not set up when the refresher is missing", () => {
      configured({ CHECKIN_ENV: env, GMAIL_REFRESHER_FN: undefined, RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(NOT_SET_UP);
    });

    it("is not set up when the mailbox is missing", () => {
      configured({ CHECKIN_ENV: env, RECEIPT_MAILBOX_ADDRESS: undefined, RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(NOT_SET_UP);
    });

    it("is not set up when the refresher is blank", () => {
      configured({ CHECKIN_ENV: env, GMAIL_REFRESHER_FN: "", RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(NOT_SET_UP);
    });
  });

  describe("unset or unknown CHECKIN_ENV", () => {
    it.each([
      ["unset", undefined, '""'],
      ["blank", "", '""'],
      ["misspelled", "production", '"production"'],
      ["wrong case", "Prod", '"Prod"'],
      ["padded", " prod", '" prod"'],
    ])("refuses %s, naming the value", (_label, value, shown) => {
      configured({ CHECKIN_ENV: value, RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual({ bound: false, refused: `CHECKIN_ENV must be prod, dev or stg, not ${shown}` });
    });

    it("is not set up, rather than refused, when an intake value is missing too", () => {
      configured({ CHECKIN_ENV: "production", GMAIL_REFRESHER_FN: undefined });
      expect(receiptMailboxConfig()).toEqual(NOT_SET_UP);
    });
  });

  describe("prod", () => {
    it("binds without the prod-mailbox setting", () => {
      configured({ CHECKIN_ENV: "prod" });
      expect(receiptMailboxConfig()).toEqual(BOUND);
    });

    it("binds the real mailbox even when the prod-mailbox setting names it", () => {
      configured({ CHECKIN_ENV: "prod", RECEIPT_PROD_MAILBOX_ADDRESS: "receipts@example.org" });
      expect(receiptMailboxConfig()).toEqual(BOUND);
    });

    it("treats the ops-stg host as off prod", () => {
      configured({ CHECKIN_ENV: "prod", NEXTAUTH_URL: "https://ops-stg.example.org" });
      expect(receiptMailboxConfig()).toEqual(OFF_PROD_REFUSAL);

      configured({ CHECKIN_ENV: "prod", NEXTAUTH_URL: "https://ops-stg.example.org", RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(BOUND);
    });
  });

  describe.each(["dev", "stg"])("%s", (env) => {
    it("refuses when the prod-mailbox setting is unset", () => {
      configured({ CHECKIN_ENV: env });
      expect(receiptMailboxConfig()).toEqual(OFF_PROD_REFUSAL);
    });

    it("refuses when the prod-mailbox setting is blank", () => {
      configured({ CHECKIN_ENV: env, RECEIPT_PROD_MAILBOX_ADDRESS: "   " });
      expect(receiptMailboxConfig()).toEqual(OFF_PROD_REFUSAL);
    });

    it("binds a mailbox other than the real one", () => {
      configured({ CHECKIN_ENV: env, RECEIPT_PROD_MAILBOX_ADDRESS: "real@example.org" });
      expect(receiptMailboxConfig()).toEqual(BOUND);
    });

    it.each([
      ["the same address", "receipts@example.org", "receipts@example.org"],
      ["a differently cased prod setting", " Receipts@Example.ORG ", "receipts@example.org"],
      ["a differently cased mailbox", "receipts@example.org", "  RECEIPTS@example.org "],
    ])("refuses the real mailbox given as %s", (_label, prodMailbox, mailbox) => {
      configured({ CHECKIN_ENV: env, RECEIPT_PROD_MAILBOX_ADDRESS: prodMailbox, RECEIPT_MAILBOX_ADDRESS: mailbox });
      expect(receiptMailboxConfig()).toEqual(OFF_PROD_REFUSAL);
    });
  });
});
