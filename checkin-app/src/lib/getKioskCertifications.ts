import prisma from "@/lib/prisma";
import { getKioskDisplayNames } from "@/lib/kiosk-names";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";

/**
 * Tool-cert grid payload for GET /api/kioskdisplay/certifications.
 *
 * `name` is the kiosk label (getKioskDisplayNames over the whole grid), resolved
 * here so no last name or address reaches the kiosk device.
 */
type CertsPayload = {
    participants: {
        id: number;
        name: string;
        toolStatuses: { toolId: number; level: string }[];
    }[];
    tools: { id: number; name: string }[];
};

export async function getKioskCertifications({ limitToPresent = true }: { limitToPresent?: boolean } = {}): Promise<CertsPayload> {
    const personSelect = {
        id: true,
        email: true,
        name: true,
        nickname: true,
        toolStatuses: { select: { toolId: true, level: true } },
    } as const;

    let participantsData: {
        id: number;
        email: string | null;
        name: string | null;
        nickname: string | null;
        toolStatuses: { toolId: number; level: string }[];
    }[];

    if (limitToPresent) {
        const activeVisits = await prisma.visit.findMany({
            where: { departedAt: null, deletedAt: null },
            include: { person: { select: personSelect } },
            orderBy: { arrivedAt: "desc" },
        });
        participantsData = activeVisits.map(v => v.person);
    } else {
        participantsData = await prisma.person.findMany({
            where: IN_LIVE_HOUSEHOLD,
            select: personSelect,
        });
    }

    const labels = getKioskDisplayNames(participantsData);
    const participants = participantsData.map((participant) => ({
        id: participant.id,
        name: labels.get(participant.id) || "",
        toolStatuses: participant.toolStatuses,
    }));

    const tools = await prisma.tool.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true },
    });

    return { participants, tools };
}
