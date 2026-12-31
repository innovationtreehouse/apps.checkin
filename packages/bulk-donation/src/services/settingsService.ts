// The in-kind lane's QuickBooks settings. FINANCE may lower the per-run create limit; raising it takes the board.
// Finance or the board may move the match window either way. Every change is recorded with its before and after.
import { ServiceError } from "@checkin/component-kit";
import { MATCH_WINDOW_DAYS, MAX_CREATES_PER_RUN, MAX_CREATES_PER_RUN_CEILING, MAX_MATCH_WINDOW_DAYS } from "@checkin/quickbooks";
import { db, type DbOrTx } from "../db";
import { recordEvent } from "../repositories/audit";
import type { AuditContext } from "../workflows/disbursement.actor";

export interface DonationSettings {
  qbMatchWindowDays: number;
  qbMaxCreatesPerRun: number;
}

/** The column defaults; a missing row reads as these. */
export const DEFAULT_DONATION_SETTINGS: DonationSettings = {
  qbMatchWindowDays: MATCH_WINDOW_DAYS,
  qbMaxCreatesPerRun: MAX_CREATES_PER_RUN,
};

export interface DonationSettingsRoles {
  isFinance: boolean;
  isBoard: boolean;
}

const SELECT = { qbMatchWindowDays: true, qbMaxCreatesPerRun: true } as const;

export async function readDonationSettings(client: DbOrTx, orgId: string): Promise<DonationSettings> {
  const row = await client.donationOrgSettings.findUnique({ where: { orgId }, select: SELECT });
  return row ? capped(row) : DEFAULT_DONATION_SETTINGS;
}

const capped = (row: DonationSettings): DonationSettings => ({ ...row, qbMaxCreatesPerRun: Math.min(row.qbMaxCreatesPerRun, MAX_CREATES_PER_RUN_CEILING) });

/** The validated changes in `patch` against `current`; a refusal is for the first problem found, in the order the keys were sent. */
export function settingsChanges(
  current: DonationSettings,
  patch: unknown,
  roles: DonationSettingsRoles,
): { ok: true; changes: Partial<DonationSettings> } | { ok: false; status: 400 | 403; message: string } {
  if (!roles.isFinance && !roles.isBoard) return { ok: false, status: 403, message: "Only finance or the board can change donation settings" };
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, status: 400, message: "Settings must be an object" };
  const changes: Partial<DonationSettings> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_DONATION_SETTINGS, key)) return { ok: false, status: 400, message: `Unknown setting "${key}"` };
    const k = key as keyof DonationSettings;
    const max = k === "qbMatchWindowDays" ? MAX_MATCH_WINDOW_DAYS : MAX_CREATES_PER_RUN_CEILING;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
      return { ok: false, status: 400, message: `${key} must be a whole number from 1 to ${max}` };
    }
    if (value === current[k]) continue;
    if (k === "qbMaxCreatesPerRun" && value > current[k] && !roles.isBoard) return { ok: false, status: 403, message: `Raising ${key} takes the board` };
    changes[k] = value;
  }
  return { ok: true, changes };
}

export async function updateDonationSettings(orgId: string, patch: unknown, roles: DonationSettingsRoles, actor: AuditContext): Promise<DonationSettings> {
  return db.$transaction(async (tx) => {
    // The row is created first so an org's first save has one to lock.
    await tx.donationOrgSettings.createMany({ data: [{ orgId }], skipDuplicates: true });
    await tx.$queryRaw`SELECT org_id FROM donation_org_settings WHERE org_id = ${orgId} FOR UPDATE`;
    const current = await readDonationSettings(tx, orgId);
    const result = settingsChanges(current, patch, roles);
    if (!result.ok) throw new ServiceError(result.status, result.message);
    const { changes } = result;
    const keys = Object.keys(changes) as (keyof DonationSettings)[];
    if (keys.length === 0) return current;
    const next = await tx.donationOrgSettings.update({ where: { orgId }, data: changes, select: SELECT });
    await recordEvent(tx, {
      orgId,
      entityType: "donation_org_settings",
      entityId: orgId,
      eventType: "SETTINGS_UPDATED",
      ...actor,
      payload: { before: Object.fromEntries(keys.map((k) => [k, current[k]])), after: changes },
    });
    return capped(next);
  });
}
