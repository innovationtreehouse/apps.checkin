/**
 * checkin's one QuickBooks connection, shared by every library with a QuickBooks port.
 * getQuickBooks() answers null (QuickBooks off) unless packages/quickbooks/src/guard.ts
 * admits the configured company; the guard's inputs are our config only.
 */
import {
  QuickBooksClient,
  assertQboClientId,
  assertQboTarget,
  qboEnvFromEnv,
  type AccessTokenSource,
  type QboRealm,
  type RefresherToken,
} from "@checkin/quickbooks";
import { KindedError } from "@checkin/component-kit";
import { logger } from "@/lib/logger";
import { invokeRefresher } from "@/lib/tokenRefresher";

/** Re-ask the refresher this long before the token it handed out expires. Must stay below the refresher's own 10-min refresh margin, or every call re-invokes it. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** How long a built client is reused. */
const CLIENT_TTL_MS = 60_000;

export type InvokeRefresher = (functionName: string) => Promise<unknown>;

/** Shown on System Status and carried by every QuickBooks call while the login is revoked. */
export const QBO_RECONNECT = "QuickBooks needs reconnecting: its login was revoked. Finance reconnects it by re-running the QuickBooks consent.";

const QBO_WRONG_COMPANY = "QuickBooks settings are wrong: the token refresher holds a different QuickBooks company than this instance's QBO_REALM_ID. Finance checks which company the consent was run for.";
const QBO_MALFORMED = "QuickBooks settings are wrong: the token refresher's answer is not a QuickBooks token, so QBO_REFRESHER_FN may name the wrong function. The infra operator checks it.";

/** One `{ action: "current" }` call to the QBO refresher Lambda, its answer unchecked. */
export const invokeQboRefresher: InvokeRefresher = (functionName) =>
  invokeRefresher({ functionName, service: "QBO token refresher", reconnect: QBO_RECONNECT, malformed: QBO_MALFORMED });

function parseRefresherToken(value: unknown): RefresherToken {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const { accessToken, expiresAt, realmId, clientId } = v;
  if (typeof accessToken !== "string" || !accessToken || typeof expiresAt !== "number" || typeof realmId !== "string" || typeof clientId !== "string") {
    throw new KindedError("settings", QBO_MALFORMED);
  }
  return { accessToken, expiresAt, realmId, clientId };
}

/**
 * The access token the refresher Lambda publishes, kept in memory until near expiry.
 * The refresher is the only holder of the refresh token; this source never refreshes.
 * Its answer must name our realm and keys, or no token is handed out.
 */
export function lambdaAccessTokenSource(opts: {
  functionName: string;
  realmId: string;
  checkinEnv: string | undefined;
  devClientId: string | undefined;
  invoke?: InvokeRefresher;
  now?: () => number;
}): AccessTokenSource {
  const invoke = opts.invoke ?? invokeQboRefresher;
  const now = opts.now ?? Date.now;
  let cached: RefresherToken | null = null;
  let inFlight: Promise<RefresherToken> | null = null;

  const fetchToken = async (): Promise<RefresherToken> => {
    const token = parseRefresherToken(await invoke(opts.functionName));
    if (token.realmId !== opts.realmId) throw new KindedError("settings", QBO_WRONG_COMPANY);
    assertQboClientId(opts.checkinEnv, token.clientId, opts.devClientId);
    return token;
  };

  return {
    async current() {
      if (cached && now() < cached.expiresAt - TOKEN_MARGIN_MS) return cached.accessToken;
      inFlight ??= fetchToken().finally(() => {
        inFlight = null;
      });
      cached = await inFlight;
      return cached.accessToken;
    },
  };
}

// Kept across client rebuilds, so a rebuild does not drop the cached access token.
let lambdaSource: { key: string; source: AccessTokenSource } | null = null;

function tokenSource(checkinEnv: string | undefined, realmId: string): AccessTokenSource | null {
  const functionName = process.env.QBO_REFRESHER_FN;
  if (functionName) {
    const key = `${functionName}|${realmId}`;
    if (lambdaSource?.key !== key) {
      lambdaSource = { key, source: lambdaAccessTokenSource({ functionName, realmId, checkinEnv, devClientId: process.env.QBO_DEV_CLIENT_ID }) };
    }
    return lambdaSource.source;
  }
  return null;
}

export type QuickBooksBuild =
  | { ok: true; client: QuickBooksClient; tokens: AccessTokenSource; env: QboRealm["env"] }
  | { ok: false; reason: string };

/** Builds the client, or answers why QuickBooks is off. Never throws. */
export function tryBuildQuickBooks(): QuickBooksBuild {
  const realmId = process.env.QBO_REALM_ID;
  if (!realmId) return { ok: false, reason: "no company set (QBO_REALM_ID)" };
  try {
    const checkinEnv = process.env.CHECKIN_ENV;
    const realm: QboRealm = { env: qboEnvFromEnv(), realmId };
    assertQboTarget({ checkinEnv, realm, sandboxRealmAllowed: process.env.QBO_SANDBOX_REALM_ALLOWED });
    const tokens = tokenSource(checkinEnv, realmId);
    if (!tokens) return { ok: false, reason: "no token source (set QBO_REFRESHER_FN)" };
    return { ok: true, client: new QuickBooksClient(tokens, realm), tokens, env: realm.env };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * What the shared client lacks to connect, in plain words; empty when it is set up. Reads
 * configuration only, never the token refresher or QuickBooks.
 */
export function quickBooksMissing(): string[] {
  const unset = [
    ...(process.env.QBO_REALM_ID ? [] : ["QuickBooks company (QBO_REALM_ID)"]),
    ...(process.env.QBO_REFRESHER_FN ? [] : ["QuickBooks token refresher (QBO_REFRESHER_FN)"]),
    ...(process.env.QBO_DEV_CLIENT_ID ? [] : ["QuickBooks development client id (QBO_DEV_CLIENT_ID)"]),
  ];
  if (unset.length) return unset;
  const built = tryBuildQuickBooks();
  return built.ok ? [] : [`a QuickBooks connection (${built.reason})`];
}

/** Builds the client, or answers null with the reason logged. Never throws. */
export function buildQuickBooks(): QuickBooksClient | null {
  const built = tryBuildQuickBooks();
  if (built.ok) return built.client;
  if (process.env.QBO_REALM_ID) logger.error("QuickBooks is off:", built.reason);
  return null;
}

let built: { at: number; client: Promise<QuickBooksClient | null> } | null = null;

/** The shared QuickBooks client, or null while QuickBooks is off. Rebuilt every CLIENT_TTL_MS. */
export function getQuickBooks(): Promise<QuickBooksClient | null> {
  if (!built || Date.now() - built.at >= CLIENT_TTL_MS) built = { at: Date.now(), client: Promise.resolve(buildQuickBooks()) };
  return built.client;
}
