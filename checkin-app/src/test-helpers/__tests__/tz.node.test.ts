/**
 * @jest-environment ./test/tzNodeEnvironment.mjs
 */
import { pinTimezone } from "../tz";

describe("pinTimezone under the node environment", () => {
  pinTimezone("America/Chicago");

  it("moves Intl's default zone and Date's local fields", () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("America/Chicago");
    expect(new Date("2024-08-15T00:00:00.000Z").getDate()).toBe(14);
  });
});
