import type { Prisma } from "@/generated/prisma/client";
import type { FixtureClient, FixtureTx } from "@/lib/dev/fixtureClient";
import { addFoundingHouseholdLead } from "@/lib/household/leads";
import { KEY_VOLUNTEER_GATED_FLAGS, setRoleFlag, type RoleFlag } from "@/lib/roles";
import { systemActor } from "@/lib/auditActor";
import { programNameFields } from "@/lib/programs/nameKey";
import { createKva, currentKvaVersion, findOpenKva, hasSignedCurrentKva } from "@/lib/membership/keyVolunteerProcess";
import { mintPersonId } from "@/lib/person/mintId";
import type { DbClient } from "@/lib/db-client";
import { nextBoundary, programYearsTouched } from "@/lib/programYear";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import { normalizePhone } from "@/lib/phone";
import { DEV_SEED_PROGRAMS, DEV_SEED_YEAR_BOUNDARY } from "@/lib/dev/linkNames";
import { householdHasValidContact } from "@/lib/emergencyContacts/valid";
import { toolNameFields } from "@/lib/shop/toolName";

/**
 * Dev seed + macro helpers (docs/ops/dev-instance.md, "Macros") — the ONE source of truth for creating
 * dev fixtures. Both `prisma/seed.ts` (the CLI seed + the reset baseline) and the dashboard's
 * one-click macros call into here, so there is no copy-paste drift between them.
 *
 * Every helper takes the Prisma client as a parameter (the CLI passes its own pg-backed client,
 * the app server actions pass the singleton) and is pure of any environment assumptions — the
 * dev-only fencing lives in the callers (assertDevActor). Macros are ADDITIVE: each call creates
 * fresh, uniquely-named rows so testers can stack scenarios; only the reset is destructive.
 */

// The root client as a fixture client: the app's singleton or the seed script's own.
type Db = FixtureClient;

/** Short unique tag so stacked macro calls never collide on unique columns (e.g. email). */
function uid(): string {
    return Date.now().toString(36).slice(-5) + Math.floor(Math.random() * 1296).toString(36);
}

/** The calendar day `years` years before `today`. */
function yearsBefore(today: Date, years: number): Date {
    const d = new Date(today);
    d.setUTCFullYear(d.getUTCFullYear() - years);
    return d;
}

/**
 * Links a sign-in to a person, with a made-up provider and no tokens. A position of trust needs
 * one (`assertMayTakePosition`), and persona-mint sign-in links none. Idempotent.
 */
export async function seedSignIn(prisma: Db, personId: number): Promise<void> {
    const key = { provider: "dev-seed", providerAccountId: `person-${personId}` };
    await prisma.account.upsert({
        where: { provider_providerAccountId: key },
        update: { userId: personId },
        create: { ...key, userId: personId, type: "oauth" },
    });
}

// System bypass: dev seed fixtures are the trusted source of their own grants — there is
// no requesting user's authority to check, so this always passes a system actor (the
// last-board-member guard still applies inside setRoleFlag; only the matrix is skipped).
// A role only a Key Volunteer can hold makes the person a signed Key Volunteer first.
async function seedRole(prisma: Db, personId: number, flag: RoleFlag): Promise<void> {
    await seedSignIn(prisma, personId);
    if (KEY_VOLUNTEER_GATED_FLAGS.includes(flag)) await seedSignedKeyVolunteer(prisma, personId);
    await setRoleFlag(prisma, personId, flag, true, { system: "system:dev-seed" });
}

/**
 * Gives a person KEY_VOLUNTEER and a Key Volunteer Agreement signed at the current
 * version, recorded with no Zoho request. Idempotent.
 */
export async function seedSignedKeyVolunteer(prisma: Db, personId: number): Promise<void> {
    await setRoleFlag(prisma, personId, "isKeyVolunteer", true, { system: "system:dev-seed" });
    if (await hasSignedCurrentKva(prisma, personId)) return;
    const open = (await findOpenKva(prisma, personId))
        ?? (await createKva(prisma, personId, await currentKvaVersion(prisma), systemActor("system:dev-seed")));
    const signedAt = new Date();
    await prisma.orgMembershipProcess.update({
        where: { id: open.id },
        data: { status: "ACTIVE", contractSignedAt: signedAt, stageEnteredAt: signedAt },
    });
}

// A family enrols only with a valid emergency contact on file.
async function seedEmergencyContact(prisma: Db, householdId: number): Promise<void> {
    if (await householdHasValidContact(prisma, householdId)) return;
    const phone = "555-555-0090";
    await prisma.emergencyContact.create({ data: { householdId, name: "Sam Outside", phone, phoneDigits: normalizePhone(phone) } });
}

/** Upserts a persona and makes them their household's lead in the same transaction, so no household is ever left without one. */
async function seedLead<P extends { id: number; householdId: number }>(prisma: Db, upsert: (tx: FixtureTx) => Promise<P>): Promise<P> {
    return prisma.$transaction(async (tx) => {
        const person = await upsert(tx);
        await addFoundingHouseholdLead(tx, person.householdId, person.id);
        return person;
    });
}

// ──────────────────────────────────────────────────────────────────────────
// Baseline — the standard debug personas + tools + a sample program. Idempotent
// (upserts), so it is safe to run on a fresh DB or after a reset.
// ──────────────────────────────────────────────────────────────────────────
export async function seedBaseline(prisma: Db): Promise<void> {
    console.log("🌱 Seeding database with debug personas...\n");
    const today = await seedToday(prisma);

    // 0. The org registry row. The stable well-known id "treehouse" is
    // stamped as org_id on catalog rows and is the row configure.ts resolves,
    // so dev/test/prod all resolve the same org identity.
    await prisma.org.upsert({
        where: { id: "treehouse" },
        update: { name: "Treehouse" },
        create: { id: "treehouse", name: "Treehouse" },
    });

    // 1. Households (participants require one, so these come first)
    let household1 = await prisma.household.findFirst({ where: { name: "Family" } });
    if (!household1) {
        household1 = await prisma.household.create({
            data: { name: "Family", line1: "123 Maker Lane" },
        });
    }

    let household2 = await prisma.household.findFirst({ where: { name: "Family2" } });
    if (!household2) {
        household2 = await prisma.household.create({
            data: { name: "Family2", line1: "456 Workshop Drive" },
        });
    }

    // A third non-member household, disjoint from Family and Family2, which
    // membership flow tests each claim as their applicant.
    let household3 = await prisma.household.findFirst({ where: { name: "Family3" } });
    if (!household3) {
        household3 = await prisma.household.create({
            data: { name: "Family3", line1: "789 Volunteer Way" },
        });
    }

    // 2. The debug personas (solo personas get a single-person household of their own)
    const isBoardMember = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "boardmember@example.com" },
            update: { name: "Board Member", phone: "555-555-0001", isSysadmin: true, isBoardMember: true, isDeclaredAdult: true, lastBackgroundCheck: today },
            create: {
                email: "boardmember@example.com",
                name: "Board Member",
                phone: "555-555-0001",
                isSysadmin: true,
                isBoardMember: true,
                isDeclaredAdult: true,
                lastBackgroundCheck: today,
                household: { create: { name: "Board Member Household" } },
            },
    }));
    // PersonRole is the source of truth the claims/lock read — every non-PATCH
    // board/role writer (seeds included) must populate the table, not just the mirror.
    await seedRole(prisma, isBoardMember.id, "isSysadmin");
    await seedRole(prisma, isBoardMember.id, "isBoardMember");
    await seedEmergencyContact(prisma, isBoardMember.householdId);

    const parentFamily = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "parent.family@example.com" },
            update: { name: "Parent Family", phone: "555-555-0002", isDeclaredAdult: true },
            create: {
                email: "parent.family@example.com",
                name: "Parent Family",
                phone: "555-555-0002",
                isDeclaredAdult: true,
                householdId: household1.id,
            },
    }));
    await seedSignIn(prisma, parentFamily.id);

    await prisma.person.upsert({
        where: { email: "parent2.family@example.com" },
        update: { name: "Parent2 Family", phone: "555-555-0003", isDeclaredAdult: true },
        create: {
            email: "parent2.family@example.com",
            name: "Parent2 Family",
            phone: "555-555-0003",
            isDeclaredAdult: true,
            householdId: household1.id,
        },
    });

    await prisma.person.upsert({
        where: { email: "child.family@example.com" },
        update: { name: "Child Family", dateOfBirth: yearsBefore(today, 10) },
        create: {
            email: "child.family@example.com",
            name: "Child Family",
            dateOfBirth: yearsBefore(today, 10),
            householdId: household1.id,
        },
    });

    const parentFamily2 = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "parent.family2@example.com" },
            update: { name: "Parent Family2", phone: "555-555-0004", isDeclaredAdult: true },
            create: {
                email: "parent.family2@example.com",
                name: "Parent Family2",
                phone: "555-555-0004",
                isDeclaredAdult: true,
                householdId: household2.id,
            },
    }));
    await seedSignIn(prisma, parentFamily2.id);

    await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "parent.family3@example.com" },
            update: { name: "Parent Family3", phone: "555-555-0010", isDeclaredAdult: true },
            create: {
                email: "parent.family3@example.com",
                name: "Parent Family3",
                phone: "555-555-0010",
                isDeclaredAdult: true,
                householdId: household3.id,
            },
    }));

    const keyholder1 = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "keyholder1@example.com" },
            update: { name: "Keyholder One", phone: "555-555-0005", isKeyholder: true , isDeclaredAdult: true },
            create: {
                email: "keyholder1@example.com",
                name: "Keyholder One",
                phone: "555-555-0005",
                isDeclaredAdult: true,
                isKeyholder: true,
                household: { create: { name: "Keyholder One Household" } },
            },
    }));
    await seedRole(prisma, keyholder1.id, "isKeyholder");
    await seedEmergencyContact(prisma, keyholder1.householdId);

    const keyholder2 = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "keyholder2@example.com" },
            update: { name: "Keyholder Two", phone: "555-555-0006", isKeyholder: true , isDeclaredAdult: true },
            create: {
                email: "keyholder2@example.com",
                name: "Keyholder Two",
                phone: "555-555-0006",
                isDeclaredAdult: true,
                isKeyholder: true,
                household: { create: { name: "Keyholder Two Household" } },
            },
    }));
    await seedRole(prisma, keyholder2.id, "isKeyholder");
    await seedEmergencyContact(prisma, keyholder2.householdId);

    const certifiedAdult = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "certified.adult@example.com" },
            update: { name: "Certified Adult", phone: "555-555-0007", dateOfBirth: yearsBefore(today, 40) },
            create: {
                email: "certified.adult@example.com",
                name: "Certified Adult",
                phone: "555-555-0007",
                dateOfBirth: yearsBefore(today, 40),
                household: { create: { name: "Certified Adult Household" } },
            },
    }));
    await seedEmergencyContact(prisma, certifiedAdult.householdId);

    // No carte-blanche "may certify others" role exists. This persona is a plain
    // member who holds the MAY_CERTIFY_OTHERS certification on a single tool (granted
    // below), exercising the per-tool certifier path.
    const toolCertifier = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "tool.certifier@example.com" },
            update: { name: "Tool Certifier", phone: "555-555-0008" , isDeclaredAdult: true },
            create: {
                email: "tool.certifier@example.com",
                name: "Tool Certifier",
                phone: "555-555-0008",
                isDeclaredAdult: true,
                household: { create: { name: "Tool Certifier Household", orgMembership: { create: { status: "ACTIVE", memberSince: today } } } },
            },
    }));

    const bgReviewer = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "bg.reviewer@example.com" },
            update: { name: "BG Reviewer", phone: "555-555-0009", isBackgroundCheckReviewer: true , isDeclaredAdult: true },
            create: {
                email: "bg.reviewer@example.com",
                name: "BG Reviewer",
                phone: "555-555-0009",
                isDeclaredAdult: true,
                isBackgroundCheckReviewer: true,
                household: { create: { name: "BG Reviewer Household" } },
            },
    }));
    await seedRole(prisma, bgReviewer.id, "isBackgroundCheckReviewer");
    await seedEmergencyContact(prisma, bgReviewer.householdId);

    // Global catalog manager. INVENTORY_MANAGER is PersonRole-table-only
    // (no mirror column, like isOperations), so the grant is seedRole, not a
    // create field. Curates the catalog in flow tests; also a catalog viewer.
    const inventoryManager = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "inventory.manager@example.com" },
            update: { name: "Inventory Manager", phone: "555-555-0012", isDeclaredAdult: true },
            create: {
                email: "inventory.manager@example.com",
                name: "Inventory Manager",
                phone: "555-555-0012",
                isDeclaredAdult: true,
                household: { create: { name: "Inventory Manager Household" } },
            },
    }));
    await seedRole(prisma, inventoryManager.id, "isInventoryManager");
    await seedEmergencyContact(prisma, inventoryManager.householdId);

    // Finance staff (FINANCE role): the finance libraries' screens and writes.
    const financeStaff = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "finance@example.com" },
            update: { name: "Finance Staff", phone: "555-555-0013", isDeclaredAdult: true },
            create: {
                email: "finance@example.com",
                name: "Finance Staff",
                phone: "555-555-0013",
                isDeclaredAdult: true,
                household: { create: { name: "Finance Staff Household" } },
            },
    }));
    await seedRole(prisma, financeStaff.id, "isFinance");
    await seedEmergencyContact(prisma, financeStaff.householdId);

    // A member household lead used by program-pricing flow tests: an ACTIVE
    // OrgMembership so member pricing/discount-code paths have a claimable persona.
    const memberPricingLead = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "member.pricing@example.com" },
            update: { name: "Member Pricing Lead", phone: "555-555-0011", dateOfBirth: yearsBefore(today, 40) },
            create: {
                email: "member.pricing@example.com",
                name: "Member Pricing Lead",
                phone: "555-555-0011",
                dateOfBirth: yearsBefore(today, 40),
                household: { create: { name: "Member Pricing Family" } },
            },
    }));

    // Created a new household and owes its first age: signing in as them shows the age step.
    await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: "age.step@example.com" },
            update: { name: "Age Step", dateOfBirth: null, isDeclaredAdult: false, ageStepPending: true },
            create: {
                email: "age.step@example.com",
                name: "Age Step",
                phone: "555-555-0016",
                ageStepPending: true,
                household: { create: { name: "Age Step Household" } },
            },
    }));

    await seedEmergencyContact(prisma, memberPricingLead.householdId);
    await prisma.orgMembership.upsert({
        where: { householdId: memberPricingLead.householdId },
        update: { status: "ACTIVE" },
        create: { householdId: memberPricingLead.householdId, status: "ACTIVE", memberSince: today },
    });

    // Two lead + non-lead adult households for flow tests: an ACTIVE member household
    // the renewal journey drives, and one the household-lead journey manages.
    for (const { name, lead, partner, active } of [
        { name: "Renewal Family", lead: "renewal.lead", partner: "renewal.partner", active: true },
        { name: "Lead Family", lead: "household.lead", partner: "household.partner", active: false },
    ]) {
        const leadPerson = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: `${lead}@example.com` },
            update: {},
            create: { email: `${lead}@example.com`, name: `${name} Lead`, isDeclaredAdult: true, household: { create: { name, line1: "1 Flow Test Road" } } },
        }));
        const household = { id: leadPerson.householdId };
        await prisma.person.upsert({
            where: { email: `${partner}@example.com` },
            update: {},
            create: { email: `${partner}@example.com`, name: `${name} Partner`, isDeclaredAdult: true, householdId: household.id },
        });
        if (active) {
            await prisma.orgMembership.upsert({
                where: { householdId: household.id },
                update: { status: "ACTIVE" },
                create: { householdId: household.id, status: "ACTIVE", memberSince: today },
            });
        }
    }

    // 4. Tools & certifications
    const tool = async (name: string, safetyGuide: string) =>
        (await prisma.tool.findFirst({ where: { name } })) ?? prisma.tool.create({ data: { ...toolNameFields(name), safetyGuide } });
    const tableSaw = await tool("Table Saw", "https://example.com/table-saw-safety");
    const drillPress = await tool("Drill Press", "https://example.com/drill-press-safety");
    await prisma.toolStatus.upsert({
        where: { personId_toolId: { personId: certifiedAdult.id, toolId: tableSaw.id } },
        update: { level: "CERTIFIED" },
        create: { personId: certifiedAdult.id, toolId: tableSaw.id, level: "CERTIFIED" },
    });
    await prisma.toolStatus.upsert({
        where: { personId_toolId: { personId: certifiedAdult.id, toolId: drillPress.id } },
        update: { level: "CERTIFIED" },
        create: { personId: certifiedAdult.id, toolId: drillPress.id, level: "CERTIFIED" },
    });
    await seedSignIn(prisma, toolCertifier.id);
    await prisma.toolStatus.upsert({
        where: { personId_toolId: { personId: toolCertifier.id, toolId: tableSaw.id } },
        update: { level: "MAY_CERTIFY_OTHERS" },
        create: { personId: toolCertifier.id, toolId: tableSaw.id, level: "MAY_CERTIFY_OTHERS" },
    });

    // 5. The membership-year boundary at the policy value (1 September), unless one is set.
    await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    await prisma.boardSettings.updateMany({
        where: { id: 1, orgMembershipYearBoundary: null },
        data: { orgMembershipYearBoundary: DEV_SEED_YEAR_BOUNDARY },
    });

    // Placeholder group and contact addresses and tax id for local and dev, each unless one is set.
    // Prod's are set by a person.
    const placeholders = {
        financeAlertEmailAddress: "alerts@example.com",
        boardEmailAddress: "board@example.com",
        sysadminEmailAddress: "sysadmins@example.com",
        bgReviewerEmailAddress: "bg-reviewers@example.com",
        financeContactEmail: "finance@example.com",
        // No EIN starts with 00, so this one is never real.
        taxIdNumber: "00-1234567",
    } as const satisfies Prisma.BoardSettingsUncheckedCreateInput;
    for (const [field, value] of Object.entries(placeholders)) {
        const unset: Prisma.BoardSettingsWhereInput = { id: 1, [field]: null };
        const data: Prisma.BoardSettingsUncheckedUpdateManyInput = { [field]: value };
        await prisma.boardSettings.updateMany({ where: unset, data });
    }
    // Contract signing goes to the in-app mock, never live Zoho, unless someone picks Zoho on the settings page.
    // Only CHECKIN_ENV=dev reads it.
    await prisma.boardSettings.updateMany({ where: { id: 1, devSigningTarget: null }, data: { devSigningTarget: "debug" } });
    // Membership fees for local and dev, each unless set.
    await prisma.boardSettings.updateMany({ where: { id: 1, standardMembershipFeeCents: 0 }, data: { standardMembershipFeeCents: 50000 } });
    await prisma.boardSettings.updateMany({ where: { id: 1, volunteerMembershipFeeCents: 0 }, data: { volunteerMembershipFeeCents: 5000 } });

    // 6. Sample programs: Woodworking 101, which the flow tests use, then one per sale state.
    const woodworking: SeedProgram["name"] = "Woodworking 101";
    const program = await prisma.program.findFirst({ where: { name: woodworking } });
    if (!program) {
        const startAt = today;
        const endAt = dayFrom(today, 90);
        await prisma.program.create({
            data: {
                ...programNameFields(woodworking),
                leadMentorId: isBoardMember.id,
                startAt,
                endAt,
                appliesToYear: await seedProgramYear(prisma, startAt, endAt),
                // Stays on sale through its run so the seeded program accepts claims.
                offSaleAt: endAt,
                phase: "UPCOMING",
                enrollmentStatus: "OPEN",
                orgMemberOnly: false,
                minAge: 8,
                maxParticipants: 20,
            },
        });
    }
    await seedProgramSpread(prisma);

    // 7. Budget-owner buckets: one org-level, and one named for the first program
    //    with no approvers until the Board names them.
    const firstProgram = await prisma.program.findFirst({ orderBy: { id: "asc" } });
    const buckets = [
        { name: "Facility", isOrgLevel: true },
        ...(firstProgram ? [{ name: firstProgram.name, isOrgLevel: false }] : []),
    ];
    for (const bucket of buckets) {
        if (!(await prisma.budgetOwner.findFirst({ where: { name: bucket.name } }))) {
            await prisma.budgetOwner.create({ data: bucket });
        }
    }

    console.log("🎉 Seed complete — 9 debug personas, tools, and sample programs are ready.");
}

// A seeded program that crosses the boundary counts in its later year, which
// prices it exactly as its end date would.
async function seedProgramYear(prisma: DbClient, startAt: Date, endAt: Date): Promise<number> {
    const settings = await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary) throw new Error("Set the membership year boundary in Board settings before seeding programs.");
    return programYearsTouched(boundary, startAt, endAt).at(-1)!;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A calendar day `offset` days from `today`. */
function dayFrom(today: Date, offset: number): Date {
    return new Date(today.getTime() + offset * DAY_MS);
}

/** Today's calendar day in the org's configured zone, read through the seed's own client. */
export async function seedToday(prisma: Db): Promise<Date> {
    const settings = await prisma.appSettings.findUnique({ where: { id: 1 }, select: { timezone: true } });
    return calendarDayIn(new Date(), settings?.timezone ?? APP_TIMEZONE);
}

export type SeedProgram = {
    name: (typeof DEV_SEED_PROGRAMS)[number];
    startAt: Date;
    endAt: Date;
    offSaleAt?: Date;
    phase: "UPCOMING" | "RUNNING" | "FINISHED";
    enrollmentStatus: "OPEN" | "CLOSED";
    /** Stamped as the daily sale sweep would have, once the off-sale date passed. */
    saleEnded?: boolean;
    orgMemberOnly?: boolean;
    minAge?: number;
    maxAge?: number;
    maxParticipants?: number;
    enroll?: boolean;
    /** Event start offsets in days; a past event gets attended visits. */
    events: number[];
};

/** The persona the receipt mail flow test assigns held mail to, and whose deferred mail it releases. */
export const RECEIPT_MAIL_SUBMITTER = "receipt.mail.submitter@example.com";

/**
 * A receipt submitter with a linked sign-in, for the local seed only. Finance can assign mail only
 * to a person whose sign-in is verified (an Account row), which seedRole links. Idempotent.
 */
export async function seedReceiptMailSubmitter(prisma: Db): Promise<void> {
    const person = await seedLead(prisma, (tx) => tx.person.upsert({
            where: { email: RECEIPT_MAIL_SUBMITTER },
            update: { name: "Receipt Mail Submitter", isDeclaredAdult: true },
            create: {
                email: RECEIPT_MAIL_SUBMITTER,
                name: "Receipt Mail Submitter",
                isDeclaredAdult: true,
                household: { create: { name: "Receipt Mail Submitter Household" } },
            },
    }));
    await seedRole(prisma, person.id, "isInventoryManager");
    await seedEmergencyContact(prisma, person.householdId);
}

/** Days from `today` to two weeks into the membership year after the one `today` is in. */
export function nextYearProgramOffset(boundary: Date, today: Date): number {
    const nextYearStart = nextBoundary(boundary, dayFrom(today, 1));
    return (nextYearStart.getTime() - today.getTime()) / DAY_MS + 14;
}

// One program per sale state, each named for a program Class, dated from the day the seed runs. Phase is set by
// hand in the app; enrollment and saleEndedAt are what the sale sweep leaves.
async function seedProgramSpread(prisma: Db): Promise<void> {
    const settings = await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } });
    const today = await seedToday(prisma);
    const day = (offset: number) => dayFrom(today, offset);
    const nextYearOffset = nextYearProgramOffset(settings.orgMembershipYearBoundary!, today);

    const specs: SeedProgram[] = [
        { name: "Science Fair", startAt: day(-60), endAt: day(-30), phase: "FINISHED", enrollmentStatus: "CLOSED", saleEnded: true, enroll: true, events: [-45] },
        { name: "FRC Team", startAt: day(-14), endAt: day(30), phase: "RUNNING", enrollmentStatus: "CLOSED", saleEnded: true, enroll: true, events: [-7, 7] },
        { name: "Arduino Workshop", startAt: day(21), endAt: day(60), phase: "UPCOMING", enrollmentStatus: "OPEN", events: [21] },
        { name: "Laser Cutter", startAt: day(28), endAt: day(70), offSaleAt: day(2), phase: "UPCOMING", enrollmentStatus: "OPEN", events: [28] },
        { name: "Rollin Halloween", startAt: day(14), endAt: day(50), offSaleAt: day(-3), phase: "UPCOMING", enrollmentStatus: "CLOSED", saleEnded: true, events: [14] },
        { name: "Robolympics", startAt: day(35), endAt: day(75), phase: "UPCOMING", enrollmentStatus: "CLOSED", events: [35] },
        { name: "3D Printer Camp", startAt: day(21), endAt: day(60), phase: "UPCOMING", enrollmentStatus: "OPEN", maxParticipants: 2, enroll: true, events: [21] },
        { name: "Summer Camp", startAt: day(nextYearOffset), endAt: day(nextYearOffset + 42), phase: "UPCOMING", enrollmentStatus: "OPEN", events: [nextYearOffset] },
        { name: "AI CoP", startAt: day(21), endAt: day(60), phase: "UPCOMING", enrollmentStatus: "OPEN", orgMemberOnly: true, events: [21] },
        { name: "FLL", startAt: day(21), endAt: day(60), phase: "UPCOMING", enrollmentStatus: "OPEN", minAge: 12, maxAge: 17, events: [21] },
    ];

    const { leadId, youthIds } = await seedProgramPeople(prisma);

    for (const spec of specs) {
        if (await prisma.program.findFirst({ where: { name: spec.name } })) continue;
        // One transaction per program, so a failed write leaves no half-built program for the next run to skip.
        await prisma.$transaction((tx) => seedSpreadProgram(tx, spec, leadId, youthIds, today));
    }
}

async function seedSpreadProgram(tx: FixtureTx, spec: SeedProgram, leadId: number, youthIds: number[], today: Date): Promise<void> {
    const { events, enroll, saleEnded, ...fields } = spec;
    const program = await tx.program.create({
        data: {
            ...fields,
            ...programNameFields(fields.name),
            leadMentorId: leadId,
            appliesToYear: await seedProgramYear(tx, spec.startAt, spec.endAt),
            maxParticipants: spec.maxParticipants ?? 20,
            saleEndedAt: saleEnded ? (spec.offSaleAt ?? spec.startAt) : null,
        },
    });
    if (enroll) {
        await tx.programParticipant.createMany({
            data: youthIds.map((personId) => ({ programId: program.id, personId, status: "ACTIVE" as const })),
        });
    }
    for (const offset of events) {
        const startAt = new Date(dayFrom(today, offset).getTime() + 17 * 60 * 60 * 1000);
        const endAt = new Date(startAt.getTime() + 2 * 60 * 60 * 1000);
        const past = endAt.getTime() < Date.now();
        const event = await tx.event.create({
            data: {
                name: `${spec.name} session`,
                programId: program.id,
                startAt,
                endAt,
                // Finished programs have their attendance confirmed; a running one leaves it to the lead.
                attendanceConfirmedAt: past && spec.phase === "FINISHED" ? endAt : null,
                attendanceConfirmedById: past && spec.phase === "FINISHED" ? leadId : null,
            },
        });
        if (past && enroll) {
            await tx.visit.createMany({
                data: youthIds.map((personId) => ({ personId, arrivedAt: startAt, departedAt: endAt, associatedEventId: event.id })),
            });
        }
    }
}

// The spread's own people: a lead, an ACTIVE member cleared today who may be named
// to a new program, and a member household whose two youths fill the enrolled programs.
async function seedProgramPeople(prisma: Db): Promise<{ leadId: number; youthIds: number[] }> {
    const today = await seedToday(prisma);
    const lead = await seedLead(prisma, (tx) => tx.person.upsert({
        where: { email: "program.lead@example.com" },
        update: { lastBackgroundCheck: today },
        create: {
            email: "program.lead@example.com",
            name: "Program Lead",
            phone: "555-555-0014",
            dateOfBirth: yearsBefore(today, 45),
            lastBackgroundCheck: today,
            household: { create: { name: "Program Lead Household", orgMembership: { create: { status: "ACTIVE", memberSince: today } } } },
        },
    }));
    await seedEmergencyContact(prisma, lead.householdId);
    await seedSignIn(prisma, lead.id);

    const parent = await seedLead(prisma, (tx) => tx.person.upsert({
        where: { email: "program.family@example.com" },
        update: {},
        create: {
            email: "program.family@example.com",
            name: "Program Family Parent",
            phone: "555-555-0015",
            dateOfBirth: yearsBefore(today, 42),
            household: { create: { name: "Program Family", orgMembership: { create: { status: "ACTIVE", memberSince: today } } } },
        },
    }));

    const youthIds: number[] = [];
    for (const [name, age] of [["Program Family Youth One", 10], ["Program Family Youth Two", 13]] as const) {
        const youth =
            (await prisma.person.findFirst({ where: { name, householdId: parent.householdId } })) ??
            (await prisma.person.create({ data: { name, dateOfBirth: yearsBefore(today, age), householdId: parent.householdId } }));
        youthIds.push(youth.id);
    }
    return { leadId: lead.id, youthIds };
}

// ──────────────────────────────────────────────────────────────────────────
// Macros — additive one-click scenario seeders (each returns a one-line summary for a toast).
// ──────────────────────────────────────────────────────────────────────────

/** + Family — a household with a lead adult, a partner, and a youth. */
export async function createFamily(prisma: Db): Promise<string> {
    const tag = uid();
    const today = await seedToday(prisma);
    // The + Family macro is click-repeatable, so it is the unbounded seed site —
    // it mints like production. (The fixed persona upserts below stay on the
    // sequence; see personIdMintGuard.test.ts.)
    const lead = await seedLead(prisma, async (tx) => {
        const { id: householdId } = await tx.household.create({
            data: { name: `Test Family ${tag}`, line1: `${tag} Maker Way`, orgMembership: { create: { status: "ACTIVE", memberSince: today } } },
        });
        return tx.person.create({
            data: {
                id: await mintPersonId(tx),
                name: `Lead ${tag}`,
                email: `lead.${tag}@example.com`,
                phone: "555-100-0000",
                dateOfBirth: yearsBefore(today, 38),
                householdId,
            },
        });
    });
    const household = { id: lead.householdId };
    await prisma.$transaction(async (tx) =>
        tx.person.create({
            data: {
                id: await mintPersonId(tx),
                name: `Partner ${tag}`,
                email: `partner.${tag}@example.com`,
                dateOfBirth: yearsBefore(today, 36),
                householdId: household.id,
            },
        }),
    );
    await prisma.$transaction(async (tx) =>
        tx.person.create({
            data: { id: await mintPersonId(tx), name: `Kid ${tag}`, dateOfBirth: yearsBefore(today, 9), householdId: household.id },
        }),
    );
    return `Created household "Test Family ${tag}" (lead + partner + 1 youth)`;
}

/** + Program — a program led by the first person with an email, with a couple of active participants. */
export async function createProgram(prisma: Db): Promise<string> {
    const tag = uid();
    const startAt = await seedToday(prisma);
    const endAt = dayFrom(startAt, 60);
    const leader = await prisma.person.findFirst({ where: { email: { not: null } }, orderBy: { id: "asc" }, select: { id: true } });
    if (!leader) throw new Error("+ Program needs a person with an email to lead it: run the seed first.");
    const program = await prisma.program.create({
        data: {
            ...programNameFields(`Test Program ${tag}`),
            leadMentorId: leader.id,
            startAt,
            endAt,
            appliesToYear: await seedProgramYear(prisma, startAt, endAt),
            offSaleAt: endAt,
            phase: "UPCOMING",
            enrollmentStatus: "OPEN",
            minAge: 8,
            maxParticipants: 20,
        },
    });
    const enrollees = await prisma.person.findMany({ take: 2, orderBy: { id: "asc" } });
    for (const p of enrollees) {
        await prisma.programParticipant.create({
            data: { programId: program.id, personId: p.id, status: "ACTIVE" },
        });
    }
    return `Created program "Test Program ${tag}" with ${enrollees.length} participants`;
}

/** + Event — an event (tied to the latest program when one exists) with a few RSVPs. */
export async function createEvent(prisma: Db): Promise<string> {
    const tag = uid();
    const latestProgram = await prisma.program.findFirst({ orderBy: { id: "desc" } });
    const startAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const endAt = new Date(startAt.getTime() + 2 * 60 * 60 * 1000);
    const event = await prisma.event.create({
        data: {
            name: `Test Event ${tag}`,
            programId: latestProgram?.id ?? null,
            startAt,
            endAt,
            description: "Auto-generated dev event",
        },
    });
    const attendees = await prisma.person.findMany({ take: 3, orderBy: { id: "asc" } });
    for (const p of attendees) {
        await prisma.rSVP.create({
            data: { eventId: event.id, personId: p.id, status: "ATTENDING" },
        });
    }
    const where = latestProgram ? ` under program #${latestProgram.id}` : "";
    return `Created event "Test Event ${tag}"${where} with ${attendees.length} RSVPs`;
}

/** + Check-ins — recent visits + badge events so attendance screens have data. */
export async function createCheckins(prisma: Db): Promise<string> {
    const people = await prisma.person.findMany({ take: 5, orderBy: { id: "asc" } });
    let count = 0;
    for (const [i, p] of people.entries()) {
        const arrived = new Date(Date.now() - (i + 1) * 45 * 60 * 1000); // staggered into the past
        await prisma.rawBadgeLog.create({
            data: { personId: p.id, timestamp: arrived, location: "Front Door" },
        });
        await prisma.visit.create({
            data: {
                personId: p.id,
                arrivedAt: arrived,
                // Leave the most recent two still "here" (no departure) for active-visit screens.
                departedAt: i < 2 ? null : new Date(arrived.getTime() + 90 * 60 * 1000),
            },
        });
        count++;
    }
    return count > 0
        ? `Created ${count} check-ins (visits + badge events)`
        : "No participants to check in — seed the baseline first";
}
