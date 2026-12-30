import { GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handler } from "./handler";

const stored = {
  clientId: "dev-client-id", clientSecret: "test-secret", accessToken: "old-access", refreshToken: "old-refresh",
  realmId: "1", obtainedAt: 1, expiresIn: 3600,
};
let secrets: Record<string, string | undefined>;

beforeEach(() => {
  secrets = { "qbo-secret": JSON.stringify(stored) };
  vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation(async (command: unknown) => {
    if (command instanceof GetSecretValueCommand) return { SecretString: secrets[command.input.SecretId ?? ""] };
    if (!(command instanceof PutSecretValueCommand)) throw new Error("unexpected command");
    secrets[command.input.SecretId ?? ""] = command.input.SecretString;
    return {};
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 })));
  vi.stubEnv("QBO_SECRET_ID", "qbo-secret");
  vi.stubEnv("QBO_ENVIRONMENT", "sandbox");
  vi.stubEnv("QBO_DEV_CLIENT_ID", "dev-client-id");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("handler", () => {
  it("writes the rotated pair back to the secret it read, keeping the client keys and company, and answers without the refresh token", async () => {
    const answer = await handler({ action: "keepalive" });

    expect(Object.keys(secrets)).toEqual(["qbo-secret"]);
    expect(JSON.parse(secrets["qbo-secret"] ?? "")).toMatchObject({
      clientId: "dev-client-id", clientSecret: "test-secret", realmId: "1", accessToken: "new-access", refreshToken: "new-refresh",
    });
    expect(answer).toMatchObject({ accessToken: "new-access", realmId: "1" });
    expect(JSON.stringify(answer)).not.toMatch(/new-refresh|test-secret/);
  });

  it("refreshes nothing when the secret is empty", async () => {
    secrets = {};
    await expect(handler({ action: "keepalive" })).rejects.toThrow(/no SecretString/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws when QBO_SECRET_ID is not set", async () => {
    vi.stubEnv("QBO_SECRET_ID", "");
    await expect(handler({ action: "current" })).rejects.toThrow(/QBO_SECRET_ID must be set/);
  });
});
