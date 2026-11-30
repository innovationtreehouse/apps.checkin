/** Audit, paging and capped-body helpers for the route factories. */
import type { AuditContext } from "../workflows/disbursement.actor";
import { httpError, isComponentHttpError, zodHttpError } from "@checkin/component-kit";
import type { ZodType } from "zod";
import { readCapped } from "@checkin/utils";
import { getPrincipal } from "../runtime";

/** The largest JSON body the in-kind routes read (64 KB). */
export const MAX_BODY_BYTES = 64 * 1024;

const tooLarge = () => httpError(413, "Request body too large");

/** component-kit's parseBody, but the body is read with a 64 KB cap. */
export async function parseBodyCapped<T>(req: Request, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    const chunks = await readCapped(req.body, req.headers.get("content-length"), MAX_BODY_BYTES, tooLarge);
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (err) {
    if (isComponentHttpError(err)) throw err;
    throw httpError(400, "Invalid JSON body");
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw zodHttpError(result.error);
  return result.data;
}

/** A caller's correlation id is kept only when it is a short token; anything else gets a fresh UUID. */
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export function correlationId(req: Request): string {
  const supplied = req.headers.get("x-correlation-id");
  return supplied && CORRELATION_ID.test(supplied) ? supplied : crypto.randomUUID();
}

/** Who acts, for workflow audit rows. The id comes only from the host principal. */
export async function auditContext(req: Request): Promise<AuditContext & { actorUserId: number; actorUsername: string }> {
  const principal = await getPrincipal();
  return {
    actorUserId: principal.id,
    actorUsername: principal.name ?? String(principal.id),
    correlationId: correlationId(req),
  };
}

/** `page` (1-based) and `limit` (1–200, default 50) as Prisma skip/take. */
export function pageArgs(req: Request): { skip: number; take: number } {
  const sp = new URL(req.url).searchParams;
  const page = Math.max(1, Number.parseInt(sp.get("page") ?? "1", 10) || 1);
  const take = Math.min(200, Math.max(1, Number.parseInt(sp.get("limit") ?? "50", 10) || 50));
  return { skip: (page - 1) * take, take };
}
