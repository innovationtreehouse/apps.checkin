import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authUrl, exchangeCode, refreshTokens, type OauthConfig } from "../oauth";
import type { QboTokens } from "../types";

const cfg: OauthConfig = { clientId: "id", clientSecret: "secret", redirectUri: "http://localhost/cb" };
const stored: QboTokens = { accessToken: "old-access", refreshToken: "old-refresh", expiresIn: 3600, obtainedAt: 0, realmId: "123" };
const good = { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, token_type: "bearer" };

let fetchMock: ReturnType<typeof vi.fn>;
const respond = (body: unknown) =>
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === "string" ? body : JSON.stringify(body), { headers: { intuit_tid: "tid-9" } }),
  );

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const calls = [
  { name: "refreshTokens", run: () => refreshTokens(cfg, stored) },
  { name: "exchangeCode", run: () => exchangeCode(cfg, "code", "123") },
];

describe("authUrl", () => {
  it("asks Intuit for accounting access alone, carrying the caller's state and never the client secret", () => {
    const url = new URL(authUrl(cfg, "state/1&x"));
    expect(url.origin).toBe("https://appcenter.intuit.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "id",
      scope: "com.intuit.quickbooks.accounting",
      redirect_uri: "http://localhost/cb",
      response_type: "code",
      state: "state/1&x",
    });
  });
});

describe.each(calls)("$name", ({ run }) => {
  it("returns the new tokens from a well-formed response", async () => {
    respond(good);
    await expect(run()).resolves.toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600, realmId: "123" });
  });

  it.each([
    ["refresh_token", { ...good, refresh_token: undefined }, /missing refresh_token/],
    ["refresh_token", { ...good, refresh_token: "" }, /missing refresh_token/],
    ["access_token", { ...good, access_token: undefined }, /missing access_token/],
    ["expires_in", { ...good, expires_in: "3600" }, /expires_in/],
    ["expires_in", { ...good, expires_in: 0 }, /expires_in/],
    ["the object", [good], /not a JSON object/],
    ["the JSON", "not json", /not valid JSON/],
  ])("refuses a response with a bad %s, naming the intuit_tid", async (_field, body, message) => {
    respond(body);
    const err: unknown = await run().catch((e: unknown) => e);
    if (!(err instanceof Error)) throw new Error("expected the call to reject with an Error");
    expect(err.message).toMatch(message);
    expect(err.message).toContain("intuit_tid=tid-9");
    expect(err.message).not.toMatch(/new-access|new-refresh/);
  });

  const fail = async (body: string): Promise<string> => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 400, headers: { intuit_tid: "tid-9" } }));
    const err: unknown = await run().catch((e: unknown) => e);
    if (!(err instanceof Error)) throw new Error("expected the call to reject with an Error");
    return err.message;
  };

  it("reports a failed request by status, intuit_tid and error code alone", async () => {
    const body = JSON.stringify({ error: "invalid_grant", error_description: "leaked-detail" });
    await expect(fail(body)).resolves.toBe("QBO token request failed 400 (intuit_tid=tid-9): invalid_grant");
  });

  it.each([
    ["HTML", "<html>leaked-detail</html>"],
    ["a JSON string", JSON.stringify("leaked-detail")],
    ["another shape", JSON.stringify({ message: "leaked-detail" })],
    ["a non-string code", JSON.stringify({ error: { detail: "leaked-detail" } })],
    ["a free-text code", JSON.stringify({ error: "leaked-detail, with spaces" })],
    ["an overlong code", JSON.stringify({ error: "x".repeat(41) })],
  ])("never quotes a failed response that is %s", async (_shape, body) => {
    await expect(fail(body)).resolves.toBe("QBO token request failed 400 (intuit_tid=tid-9): unreadable response body");
  });
});
