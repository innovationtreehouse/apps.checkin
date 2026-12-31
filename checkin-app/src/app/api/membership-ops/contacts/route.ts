import { NextResponse } from "next/server";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import prisma from "@/lib/prisma";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { withAuth } from "@/lib/auth";
import { createParticipantWithHousehold } from "@/lib/auth-options";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { normalizeEmail } from "@/lib/prismaEmailNormalize";
import { logBackendError } from "@/lib/logger";
import { apiError } from "@/lib/api-response";
import { personActor, recordAudit } from "@/lib/auditActor";
import { orgToday } from "@/lib/appSettings";
import { acceptedAgeToCome, AGE_REQUIRED_REFUSAL, normalizeAdultDob } from "@/lib/person/adultDob";
import { peopleNamed } from "@/lib/person/sameName";
import { isYouth, parseDateOnly } from "@/lib/time";

const CONTACT_YOUTH_REFUSAL = "A contact leads a household of their own, so they must be 18 or over. Add someone younger to their family's household instead.";

// Email-only contact creation for Board + Operations; do NOT add 'isSysadmin'.
export const POST = withAuth({ roles: ['isBoardMember', 'isOperations'] }, async (req, auth) => {
    try {
        const { name, email, dob, over25, ageToCome, acknowledgeSameName } = await req.json();

        if (!name || typeof name !== 'string' || !name.trim()) return apiError("Name is required", 400);
        if (!email || !isValidEmail(email)) return apiError("A valid email is required", 400);
        // A contact leads their own household, so only the adult group is offered here.
        const adultToCome = dob || over25 ? null : acceptedAgeToCome(ageToCome, ["ADULT"]);
        if (!dob && !over25 && !adultToCome) {
            return NextResponse.json({ error: AGE_REQUIRED_REFUSAL, fields: ["dob"] }, { status: 400 });
        }
        const birthDate = dob ? parseDateOnly(String(dob)) : null;
        if (birthDate && isNaN(birthDate.getTime())) {
            return NextResponse.json({ error: "Enter the date of birth as a date.", fields: ["dob"] }, { status: 400 });
        }
        const today = await orgToday();
        if (birthDate && isYouth(birthDate, today)) {
            return NextResponse.json({ error: CONTACT_YOUTH_REFUSAL, fields: ["dob"] }, { status: 400 });
        }
        const age = adultToCome ? { ageToCome: adultToCome } : normalizeAdultDob(birthDate, today, !!over25);

        // Dup check MUST normalize the key the same way the write extension lowercases
        // (prismaEmailNormalize.ts) — else a case-variant misses here and 500s on the
        // @unique constraint instead of returning this owner-named 409.
        const existing = await prisma.person.findUnique({
            where: { email: normalizeEmail(email) },
            select: { name: true },
        });
        // Deliberate, not a leak: every caller role here (board + operations) is
        // already trusted with a people/search view that includes name+email —
        // board sees the full directory, and ops's stripped view (no background-check
        // dates, no membership/finance standing) still surfaces name+email for every
        // record. The 409 reveals nothing either caller couldn't already query.
        // Flagged for future audits — do not redact.
        if (existing) {
            return NextResponse.json(
                { error: `This email already belongs to ${existing.name ?? 'an existing account'}`, fields: ["email"] },
                { status: 409 },
            );
        }

        // Every caller's people search already shows these people's ids, emails and households.
        const sameName = acknowledgeSameName === true ? [] : await peopleNamed(prisma, name);
        if (sameName.length > 0) {
            const who = sameName.map((p) => `${p.name} (${[`#${p.id}`, p.email, p.household?.name].filter(Boolean).join(", ")})`).join("; ");
            return NextResponse.json({ error: `Already on file with this name: ${who}. Add a new person only if this is someone else.`, code: SAME_NAME_CODE }, { status: 409 });
        }

        const person = await prisma.$transaction(async (tx) => {
            const actor = personActor(auth.user.id);
            const person = await createParticipantWithHousehold({ name: name.trim(), email, ...age }, { actor, cause: "contact_add" }, tx);
            await recordAudit(tx, actor, {
                action: "CREATE",
                tableName: "Person",
                affectedEntityId: person.id,
                secondaryAffectedEntity: person.householdId,
                newData: { name: person.name, email: person.email, ...(adultToCome && { ageToCome: adultToCome }) },
            });
            return person;
        });

        // Re-fetch with household (+ its members) included so the client's
        // optimistic prepend can render immediately, without a full-list refetch.
        // The client's HouseholdRef type requires householdMembers — a bare
        // `include: { household: true }` returns household scalars only and
        // TypeErrors the Assign-household render path on the new row.
        const participant = await prisma.person.findUnique({
            where: { id: person.id },
            // Operations is not in the tier of the date of birth or age group, so the row goes back without them.
            omit: { dateOfBirth: true, ageToCome: true },
            include: { household: { include: { householdMembers: { select: { id: true, name: true, email: true } } } } },
        });

        return NextResponse.json({ success: true, participant });
    } catch (error) {
        // The dup check above is TOCTOU-racy (two concurrent creates for the same
        // email can both pass it); the @unique constraint is the real guard, so a
        // P2002 here gets the same owner-named-style 409 as the pre-check catch,
        // not a generic 500.
        if (isPrismaError(error, "P2002")) {
            return NextResponse.json(
                { error: "This email already belongs to an existing account", fields: ["email"] },
                { status: 409 },
            );
        }
        await logBackendError(error, "POST /api/membership-ops/contacts");
        return apiError("Failed to create contact", 500);
    }
});
