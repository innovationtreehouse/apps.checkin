/**
 * Mount a component library's route factory under checkin's handler() or fileHandler().
 *
 * Both render an error's status only when it is `instanceof` their own ApiResponseError,
 * so a library's expected failure is translated here, in the route's module graph. The kit
 * recognises it by brand, since the instrumentation chunk loads its own copy of the library.
 */
import { toHttpError } from "@checkin/component-kit";
import { logBackendError } from "@/lib/logger";
import { ApiResponseError } from "@/security/handler";

/** The library failure as checkin's API error, or the error untouched for an opaque 500. */
export function toApiResponseError(err: unknown): unknown {
  const http = toHttpError(err);
  return http ? new ApiResponseError(http.status, http.message, http.code, http.fields) : err;
}

/**
 * What a library's 500 came from, for the error log: the class and code or status of its cause.
 * Never a message, which can quote the record being saved.
 */
export function faultSummary(err: unknown): string {
  const source = err instanceof Error && err.cause !== undefined ? err.cause : err;
  if (!(source instanceof Error)) return "a thrown value that is not an error";
  const code = "code" in source && typeof source.code === "string" ? source.code : null;
  const status = "status" in source && typeof source.status === "number" ? String(source.status) : null;
  return [source.name, code ?? status].filter(Boolean).join(" ");
}

/**
 * The wrappers log only what they answer with an opaque 500. A library's own 500 renders as an
 * expected refusal, so it is logged here, under the same method and path.
 */
export function componentRoute<C extends { req: Request }, R>(factory: (ctx: C) => Promise<R>): (ctx: C) => Promise<R> {
  return async (ctx) => {
    try {
      return await factory(ctx);
    } catch (err) {
      const rendered = toApiResponseError(err);
      if (rendered instanceof ApiResponseError && rendered.status === 500) {
        await logBackendError(`The library answered 500: ${faultSummary(err)}`, `${ctx.req.method} ${new URL(ctx.req.url).pathname}`);
      }
      throw rendered;
    }
  };
}
