import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import * as mirror from "@/lib/shopifyRead/client";

/** An order's seats on one program: how many it carries, how many are spent, and how many people still wait to pay. */
export interface SeatFacts {
    seats: number;
    used: number;
    waiting: number;
}

/**
 * Why a payment problem was raised. The reconciler, the webhook and the payments page
 * all describe a problem through {@link explain}, so a row reads the same whether it
 * was explained when raised or when the page loaded.
 */
export type Cause =
    | { cause: "membership_attr_unreadable" }
    | { cause: "membership_process_missing"; processId: number }
    | { cause: "membership_several_pending"; processIds: number[] }
    | { cause: "nothing_due"; processId: number; status: string }
    | { cause: "program_attrs_unreadable" }
    | { cause: "several_programs"; programIds: number[] }
    | { cause: "no_signature" }
    | { cause: "signature_mismatch" }
    | { cause: "no_household"; personIds: number[] }
    | { cause: "flagged_from_audit" }
    | { cause: "no_program_item" }
    | { cause: "mixed_households"; households: number }
    | { cause: "seat_shortfall"; facts: SeatFacts }
    | { cause: "seat_already_paid"; facts: SeatFacts; personId: number; otherOrderId: string | null }
    | { cause: "seats_unclaimed"; facts: SeatFacts }
    | { cause: "nothing_awaiting" }
    | { cause: "no_cause_found" };

/** Causes read off the order alone: the same answer whenever they are worked out. */
const ORDER_ONLY: ReadonlySet<Cause["cause"]> = new Set(["membership_attr_unreadable", "program_attrs_unreadable", "no_signature"]);

/** True when the cause rests on the app's state, so an answer worked out later is only true as of then. */
export function dependsOnAppState(c: Cause): boolean {
    return !ORDER_ONLY.has(c.cause);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "#1038" when the mirror holds the order, else "order 5551234". */
async function orderNames(legacyIds: string[]): Promise<Map<string, string>> {
    const names = new Map(legacyIds.map((id) => [id, `order ${id}`]));
    try {
        for (const o of await mirror.ordersByLegacyIds(legacyIds)) {
            if (o.legacyId && o.name) names.set(o.legacyId, o.name);
        }
    } catch (error) {
        logger.error("Failed to read order names for a payment problem's reason:", error);
    }
    return names;
}

async function personName(personId: number): Promise<string> {
    const person = await prisma.person.findUnique({ where: { id: personId }, select: { name: true } });
    return person?.name ?? `person #${personId}`;
}

/** What is left on the order once used seats and waiting people are counted. */
function unusedSeats(f: SeatFacts): number {
    return Math.max(0, f.seats - f.used - f.waiting);
}

function seatSummary(f: SeatFacts): string {
    return `The order has ${plural(f.seats, "seat")}: ${f.used} already used, ${plural(f.waiting, "person", "people")} still waiting to pay.`;
}

/** The plain-words sentence the Board reads for a cause. */
export async function explain(c: Cause): Promise<string> {
    switch (c.cause) {
        case "membership_attr_unreadable":
            return "The order's Membership_Process_ID attribute is not a number, so it names no application.";
        case "membership_process_missing":
            return `The order names application #${c.processId}, which does not exist.`;
        case "membership_several_pending":
            return `The order came without checkout link attributes, and the buyer's household has ${c.processIds.length} applications awaiting payment (${c.processIds.map((id) => `#${id}`).join(", ")}). Which one it pays for is unknown.`;
        case "nothing_due":
            return `Nothing was due on application #${c.processId}: its status is ${c.status.toLowerCase().replace(/_/g, " ")}.`;
        case "program_attrs_unreadable":
            return "The order's Program_ID or CheckMeIn_Account_ID attribute cannot be read, so it names no program or children.";
        case "several_programs": {
            const programs = await prisma.program.findMany({ where: { id: { in: c.programIds } }, select: { id: true, name: true }, orderBy: { id: "asc" } });
            const names = programs.length ? programs.map((p) => p.name).join(", ") : c.programIds.map((id) => `#${id}`).join(", ");
            return `The order came without checkout link attributes, and the buyer's household has pending enrollments in ${c.programIds.length} programs the order could pay for (${names}). Which one it pays for is unknown.`;
        }
        case "no_signature":
            return "The order has no checkout signature: it was bought straight from the store, not through the app's checkout link, so it cannot show which children it pays for.";
        case "signature_mismatch":
            return "The order's checkout signature was made for a different household or set of children than the order names.";
        case "no_household":
            return `None of the people the order names (${c.personIds.map((id) => `#${id}`).join(", ")}) belongs to a household.`;
        case "flagged_from_audit":
            return "A board member flagged this paid order from the match audit: nothing in the app matched it.";
        case "no_program_item":
            return "The order carries none of the program's products.";
        case "mixed_households":
            return `The order names children from ${c.households} households; one order pays for one household.`;
        case "seat_shortfall":
            return `${seatSummary(c.facts)} There are not enough seats left for everyone waiting to pay.`;
        case "seat_already_paid": {
            const name = await personName(c.personId);
            const unused = unusedSeats(c.facts);
            const tail = `this order's ${plural(unused, "seat")} ${unused === 1 ? "is" : "are"} unused.`;
            if (!c.otherOrderId) return `${name} is already enrolled without a store payment (comped or approved); ${tail}`;
            const other = (await orderNames([c.otherOrderId])).get(c.otherOrderId);
            return `Seat already paid on ${other} for ${name}; ${tail}`;
        }
        case "seats_unclaimed":
            return `${seatSummary(c.facts)} ${plural(unusedSeats(c.facts), "seat")} ${unusedSeats(c.facts) === 1 ? "is" : "are"} left for nobody.`;
        case "nothing_awaiting":
            return "Nobody the order names is awaiting payment now.";
        case "no_cause_found":
            return "The order matches without a problem now; it may have been settled since it was raised.";
    }
}
