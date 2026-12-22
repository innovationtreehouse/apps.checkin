import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { apiError } from "@/lib/api-response";
import { isComponentHttpError, parseId } from "@checkin/component-kit";
import { isMembershipFeeSettled } from "@/lib/orgMembership";
import { getsMemberPrice } from "@/lib/programs/memberPrice";
import { mintMemberDiscountCode } from "@/lib/shopify/discounts";
import { checkoutVariantId } from "@/lib/programs/variants";
import { fromWhere } from "@/lib/programs/enrollmentState";
import { householdLeadship, householdLeadsWhere } from "@/lib/household/leads";
import { ageBand, isKnownAdult } from "@/lib/programAge";
import { orgToday } from "@/lib/appSettings";
import { PROGRAM_ENDED_PAYMENT, signCheckout } from "@/lib/programs/checkoutSignature";
import { householdMayEnrol, NO_EMERGENCY_CONTACT_TO_ENROL } from "@/lib/emergencyContacts/service";

// Server-minted, single-use member discount code for a single-pool program's
// checkout link (see mintMemberDiscountCode in lib/shopify/discounts.ts), bound to the
// caller's household. Recomputes membership from the session server-side — never
// trusts a client-supplied "I'm a member" flag for a pricing decision.
//
// Only a household lead who is a known adult pays for the household (a youth is
// enrolled by their lead), so anyone else is refused with a 403.
// An ended program is refused with a 400: the Board settles its unpaid claims by hand.
// One order pays for one household: `personIds` (the children in this
// checkout) must all be in the caller's household, or the checkout is refused
// with a 400. Otherwise always 200s with the checkout `signature` the link must
// carry, and { code: null } when a discount doesn't apply (not a member / legacy
// program / no unpaid claim / mint failure) — an undiscounted checkout link.
export const POST = withAuth({}, async (req, auth, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    let programId: number;
    try {
        programId = parseId(id, "program ID");
    } catch (error) {
        if (isComponentHttpError(error)) return apiError(error.message, error.status);
        throw error;
    }

    const body: unknown = await req.json().catch(() => null);
    const raw = body && typeof body === "object" && "personIds" in body ? body.personIds : null;
    const ids = Array.isArray(raw) ? raw.filter((n): n is number => Number.isInteger(n)) : [];
    if (!Array.isArray(raw) || ids.length === 0 || ids.length !== raw.length) {
        return apiError("personIds is required", 400);
    }
    const personIds = [...new Set(ids)];

    const program = await prisma.program.findUnique({ where: { id: programId } });
    if (!program) return apiError("Program not found", 404);
    if (program.phase === "FINISHED") return apiError(PROGRAM_ENDED_PAYMENT, 400);

    const caller = await householdLeadship(auth.user.id);
    if (!caller?.isLead) return apiError("Only a household lead can pay for the household.", 403);
    // Paying takes on the places' payment, so the same known-adult rule as enrolling applies.
    const leadAge = await prisma.person.findFirst({
        where: { id: auth.user.id, ...householdLeadsWhere(caller.householdId) },
        select: { dateOfBirth: true, isDeclaredAdult: true, ageToCome: true },
    });
    const today = await orgToday();
    if (!leadAge || !isKnownAdult(leadAge, today)) {
        return apiError(leadAge && ageBand(leadAge, today) === "youth"
            ? "A household lead under 18 can't enroll a participant."
            : "Add your date of birth (or confirm you are over 25) before enrolling someone.", 403);
    }
    if (!(await householdMayEnrol(prisma, caller.householdId))) return apiError(NO_EMERGENCY_CONTACT_TO_ENROL, 400);
    const enrollees = await prisma.person.findMany({ where: { id: { in: personIds } }, select: { householdId: true } });
    if (enrollees.length !== personIds.length || enrollees.some((e) => e.householdId !== caller.householdId)) {
        return apiError("Everyone in one checkout must be from your household. Pay for each household separately.", 400);
    }
    const signature = signCheckout(programId, personIds, caller.householdId);

    // The discount is the gap between the two prices, so both must be known.
    const variantId = checkoutVariantId(program);
    if (!variantId || program.orgMemberPriceCents == null || program.nonOrgMemberPriceCents == null) {
        return NextResponse.json({ code: null, signature });
    }

    // The membership fee is settled, not "is a member": a household that has paid and is waiting on
    // background clearance pays the member rate too.
    const isMemberNow = await isMembershipFeeSettled(auth.user.id);
    if (!isMemberNow) return NextResponse.json({ code: null, signature });

    // A settled membership fee doesn't necessarily cover the program's WHOLE run — a
    // not-yet-renewed household is valid only through the upcoming membership-year
    // boundary, so a program ending after that boundary must charge full price.
    const covers = await getsMemberPrice(program, auth.user.id);
    if (!covers) return NextResponse.json({ code: null, signature, reason: "membership_ends_before_program" });

    const amountOffCents = program.nonOrgMemberPriceCents - program.orgMemberPriceCents;
    if (amountOffCents <= 0) return NextResponse.json({ code: null, signature });

    // A code is minted only for a checkout that pays for real unpaid claims.
    const unpaid = await prisma.programParticipant.count({
        where: { programId, personId: { in: personIds }, ...fromWhere("PENDING_UNPAID") },
    });
    if (unpaid !== personIds.length) return NextResponse.json({ code: null, signature });

    const code = await mintMemberDiscountCode(program, caller.householdId, amountOffCents);
    return NextResponse.json({ code, signature });
});
