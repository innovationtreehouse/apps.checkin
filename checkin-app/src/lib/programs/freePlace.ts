/** When a program's prices leave nothing to pay. Client-safe: no Prisma value imports. */
import type { Prisma } from "@/generated/prisma/client";

type Prices = { orgMemberPriceCents: number | null; nonOrgMemberPriceCents: number | null };

/** Zero is free, same as unpriced: variants are minted only above zero, so a zero-priced program has nothing to charge through. */
export function isFreeProgram(p: Prices): boolean {
    return (p.orgMemberPriceCents ?? 0) === 0 && (p.nonOrgMemberPriceCents ?? 0) === 0;
}

/** {@link isFreeProgram} as a query filter. */
export const FREE_PROGRAM_WHERE = {
    AND: [
        { OR: [{ orgMemberPriceCents: null }, { orgMemberPriceCents: 0 }] },
        { OR: [{ nonOrgMemberPriceCents: null }, { nonOrgMemberPriceCents: 0 }] },
    ],
} satisfies Prisma.ProgramWhereInput;

/** Free at the member price only: that price is set to $0 (a blank one is not $0) and everyone else pays. */
export function isFreeAtMemberPrice(p: Prices): boolean {
    return p.orgMemberPriceCents === 0 && (p.nonOrgMemberPriceCents ?? 0) > 0;
}
