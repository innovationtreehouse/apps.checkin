import { describe, it, expect } from "vitest";
import { currencyGap } from "../../lib/outbox";

describe("currencyGap", () => {
  it.each(["USD", "usd", " USD ", "", null])("books a payout whose currency is %j as USD", (currency) => {
    expect(currencyGap({ currency })).toBeNull();
  });

  it("holds a payout in another currency, naming the code", () => {
    expect(currencyGap({ currency: "cad" })).toBe('payout currency "CAD" is not USD; only USD payouts can be booked');
  });
});
