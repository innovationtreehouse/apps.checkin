import { SIGN_IN_VERIFIED_PERSON } from "@/lib/person/filters";

/** The given people who have no account to sign in with. */
export async function peopleWithoutAccount(personIds: number[]): Promise<number[]> {
    if (personIds.length === 0) return [];
    const { default: prisma } = await import("@/lib/prisma");
    const withAccount = await prisma.person.findMany({ where: { id: { in: personIds }, ...SIGN_IN_VERIFIED_PERSON }, select: { id: true } });
    const signsIn = new Set(withAccount.map((p) => p.id));
    return personIds.filter((id) => !signsIn.has(id));
}
