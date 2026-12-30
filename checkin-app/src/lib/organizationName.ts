import { config } from "@/lib/config";
import { normalizeDonorLetterOrgName } from "@/lib/donorLetterOrgName";
import prisma from "@/lib/prisma";

/**
 * The organization's name as people outside it read it, in donor letters and on store
 * items: the one set on Settings → Email, or the configured org's registered name while
 * that is blank. Rejects when there is neither.
 */
export async function organizationName(): Promise<string> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { donorLetterOrgName: true } });
    const saved = normalizeDonorLetterOrgName(settings?.donorLetterOrgName);
    if (saved) return saved;
    const orgId = config.orgId();
    const org = await prisma.org.findUnique({ where: { id: orgId }, select: { name: true } });
    if (!org) throw new Error(`Org registry has no row for the configured org "${orgId}"`);
    return org.name;
}
