import { randomUUID } from "node:crypto";

/** Spread into a `person.create` to link a sign-in, which a position of trust needs. */
export function signedIn() {
    return { accounts: { create: { type: "oauth", provider: "test", providerAccountId: randomUUID() } } };
}
