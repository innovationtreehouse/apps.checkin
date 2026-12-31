// The org's caps on what one outbox drain may create: one count across sources, a cents cap per source. FINANCE may lower a cap; raising one
// takes the board. Finance or the board may move the Benevity match window either way. Every change is written to the audit log with its before and after.
import { db } from "../db";
import { recordAudit, type TxClient } from "../lib/audit";
import { ServiceError } from "@checkin/component-kit";
import { MAX_INT4 } from "@checkin/component-kit/int4";
import { MAX_CREATES_PER_RUN_CEILING, MAX_MATCH_WINDOW_DAYS } from "@checkin/quickbooks";
import { BENEVITY_MATCH_WINDOW_DAYS } from "../lib/sources";
import type { Actor } from "./reconciliationService";

export interface IncomeSettings {
  maxCreatesPerRun: number;
  maxCreateCentsPerRun: number;
  benevityMaxCreateCentsPerRun: number;
  benevityMatchWindowDays: number;
}

/** The column defaults; a missing row reads as these. */
export const DEFAULT_INCOME_SETTINGS: IncomeSettings = {
  maxCreatesPerRun: 25,
  maxCreateCentsPerRun: 2_500_000,
  benevityMaxCreateCentsPerRun: 2_500_000,
  benevityMatchWindowDays: BENEVITY_MATCH_WINDOW_DAYS,
};

export interface SettingsActor extends Actor {
  isFinance: boolean;
  isBoard: boolean;
}

const KEYS = Object.keys(DEFAULT_INCOME_SETTINGS) as (keyof IncomeSettings)[];
const SELECT = { maxCreatesPerRun: true, maxCreateCentsPerRun: true, benevityMaxCreateCentsPerRun: true, benevityMatchWindowDays: true } as const;

export async function readIncomeSettings(client: TxClient | typeof db, orgId: string): Promise<IncomeSettings> {
  const row = await client.incomeOrgSettings.findUnique({ where: { orgId }, select: SELECT });
  return row ? capped(row) : DEFAULT_INCOME_SETTINGS;
}

const capped = (row: IncomeSettings): IncomeSettings => ({ ...row, maxCreatesPerRun: Math.min(row.maxCreatesPerRun, MAX_CREATES_PER_RUN_CEILING) });

/** The validated changes in `patch` against `current`; a refusal is for the first problem found, in the order the keys were sent. */
export function settingsChanges(
  current: IncomeSettings,
  patch: unknown,
  actor: SettingsActor,
): { ok: true; changes: Partial<IncomeSettings> } | { ok: false; status: 400 | 403; message: string } {
  if (!actor.isFinance && !actor.isBoard) return { ok: false, status: 403, message: "Only finance or the board can change income settings" };
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, status: 400, message: "Settings must be an object" };
  const changes: Partial<IncomeSettings> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!KEYS.includes(key as keyof IncomeSettings)) return { ok: false, status: 400, message: `Unknown setting "${key}"` };
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_INT4) {
      return { ok: false, status: 400, message: `${key} must be a positive whole number` };
    }
    const k = key as keyof IncomeSettings;
    if (k === "maxCreatesPerRun" && value > MAX_CREATES_PER_RUN_CEILING) return { ok: false, status: 400, message: `${key} must be at most ${MAX_CREATES_PER_RUN_CEILING}` };
    if (k === "benevityMatchWindowDays" && value > MAX_MATCH_WINDOW_DAYS) return { ok: false, status: 400, message: `${key} must be at most ${MAX_MATCH_WINDOW_DAYS}` };
    if (value === current[k]) continue;
    if (k !== "benevityMatchWindowDays" && value > current[k] && !actor.isBoard) return { ok: false, status: 403, message: `Raising ${key} takes the board` };
    changes[k] = value;
  }
  return { ok: true, changes };
}

export async function getIncomeSettings(orgId: string): Promise<IncomeSettings> {
  return readIncomeSettings(db, orgId);
}

export async function updateIncomeSettings(orgId: string, patch: unknown, actor: SettingsActor): Promise<IncomeSettings> {
  return db.$transaction(async (tx) => {
    // The row is created first so an org's first save has one to lock.
    await tx.incomeOrgSettings.createMany({ data: [{ orgId }], skipDuplicates: true });
    await tx.$queryRaw`SELECT org_id FROM org_settings WHERE org_id = ${orgId} FOR UPDATE`;
    const current = await readIncomeSettings(tx, orgId);
    const result = settingsChanges(current, patch, actor);
    if (!result.ok) throw new ServiceError(result.status, result.message);
    const { changes } = result;
    const keys = Object.keys(changes) as (keyof IncomeSettings)[];
    if (keys.length === 0) return current;
    const next = await tx.incomeOrgSettings.update({ where: { orgId }, data: changes, select: SELECT });
    await recordAudit(tx, {
      orgId,
      actorUserId: actor.userId,
      actorUsername: actor.username,
      action: "settings.updated",
      entityType: "org_settings",
      entityId: orgId,
      before: Object.fromEntries(keys.map((k) => [k, current[k]])),
      after: changes,
      correlationId: actor.correlationId,
    });
    return capped(next);
  });
}
