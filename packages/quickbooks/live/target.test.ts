import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { liveTarget, loadLiveTarget, vendorcheckKey } from "./target";

const env = { CHECKIN_ENV: "dev", QBO_SANDBOX_REALM_ALLOWED: "123", QBO_DEV_CLIENT_ID: "dev-keys" };
const answer = { accessToken: "secret-token", expiresAt: 1, realmId: "123", clientId: "dev-keys" };

describe("liveTarget", () => {
  it("admits the allowlisted sandbox realm with the development keys", () => {
    expect(liveTarget(answer, env)).toEqual({ realm: { env: "sandbox", realmId: "123" }, accessToken: "secret-token" });
  });

  it.each([
    ["another realm", { ...answer, realmId: "999" }, env],
    ["production keys", { ...answer, clientId: "prod-keys" }, env],
    ["CHECKIN_ENV=prod", answer, { ...env, CHECKIN_ENV: "prod" }],
    ["CHECKIN_ENV unset", answer, { ...env, CHECKIN_ENV: undefined }],
    ["no allowlisted realm", answer, { ...env, QBO_SANDBOX_REALM_ALLOWED: undefined }],
    ["no dev client id", answer, { ...env, QBO_DEV_CLIENT_ID: undefined }],
    ["an answer that is no token", { errorType: "ReconsentRequired" }, env],
  ])("refuses %s, never naming the token", (_, a, e) => {
    expect(() => liveTarget(a, e)).toThrow();
    try {
      liveTarget(a, e);
    } catch (err) {
      expect(String(err)).not.toContain("secret-token");
    }
  });

  it("reads the token file the workflow wrote", () => {
    const file = join(mkdtempSync(join(tmpdir(), "qbo-live-")), "token.json");
    writeFileSync(file, JSON.stringify(answer));
    expect(loadLiveTarget({ ...env, QBO_LIVE_TOKEN_FILE: file }).realm.realmId).toBe("123");
    writeFileSync(file, "not json secret-token");
    expect(() => loadLiveTarget({ ...env, QBO_LIVE_TOKEN_FILE: file })).toThrow("does not hold JSON");
    expect(() => loadLiveTarget(env)).toThrow("QBO_LIVE_TOKEN_FILE");
  });
});

describe("vendorcheckKey", () => {
  it("keys a case under the vendorcheck lane", () => {
    expect(vendorcheckKey("42", "deposit")).toBe("vendorcheck:42-deposit");
  });
});
