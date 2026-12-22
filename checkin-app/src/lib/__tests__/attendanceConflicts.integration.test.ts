/**
 * @jest-environment node
 */
/**
 * getLeadConflicts on Postgres: a lead sees overlapping visits that touch their own
 * events, with the other visit in the overlap, and nothing outside their programs.
 */
import { getLeadConflicts } from "@/lib/attendanceConflicts";
import prisma from "@/lib/prisma";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { fixtureProgramName } from "@/test-helpers/programName";
import { createFixtureLeader, deleteFixtureLeader } from "@/test-helpers/programLeader";

const TAG = "attendance-conflicts-int-test";
const at = (hour: number) => new Date(Date.UTC(2026, 5, 29, hour));

describe("getLeadConflicts", () => {
    let leadId: number;
    let otherLeadId: number;
    let personId: number;
    let eventId: number;
    let otherEventId: number;
    const programIds: number[] = [];

    async function eventLedBy(leadMentorId: number, label: string) {
        const program = await prisma.program.create({
            data: { leadMentorId, appliesToYear: 2026, startAt: new Date("2026-01-01"), endAt: new Date("2026-12-31"), ...fixtureProgramName(`${label} ${TAG}`), enrollmentStatus: "OPEN" },
        });
        programIds.push(program.id);
        return (await prisma.event.create({ data: { name: `${label} ${TAG}`, programId: program.id, startAt: at(10), endAt: at(12), description: "x" } })).id;
    }
    const visit = (from: number, to: number, over: { associatedEventId?: number; deletedAt?: Date } = {}) =>
        prisma.visit.create({ data: { personId, arrivedAt: at(from), departedAt: at(to), arrivedVia: "SCANNER", departedVia: "SCANNER", ...over } });

    beforeAll(async () => {
        leadId = await createFixtureLeader(fixtureClient, `Lead ${TAG}`);
        otherLeadId = await createFixtureLeader(fixtureClient, `Other lead ${TAG}`);
        personId = await createFixtureLeader(fixtureClient, `Attendee ${TAG}`);
        eventId = await eventLedBy(leadId, "Led");
        otherEventId = await eventLedBy(otherLeadId, "Other");
    });

    afterEach(async () => {
        await prisma.visit.deleteMany({ where: { personId } });
    });

    afterAll(async () => {
        await prisma.event.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.program.deleteMany({ where: { id: { in: programIds } } });
        for (const id of [leadId, otherLeadId, personId]) await deleteFixtureLeader(fixtureClient, id);
    });

    it("shows the visit to the lead's event with the kiosk visit it overlaps", async () => {
        const attended = await visit(10, 12, { associatedEventId: eventId });
        const kiosk = await visit(11, 13);

        const conflicts = await getLeadConflicts(leadId);

        expect(conflicts).toHaveLength(1);
        expect(conflicts[0]).toMatchObject({ participantId: personId, participantName: `Attendee ${TAG}`, eventId, eventName: `Led ${TAG}` });
        expect(conflicts[0].visits.map((v) => [v.id, v.associatedEventId])).toEqual([[attended.id, eventId], [kiosk.id, null]]);
        expect(conflicts[0].visits[1]).toMatchObject({ arrivedAt: at(11).toISOString(), departedAt: at(13).toISOString() });
    });

    it("leaves out an overlap that touches none of the lead's events, though the person attended one", async () => {
        await visit(10, 12, { associatedEventId: eventId });
        await visit(14, 16, { associatedEventId: otherEventId });
        await visit(15, 17);

        expect(await getLeadConflicts(leadId)).toEqual([]);
        expect((await getLeadConflicts(otherLeadId)).map((c) => c.eventId)).toEqual([otherEventId]);
    });

    it("leaves out back-to-back visits and a visit already deleted", async () => {
        await visit(10, 12, { associatedEventId: eventId });
        await visit(12, 13);
        await visit(11, 12, { deletedAt: new Date() });

        expect(await getLeadConflicts(leadId)).toEqual([]);
    });

    it("answers nothing for someone who leads no program", async () => {
        await visit(10, 12, { associatedEventId: eventId });
        await visit(11, 13);

        expect(await getLeadConflicts(personId)).toEqual([]);
    });
});
