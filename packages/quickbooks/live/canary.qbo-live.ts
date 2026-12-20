// QBO-01: QuickBooks publishes no deprecation header, so this reads Preferences at the client's
// minor version and at one below Intuit's floor, and expects QuickBooks to tell them apart.
// Neither answer's body is printed: a failure names only which signals were seen.
import { describe, expect, it } from "vitest";
import { MINOR_VERSION } from "../src/client";
import { loadLiveTarget, shapeOf, shapesDiffer } from "./target";

const BELOW_FLOOR = "1";
const target = loadLiveTarget();

async function preferencesAt(minorVersion: string) {
  const query = encodeURIComponent("SELECT * FROM Preferences");
  const url = `https://sandbox-quickbooks.api.intuit.com/v3/company/${target.realm.realmId}/query?query=${query}&minorversion=${minorVersion}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${target.accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const body: unknown = res.ok ? await res.json() : null;
  const warned = ["warning", "deprecation", "sunset"].some((h) => res.headers.has(h));
  return { status: res.status, warned, shape: shapeOf(body) };
}

describe("QuickBooks minor version", () => {
  it("[QBO-01] minorversion 70 is answered differently from a version below the floor", async () => {
    const pinned = await preferencesAt(MINOR_VERSION);
    expect(pinned.status).toBe(200);
    const old = await preferencesAt(BELOW_FLOOR);
    const signals = {
      oldRefused: old.status !== 200,
      warned: pinned.warned || old.warned,
      shapesDiffer: shapesDiffer(pinned.shape, old.shape),
    };
    expect(Object.values(signals).some(Boolean), JSON.stringify(signals)).toBe(true);
  });
});
