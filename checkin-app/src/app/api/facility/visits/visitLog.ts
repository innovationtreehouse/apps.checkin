import type { Prisma } from "@/generated/prisma/client";
import { resolveDisplayTimezone } from "@/lib/appSettings";
import { dayStartIn, parseDateOnly } from "@/lib/time";
import { LIVE_VISIT } from "@/lib/visit/filters";
import { badRequest } from "@/security/handler";

export const PAGE_SIZE = 50;

/** Keeps the row offset inside what Postgres accepts; no log is this long. */
const MAX_PAGE = 1_000_000;
const MAX_SEARCH = 200;
const MAX_ID = 2_147_483_647;

const SORTS = ["id", "participant", "event", "arrivedAt", "departedAt", "deletedAt"] as const;
const SORT_DIRS = ["asc", "desc"] as const;

/** Which visits the log lists: live ones, those a standing close ended, or live and removed together. */
export type VisitLogView = "live" | "closedOut" | "withRemoved";

function flag(sp: URLSearchParams, name: string): boolean {
    const value = sp.get(name);
    if (value === null || value === "false") return false;
    if (value === "true") return true;
    throw badRequest(`${name} must be true or false.`);
}

function choice<T extends string>(sp: URLSearchParams, name: string, choices: readonly T[], fallback: T): T {
    const value = sp.get(name);
    if (value === null) return fallback;
    const known = choices.find((c) => c === value);
    if (!known) throw badRequest(`${name} must be one of: ${choices.join(", ")}.`);
    return known;
}

/** The instant the named "yyyy-mm-dd" day begins in `timeZone`, `daysLater` days on. */
function dayStart(sp: URLSearchParams, name: string, timeZone: string, daysLater = 0): Date | undefined {
    const value = sp.get(name);
    if (!value) return undefined;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseDateOnly(value) : null;
    if (!day || Number.isNaN(day.getTime())) throw badRequest(`Invalid ${name} date.`);
    day.setUTCDate(day.getUTCDate() + daysLater);
    const start = day.getUTCFullYear() > 9999 ? null : dayStartIn(day, timeZone);
    if (!start || Number.isNaN(start.getTime())) throw badRequest(`Invalid ${name} date.`);
    return start;
}

/** The row id a link names, such as one visit or one person. */
function rowId(sp: URLSearchParams, name: string): number | undefined {
    const value = sp.get(name);
    if (!value) return undefined;
    const id = /^\d+$/.test(value) ? Number(value) : 0;
    if (id < 1 || id > MAX_ID) throw badRequest(`Invalid ${name} id.`);
    return id;
}

function searchWhere(q: string): Prisma.VisitWhereInput[] {
    const contains = { contains: q, mode: "insensitive" } as const;
    const id = /^\d+$/.test(q) ? Number(q) : 0;
    return [
        { person: { name: contains } },
        { person: { email: contains } },
        { event: { name: contains } },
        ...(id > 0 && id <= MAX_ID ? [{ id }] : []),
        // The log shows a visit with no event as "Open Facility".
        ...("open facility".includes(q.toLowerCase()) ? [{ associatedEventId: null }] : []),
    ];
}

const VIEW_WHERE: Record<VisitLogView, Prisma.VisitWhereInput> = {
    live: LIVE_VISIT,
    closedOut: { ...LIVE_VISIT, departedVia: { in: ["FACILITY_CLOSE", "AUTO_CLOSE"] }, facilityCloseId: { not: null } },
    withRemoved: {},
};

/** The view and filters the log and its count share, so the page total matches the rows. */
export async function visitLogFilter(sp: URLSearchParams): Promise<{ view: VisitLogView; where: Prisma.VisitWhereInput }> {
    const closedOut = flag(sp, "closedOut");
    const removed = flag(sp, "removed");
    const view = closedOut ? "closedOut" : removed ? "withRemoved" : "live";

    const q = sp.get("q")?.trim() ?? "";
    if (q.length > MAX_SEARCH || q.includes("\0")) throw badRequest("Invalid search.");

    const id = rowId(sp, "visit");
    const personId = rowId(sp, "person");

    const timeZone = await resolveDisplayTimezone();
    const gte = dayStart(sp, "from", timeZone);
    const lt = dayStart(sp, "to", timeZone, 1);

    return {
        view,
        where: {
            ...VIEW_WHERE[view],
            ...(id ? { id } : {}),
            ...(personId ? { personId } : {}),
            ...(gte || lt ? { arrivedAt: { gte, lt } } : {}),
            ...(q ? { OR: searchWhere(q) } : {}),
        },
    };
}

/** Ends on the id, so visits tied on the sort column keep one order across pages. */
function orderBy(view: VisitLogView, sp: URLSearchParams): Prisma.VisitOrderByWithRelationInput[] {
    const sortBy = choice(sp, "sortBy", SORTS, "arrivedAt");
    const dir = choice(sp, "sortDir", SORT_DIRS, "desc");
    if (view === "closedOut") return [{ facilityCloseId: "desc" }, { arrivedAt: "desc" }, { id: "desc" }];
    switch (sortBy) {
        case "id": return [{ id: dir }];
        case "participant": return [{ person: { name: dir } }, { id: dir }];
        case "event": return [{ event: { name: dir } }, { id: dir }];
        case "arrivedAt": return [{ arrivedAt: dir }, { id: dir }];
        case "departedAt": return [{ departedAt: { sort: dir, nulls: dir === "asc" ? "first" : "last" } }, { id: dir }];
        case "deletedAt": return [{ deletedAt: { sort: dir, nulls: "last" } }, { id: dir }];
    }
}

/** One page of the log's order and offset. A missing or malformed `page` is page 1; one past the end is empty. */
export function visitLogPage(view: VisitLogView, sp: URLSearchParams) {
    const page = Number(sp.get("page"));
    return {
        orderBy: orderBy(view, sp),
        skip: Number.isInteger(page) && page >= 1 ? (Math.min(page, MAX_PAGE) - 1) * PAGE_SIZE : 0,
        take: PAGE_SIZE,
    };
}
