// QBO-01: QuickBooks publishes no deprecation header, so this reads Preferences at the client's
// minor version and at one below Intuit's floor, and expects QuickBooks to tell them apart.
// Neither answer's body is printed: a failure names only which signals were seen.
import { describe, expect, it } from "vitest";
import { MINOR_VERSION, QboRequestError } from "../src/client";
import { liveClient, shapeOf, shapesDiffer } from "./target";

const BELOW_FLOOR = "1";
const client = liveClient();
const preferencesAt = (minorVersion: string) => client.query("SELECT * FROM Preferences", minorVersion);

describe("QuickBooks minor version", () => {
  it("[QBO-01] minorversion 70 is answered differently from a version below the floor", async () => {
    const pinned = shapeOf(await preferencesAt(MINOR_VERSION));
    const old = await preferencesAt(BELOW_FLOOR).then(
      (rows) => ({ refused: false, shape: shapeOf(rows) }),
      (e: unknown) => {
        if (e instanceof QboRequestError && e.status === 400) return { refused: true, shape: new Set<string>() };
        throw e;
      },
    );
    const signals = { oldRefused: old.refused, shapesDiffer: !old.refused && shapesDiffer(pinned, old.shape) };
    expect(Object.values(signals).some(Boolean), JSON.stringify(signals)).toBe(true);
  });
});
