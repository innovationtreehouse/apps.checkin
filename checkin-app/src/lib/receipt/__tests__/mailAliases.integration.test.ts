/**
 * @jest-environment node
 */
import { configureReceipt, mailQueueService, type ReceiptConfig } from "@checkin/receipt";
import prisma from "@/lib/prisma";
import { personActor } from "@/lib/auditActor";
import { SELF_GRANT_REFUSAL_TABLE } from "@/lib/membership/selfGrantGuard";
import { removeAliasesForSignInEmail } from "@/lib/person/mailAliases";
import { createInOwnHousehold } from "@/lib/person/ownHousehold";
import { configureRuntime } from "../configure";
import { MAIL_ALIAS_REFUSAL_TABLE, MAX_ALIASES_PER_PERSON, NO_CLAIM, addMailAlias, addOwnMailAlias, approveMailAlias, dropMailClaim, listMailClaims, listOwnMailAliases, mailClaimant, rememberMailAlias, removeMailAlias, removeOwnMailAlias } from "../mailAliases";
import { fixtureClient } from "@/lib/dev/fixtureClient";

jest.mock("@aws-sdk/client-lambda", () => ({ LambdaClient: jest.fn(), InvokeCommand: jest.fn() }));
jest.mock("@checkin/receipt", () => ({
    configureReceipt: jest.fn(),
    createAnthropicOcr: jest.fn(),
    createGmailReader: jest.fn(),
    fixtureOcr: {},
    mailQueueService: { assignedPassingItem: jest.fn() },
}));
jest.mock("@checkin/expense", () => ({ reimbursementStatus: {} }));
jest.mock("@checkin/workflow-mapping", () => ({ ingestReceipt: jest.fn() }));
jest.mock("@checkin/bulk-donation", () => ({ recordInKindDonor: jest.fn(), withdrawInKind: jest.fn() }));
jest.mock("@/lib/catalog/configure", () => ({ getOrg: jest.fn() }));
jest.mock("@/lib/emailOutbox", () => ({ ...jest.requireActual("@/lib/emailOutbox"), deliverOutbox: jest.fn() }));

const TAG = "mailalias";
const ALIAS_NOTICES = ["receipt.mailAliasConfirmed", "receipt.mailAliasRemoved"];
const passingItem = jest.mocked(mailQueueService.assignedPassingItem);

function resolver() {
    configureRuntime();
    const config = jest.mocked(configureReceipt).mock.calls.at(-1)?.[0] as ReceiptConfig;
    return config.people?.submitterByEmail as (address: string) => Promise<{ id: number } | null>;
}

async function signedIn(local: string, domain = "example.com") {
    const person = await createInOwnHousehold(prisma, { name: `${TAG} ${local}`, email: `${TAG}.${local}@${domain}`, isDeclaredAdult: true });
    await prisma.account.create({ data: { userId: person.id, type: "oauth", provider: "google", providerAccountId: `${TAG}-${person.id}` } });
    await prisma.personRole.create({ data: { personId: person.id, role: "FINANCE" } });
    return person;
}

describe("mail aliases", () => {
    let actor: Awaited<ReturnType<typeof signedIn>>;
    let pat: Awaited<ReturnType<typeof signedIn>>;
    let other: Awaited<ReturnType<typeof signedIn>>;
    const add = (address: string, personEmail = pat.email ?? "", actorId = actor.id) => addMailAlias(actorId, { personEmail, address });

    beforeEach(async () => {
        passingItem.mockReset();
        actor = await signedIn("actor");
        pat = await signedIn("pat", "gmail.com");
        other = await signedIn("other");
    });

    afterEach(async () => {
        const people = await prisma.person.findMany({ where: { name: { startsWith: TAG } }, select: { id: true, householdId: true } });
        const ids = people.map((p) => p.id);
        await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { tableName: "PersonMailAlias" }, { tableName: MAIL_ALIAS_REFUSAL_TABLE }] } });
        await prisma.emailOutbox.deleteMany({ where: { templateKey: { in: ALIAS_NOTICES } } });
        await prisma.person.deleteMany({ where: { id: { in: ids } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
    });

    describe("adding", () => {
        it("lowercases and trims before insert, and records the actor with a CREATE audit row carrying no address", async () => {
            const alias = await add("  Work.Pat+R@Example.COM ");
            expect(alias.address).toBe("work.pat+r@example.com");
            const row = await prisma.personMailAlias.findUniqueOrThrow({ where: { id: alias.id } });
            expect(row).toMatchObject({ canonicalKey: "work.pat@example.com", addedById: actor.id, approvedAt: null });
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "PersonMailAlias", affectedEntityId: alias.id } });
            expect(audit).toMatchObject({ action: "CREATE", actorId: actor.id, secondaryAffectedEntity: pat.id });
            expect(JSON.stringify(audit.newData)).not.toContain("example.com");
        });

        it("refuses a differently cased duplicate of an existing alias", async () => {
            await add("dup@example.com");
            await expect(add("DUP@example.com")).rejects.toMatchObject({ status: 409 });
        });

        it("refuses an address on another person's sign-in or alias by canonical key, and audits it", async () => {
            await expect(add(`${TAG}.other+x@example.com`)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("sign-in") });
            await add("shared@example.com", other.email ?? "");
            await expect(add("shared+y@example.com")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("alias") });
            expect(await prisma.auditLog.count({ where: { tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: pat.id, action: "EDIT" } })).toBe(2);
        });

        it("allows the same person's dot and plus variants, and refuses their exact sign-in address", async () => {
            await expect(add(`${TAG}.p.at@gmail.com`)).resolves.toBeDefined();
            await expect(add(`${TAG}.pat+r@gmail.com`)).resolves.toBeDefined();
            await expect(add(pat.email ?? "")).rejects.toMatchObject({ status: 409 });
        });

        it("refuses a sign-in email nobody has, and adds nothing", async () => {
            await expect(add("work@example.com", `${TAG}.nobody@example.com`)).rejects.toMatchObject({ status: 404, message: "Nobody signs in with that email" });
            expect(await prisma.personMailAlias.count({ where: { address: "work@example.com" } })).toBe(0);
        });

        it("finds the person by exactly the sign-in email, ignoring case, when another differs only where it has an underscore", async () => {
            const near = await signedIn("janexdoe");
            await expect(add("work@example.com", `${TAG}.jane_doe@example.com`)).rejects.toMatchObject({ status: 404 });
            const jane = await signedIn("jane_doe");
            expect(await add("work@example.com", ` ${TAG}.Jane_Doe@Example.com `)).toMatchObject({ personId: jane.id });
            expect(await prisma.personMailAlias.count({ where: { personId: near.id } })).toBe(0);
        });

        it("refuses the receipt mailbox's own address", async () => {
            process.env.RECEIPT_MAILBOX_ADDRESS = "receipts@example.com";
            await expect(add("Receipts+x@example.com")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("mailbox") });
            delete process.env.RECEIPT_MAILBOX_ADDRESS;
        });

        it("refuses the actor and their household, under the self-grant refusal table", async () => {
            await expect(add("mine@example.com", actor.email ?? "")).rejects.toMatchObject({ status: 403 });
            const spouse = await fixtureClient.person.create({ data: { id: pat.id + 100_000, name: `${TAG} spouse`, email: `${TAG}.spouse@example.com`, householdId: actor.householdId } });
            await expect(add("spouse-alias@example.com", spouse.email ?? "")).rejects.toMatchObject({ status: 403 });
            const spouseAlias = await add("spouse-other@example.com", spouse.email ?? "", pat.id);
            passingItem.mockResolvedValue({ id: 5 });
            await expect(approveMailAlias(actor.id, spouseAlias.id)).rejects.toMatchObject({ status: 403 });
            // Scoped to this grant: an earlier suite's refusal row can carry an actor id that minting has since reissued.
            const refusals = await prisma.auditLog.findMany({
                where: { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: actor.id, action: "EDIT", newData: { path: ["table"], equals: "PersonMailAlias" } },
                orderBy: { id: "asc" },
            });
            expect(refusals).toEqual([
                expect.objectContaining({ affectedEntityId: actor.id, newData: expect.objectContaining({ attempted: { personId: actor.id } }) }),
                expect.objectContaining({ affectedEntityId: spouse.id, newData: expect.objectContaining({ attempted: { personId: spouse.id } }) }),
                expect.objectContaining({ affectedEntityId: spouse.id, newData: expect.objectContaining({ attempted: { approveAliasId: spouseAlias.id } }) }),
            ]);
            expect(passingItem).not.toHaveBeenCalled();
        });
    });

    describe("approving", () => {
        it("refuses without an assigned passing item, and writes a refusal row", async () => {
            const alias = await add("first@example.com");
            passingItem.mockResolvedValue(null);
            await expect(approveMailAlias(actor.id, alias.id)).rejects.toMatchObject({ status: 409 });
            expect(passingItem).toHaveBeenCalledWith("first@example.com", pat.id);
            expect((await prisma.personMailAlias.findUniqueOrThrow({ where: { id: alias.id } })).approvedAt).toBeNull();
            expect(await prisma.auditLog.count({ where: { tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: alias.id, secondaryAffectedEntity: pat.id } })).toBe(1);
        });

        it("refuses the alias holder themself", async () => {
            const alias = await add("first@example.com");
            passingItem.mockResolvedValue({ id: 5 });
            await expect(approveMailAlias(pat.id, alias.id)).rejects.toMatchObject({ status: 403 });
        });

        it("approves with the item named in an EDIT audit row, and only then resolves", async () => {
            const alias = await add("first@example.com");
            const resolve = resolver();
            expect(await resolve("first@example.com")).toBeNull();
            passingItem.mockResolvedValue({ id: 5 });
            expect(await approveMailAlias(actor.id, alias.id)).toMatchObject({ approvedById: actor.id });
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "PersonMailAlias", affectedEntityId: alias.id, action: "EDIT" } });
            expect(audit.newData).toMatchObject({ mailItemId: 5 });
            expect(await resolve("first@example.com")).toMatchObject({ id: pat.id });
        });
    });

    describe("remembering while assigning", () => {
        const remember = (address: string, assign: () => Promise<string> = async () => "r-1", personId = pat.id, actorId = actor.id) =>
            rememberMailAlias({ actorId, personId, address, mailItemId: 9 }, assign);

        it("adds and approves the alias around the assign, with the add's and the approval's audit rows", async () => {
            expect(await remember("Pat.Work@Example.com")).toBe("r-1");
            const alias = await prisma.personMailAlias.findUniqueOrThrow({ where: { address: "pat.work@example.com" } });
            expect(alias).toMatchObject({ personId: pat.id, addedById: actor.id, approvedById: actor.id, approvedAt: expect.any(Date) });
            const audits = await prisma.auditLog.findMany({ where: { tableName: "PersonMailAlias", affectedEntityId: alias.id }, orderBy: { id: "asc" } });
            expect(audits.map((a) => [a.action, a.newData])).toEqual([
                ["CREATE", { personId: pat.id }],
                ["EDIT", { approved: true, mailItemId: 9 }],
            ]);
            expect(await resolver()("pat.work@example.com")).toMatchObject({ id: pat.id });
        });

        it("approves the same person's pending alias on that address instead of adding one", async () => {
            const pending = await add("pending@example.com");
            await remember("pending@example.com");
            expect(await prisma.personMailAlias.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ approvedById: actor.id });
            expect(await prisma.personMailAlias.count({ where: { address: "pending@example.com" } })).toBe(1);
        });

        it("rolls the alias and its audit rows back when the assign fails", async () => {
            await expect(remember("rollback@example.com", async () => {
                throw new Error("claim lost");
            })).rejects.toThrow("claim lost");
            expect(await prisma.personMailAlias.count({ where: { address: "rollback@example.com" } })).toBe(0);
            expect(await prisma.auditLog.count({ where: { tableName: "PersonMailAlias", secondaryAffectedEntity: pat.id } })).toBe(0);
        });

        it("refuses an address the add would refuse, audits it, and never assigns", async () => {
            const assign = jest.fn(async () => "r-1");
            await add("taken@example.com", other.email ?? "");
            await expect(remember("taken@example.com", assign)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("alias") });
            await expect(remember(other.email ?? "", assign)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("sign-in") });
            expect(assign).not.toHaveBeenCalled();
            expect(await prisma.auditLog.count({ where: { tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: pat.id, newData: { path: ["attempted"], equals: "remember" } } })).toBe(2);
        });

        it("refuses the actor's own household and never assigns", async () => {
            const assign = jest.fn(async () => "r-1");
            await expect(remember("mine@example.com", assign, actor.id)).rejects.toMatchObject({ status: 403 });
            expect(assign).not.toHaveBeenCalled();
            expect(await prisma.personMailAlias.count({ where: { address: "mine@example.com" } })).toBe(0);
        });
    });

    describe("a person's own addresses", () => {
        it("adds one as self-added and waiting, lists it as theirs and as a claim, and never resolves it", async () => {
            const own = await addOwnMailAlias(pat.id, { address: " Pat.Home@Example.com " });
            expect(own).toMatchObject({ address: "pat.home@example.com", personId: pat.id, addedById: pat.id, approvedAt: null });
            expect(await listOwnMailAliases(pat.id)).toEqual([own]);
            expect(await listOwnMailAliases(other.id)).toEqual([]);
            expect(await listMailClaims()).toEqual(expect.arrayContaining([expect.objectContaining({ id: own.id, person: { id: pat.id, name: pat.name } })]));
            expect(await mailClaimant("pat.home@example.com")).toEqual({ personId: pat.id, email: pat.email });
            expect(await resolver()("pat.home@example.com")).toBeNull();
        });

        it("refuses what a finance add refuses", async () => {
            await expect(addOwnMailAlias(pat.id, { address: other.email })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("sign-in") });
            await add("taken@example.com", other.email ?? "");
            await expect(addOwnMailAlias(pat.id, { address: "taken@example.com" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("alias") });
            await expect(addOwnMailAlias(pat.id, { address: "not an email" })).rejects.toMatchObject({ status: 400 });
        });

        it("refuses any add past two per person, counting approved and finance-added addresses, and allows one once one goes", async () => {
            expect(MAX_ALIASES_PER_PERSON).toBe(2);
            const own = await addOwnMailAlias(pat.id, { address: "pat.cap0@example.com" });
            const added = await add("pat.cap1@example.com");
            passingItem.mockResolvedValue({ id: 5 });
            await approveMailAlias(actor.id, added.id);
            await expect(addOwnMailAlias(pat.id, { address: "pat.over@example.com" })).rejects.toMatchObject({ status: 409 });
            await expect(add("pat.over@example.com")).rejects.toMatchObject({ status: 409 });
            const assign = jest.fn(async () => "r-1");
            await expect(rememberMailAlias({ actorId: actor.id, personId: pat.id, address: "pat.over@example.com", mailItemId: 9 }, assign)).rejects.toMatchObject({ status: 409 });
            expect(assign).not.toHaveBeenCalled();
            expect(await prisma.auditLog.count({ where: { tableName: MAIL_ALIAS_REFUSAL_TABLE, affectedEntityId: pat.id, newData: { path: ["reason"], equals: "limit" } } })).toBe(3);
            await removeOwnMailAlias(pat.id, own.id);
            await expect(addOwnMailAlias(pat.id, { address: "pat.over@example.com" })).resolves.toMatchObject({ address: "pat.over@example.com" });
        });

        it("does not count an address finance added as a claim", async () => {
            const alias = await add("finance-added@example.com");
            expect((await listMailClaims()).map((c) => c.id)).not.toContain(alias.id);
            expect(await mailClaimant("finance-added@example.com")).toBeNull();
        });

        it("removes only the person's own address, with a DELETE audit row", async () => {
            const own = await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            await expect(removeOwnMailAlias(other.id, own.id)).rejects.toMatchObject({ status: 404 });
            expect(await removeOwnMailAlias(pat.id, own.id)).toMatchObject({ id: own.id });
            expect(await prisma.personMailAlias.count({ where: { id: own.id } })).toBe(0);
            expect(await prisma.auditLog.count({ where: { tableName: "PersonMailAlias", affectedEntityId: own.id, action: "DELETE", actorId: pat.id } })).toBe(1);
        });
    });

    describe("whose mail an address may be", () => {
        const at = async (...addresses: string[]) => {
            configureRuntime();
            const config = jest.mocked(configureReceipt).mock.calls.at(-1)?.[0] as ReceiptConfig;
            return (await config.people?.personIdsAt?.(addresses))?.sort((a, b) => a - b);
        };

        it("finds a person by sign-in email in any case, though they never signed in and can't submit receipts", async () => {
            const child = await createInOwnHousehold(prisma, { name: `${TAG} child`, email: `${TAG}.child@example.com`, isDeclaredAdult: false });
            expect(await resolver()(child.email ?? "")).toBeNull();
            expect(await at(` ${TAG}.Child@Example.com `)).toEqual([child.id]);
        });

        it("finds a person by an approved alias and by one still waiting", async () => {
            await addOwnMailAlias(pat.id, { address: "pat.waiting@example.com" });
            expect(await at("Pat.Waiting@example.com")).toEqual([pat.id]);
            await rememberMailAlias({ actorId: actor.id, personId: pat.id, address: "pat.approved@example.com", mailItemId: 9 }, async () => "r-1");
            expect(await at("pat.approved@example.com")).toEqual([pat.id]);
        });

        it("finds everyone behind several addresses, and nobody at an unknown or blank one", async () => {
            expect(await at(pat.email ?? "", "stranger@example.com", other.email ?? "")).toEqual([pat.id, other.id].sort((a, b) => a - b));
            expect(await at("stranger@example.com", "")).toEqual([]);
        });
    });

    describe("confirming a claim", () => {
        it("approves the claim around the assign, names the mail item, and emails the person", async () => {
            const own = await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            expect(await rememberMailAlias({ actorId: actor.id, personId: pat.id, address: "pat.home@example.com", mailItemId: 9 }, async () => "r-1")).toBe("r-1");
            expect(await prisma.personMailAlias.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ approvedById: actor.id, approvedAt: expect.any(Date) });
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "PersonMailAlias", affectedEntityId: own.id, action: "EDIT" } });
            expect(audit.newData).toEqual({ approved: true, mailItemId: 9 });
            expect(await prisma.emailOutbox.findMany({ where: { templateKey: "receipt.mailAliasConfirmed" }, select: { recipient: true } })).toEqual([{ recipient: pat.email }]);
            expect(await mailClaimant("pat.home@example.com")).toBeNull();
        });

        it("refuses the claimant themself and never assigns", async () => {
            await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            const assign = jest.fn(async () => "r-1");
            await expect(rememberMailAlias({ actorId: pat.id, personId: pat.id, address: "pat.home@example.com", mailItemId: 9 }, assign)).rejects.toMatchObject({ status: 403 });
            expect(assign).not.toHaveBeenCalled();
            expect(await mailClaimant("pat.home@example.com")).toEqual({ personId: pat.id, email: pat.email });
        });

        it("emails the person when finance approves their claim on Mail aliases", async () => {
            const own = await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            passingItem.mockResolvedValue({ id: 5 });
            await approveMailAlias(actor.id, own.id);
            expect(await prisma.emailOutbox.count({ where: { templateKey: "receipt.mailAliasConfirmed", recipient: pat.email ?? "" } })).toBe(1);
        });
    });

    describe("not theirs", () => {
        const drop = (actorId: number, discard: () => Promise<string> = async () => "discarded") =>
            dropMailClaim({ actorId, address: "pat.home@example.com", mailItemId: 11 }, discard);

        it("deletes the claim around the discard, audits the mail item, and emails the person", async () => {
            const own = await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            expect(await drop(actor.id)).toBe("discarded");
            expect(await prisma.personMailAlias.count({ where: { id: own.id } })).toBe(0);
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "PersonMailAlias", affectedEntityId: own.id, action: "DELETE" } });
            expect(audit).toMatchObject({ actorId: actor.id, newData: { reason: "not_theirs", mailItemId: 11 } });
            expect(await prisma.emailOutbox.count({ where: { templateKey: "receipt.mailAliasRemoved", recipient: pat.email ?? "" } })).toBe(1);
        });

        it("refuses the claimant themself and keeps the claim and the mail", async () => {
            await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            const discard = jest.fn(async () => "discarded");
            await expect(drop(pat.id, discard)).rejects.toMatchObject({ status: 403 });
            expect(discard).not.toHaveBeenCalled();
            expect(await mailClaimant("pat.home@example.com")).not.toBeNull();
        });

        it("keeps the claim when the discard fails", async () => {
            await addOwnMailAlias(pat.id, { address: "pat.home@example.com" });
            await expect(drop(actor.id, async () => { throw new Error("item gone"); })).rejects.toThrow("item gone");
            expect(await mailClaimant("pat.home@example.com")).not.toBeNull();
            expect(await prisma.emailOutbox.count({ where: { templateKey: "receipt.mailAliasRemoved" } })).toBe(0);
        });

        it("refuses an address nobody claimed", async () => {
            await add("pat.home@example.com");
            await expect(drop(actor.id)).rejects.toMatchObject({ status: 409, message: NO_CLAIM });
        });
    });

    describe("resolving", () => {
        const approved = async (address: string, personId: number) =>
            prisma.personMailAlias.create({ data: { personId, address, canonicalKey: address, addedById: actor.id, approvedAt: new Date(), approvedById: actor.id } });

        it("answers the same person for the sign-in address and an approved alias, so limits keyed on the id are shared", async () => {
            await approved("second@example.com", pat.id);
            const resolve = resolver();
            expect((await resolve("second@example.com"))?.id).toBe(pat.id);
            expect((await resolve(pat.email ?? ""))?.id).toBe(pat.id);
        });

        it("resolves a sign-in address with an underscore, in any case, when another person's differs only there", async () => {
            const near = await signedIn("janexdoe");
            const jane = await signedIn("jane_doe");
            const resolve = resolver();
            expect((await resolve(`${TAG}.Jane_Doe@Example.com`))?.id).toBe(jane.id);
            expect((await resolve(near.email ?? ""))?.id).toBe(near.id);
        });

        it("resolves to nobody when an address matches two people", async () => {
            await approved(other.email ?? "", pat.id);
            expect(await resolver()(other.email ?? "")).toBeNull();
        });

        it("stops resolving once the alias is removed, with a DELETE audit row", async () => {
            const alias = await approved("gone@example.com", pat.id);
            const resolve = resolver();
            expect(await resolve("gone@example.com")).not.toBeNull();
            await removeMailAlias(actor.id, alias.id);
            expect(await resolve("gone@example.com")).toBeNull();
            expect(await prisma.auditLog.count({ where: { tableName: "PersonMailAlias", affectedEntityId: alias.id, action: "DELETE" } })).toBe(1);
        });
    });

    describe("finance removing an address", () => {
        it("removes their own and one of their household's, with no self-grant refusal", async () => {
            const spouse = await fixtureClient.person.create({ data: { id: pat.id + 100_000, name: `${TAG} spouse`, email: `${TAG}.spouse@example.com`, householdId: actor.householdId } });
            const own = await addOwnMailAlias(actor.id, { address: "actor.home@example.com" });
            const spouses = await addOwnMailAlias(spouse.id, { address: "spouse.home@example.com" });
            for (const { id } of [own, spouses]) await expect(removeMailAlias(actor.id, id)).resolves.toMatchObject({ id });
            expect(await prisma.personMailAlias.count({ where: { id: { in: [own.id, spouses.id] } } })).toBe(0);
            expect(await prisma.auditLog.count({ where: { tableName: SELF_GRANT_REFUSAL_TABLE, actorId: actor.id, newData: { path: ["table"], equals: "PersonMailAlias" } } })).toBe(0);
        });
    });

    describe("a sign-in email change", () => {
        it("removes every alias on the canonical key, with an audit row naming the cause", async () => {
            const mine = await add("taken@example.com");
            const variant = await add("taken+r@example.com");
            await prisma.$transaction((tx) => removeAliasesForSignInEmail(tx, "Taken@example.com", personActor(actor.id), "board_email_change"));
            expect(await prisma.personMailAlias.count({ where: { id: { in: [mine.id, variant.id] } } })).toBe(0);
            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "PersonMailAlias", affectedEntityId: mine.id, action: "DELETE" } });
            expect(audit).toMatchObject({ secondaryAffectedEntity: pat.id, newData: { cause: "board_email_change" } });
        });

        it("serialises with an add on the same key: whichever commits second sees the other", async () => {
            const results = await Promise.allSettled([
                add("race@example.com"),
                prisma.$transaction(async (tx) => {
                    await removeAliasesForSignInEmail(tx, "race@example.com", personActor(actor.id), "board_email_change");
                    await tx.person.update({ where: { id: other.id }, data: { email: "race@example.com" } });
                }),
            ]);
            expect(results[1].status).toBe("fulfilled");
            expect(await prisma.personMailAlias.count({ where: { address: "race@example.com" } })).toBe(0);
        });
    });
});
