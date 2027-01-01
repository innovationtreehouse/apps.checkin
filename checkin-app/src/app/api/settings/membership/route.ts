import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { orgToday } from "@/lib/appSettings";
import { BOARD_SETTINGS_DEFAULTS } from "@/lib/boardSettings";
import { apiError } from "@/lib/api-response";
import { config } from "@/lib/config";
import { handler } from "@/security/handler";
import { isLibraryKey, type LibraryKey } from "@/lib/libraryRelease";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { variantSlotYears } from "@/lib/programYear";
import { parseDateOnly } from "@/lib/time";
import { closeProgramStore, openProgramStore, storeSwitchRefusalMessage } from "@/lib/programs/storeSwitch";
import { settleApplicationsAwaitingCheck } from "@/lib/membership/settleHouseholdBg";
import { refreshAllCheckGates } from "@/lib/membership/checkGate";
import { recheckMonthsError } from "@/lib/membership/bgRecheckPolicy";

export const dynamic = "force-dynamic";

/** GET /api/settings/membership — board settings singleton (the defaults while no row exists).
 *  Registry-governed: admission anyRole sysadmin/board; envelope 'settings'.
 *  Full row plus the variant rows for the year in progress and the coming year
 *  (incl. internal-tier Shopify ids) — covered by the admin band. */
export const GET = handler('GET /api/settings/membership', async () => {
    const settings = (await prisma.boardSettings.findUnique({ where: { id: 1 } })) ?? { ...BOARD_SETTINGS_DEFAULTS, updatedAt: new Date() };
    const boundary = settings.orgMembershipYearBoundary;
    const variants = boundary
        ? await prisma.membershipYearVariant.findMany({ where: { membershipYear: { in: variantSlotYears(boundary, await orgToday()) } } })
        : [];
    return { BoardSettings: settings, MembershipYearVariant: variants };
});

type YearVariantWrite = { membershipYear: number; shopifyVariantId: string; productUrl: string | null };

/** The rows a save may write: a numeric variant for a year the settings page shows, or an error message. */
function parseYearVariants(raw: unknown, boundary: Date | null | undefined, today: Date): YearVariantWrite[] | string {
    if (!boundary) return "Set the membership-year boundary before entering a year's variant";
    if (!Array.isArray(raw)) return "membershipYearVariants must be a list";
    const years: number[] = variantSlotYears(boundary, today);
    const rows: YearVariantWrite[] = [];
    for (const entry of raw as ({ membershipYear?: unknown; shopifyVariantId?: unknown; productUrl?: unknown } | null)[]) {
        const { membershipYear, shopifyVariantId, productUrl } = entry ?? {};
        if (typeof membershipYear !== "number" || !years.includes(membershipYear)) return "membershipYear must be the year in progress or the coming year";
        const variantId = typeof shopifyVariantId === "string" ? shopifyVariantId.trim() : "";
        if (!/^\d+$/.test(variantId)) return "shopifyVariantId must be a numeric Shopify variant ID";
        rows.push({ membershipYear, shopifyVariantId: variantId, productUrl: typeof productUrl === "string" ? productUrl.trim() || null : null });
    }
    return rows;
}

/**
 * PUT /api/settings/membership — update board settings.
 * Body may include: standardMembershipFeeCents, volunteerMembershipFeeCents, orgMembershipYearBoundary (ISO|null),
 * volunteerFamilyDiscountCode (string|null),
 * bgRecheckMonths (a whole number above 0; any other value is a 400 with nothing saved, so a set window can't be cleared),
 * perYearVariantClient (true — required; any other body is refused with nothing changed),
 * membershipYearVariants ([{ membershipYear, shopifyVariantId, productUrl }] — replaced by year; 409 when
 * another year already holds the variant, and nothing in the save is kept),
 * releaseLibrary ({ library: LibraryKey, released: boolean } — board members only; the nav's UI-only
 * release gate, merged into the stored list in one statement so concurrent toggles don't clobber).
 * programStore ("close" | "open" — board members only, sent alone): closes or reopens the store to
 * program seats (lib/programs/storeSwitch.ts); a refusal is a 409 naming what to fix first.
 * Membership fees must be finite and >= 0; an invalid value rejects the whole update (400) so the
 * previous value survives rather than silently collapsing to zero. (The Averity consent
 * link is an env var, not a board setting. Email sender identity lives in /api/settings/email.)
 *
 * A field this environment has no use for is NOT a user-validation failure: it is dropped, not
 * rejected, so it can't 400 the whole batch. Only genuinely malformed user values fail the save.
 */
export const PUT = withAuth({ roles: ["isSysadmin", "isBoardMember"] }, async (req, auth) => {
    let body: {
        standardMembershipFeeCents?: number;
        volunteerMembershipFeeCents?: number;
        orgMembershipYearBoundary?: string | null;
        volunteerFamilyDiscountCode?: string | null;
        bgRecheckMonths?: unknown;
        devSigningTarget?: string | null;
        releasedLibraries?: unknown;
        releaseLibrary?: { library?: unknown; released?: unknown } | null;
        membershipYearVariants?: unknown;
        perYearVariantClient?: unknown;
        programStore?: unknown;
    };
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }
    if (body.programStore !== undefined) {
        if (!auth.user.isBoardMember) return apiError("Only board members can close or reopen the store to program seats", 403);
        if (body.programStore !== "close" && body.programStore !== "open") return apiError("programStore must be 'close' or 'open'", 400);
        const result = body.programStore === "close" ? await closeProgramStore(auth.user.id) : await openProgramStore(auth.user.id);
        if ("refused" in result) return apiError(storeSwitchRefusalMessage(result), 409, result);
        return NextResponse.json({ programStore: result });
    }
    // A page without this marker cannot read the GET response, so its form holds defaults, not the stored settings.
    if (body.perYearVariantClient !== true) return apiError("This page is out of date. Reload the page and try again.", 400);

    const data: Prisma.BoardSettingsUncheckedCreateInput = {};
    const invalidFee = (v: number) => !Number.isFinite(v) || v < 0;
    if (body.standardMembershipFeeCents !== undefined) {
        if (invalidFee(body.standardMembershipFeeCents)) return apiError("standardMembershipFeeCents must be a number >= 0", 400);
        data.standardMembershipFeeCents = Math.round(body.standardMembershipFeeCents);
    }
    if (body.volunteerMembershipFeeCents !== undefined) {
        if (invalidFee(body.volunteerMembershipFeeCents)) return apiError("volunteerMembershipFeeCents must be a number >= 0", 400);
        data.volunteerMembershipFeeCents = Math.round(body.volunteerMembershipFeeCents);
    }
    if (body.orgMembershipYearBoundary !== undefined) {
        const boundary = parseDateOnly(body.orgMembershipYearBoundary);
        if (boundary && Number.isNaN(boundary.getTime())) return apiError("orgMembershipYearBoundary must be a real date, or null", 400);
        data.orgMembershipYearBoundary = boundary;
    }
    if (body.volunteerFamilyDiscountCode !== undefined) {
        data.volunteerFamilyDiscountCode = body.volunteerFamilyDiscountCode?.trim() || null;
    }
    if (body.bgRecheckMonths !== undefined) {
        const monthsError = recheckMonthsError(body.bgRecheckMonths);
        if (monthsError) return apiError(monthsError, 400);
        data.bgRecheckMonths = Number(body.bgRecheckMonths);
    }
    // Dev-instance-only knob (signing target radio). Off-dev the whole form still
    // POSTs it, so we IGNORE it rather than 400 — writing it never happens, so prod's
    // DB can never hold a value, and the read side (signingMockActive) fuses regardless.
    // Only on dev do we validate + persist.
    if (body.devSigningTarget !== undefined && config.checkinEnv() === "dev") {
        if (body.devSigningTarget !== null && body.devSigningTarget !== "zoho" && body.devSigningTarget !== "debug") {
            return apiError("devSigningTarget must be 'zoho', 'debug', or null", 400);
        }
        data.devSigningTarget = body.devSigningTarget;
    }

    if (body.releasedLibraries !== undefined) {
        return apiError("releasedLibraries is not writable; send releaseLibrary { library, released }", 400);
    }
    let release: { library: LibraryKey; released: boolean } | null = null;
    if (body.releaseLibrary !== undefined) {
        if (!auth.user.isBoardMember) return apiError("Only board members can release libraries", 403);
        const { library, released } = body.releaseLibrary ?? {};
        if (!isLibraryKey(library) || typeof released !== "boolean") {
            return apiError("releaseLibrary must be { library: <library key>, released: boolean }", 400);
        }
        release = { library, released };
    }

    let yearVariants: YearVariantWrite[] = [];
    if (body.membershipYearVariants !== undefined) {
        const stored = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
        const parsed = parseYearVariants(body.membershipYearVariants, stored?.orgMembershipYearBoundary, await orgToday());
        if (typeof parsed === "string") return apiError(parsed, 400);
        yearVariants = parsed;
    }

    const save = prisma.$transaction(async (tx) => {
        const before = await tx.boardSettings.findUnique({ where: { id: 1 }, select: { bgRecheckMonths: true, orgMembershipYearBoundary: true } });
        await tx.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, ...data },
            update: data,
        });
        // Delete first so two slots can swap variants without colliding on the unique index.
        await tx.membershipYearVariant.deleteMany({ where: { membershipYear: { in: yearVariants.map((v) => v.membershipYear) } } });
        await tx.membershipYearVariant.createMany({ data: yearVariants });
        if (release) {
            await tx.$executeRaw`UPDATE "BoardSettings" SET "releasedLibraries" =
                CASE WHEN ${release.released} THEN array_append(array_remove("releasedLibraries", ${release.library}), ${release.library})
                ELSE array_remove("releasedLibraries", ${release.library}) END
                WHERE id = 1`;
        }
        await tx.auditLog.create({
            data: {
                actorId: auth.user.id,
                action: "EDIT",
                tableName: "BoardSettings",
                affectedEntityId: 1,
                // data holds a Date (orgMembershipYearBoundary); clone to a JSON-safe object.
                newData: JSON.parse(JSON.stringify({
                    ...data,
                    ...(release ? { releaseLibrary: release } : {}),
                    ...(yearVariants.length ? { membershipYearVariants: yearVariants } : {}),
                })),
            },
        });
        const settings = await tx.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
        return { settings, checkYardstickChanged: before?.bgRecheckMonths !== settings.bgRecheckMonths || before?.orgMembershipYearBoundary?.getTime() !== settings.orgMembershipYearBoundary?.getTime() };
    });

    try {
        const { settings, checkYardstickChanged } = await save;
        // The recheck window and the year boundary decide whose check is current, so every waiting application is settled again.
        if (checkYardstickChanged) {
            await refreshAllCheckGates();
            await settleApplicationsAwaitingCheck("a Board settings change");
        }
        return NextResponse.json({ settings });
    } catch (err) {
        if (isPrismaError(err, "P2002")) return apiError("Another membership year already holds that variant", 409);
        throw err;
    }
});
