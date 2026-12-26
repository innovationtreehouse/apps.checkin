/**
 * The conversion-challenge machine on `@checkin/lifecycle`'s engine: an org's challenge to a
 * reference's conversion factor, from submission to a catalog manager's decision.
 */
import type * as lifecycle from "@checkin/lifecycle";
import type { Equal, Expect } from "@checkin/lifecycle";
import type { $Enums } from "../generated/prisma/client";
import { logAs, type CatalogEngine } from "./engine";

const declaration = {
  model: "ConversionChallenge",
  key: ["id"],
  states: ["pending", "accepted", "rejected"],
  create: { to: "pending", actor: "submitter" },
  events: {
    accept: { from: ["pending"], to: "accepted", actor: "catalog manager" },
    reject: { from: ["pending"], to: "rejected", actor: "catalog manager" },
  },
} as const;

export const conversionChallengeMachine: lifecycle.Machine<CatalogEngine, "ConversionChallenge", $Enums.ConversionChallengeStatus, keyof typeof declaration.events> = {
  ...declaration,
  audit: logAs("conversion_challenge"),
};

export type _StatesAreTheEnum = Expect<Equal<(typeof declaration.states)[number], $Enums.ConversionChallengeStatus>>;
