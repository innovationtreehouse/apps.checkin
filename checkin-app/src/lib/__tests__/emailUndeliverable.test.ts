/** @jest-environment node */
import { clearFlagOnNewAddress } from "@/lib/emailUndeliverable";

describe("clearFlagOnNewAddress", () => {
    it("clears the flag when an edit corrects the address", () => {
        expect(clearFlagOnNewAddress("jane@exmaple.org", "jane@example.org")).toEqual({ emailUndeliverableAt: null });
    });

    it("clears it when the address is removed", () => {
        expect(clearFlagOnNewAddress("jane@exmaple.org", "")).toEqual({ emailUndeliverableAt: null });
        expect(clearFlagOnNewAddress("jane@exmaple.org", null)).toEqual({ emailUndeliverableAt: null });
    });

    it("keeps it when the address is unchanged or only differs in case and spacing", () => {
        expect(clearFlagOnNewAddress("jane@example.org", " Jane@Example.org ")).toEqual({});
        expect(clearFlagOnNewAddress("jane@example.org", undefined)).toEqual({});
    });
});
