/**
 * The error and route layer every component library shares: the errors a library throws,
 * the mapping from those errors to an HTTP status, and the parse helpers its route
 * factories use; and the mechanics of consuming the catalog's org events. Server-only; it imports no React and no database driver.
 *
 * Errors are recognised by a `Symbol.for` brand, never by `instanceof`: the instrumentation
 * chunk that configures a library and each route chunk can load separate copies of this
 * module, so class identity differs, while the global symbol registry is shared. The file
 * has no relative imports: Turbopack resolves only the package's `.` export.
 */
import { dbFailureKind } from "@checkin/pg-kit";
import { MAX_INT4 } from "@checkin/component-kit/int4";
import type { ZodType } from "zod";

const SERVICE_ERROR = Symbol.for("@checkin/component-kit/ServiceError");
const HTTP_ERROR = Symbol.for("@checkin/component-kit/ComponentHttpError");

function branded(err: unknown, brand: symbol): err is Error & { status: number } {
  return err instanceof Error && brand in err && "status" in err && typeof err.status === "number";
}

/** An expected failure a service names by its HTTP status: 400, 403, 404, 409, 429. An optional `code` is what a UI branches on. */
export class ServiceError extends Error {
  readonly [SERVICE_ERROR] = true;

  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

/** An HTTP-status error a route factory throws; the host renders it as its own API error. */
export class ComponentHttpError extends Error {
  readonly [HTTP_ERROR] = true;

  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    /** Names of the refused inputs, never their submitted values. */
    public readonly fields?: readonly string[],
  ) {
    super(message);
    this.name = "ComponentHttpError";
  }
}

export function httpError(status: number, message: string, code?: string, fields?: readonly string[]): ComponentHttpError {
  return new ComponentHttpError(status, message, code, fields);
}

export function isServiceError(err: unknown): err is ServiceError {
  return branded(err, SERVICE_ERROR);
}

export function isComponentHttpError(err: unknown): err is ComponentHttpError {
  return branded(err, HTTP_ERROR);
}

interface ZodIssueLike {
  message: string;
  path: readonly PropertyKey[];
}

function isZodError(err: unknown): err is Error & { issues: ZodIssueLike[] } {
  return err instanceof Error && err.name === "ZodError" && "issues" in err && Array.isArray(err.issues);
}

/** The one zod message format: the first issue's message. */
export function zodMessage(error: { issues: readonly ZodIssueLike[] }, fallback = "Invalid request body"): string {
  return error.issues[0]?.message ?? fallback;
}

/**
 * A failed parse as a 400 naming the refused top-level inputs. Only `path[0]` is named, since
 * a deeper segment can be a submitted key. A schema whose top level is a `z.record`, a
 * `z.map` or an object with `.catchall()` puts a submitted key in `path[0]` too, so it must
 * not reach this with request input.
 */
export function zodHttpError(error: { issues: readonly ZodIssueLike[] }, fallback?: string): ComponentHttpError {
  const names = error.issues.map((issue) => issue.path[0]).filter((name): name is string => typeof name === "string");
  return httpError(400, zodMessage(error, fallback), undefined, [...new Set(names)]);
}

/**
 * The HTTP error an expected failure renders as: a ServiceError or ComponentHttpError keeps
 * its status and code, a ZodError is a 400. Anything else is null and stays an opaque 500.
 */
export function toHttpError(err: unknown): ComponentHttpError | null {
  if (isComponentHttpError(err)) return err;
  if (isServiceError(err)) return httpError(err.status, err.message, err.code);
  if (isZodError(err)) return zodHttpError(err, "Invalid request");
  return null;
}

/** Runs a service call, remapping its expected failures to a host-rendered HTTP error. */
export async function mapServiceErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toHttpError(err) ?? err;
  }
}

/** Runs each named count; a failed one is logged and left out, so one failing count never blanks the others. */
export async function settleCounts<T extends Record<string, unknown>>(
  label: string,
  counts: { [K in keyof T]: () => Promise<T[K]> },
): Promise<Partial<T>> {
  const keys = Object.keys(counts) as (keyof T & string)[];
  const results = await Promise.allSettled(keys.map(async (k) => counts[k]()));
  const settled: Partial<T> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") settled[keys[i]] = r.value;
    else console.error(`nav counts: ${label} ${keys[i]} failed`, r.reason);
  });
  return settled;
}

/** A positive int4 path or query id: decimal digits only, so `0x1f`, `1e2`, ` 42` and `2147483648` are a 400. */
export function parseId(raw: string | null | undefined, label = "id"): number {
  const n = Number(raw);
  if (!raw || !/^[1-9]\d*$/.test(raw) || n > MAX_INT4) throw httpError(400, `Invalid ${label}`);
  return n;
}

export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}

export async function parseBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
  const result = schema.safeParse(await readJson(req));
  if (!result.success) throw zodHttpError(result.error);
  return result.data;
}

export function query(req: Request): URLSearchParams {
  return new URL(req.url).searchParams;
}

/** `page` (1-based, default 1) and `limit` (1–200, default 50) from a list query; unparseable values take the default. */
export function pageParams(sp: URLSearchParams): { page: number; limit: number } {
  const page = Math.max(1, Number.parseInt(sp.get("page") ?? "1", 10) || 1);
  const limit = Math.min(200, Math.max(1, Number.parseInt(sp.get("limit") ?? "50", 10) || 50));
  return { page, limit };
}

/** `pageParams` as Prisma skip/take. */
export function pageArgs(sp: URLSearchParams): { skip: number; take: number } {
  const { page, limit } = pageParams(sp);
  return { skip: (page - 1) * limit, take: limit };
}

/**
 * What kind of failure an outside call met, which decides who acts and whether the item is
 * charged a try: `system` a service or our infrastructure is down, `connection` a credential
 * or link is broken, `settings` our configuration is wrong or missing, `data` this item can't
 * be taken, `bug` our code failed unexpectedly.
 */
export type FailureKind = "system" | "connection" | "settings" | "data" | "bug";

const KINDED_ERROR = Symbol.for("@checkin/component-kit/KindedError");

/** An error sorted where the outside call caught it. */
export class KindedError extends Error {
  readonly [KINDED_ERROR] = true;

  constructor(
    public readonly kind: FailureKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "KindedError";
  }
}

export function isKindedError(err: unknown): err is KindedError {
  return err instanceof Error && KINDED_ERROR in err && "kind" in err && typeof err.kind === "string";
}

/**
 * The kind of any error. A library's 4xx is data, except 401 and 403 (our wiring or the system
 * actor's permissions are wrong: bug) and 429 (a passing overload: system). A database
 * connection error takes the kind pg-kit's `dbFailureKind` gives it. Anything unrecognised is a
 * bug, which keeps today's retry-then-hold.
 */
export function kindOf(err: unknown): FailureKind {
  if (isKindedError(err)) return err.kind;
  if (isServiceError(err) || isComponentHttpError(err)) return statusKind(err.status);
  if (isZodError(err)) return "data";
  return dbFailureKind(err) ?? "bug";
}

function statusKind(status: number): FailureKind {
  if (status === 401 || status === 403) return "bug";
  if (status === 429 || status >= 500) return "system";
  return "data";
}

const NOT_WIRED = Symbol.for("@checkin/component-kit/NotWiredError");

/** Thrown by an inert port or an unbound accessor: the crossing is declared but not bound. Callers retry later. */
export class NotWiredError extends KindedError {
  readonly [NOT_WIRED] = true;

  constructor(port: string) {
    super("settings", `${port} is not wired`);
    this.name = "NotWiredError";
  }
}

/** An unbound port: the only failure that means "not connected". Any other `settings` failure is itself. */
export function isNotWired(err: unknown): err is NotWiredError {
  return isKindedError(err) && NOT_WIRED in err;
}

/** The 503 wording a person reads when the catalog needs fixing: unbound, or its database missing. Null for any other failure. */
export function catalogSettingsMessage(err: unknown): string | null {
  if (isNotWired(err)) return "No catalog is connected";
  if (kindOf(err) === "settings") return "The catalog database does not exist; the infra operator checks its settings";
  return null;
}

/** The acting person id. A 401 on anything but an integer: Prisma drops an undefined `where` key. */
export function callerId(principal: { id?: unknown } | null | undefined): number {
  const id = principal?.id;
  if (typeof id !== "number" || !Number.isInteger(id)) throw new ServiceError(401, "Unauthorized");
  return id;
}

/** One kinded failure in a library's lane, as its "on failure" port receives it. Ids and codes only, never error text. */
export interface FailureReport {
  lane: string;
  kind: FailureKind;
  status?: number;
  faultCodes?: readonly string[];
  requestId?: string;
  /** What failed, by id: "receipt 12", never submitted text. */
  detail?: string;
}

/**
 * One item a library's step left stuck, as its "stuck items" port answers. `href` is the item's own
 * page, null when it has none; `failedAt` is the first failure where the library records one, else
 * the item's last change. No error text: the item's page shows it under its own access rules.
 */
export interface StuckItem {
  id: string;
  step: string;
  href: string | null;
  failedAt: Date;
  /** The item can no longer be retried, so the Problems list offers Dismiss only. */
  expired?: true;
}

/**
 * A library's "on failure" port. Unbound, a failure is only logged. The lane hands the report off
 * and goes on without waiting: a port that returns a promise finishes on its own, and its rejection
 * is logged.
 */
export type OnFailure = (report: FailureReport) => void | Promise<void>;

function failureReport(lane: string, err: unknown, detail: string | undefined): FailureReport {
  const report: FailureReport = { lane, kind: kindOf(err) };
  if (err instanceof Error) {
    if ("status" in err && typeof err.status === "number") report.status = err.status;
    if ("codes" in err && Array.isArray(err.codes) && err.codes.length > 0) report.faultCodes = err.codes.map(String);
    if ("requestId" in err && typeof err.requestId === "string") report.requestId = err.requestId;
  }
  if (detail !== undefined) report.detail = detail;
  return report;
}

interface RuntimeShape<Principal> {
  org?: () => Promise<{ id: string }>;
  auth?: { getPrincipal(): Promise<Principal | null> };
  onFailure?: OnFailure;
}

/**
 * One component's runtime: the host configures it once at boot, routes and services read it.
 * Stored on globalThis so the instrumentation chunk and the route chunks share one runtime,
 * and it survives dev HMR. `require`, `getPrincipal`, `getOrgId` and `assertOrg` throw until the host has configured it.
 */
export function defineRuntime<Config extends RuntimeShape<Principal>, Principal extends { id: number }>(name: string) {
  const key = Symbol.for(`@checkin/component-kit/runtime/${name}`);
  const store = globalThis as typeof globalThis & Record<symbol, Config | undefined>;

  function requireConfig(): Config {
    const config = store[key];
    if (!config) throw new Error(`${name} runtime not configured: the host must configure it at boot`);
    return config;
  }

  async function getOrgId(): Promise<string> {
    const org = requireConfig().org;
    if (!org) throw new NotWiredError(`${name} org`);
    return (await org()).id;
  }

  return {
    configure(config: Config): void {
      store[key] = config;
    },
    /** Forgets the configuration; tests only. */
    reset(): void {
      delete store[key];
    },
    require: requireConfig,
    /** The configuration, or undefined: for a read that must not throw, such as one after a commit. */
    configured(): Config | undefined {
      return store[key];
    },
    /** The acting host user. A 401 when there is none or it has no integer id. */
    async getPrincipal(): Promise<Principal> {
      const auth = requireConfig().auth;
      if (!auth) throw new NotWiredError(`${name} auth`);
      const principal = await auth.getPrincipal();
      if (!principal) throw new ServiceError(401, "Unauthorized");
      callerId(principal);
      return principal;
    },
    /** The current request's org id, the scope of every row. */
    getOrgId,
    /**
     * Sorts a lane's failure: logs one `failure_kinded` line, hands the report to the bound
     * "on failure" port without waiting on it, and returns the kind. Never throws, so it is safe
     * inside a catch or a transaction.
     */
    failed(lane: string, err: unknown, detail?: string): FailureKind {
      const report = failureReport(lane, err, detail);
      console.warn(JSON.stringify({ level: "warn", event: "failure_kinded", library: name, ...report, ts: new Date().toISOString() }));
      const portThrew = (portErr: unknown) => console.error(`[${name}] on-failure port threw:`, portErr);
      try {
        void Promise.resolve(store[key]?.onFailure?.(report)).catch(portThrew);
      } catch (portErr) {
        portThrew(portErr);
      }
      return report.kind;
    },
    /** Callee guard: a crossing payload must carry the injected org. */
    async assertOrg(orgId: string): Promise<void> {
      if (orgId !== (await getOrgId())) throw new Error(`orgId ${orgId} is not this org`);
    },
  };
}

/** The org a library process serves, as stamped on the rows it writes (checkin's Org registry row). */
export interface OrgIdentity {
  id: string;
  name: string;
}

/** One catalog OrgEvent row; `payload` is its stored JSON body without `eventType`. */
export interface OrgEventRecord {
  id: number;
  orgId: string;
  eventType: string;
  payload: string;
}

/** What consuming one catalog org event came to. */
export type OrgEventOutcome = "processed" | "duplicate" | "failed" | "skipped";

export interface OrgEventStep<E, S extends "duplicate" | "skipped"> {
  /** An outcome that settles the event without applying it, such as a ledger row already processed. */
  check?(event: E): Promise<S | null>;
  /**
   * The consumer's commit rule. It either writes the ledger and the reaction in one transaction,
   * or reacts and leaves replay to catch-up, which skips and retries so one bad event never
   * holds back the feed. A throw records a failure.
   */
  apply(event: E): Promise<void>;
  /** A ledger write after `apply` whose throw reaches the caller instead of recording a failure. */
  recordProcessed?(event: E): Promise<void>;
  /** Records the failure. False when an overlapping consumer's processed outcome stands. */
  recordFailure(event: E, failureReason: string): Promise<boolean>;
  onFailure(event: E, err: unknown): void;
}

/** One event's consume step. A failed reaction is recorded, not thrown; a failed ledger write is thrown. */
export function orgEventStep<E, S extends "duplicate" | "skipped" = never>(step: OrgEventStep<E, S>) {
  return async (event: E): Promise<"processed" | "failed" | "duplicate" | S> => {
    const settled = await step.check?.(event);
    if (settled) return settled;
    try {
      await step.apply(event);
    } catch (err) {
      step.onFailure(event, err);
      const failureReason = err instanceof Error ? err.message : String(err);
      return (await step.recordFailure(event, failureReason)) ? "failed" : "duplicate";
    }
    await step.recordProcessed?.(event);
    return "processed";
  };
}

export interface OrgEventSweep<E> {
  limit: number;
  /** Events recorded as failed, oldest first. */
  failed: E[];
  /** The page of the org's events after an id, oldest first. Empty ends the read. */
  readPage(afterId: number): Promise<E[]>;
  idOf(event: E): number;
  /** Those of `ids` already in the consumer's ledger, whatever their status. */
  receivedIds(ids: number[]): Promise<number[]>;
  consume(event: E): Promise<OrgEventOutcome>;
  onUnrecorded(event: E, err: unknown): void;
  onUnreadable(err: unknown): void;
}

export interface OrgEventSweepResult {
  counts: Record<OrgEventOutcome, number>;
  newlyFailed: number;
  unprocessed: number;
  unreadable: boolean;
  /** No event source is bound: a settings problem the run records, not a catalog outage to alert on. */
  notConnected: boolean;
  /** An event newly failed, an unreadable catalog, or a capped run that processed nothing. */
  needsAlert: boolean;
}

/** The part of a run's cap that failed events may take ahead of new ones, so they can't starve them. */
const RETRY_FIRST_SHARE = 0.1;

/**
 * Catch-up sweep: retries a small share of the failed events, pages through all the org's events
 * and consumes those not in the ledger, then retries more failed events with the cap left. Reading
 * from the start means no event is missed however late it committed or however many later ids were
 * received. What stays undone is retried on the next run: an event that can't be recorded counts as
 * failed and, with no ledger row, is read again. A capped run that made progress drains itself on
 * later runs, so it needs no alert, and a retry that fails again only stays failed in the ledger.
 */
export async function sweepOrgEvents<E>(sweep: OrgEventSweep<E>): Promise<OrgEventSweepResult> {
  const counts: Record<OrgEventOutcome, number> = { processed: 0, duplicate: 0, failed: 0, skipped: 0 };
  const consume = async (event: E): Promise<OrgEventOutcome> => {
    try {
      return await sweep.consume(event);
    } catch (err) {
      sweep.onUnrecorded(event, err);
      return "failed";
    }
  };
  const retry = async (events: E[]) => {
    for (const event of events) counts[await consume(event)]++;
  };
  const firstRetries = sweep.failed.slice(0, Math.ceil(sweep.limit * RETRY_FIRST_SHARE));
  await retry(firstRetries);

  let unprocessed = 0;
  let unreadable = false;
  let notConnected = false;
  let budget = sweep.limit - firstRetries.length;
  let newlyFailed = 0;
  try {
    // ponytail: rereads the org's whole event history daily; keep a low-water mark if it reaches millions.
    let after = 0;
    for (;;) {
      const page = await sweep.readPage(after);
      if (page.length === 0) break;
      const ids = page.map(sweep.idOf);
      const received = new Set(await sweep.receivedIds(ids));
      for (const [i, event] of page.entries()) {
        if (received.has(ids[i])) continue;
        if (budget > 0) {
          budget--;
          const outcome = await consume(event);
          counts[outcome]++;
          if (outcome === "failed") newlyFailed++;
        } else {
          unprocessed++;
        }
      }
      after = ids[ids.length - 1];
    }
  } catch (err) {
    if (isNotWired(err)) notConnected = true;
    else unreadable = true;
    sweep.onUnreadable(err);
  }

  const laterRetries = sweep.failed.slice(firstRetries.length, firstRetries.length + budget);
  await retry(laterRetries);
  unprocessed += sweep.failed.length - firstRetries.length - laterRetries.length;

  const needsAlert = newlyFailed > 0 || unreadable || (unprocessed > 0 && counts.processed === 0);
  return { counts, newlyFailed, unprocessed, unreadable, notConnected, needsAlert };
}
