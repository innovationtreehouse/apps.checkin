/** @jest-environment node */
import prisma from "@/lib/prisma";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { fixtureProgramName } from "@/test-helpers/programName";
import { computeDesiredState, type DesiredTarget } from "../desiredState";

const TAG = `ds${Date.now()}`;
const NOW = new Date(Date.UTC(2026, 11, 15));
const ADULT = new Date(Date.UTC(1985, 0, 1));
const TEEN = new Date(Date.UTC(2011, 0, 1)); // 15
const KID = new Date(Date.UTC(2018, 0, 1)); // 8
const THIRTEEN_BY_UTC = new Date(Date.UTC(2013, 11, 15)); // 13 on NOW's UTC day, 12 on the org's (Chicago) day
const addr = (n: string) => `${n}-${TAG}@lists.example.org`;
const ENDED = new Date(Date.UTC(2026, 10, 30));
const SUMMER = { startAt: new Date(Date.UTC(2026, 5, 1)), endAt: ENDED };

describe("computeDesiredState", () => {
    const id: Record<string, number> = {};
    const households: number[] = [];
    let programIds: number[] = [];
    let fallId = 0;
    let saved: { membersGoogleGroupEmail: string | null; newsletterGoogleGroupEmail: string | null; orgMembershipYearBoundary: Date | null } | null;

    async function household(name: string, o: { status?: "ACTIVE" | "NONE"; settled?: boolean; archived?: boolean } = {}) {
        const hh = await prisma.household.create({ data: { name: `${TAG} ${name}`, archivedAt: o.archived ? NOW : null } });
        households.push(hh.id);
        if (o.status) {
            const ms = await fixtureClient.orgMembership.create({ data: { householdId: hh.id, status: o.status, memberSince: new Date("2026-01-01") } });
            if (o.settled) await prisma.orgMembershipProcess.create({ data: { orgMembershipId: ms.id, kind: "RENEWAL", status: "ACTIVE", membershipYear: 2026, appliesToYear: 2026 } });
        }
        return hh.id;
    }
    async function person(key: string, householdId: number, data: { dob?: Date; lead?: boolean; email?: boolean } = {}) {
        const p = await fixtureClient.person.create({
            data: {
                name: `${TAG} ${key}`, householdId, dateOfBirth: data.dob ?? ADULT, isHouseholdLead: data.lead ?? false,
                email: data.email === false ? null : `${key}-${TAG}@people.example.org`,
            },
        });
        id[key] = p.id;
    }
    const find = (all: DesiredTarget[], kind: string, ref: string) => all.find((t) => t.targetKind === kind && t.targetRef === ref);
    const group = async (ref: string) => find(await computeDesiredState(prisma, NOW), "GOOGLE_GROUP", ref);
    const has = (t: DesiredTarget | undefined, key: string) => !!t?.members.some((m) => m.personId === id[key]);

    beforeAll(async () => {
        saved = await prisma.boardSettings.findUnique({
            where: { id: 1 },
            select: { membersGoogleGroupEmail: true, newsletterGoogleGroupEmail: true, orgMembershipYearBoundary: true },
        });
        await prisma.boardSettings.upsert({
            where: { id: 1 },
            create: { id: 1, orgMembershipYearBoundary: new Date(Date.UTC(2026, 7, 1)), membersGoogleGroupEmail: addr("members"), newsletterGoogleGroupEmail: addr("news") },
            update: { orgMembershipYearBoundary: new Date(Date.UTC(2026, 7, 1)), membersGoogleGroupEmail: addr("members"), newsletterGoogleGroupEmail: addr("news") },
        });
        const current = await household("current", { status: "ACTIVE", settled: true });
        const lapsed = await household("lapsed", { status: "ACTIVE" });
        const former = await household("former");
        const archived = await household("archived", { status: "ACTIVE", settled: true, archived: true });
        const young = await household("young", { status: "NONE" });
        await person("curLead", current, { lead: true });
        await person("curTeen", current, { dob: TEEN });
        await person("curKid", current, { dob: KID });
        await person("curNoEmail", current, { email: false });
        await person("curAlmost13", current, { dob: THIRTEEN_BY_UTC });
        const grown = await household("grown");
        await person("grownLead", grown, { lead: true });
        await person("lapsedLead", lapsed, { lead: true });
        await person("formerLead", former, { lead: true });
        await person("archLead", archived, { lead: true });
        await person("youngLead", young, { lead: true });
        await person("youngKid", young, { dob: KID });
        await person("staff", former);
        await person("core", former);
        await person("leader", former);
        await person("admin", former);
        const carry = await household("carry");
        await person("carryLead", carry, { lead: true });
        await person("carriedTeen", carry, { dob: TEEN });
        await person("pendTeen", carry, { dob: TEEN });
        const fresh = await household("fresh");
        await person("freshLead", fresh, { lead: true });
        await person("newTeen", fresh, { dob: TEEN });
        await person("sumTeen", fresh, { dob: TEEN });
        await person("doneTeen", fresh, { dob: TEEN });
        const shared = await household("shared");
        await person("shLead", shared, { lead: true });
        await person("shKid", shared, { dob: KID });

        const mk = (name: string, extra: object) => fixtureClient.program.create({
            data: { ...fixtureProgramName(`${TAG} ${name}`), startAt: NOW, endAt: NOW, appliesToYear: 2026, phase: "RUNNING", leadMentorId: id.leader, ...extra },
        });
        const prev = await mk("prev", {
            ...SUMMER,
            participants: { create: [{ personId: id.carriedTeen, status: "ACTIVE" }, { personId: id.pendTeen, status: "ACTIVE" }] },
        });
        const all = await mk("all", {
            previousRunId: prev.id,
            participantsGoogleGroupEmail: addr("part"), parentsGoogleGroupEmail: addr("par"),
            mentorsGoogleGroupEmail: addr("men"), externalGoogleGroupEmail: addr("ext"), leadMentorId: id.leader,
            volunteers: { create: [{ personId: id.core, isCore: true }, { personId: id.staff, isCore: false }] },
            administrators: { create: [{ personId: id.admin }] },
            participants: { create: [
                { personId: id.curTeen, status: "ACTIVE" }, { personId: id.youngKid, status: "ACTIVE" },
                { personId: id.curKid, status: "PENDING" }, { personId: id.formerLead, status: "WITHDRAWN" },
                { personId: id.carriedTeen, status: "RESERVED" }, { personId: id.pendTeen, status: "PENDING" },
                { personId: id.newTeen, status: "RESERVED" }, { personId: id.grownLead, status: "ACTIVE" },
            ] },
        });
        const summer = await mk("summer", {
            ...SUMMER, ongoing: true, leadMentorId: id.leader,
            participantsGoogleGroupEmail: addr("summer"), mentorsGoogleGroupEmail: addr("summermen"),
            participants: { create: [{ personId: id.sumTeen, status: "ACTIVE" }] },
        });
        fallId = (await mk("fall", {
            previousRunId: summer.id, startAt: new Date(Date.UTC(2027, 0, 10)), endAt: new Date(Date.UTC(2027, 4, 1)),
            participants: { create: [{ personId: id.sumTeen, status: "ACTIVE" }] },
        })).id;
        const done = await mk("done", {
            ...SUMMER, leadMentorId: id.leader, participantsGoogleGroupEmail: addr("done"),
            participants: { create: [{ personId: id.doneTeen, status: "ACTIVE" }] },
        });
        const shareA = await mk("shareA", { participantsGoogleGroupEmail: addr("shared"), participants: { create: [{ personId: id.shLead, status: "ACTIVE" }] } });
        const shareB = await mk("shareB", { parentsGoogleGroupEmail: addr("shared"), participants: { create: [{ personId: id.shKid, status: "ACTIVE" }] } });
        const none = await mk("none", { participants: { create: [{ personId: id.curLead, status: "ACTIVE" }] } });
        programIds = [all.id, none.id, fallId, summer.id, prev.id, done.id, shareA.id, shareB.id];
        await prisma.programExternalContact.create({ data: { programId: all.id, email: `outside-${TAG}@elsewhere.example.org` } });
        await prisma.programExternalContact.create({ data: { programId: all.id, email: `removed-${TAG}@elsewhere.example.org`, removedAt: NOW } });
    });

    afterAll(async () => {
        await prisma.listSyncState.deleteMany({ where: { targetRef: { contains: TAG } } });
        await prisma.programExternalContact.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.programAdministrator.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.programVolunteer.deleteMany({ where: { programId: { in: programIds } } });
        await fixtureClient.programParticipant.deleteMany({ where: { programId: { in: programIds } } });
        for (const programId of programIds) await prisma.program.delete({ where: { id: programId } });
        await prisma.person.deleteMany({ where: { id: { in: Object.values(id) } } });
        await prisma.orgMembershipProcess.deleteMany({ where: { orgMembership: { householdId: { in: households } } } });
        await prisma.orgMembership.deleteMany({ where: { householdId: { in: households } } });
        await prisma.household.deleteMany({ where: { id: { in: households } } });
        if (saved) await prisma.boardSettings.update({ where: { id: 1 }, data: saved });
    });

    it("MEMBERS: current households only, 13+ on the org's day, with an email", async () => {
        const t = find(await computeDesiredState(prisma, NOW), "GOOGLE_GROUP", addr("members"));
        expect(["curLead", "curTeen"].map((k) => has(t, k))).toEqual([true, true]);
        for (const k of ["curKid", "curNoEmail", "curAlmost13", "lapsedLead", "formerLead", "archLead", "youngLead"]) expect(has(t, k)).toBe(false);
    });

    it("MEMBERS: valid-through is read against the org's day, not the UTC day", async () => {
        // 22:00 on Aug 1 in Chicago: an unsettled household is still covered through the Aug 1 boundary.
        const t = find(await computeDesiredState(prisma, new Date("2026-08-02T03:00:00Z")), "GOOGLE_GROUP", addr("members"));
        expect(has(t, "lapsedLead")).toBe(true);
    });

    it("NEWSLETTER: lapsed and former people too; never under 13, archived or email-less", async () => {
        const t = find(await computeDesiredState(prisma, NOW), "NEWSLETTER", addr("news"));
        for (const k of ["curLead", "curTeen", "lapsedLead", "formerLead", "youngLead", "staff"]) expect(has(t, k)).toBe(true);
        for (const k of ["curKid", "youngKid", "curNoEmail", "archLead"]) expect(has(t, k)).toBe(false);
    });

    it("program lists: participants 13+, leads of an 8-year-old, leader, core and administrators, external contacts", async () => {
        const all = await computeDesiredState(prisma, NOW);
        const part = find(all, "GOOGLE_GROUP", addr("part"));
        expect(has(part, "curTeen")).toBe(true);
        for (const k of ["youngKid", "curKid", "formerLead"]) expect(has(part, k)).toBe(false);
        const parents = find(all, "GOOGLE_GROUP", addr("par"));
        expect(has(parents, "youngLead")).toBe(true);
        expect(has(parents, "curLead")).toBe(true);
        expect(has(parents, "formerLead")).toBe(false);
        expect([has(part, "grownLead"), has(parents, "grownLead")]).toEqual([true, false]);
        const mentors = find(all, "GOOGLE_GROUP", addr("men"));
        expect(["leader", "core", "admin"].map((k) => has(mentors, k))).toEqual([true, true, true]);
        expect(has(mentors, "staff")).toBe(false);
        expect(find(all, "GOOGLE_GROUP", addr("ext"))?.members.map((m) => [m.personId, m.email])).toEqual([[null, `outside-${TAG}@elsewhere.example.org`]]);
    });

    it("MEMBERS with no year boundary set: ACTIVE alone, so the list is not emptied", async () => {
        await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: null } });
        const t = find(await computeDesiredState(prisma, NOW), "GOOGLE_GROUP", addr("members"));
        await prisma.boardSettings.update({ where: { id: 1 }, data: { orgMembershipYearBoundary: new Date(Date.UTC(2026, 7, 1)) } });
        expect(["curLead", "lapsedLead"].map((k) => has(t, k))).toEqual([true, true]);
        expect(has(t, "formerLead")).toBe(false);
    });

    it("a list with no address is no target", async () => {
        const all = await computeDesiredState(prisma, NOW);
        expect(all.filter((t) => t.targetRef.includes(TAG)).map((t) => t.targetRef).sort()).toEqual(
            ["done", "ext", "members", "men", "news", "par", "part", "shared", "summer", "summermen"].map(addr).sort(),
        );
        await prisma.boardSettings.update({ where: { id: 1 }, data: { newsletterGoogleGroupEmail: null } });
        expect(find(await computeDesiredState(prisma, NOW), "NEWSLETTER", addr("news"))).toBeUndefined();
    });

    it("RESERVED or PENDING counts only when carried over from the previous run, and keeps the lead on the parents list", async () => {
        const all = await computeDesiredState(prisma, NOW);
        const part = find(all, "GOOGLE_GROUP", addr("part"));
        const parents = find(all, "GOOGLE_GROUP", addr("par"));
        expect(["carriedTeen", "pendTeen", "newTeen"].map((k) => has(part, k))).toEqual([true, true, false]);
        expect(["carryLead", "freshLead"].map((k) => has(parents, k))).toEqual([true, false]);
    });

    it("an ended ongoing run keeps its people until its next run starts with carry-over done, and its staff until the start", async () => {
        expect(has(await group(addr("summer")), "sumTeen")).toBe(true);
        expect(has(await group(addr("summermen")), "leader")).toBe(true);
        await prisma.program.update({ where: { id: fallId }, data: { startAt: ENDED } });
        // Started; a returning family enrolled by itself, but no carry-over: only the staff come off.
        expect(has(await group(addr("summer")), "sumTeen")).toBe(true);
        expect(has(await group(addr("summermen")), "leader")).toBe(false);
        await prisma.reservationNotice.create({ data: { personId: id.sumTeen, programId: fallId, kind: "RESERVED" } });
        expect(has(await group(addr("summer")), "sumTeen")).toBe(false);
        // A decline removes the place, not the notice: the hand-over stands.
        await fixtureClient.programParticipant.deleteMany({ where: { programId: fallId } });
        expect(has(await group(addr("summer")), "sumTeen")).toBe(false);
    });

    it("an ended run not marked ongoing contributes no one", async () => {
        expect((await group(addr("done")))?.members).toEqual([]);
    });

    it("one address used as a participants list and a parents list is one list with one row per person", async () => {
        const t = await group(addr("shared"));
        expect(t?.members.filter((m) => m.personId === id.shLead).map((m) => m.reasons.map((r) => r.split(":")[2]).sort())).toEqual([["parent", "participant"]]);
        const row = { personId: id.shLead, targetKind: "GOOGLE_GROUP" as const, targetRef: addr("shared"), lastIntent: "OUT" as const };
        await prisma.listSyncState.create({ data: row });
        await expect(prisma.listSyncState.create({ data: row })).rejects.toMatchObject({ code: "P2002" });
    });

    it("an external contact's choice is one row per list address, whichever program typed it", async () => {
        const row = { targetKind: "GOOGLE_GROUP" as const, targetRef: addr("ext"), externalEmail: `outside-${TAG}@elsewhere.example.org`, lastIntent: "OUT" as const };
        await prisma.listSyncState.create({ data: row });
        await expect(prisma.listSyncState.create({ data: row })).rejects.toMatchObject({ code: "P2002" });
        await expect(prisma.listSyncState.create({ data: { targetKind: "GOOGLE_GROUP", targetRef: addr("ext") } })).rejects.toThrow();
    });
});
