import { describe, expect, it } from "vitest";
import { vendorKeyOf } from "../../lib/vendor-key";

describe("vendorKeyOf", () => {
  it.each([
    ["Duke Energy, Inc.", "duke energy"],
    ["DUKE ENERGY INC", "duke energy"],
    ["  Duke   Energy  ", "duke energy"],
    ["Acme Supply Co., L.L.C.", "acme supply"],
    ["Smith & Sons Ltd", "smith and sons"],
    ["Smith and Sons", "smith and sons"],
    ["Coca-Cola Company", "coca cola"],
    ["Café Résumé", "café résumé"],
  ])("%s → %s", (name, key) => expect(vendorKeyOf(name)).toBe(key));

  it("keeps a lone suffix word so the name still has a key", () => expect(vendorKeyOf("Co.")).toBe("co"));

  it("gives an empty key for punctuation alone", () => expect(vendorKeyOf(" .,- ")).toBe(""));

  it("keeps a suffix word that isn't last", () => expect(vendorKeyOf("Inc Labs")).toBe("inc labs"));
});
