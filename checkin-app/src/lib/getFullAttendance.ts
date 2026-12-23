import prisma from "@/lib/prisma";
import { VALID_CONTACT_WHERE } from "@/lib/emergencyContacts/valid";
import { isYouthPerson } from "@/lib/programAge";
import { orgToday } from "@/lib/appSettings";
import { LIVE_KEYHOLDER, LIVE_VISIT } from "@/lib/visit/filters";
import { MIN_SUPERVISING_ADULTS, supervisingAdultCount, supervisingAdultVisits, uncoveredYouth } from "@/lib/supervision";
import { invalidateKioskCertificationsCache } from "@/lib/getKioskCertifications";
import { invalidatableCache } from "@/lib/invalidatableCache";
import { onRosterChanged } from "@/lib/rosterChanged";
import { getKioskDisplayNames } from "@/lib/kiosk-names";
import { LATE_CLOSE_SKEW_MS } from "@/lib/visitTimes";

/**
 * Current-attendance feed.
 *
 * Two payload shapes, chosen by caller type:
 *
 * - Default (a signed-in privileged human — keyholder/board/sysadmin): the full
 *   roster including `dateOfBirth`, `phone` and the household's emergency
 *   contacts. That is the deliberate pickup/safety grant behind the keyholder
 *   view (`registry.ts` grants `keyholders:personal`), rendered by the
 *   emergency-contact modal on /attendance/current.
 *
 * - `{ kiosk: true }` (a signature-verified kiosk): a display-only roster —
 *   id, kiosk label, isKeyholder, isYouth, arrival time and the program badge.
 *   The label is resolved here (getKioskDisplayNames: nickname, else first name,
 *   a last name shortened to at most two letters, only to tell two apart), so
 *   no whole last name reaches the device.
 *   The kiosk is an UNATTENDED device in a public room, and it forwards whatever
 *   it receives into an iframe with a wildcard postMessage origin
 *   (`client/client.py`), so no `personal`/`pii` field may reach it. It renders
 *   none of them: phone and the emergency-contact modal are both gated on
 *   `!isKioskMode` in /attendance/current/page.tsx. Emergency contacts aren't
 *   even fetched on this path. Same minimization as the sibling kiosk
 *   certifications grid.
 *
 * `counts`/`safety` are identical either way — they are aggregates.
 *
 * `safety.facilityOpen` is the one answer to "is the building open": a keyholder
 * is present. Never infer it from `counts.total` — a kiosk badge checks in with
 * no keyholder present, so people can be inside a closed building. Each row's
 * `noKeyholder` marks such a visit (see {@link visitHadNoKeyholder}).
 *
 * Per-process cache (see {@link invalidatableCache}): a GET hits the DB on a cold
 * miss, or after 60s while anyone is present. Writes that change the roster or a
 * present person's fields call `invalidateAttendanceCache` after commit, or
 * `rosterChanged` from code that may not import attendance. One ECS task; a
 * scale-to-zero relaunch starts empty.
 */
const occupied = (p: Awaited<ReturnType<typeof computeFullAttendance>>) => p.counts.total > 0;
const kioskCache = invalidatableCache(() => computeFullAttendance(true), occupied);
const fullCache = invalidatableCache(() => computeFullAttendance(false), occupied);

export function invalidateAttendanceCache(): void {
    kioskCache.invalidate();
    fullCache.invalidate();
    // Present-limited cert grid is occupancy; a check-in/out must refresh it too.
    invalidateKioskCertificationsCache();
}
onRosterChanged(invalidateAttendanceCache);

export async function getFullAttendance(opts: { kiosk?: boolean } = {}) {
    return (opts.kiosk === true ? kioskCache : fullCache).get();
}

/** A keyholder arriving this soon after someone else still covers them. */
export const NO_KEYHOLDER_GRACE_MS = 10 * 60_000;

type Span = { arrivedAt: Date; departedAt: Date | null };

/**
 * A non-keyholder visit is "no keyholder" when no keyholder was in the building
 * at any moment from its arrival to {@link NO_KEYHOLDER_GRACE_MS} after it.
 * Derived from the visit record, so a keyholder visit added, edited or removed
 * later re-decides the mark.
 */
export function visitHadNoKeyholder(arrivedAt: Date, keyholderVisits: Span[]): boolean {
    const until = arrivedAt.getTime() + NO_KEYHOLDER_GRACE_MS;
    return !keyholderVisits.some(k =>
        k.arrivedAt.getTime() <= until && (k.departedAt === null || k.departedAt >= arrivedAt));
}

async function computeFullAttendance(kiosk: boolean) {
    const activeVisits = await prisma.visit.findMany({
        where: { departedAt: null, deletedAt: null },
        include: {
            person: {
                select: {
                    id: true,
                    // email is read only to resolve the name fallback below and never
                    // leaves this function — same pattern as the certifications
                    // grid. googleId/isSysadmin aren't rendered anywhere downstream.
                    email: true,
                    name: true,
                    // Worn on the badge and shown on the kiosk in place of the first
                    // name; 'public' tier, same as name.
                    nickname: true,
                    isKeyholder: true,
                    // dateOfBirth is read on both paths (it computes isYouth / the
                    // counts) but only SHIPS on the privileged path.
                    dateOfBirth: true,
                    // Adults 26+ have their DoB deliberately stripped and
                    // carry this flag instead — the safety calc must honor it.
                    isDeclaredAdult: true,
                    ageToCome: true,
                    householdId: true,
                    phone: true,
                    household: kiosk ? false : {
                        select: {
                            id: true,
                            // Only valid (non-member, complete) contacts, primary first.
                            emergencyContacts: {
                                where: VALID_CONTACT_WHERE,
                                orderBy: [{ priority: "asc" }, { id: "asc" }],
                                select: { id: true, name: true, phone: true, relationship: true },
                            },
                        }
                    }
                },
            },
            event: {
                include: {
                    program: true
                }
            }
        },
        orderBy: { arrivedAt: "desc" },
    });

    const today = await orgToday();
    // Pre-compute isYouth once per visit to avoid repeated calculations.
    // This map feeds the two-deep safety calc: a declared adult (null DoB is
    // the NORMAL state for 26+) counts as an adult; only a truly
    // unknown person — no DoB, not declared, no age group recorded — fails closed as youth,
    // never as a supervising adult.
    const youthMap = new Map<number, boolean>();
    for (const v of activeVisits) {
        youthMap.set(v.id, v.person.isDeclaredAdult
            ? false
            : isYouthPerson(v.person, today, { unknownIs: 'youth' }));
    }

    // The flag alone is not authority: only those the shared keyholder filter keeps count.
    const flagged = activeVisits.filter(v => v.person.isKeyholder).map(v => v.person.id);
    const keyholderIds = new Set(flagged.length === 0 ? [] : (await prisma.person.findMany({
        where: { id: { in: flagged }, ...LIVE_KEYHOLDER },
        select: { id: true },
    })).map(p => p.id));
    const isKeyholder = (person: { id: number }) => keyholderIds.has(person.id);

    const keyholderVisits = activeVisits.filter(v => isKeyholder(v.person));
    const youthVisits = activeVisits.filter(v => youthMap.get(v.id)!);
    const volunteerVisits = activeVisits.filter(v => !isKeyholder(v.person) && !youthMap.get(v.id));

    const counts = {
        keyholders: keyholderVisits.length,
        volunteers: volunteerVisits.length,
        youth: youthVisits.length,
        total: activeVisits.length,
    };

    const unaccompaniedYouth = uncoveredYouth(activeVisits.map(v => ({
        youth: youthMap.get(v.id)!,
        householdId: v.person.householdId,
    })));
    // Two deep is two SUPERVISING adults, not two bodies over 18 — the
    // same test the departure interrupt uses. ponytail: its own query rather than
    // widening the select above, so both surfaces run one shared rule. Asked only
    // when a youth is unaccompanied — the only case the flag can be true — so an
    // adult-only room costs this poll no extra queries, as processCheckin does.
    // Keyholder visits that could cover any present non-keyholder's arrival
    // window. Asked only when a non-keyholder is present.
    const otherArrivals = activeVisits.filter(v => !isKeyholder(v.person)).map(v => v.arrivedAt.getTime());
    const keyholderCover: Span[] = otherArrivals.length === 0 ? [] : await prisma.visit.findMany({
        where: {
            ...LIVE_VISIT,
            person: LIVE_KEYHOLDER,
            arrivedAt: { lte: new Date(Math.max(...otherArrivals) + NO_KEYHOLDER_GRACE_MS) },
            OR: [{ departedAt: null }, { departedAt: { gte: new Date(Math.min(...otherArrivals)) } }],
        },
        select: { arrivedAt: true, departedAt: true },
    });
    const noKeyholder = (keyholder: boolean, arrivedAt: Date) =>
        !keyholder && visitHadNoKeyholder(arrivedAt, keyholderCover);

    // A keyholder check-in scanned by the latest close but delivered after it
    // ran is one that close should have ended, so it does not reopen the
    // building. Its scan time is before the close ran; a live arrival after the
    // close is stamped after it, and reopens.
    const lastClose = keyholderVisits.length === 0 ? null : await prisma.facilityClose.findFirst({
        where: { executedAt: { not: null } },
        orderBy: { closedAt: "desc" },
        select: { closedAt: true, executedAt: true },
    });
    const opensBuilding = (arrivedAt: Date) =>
        !lastClose
        || arrivedAt.getTime() > lastClose.closedAt.getTime() + LATE_CLOSE_SKEW_MS
        || arrivedAt >= lastClose.executedAt!;

    const safety = {
        facilityOpen: keyholderVisits.some(v => opensBuilding(v.arrivedAt)),
        isLastKeyholder: keyholderVisits.length === 1,
        isTwoDeepViolation: unaccompaniedYouth.length > 0
            && supervisingAdultCount(await supervisingAdultVisits(prisma, today)) < MIN_SUPERVISING_ADULTS,
    };

    // Drop email/googleId from the wire: resolve the same name-or-email-prefix
    // fallback the UI already falls back to (`name || email.split("@")[0]`) here,
    // server-side, so `name` is always populated and the raw address never ships.
    // Strip the raw included `person` (carries email) out of the spread and re-emit
    // a sanitized DTO under the wire key `participant` (API contract).
    const kioskLabels = kiosk ? getKioskDisplayNames(activeVisits.map(v => v.person)) : null;
    const attendance = activeVisits.map(({ person, ...v }) => {
        const displayName = person.name?.trim() || person.email?.split("@")[0] || null;

        if (kioskLabels) {
            // Display-only projection — see the header comment. The visit row itself
            // is rebuilt field by field rather than spread, so nothing new added to
            // Visit/Program later leaks onto the kiosk by default.
            return {
                id: v.id,
                arrivedAt: v.arrivedAt,
                noKeyholder: noKeyholder(isKeyholder(person), v.arrivedAt),
                participant: {
                    id: person.id,
                    name: kioskLabels.get(person.id) || null,
                    isKeyholder: isKeyholder(person),
                    // The kiosk splits the board into keyholder/volunteer/youth
                    // columns. It gets the classification, not the birth date.
                    isYouth: youthMap.get(v.id)!,
                },
                event: v.event ? { program: v.event.program ? { id: v.event.program.id, name: v.event.program.name } : null } : null,
            };
        }

        return {
            ...v,
            noKeyholder: noKeyholder(isKeyholder(person), v.arrivedAt),
            participant: {
                id: person.id,
                name: displayName,
                nickname: person.nickname,
                isKeyholder: isKeyholder(person),
                isYouth: youthMap.get(v.id)!,
                dateOfBirth: person.dateOfBirth,
                householdId: person.householdId,
                phone: person.phone,
                household: person.household,
            },
        };
    });

    return { attendance, counts, safety };
}
