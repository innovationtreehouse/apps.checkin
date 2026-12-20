import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { READONLY_SCOPE, assertReadonly, liveTarget, loadLiveTarget } from "./target";

const env = {
  GMAIL_LIVE_MAILBOX: "dev-box@example.org",
  GMAIL_LIVE_ALLOWED_MAILBOX: "Dev-Box@example.org",
  RECEIPT_PROD_MAILBOX_ADDRESS: "prod-box@example.org",
};
const answer = { accessToken: "secret-token", expiresAt: 1, mailbox: "dev-box@example.org" };

describe("liveTarget", () => {
  it("admits the allowlisted mailbox the workflow pins, case aside", () => {
    expect(liveTarget(answer, env)).toEqual({ mailbox: "dev-box@example.org", accessToken: "secret-token" });
  });

  it.each([
    ["another mailbox from the refresher", { ...answer, mailbox: "other@example.org" }, env],
    ["the production mailbox", { ...answer, mailbox: "prod-box@example.org" }, { GMAIL_LIVE_MAILBOX: "prod-box@example.org", GMAIL_LIVE_ALLOWED_MAILBOX: "prod-box@example.org", RECEIPT_PROD_MAILBOX_ADDRESS: "PROD-box@example.org" }],
    ["a pin unlike the allowlist", answer, { ...env, GMAIL_LIVE_MAILBOX: "other@example.org" }],
    ["no pin", answer, { ...env, GMAIL_LIVE_MAILBOX: undefined }],
    ["no allowlisted mailbox", answer, { ...env, GMAIL_LIVE_ALLOWED_MAILBOX: undefined }],
    ["no production mailbox to refuse", answer, { ...env, RECEIPT_PROD_MAILBOX_ADDRESS: " " }],
    ["an answer that is no token", { errorType: "ReconsentRequired" }, env],
  ])("refuses %s, never naming the token", (_, a, e) => {
    let thrown: unknown;
    try {
      liveTarget(a, e);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).not.toContain("secret-token");
  });

  it("reads the token file the workflow wrote", () => {
    const file = join(mkdtempSync(join(tmpdir(), "gmail-live-")), "token.json");
    writeFileSync(file, JSON.stringify(answer));
    expect(loadLiveTarget({ ...env, GMAIL_LIVE_TOKEN_FILE: file }).mailbox).toBe("dev-box@example.org");
    writeFileSync(file, "not json secret-token");
    expect(() => loadLiveTarget({ ...env, GMAIL_LIVE_TOKEN_FILE: file })).toThrow("does not hold JSON");
    expect(() => loadLiveTarget(env)).toThrow("GMAIL_LIVE_TOKEN_FILE");
  });
});

describe("assertReadonly", () => {
  it("admits exactly gmail.readonly", () => {
    expect(() => assertReadonly([READONLY_SCOPE])).not.toThrow();
  });

  it.each([[[]], [[READONLY_SCOPE, "https://www.googleapis.com/auth/gmail.modify"]], [["https://mail.google.com/"]]])("refuses %j", (scopes) => {
    expect(() => assertReadonly(scopes)).toThrow("not exactly gmail.readonly");
  });
});
