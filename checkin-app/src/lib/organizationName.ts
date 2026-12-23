import prisma from "@/lib/prisma";
import { normalizeDonorLetterOrgName } from "@/lib/donorLetterOrgName";

/**
 * The organization's name as people outside it read it, in donor letters and on store
 * items: the one set on Settings → Email, or the org registry's while that is blank.
 * Rejects when neither can be read.
 */
export async function organizationName(): Promise<string> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { donorLetterOrgName: true } });
    const saved = normalizeDonorLetterOrgName(settings?.donorLetterOrgName);
    if (saved) return saved;
    // Lazy: the host module loads the catalog library, which a saved name never needs.
    const { getOrg } = await import("@/lib/components/host");
    return (await getOrg()).name;
}
