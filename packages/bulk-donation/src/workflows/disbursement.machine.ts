/**
 * The disbursement machine on `@checkin/lifecycle`'s engine: a payout from its first upload,
 * waiting for its gifts' owners, to completion, with a hold when a gift matches no single account rule.
 *
 * Each trigger determines the accounts at once, so a router per trigger picks the move from the
 * result, and no state is stored for the determination.
 */
import { defineRouter, type Equal, type Expect, type Machine, type Move } from "@checkin/lifecycle";
import type { PrismaTransactionClient } from "../db";
import type { $Enums, Prisma } from "../generated/prisma/client";
import type { AccountDeterminationResult } from "../lib/disbursement-processor";
import { recordEvent } from "../repositories/audit";
import type { AuditContext } from "./disbursement.actor";
import type { DisbursementEvent } from "./disbursement.events";

export const DISBURSEMENT_STATES = ["awaiting_ownership", "on_hold", "completed"] as const;
export type DisbursementState = (typeof DISBURSEMENT_STATES)[number];
export type _StatesAreTheEnum = Expect<Equal<DisbursementState, $Enums.DisbursementState>>;

/** The state a disbursement is created in, and the state of one with no status row. */
export const START_STATE = "awaiting_ownership" satisfies DisbursementState;

export type DisbursementKey = { orgId: string; disbursementId: string };

/** What a move's audit row names besides its states and actor. */
export type MoveAudit = DisbursementKey & { triggeredBy: DisbursementEvent["type"] };

export type DisbursementEngine = {
  typeMap: Prisma.TypeMap;
  tx: PrismaTransactionClient;
  actor: AuditContext;
  audit: never;
  record: MoveAudit;
};

/** The audit row of a disbursement leaving `from` for `to`. */
export async function recordTransition(
  tx: PrismaTransactionClient,
  { orgId, disbursementId, triggeredBy }: MoveAudit,
  from: string | null,
  to: string | null,
  actor: AuditContext,
): Promise<void> {
  await recordEvent(tx, {
    orgId,
    disbursementId,
    entityType: "disbursement",
    entityId: disbursementId,
    eventType: "STATE_TRANSITION",
    ...actor,
    payload: { from, to, triggeredBy },
  });
}

async function writeMoveAudit(tx: PrismaTransactionClient, move: Move<DisbursementEngine>): Promise<void> {
  if (!move.record) throw new Error(`A disbursement's ${move.event} needs its caller's audit row.`);
  await recordTransition(tx, move.record, move.from, move.to, move.actor);
}

const declaration = {
  model: "DisbursementSnapshot",
  column: "state",
  key: ["orgId", "disbursementId"],
  states: DISBURSEMENT_STATES,
  create: { to: START_STATE, actor: "finance" },
  events: {
    complete: { from: ["awaiting_ownership", "on_hold"], to: "completed", actor: "finance" },
    // From `on_hold` the engine writes nothing: the cycle bumps the row's version and writes the audit row itself.
    hold:     { from: ["awaiting_ownership", "on_hold"], to: "on_hold", actor: "finance" },
  },
} as const;

export type DisbursementMove = keyof typeof declaration.events;

export const disbursementMachine: Machine<DisbursementEngine, "DisbursementSnapshot", DisbursementState, DisbursementMove, never, "state", "orgId" | "disbursementId"> = {
  ...declaration,
  audit: writeMoveAudit,
};

const routes = [{ when: "accountsUnresolved", event: "hold" }, { event: "complete" }] as const;
const guards = { accountsUnresolved: (result: AccountDeterminationResult) => result.type === "ACCOUNT_UNRESOLVED" };

/** Each trigger: the state it applies in, and the move its determination picks. OWNER_ASSIGNED waits in place until every gift has its owner. */
export const TRIGGERS = {
  OWNER_ASSIGNED: defineRouter(disbursementMachine, { name: "OWNER_ASSIGNED", from: ["awaiting_ownership"], routes, guards }),
  HOLD_RESUBMITTED: defineRouter(disbursementMachine, { name: "HOLD_RESUBMITTED", from: ["on_hold"], routes, guards }),
};

/** Whether a disbursement in `state` takes `trigger`. */
export function accepts(state: DisbursementState, trigger: string): boolean {
  return Object.values(TRIGGERS).some((router) => router.name === trigger && router.from.includes(state));
}
