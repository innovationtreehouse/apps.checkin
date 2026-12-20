// The QuickBooks live checks' target: the refresher's answer, admitted by the three guards of
// docs/ops/vendor-assumptions.md "Guards". The token is never printed or put in an error.
import { readFileSync } from "node:fs";
import { assertQboClientId, assertQboTarget } from "../src/guard";
import { QuickBooksClient, qbKey } from "../src/client";
import type { QboRealm } from "../src/types";

export interface LiveTarget {
  realm: QboRealm;
  accessToken: string;
}

/**
 * Admits the refresher's `{ action: "current" }` answer only for the allowlisted sandbox realm
 * and the development keys. `env` gives CHECKIN_ENV, QBO_SANDBOX_REALM_ALLOWED and QBO_DEV_CLIENT_ID.
 */
export function liveTarget(answer: unknown, env: Record<string, string | undefined>): LiveTarget {
  const v = (typeof answer === "object" && answer !== null ? answer : {}) as Record<string, unknown>;
  const { accessToken, realmId, clientId } = v;
  if (typeof accessToken !== "string" || !accessToken || typeof realmId !== "string" || typeof clientId !== "string") {
    throw new Error("The refresher's answer is not a QuickBooks token");
  }
  const realm: QboRealm = { env: "sandbox", realmId };
  assertQboTarget({ checkinEnv: env.CHECKIN_ENV, realm, sandboxRealmAllowed: env.QBO_SANDBOX_REALM_ALLOWED });
  assertQboClientId(env.CHECKIN_ENV, clientId, env.QBO_DEV_CLIENT_ID);
  return { realm, accessToken };
}

/** The target from the token file the workflow wrote (QBO_LIVE_TOKEN_FILE). */
export function loadLiveTarget(env: Record<string, string | undefined> = process.env): LiveTarget {
  const file = env.QBO_LIVE_TOKEN_FILE;
  if (!file) throw new Error("QBO_LIVE_TOKEN_FILE must name the refresher's answer");
  let answer: unknown;
  try {
    answer = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("QBO_LIVE_TOKEN_FILE does not hold JSON");
  }
  return liveTarget(answer, env);
}

/** A client on the admitted sandbox realm, with the token the workflow fetched. */
export function liveClient(target: LiveTarget = loadLiveTarget()): QuickBooksClient {
  return new QuickBooksClient({ current: async () => target.accessToken }, target.realm);
}

/** This run's id: the workflow run, or a local stamp. */
export const RUN = process.env.GITHUB_RUN_ID ?? `local${Date.now()}`;

/** This run's key for one case: `vendorcheck:<run>-<case>`, so the dev app's matcher never takes it for its own. */
export function vendorcheckKey(run: string, testCase: string): string {
  return qbKey("vendorcheck", `${run}-${testCase}`);
}

/** Every key path in a JSON value, array elements merged, for telling two answers' shapes apart. */
export function shapeOf(value: unknown, prefix = ""): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(value)) {
    for (const item of value) for (const p of shapeOf(item, `${prefix}[]`)) out.add(p);
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${k}` : k;
      out.add(path);
      for (const p of shapeOf(v, path)) out.add(p);
    }
  }
  return out;
}

/** Whether two key-path sets differ. */
export function shapesDiffer(a: Set<string>, b: Set<string>): boolean {
  return a.size !== b.size || [...a].some((p) => !b.has(p));
}
