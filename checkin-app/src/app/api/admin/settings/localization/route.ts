import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { APP_SETTINGS_DEFAULTS } from "@/lib/appSettings";
import { apiError } from "@/lib/api-response";
import { handler } from "@/security/handler";
import { personActor, recordAudit } from "@/lib/auditActor";

export const dynamic = "force-dynamic";

/** GET /api/admin/settings/localization — app-wide localization singleton (the defaults while no row exists).
 *  Registry-governed: admission anyRole [isSysadmin]; envelope 'settings'.
 *  AppSettings is wholly public-tier; the gate is about admin surfaces. */
export const GET = handler('GET /api/admin/settings/localization', async () => {
    const settings = (await prisma.appSettings.findUnique({ where: { id: 1 } })) ?? { ...APP_SETTINGS_DEFAULTS, updatedAt: new Date() };
    return { AppSettings: settings };
});

/**
 * PUT /api/admin/settings/localization — update localization settings.
 * Body may include: timezone (IANA), locale (BCP-47). Each is validated against the
 * runtime's Intl tables; an invalid value rejects the whole update (400) so the
 * previous value survives rather than being overwritten with garbage.
 */
export const PUT = withAuth({ roles: ["isSysadmin"] }, async (req, auth) => {
    let body: { timezone?: string; locale?: string };
    try {
        body = await req.json();
    } catch {
        return apiError("Invalid JSON", 400);
    }

    const data: Pick<Prisma.AppSettingsUncheckedCreateInput, "timezone" | "locale"> = {};
    if (body.timezone !== undefined) {
        const tz = body.timezone.trim();
        if (!Intl.supportedValuesOf("timeZone").includes(tz)) {
            return apiError("timezone must be a valid IANA timezone", 400);
        }
        data.timezone = tz;
    }
    if (body.locale !== undefined) {
        const loc = body.locale.trim();
        let canonical: string | undefined;
        try {
            canonical = Intl.getCanonicalLocales(loc)[0];
        } catch {
            // A malformed locale throws and has no canonical form.
        }
        if (canonical !== loc) {
            return apiError("locale must be a valid BCP-47 locale", 400);
        }
        data.locale = loc;
    }

    const settings = await prisma.$transaction(async (tx) => {
        const saved = await tx.appSettings.upsert({
            where: { id: 1 },
            create: { id: 1, ...data },
            update: data,
        });
        await recordAudit(tx, personActor(auth.user.id), {
            action: "EDIT",
            tableName: "AppSettings",
            affectedEntityId: 1,
            newData: data,
        });
        return saved;
    });

    return NextResponse.json({ settings });
});
