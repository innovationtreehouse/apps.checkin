/**
 * Type assertions for the sealed client. They run under tsc; the single jest
 * case only keeps this file a valid suite.
 */
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { DelegateModel } from "@checkin/lifecycle";
import type { Equal, Expect } from "..";
import type { ownedDelegate } from "../machine";
import type {
    Governed,
    OwnColumns,
    Registry,
    Removed,
    RemovedOnlyByItsMachine,
    SealData,
    SealedClient,
    SealedClientOf,
    SealedModels,
    SealedTx,
    SealedTxOf,
    SealedWriteArgs,
    WrittenOnlyByItsMachine,
} from "../sealed";

type Assignable<A, B> = [A] extends [B] ? true : false;

/** A registry entry that exists only here. */
type TestRegistry = { OrgMembership: "status" };
type Tx = SealedTxOf<TestRegistry>;
type Client = SealedClientOf<TestRegistry>;
type Args = SealedWriteArgs<"OrgMembership", TestRegistry>;
type HouseholdArgs = SealedWriteArgs<"Household", TestRegistry>;
type PersonArgs = SealedWriteArgs<"Person", TestRegistry>;
type VisitArgs = SealedWriteArgs<"Visit", TestRegistry>;

// The app's registry seals the household status, the enrollment columns, and a person's household and check date, so the app's clients refuse a direct write of any.
export type _Governed = Expect<
    Equal<
        Governed,
        {
            OrgMembership: "status";
            ProgramParticipant: "status" | "inventoryHeldAt" | "isPaymentPlanRequested" | "paymentPlanDeniedAt" | "feeHelpRequest";
            Person: "householdId" | "household" | "lastBackgroundCheck";
            Household: "householdMembers";
        }
    >
>;
export type _HouseholdSealed = Expect<Equal<Assignable<"OrgMembership" | "Household" | "Person", SealedModels<Governed>>, true>>;
export type _AppTxNotFull = Expect<Equal<Assignable<SealedTx, Prisma.TransactionClient>, false>>;
type AppMembership = SealedClient["orgMembership"];
export type _AppUpdateRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "ACTIVE" } }, Parameters<AppMembership["update"]>[0]>, false>>;
export type _AppUpdateManyRefuses = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { status: "DENIED" } }, Parameters<SealedTx["orgMembership"]["updateMany"]>[0]>, false>
>;
export type _AppUpdateAccepts = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { notRenewingYear: null } }, Parameters<AppMembership["update"]>[0]>, true>
>;
export type _UnrelatedDelegateUnchanged = Expect<Equal<SealedClient["boardSettings"], PrismaClient["boardSettings"]>>;
export type _EnrollmentRemoved = Expect<Equal<Removed, "ProgramParticipant">>;
export type _AppDeletes = Expect<Equal<Assignable<{ where: { id: 1 } }, Parameters<SealedTx["orgMembership"]["delete"]>[0]>, true>>;

// Outside the enrollment machine, the app's clients cannot write an enrollment column or delete an enrollment row.
type AppEnrollment = SealedTx["programParticipant"];
type EnrollmentUpdate = Parameters<AppEnrollment["updateMany"]>[0];
type EnrollmentKey = { programId_personId: { programId: 1; personId: 2 } };
export type _AppEnrollmentColumnsRefused = Expect<
    Equal<
        [
            Assignable<{ where: { programId: 1 }; data: { status: "WITHDRAWN" } }, EnrollmentUpdate>,
            Assignable<{ where: { programId: 1 }; data: { inventoryHeldAt: Date } }, EnrollmentUpdate>,
            Assignable<{ where: { programId: 1 }; data: { isPaymentPlanRequested: true } }, EnrollmentUpdate>,
            Assignable<{ where: { programId: 1 }; data: { paymentPlanDeniedAt: Date } }, EnrollmentUpdate>,
            Assignable<{ where: { programId: 1 }; data: { feeHelpRequest: "DENIED" } }, EnrollmentUpdate>,
            Assignable<{ where: EnrollmentKey; data: { status: "ACTIVE" } }, Parameters<AppEnrollment["update"]>[0]>,
            Assignable<{ data: { programId: 1; personId: 2; status: "ACTIVE" } }, Parameters<AppEnrollment["create"]>[0]>,
        ],
        [false, false, false, false, false, false, false]
    >
>;
export type _AppEnrollmentOtherColumnsAccepted = Expect<Equal<Assignable<{ where: { programId: 1 }; data: { endedAt: null } }, EnrollmentUpdate>, true>>;
export type _AppEnrollmentNoDelete = Expect<Equal<["delete" extends keyof AppEnrollment ? true : false, "deleteMany" extends keyof SealedClient["programParticipant"] ? true : false], [false, false]>>;

// Outside the person commands, the app's clients cannot set a person's household, by its column or through the relation from either side, at any depth, nor their check date.
// Each write is refused under the app's registry and accepted under one that leaves the person alone.
type PersonWrites<G extends Registry> = [
    Assignable<{ data: { name: "x"; householdId: 1 } }, SealedWriteArgs<"Person", G>["create"]>,
    Assignable<{ where: { id: 1 }; data: { householdId: 2 } }, SealedWriteArgs<"Person", G>["update"]>,
    Assignable<{ where: { householdId: 1 }; data: { householdId: 2 } }, SealedWriteArgs<"Person", G>["updateMany"]>,
    Assignable<{ data: { name: "x"; householdId: 1 }[] }, SealedWriteArgs<"Person", G>["createMany"]>,
    Assignable<{ where: { id: 1 }; data: { lastBackgroundCheck: Date } }, SealedWriteArgs<"Person", G>["update"]>,
    Assignable<{ where: { id: 1 }; update: { lastBackgroundCheck: Date }; create: { name: "x"; householdId: 1 } }, SealedWriteArgs<"Person", G>["upsert"]>,
    Assignable<{ data: { name: "x"; household: { connect: { id: 1 } } } }, SealedWriteArgs<"Person", G>["create"]>,
    Assignable<{ data: { name: "x"; household: { create: { name: "x" } } } }, SealedWriteArgs<"Person", G>["create"]>,
    Assignable<{ data: { name: "x"; household: { connectOrCreate: { where: { id: 1 }; create: { name: "x" } } } } }, SealedWriteArgs<"Person", G>["create"]>,
    Assignable<{ where: { id: 1 }; data: { household: { connect: { id: 2 } } } }, SealedWriteArgs<"Person", G>["update"]>,
    Assignable<{ where: { id: 1 }; data: { household: { update: { name: "x" } } } }, SealedWriteArgs<"Person", G>["update"]>,
    Assignable<{ data: { name: "x"; householdMembers: { create: { name: "x" } } } }, SealedWriteArgs<"Household", G>["create"]>,
    Assignable<{ data: { name: "x"; householdMembers: { connect: { id: 1 } } } }, SealedWriteArgs<"Household", G>["create"]>,
    Assignable<{ where: { id: 1 }; data: { householdMembers: { connect: { id: 1 } } } }, SealedWriteArgs<"Household", G>["update"]>,
    Assignable<{ where: { id: 1 }; data: { householdMembers: { set: [{ id: 1 }] } } }, SealedWriteArgs<"Household", G>["update"]>,
    Assignable<{ where: { id: 1 }; data: { householdMembers: { disconnect: { id: 1 } } } }, SealedWriteArgs<"Household", G>["update"]>,
    Assignable<{ where: { id: 1 }; data: { person: { update: { household: { connect: { id: 2 } } } } } }, SealedWriteArgs<"Visit", G>["update"]>,
    Assignable<{ where: { id: 1 }; data: { person: { update: { lastBackgroundCheck: Date } } } }, SealedWriteArgs<"Visit", G>["update"]>,
    Assignable<{ data: { arrivedAt: Date; person: { create: { name: "x"; household: { connect: { id: 1 } } } } } }, SealedWriteArgs<"Visit", G>["create"]>,
    Assignable<
        { data: { arrivedAt: Date; person: { connectOrCreate: { where: { id: 1 }; create: { name: "x"; household: { create: { name: "x" } } } } } } },
        SealedWriteArgs<"Visit", G>["create"]
    >,
];
type Twenty<B> = [B, B, B, B, B, B, B, B, B, B, B, B, B, B, B, B, B, B, B, B];
export type _AppPersonHouseholdRefused = Expect<Equal<PersonWrites<Governed>, Twenty<false>>>;
export type _PersonHouseholdWritableUnsealed = Expect<Equal<PersonWrites<TestRegistry>, Twenty<true>>>;
export type _AppPersonOtherWritesAccepted = Expect<
    Equal<
        [
            Assignable<{ where: { id: 1 }; data: { name: "x" } }, Parameters<SealedTx["person"]["update"]>[0]>,
            Assignable<{ where: { id: 1 }; data: { name: "x" } }, Parameters<SealedTx["household"]["update"]>[0]>,
            Assignable<{ where: { id: 1 }; data: { person: { connect: { id: 2 } } } }, Parameters<SealedTx["visit"]["update"]>[0]>,
        ],
        [true, true, true]
    >
>;
// A relation field is registered beside the scalar columns, and seals every nested write through it.
export type _RelationOwnColumn = Expect<Equal<OwnColumns<"Person", Governed>, "householdId" | "household" | "lastBackgroundCheck">>;
type RelationArgs = SealedWriteArgs<"Person", { Person: "household" }>;
export type _RelationBrandOnly = Expect<Equal<RelationArgs["update"]["data"]["household"], WrittenOnlyByItsMachine | undefined>>;
export type _RelationOnlySealsItself = Expect<Equal<Assignable<{ where: { id: 1 }; data: { householdId: 2 } }, RelationArgs["update"]>, true>>;

// The person commands' delegate takes only a model the client has, and has Prisma's own types.
export type _OwnedDelegateModels = Expect<
    Equal<[Assignable<"Person", DelegateModel<Prisma.TransactionClient>>, Assignable<"Persn", DelegateModel<Prisma.TransactionClient>>], [true, false]>
>;
export type _OwnedDelegateFull = Expect<Equal<ReturnType<typeof ownedDelegate<"Person">>, Prisma.TransactionClient["person"]>>;

// A removed model's delegate cannot delete, at the top level or through a nested relation write.
type RemovedTx = SealedTxOf<Record<never, never>, "ProgramParticipant">;
type RemovedPersonArgs = SealedWriteArgs<"Person", Record<never, never>, "ProgramParticipant">;
export type _RemovedSealed = Expect<Equal<Assignable<"ProgramParticipant" | "Person" | "Program", SealedModels<Record<never, never>, "ProgramParticipant">>, true>>;
export type _RemovedNoDelete = Expect<Equal<"delete" extends keyof RemovedTx["programParticipant"] ? true : false, false>>;
export type _RemovedNoDeleteMany = Expect<Equal<"deleteMany" extends keyof RemovedTx["programParticipant"] ? true : false, false>>;
export type _RemovedStillUpdates = Expect<
    Equal<Assignable<{ where: { programId_personId: { programId: 1; personId: 2 } }; data: { status: "ACTIVE" } }, Parameters<RemovedTx["programParticipant"]["update"]>[0]>, true>
>;
export type _NestedDeleteManyRefuses = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { programParticipants: { deleteMany: { programId: 1 } } } }, RemovedPersonArgs["update"]>, false>
>;
export type _NestedDeleteRefuses = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { programParticipants: { delete: { programId_personId: { programId: 1; personId: 1 } } } } }, RemovedPersonArgs["update"]>, false>
>;
export type _NestedBrandOnly = Expect<
    Equal<NonNullable<RemovedPersonArgs["update"]["data"]["programParticipants"]>["deleteMany"], RemovedOnlyByItsMachine | undefined>
>;
export type _NestedOtherWritesAccepted = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { programParticipants: { updateMany: { where: { programId: 1 }; data: { endedAt: null } } } } }, RemovedPersonArgs["update"]>, true>
>;
export type _OtherModelDeletes = Expect<Equal<"delete" extends keyof RemovedTx["visit"] ? true : false, true>>;

// The governed model, and every model a chain of nested writes reaches it from, is sealed.
export type _OwnColumn = Expect<Equal<OwnColumns<"OrgMembership", TestRegistry>, "status">>;
export type _ModelsSealed = Expect<Equal<Assignable<"OrgMembership" | "Household" | "Person" | "Visit", SealedModels<TestRegistry>>, true>>;

export type _SeveralColumns = Expect<
    Equal<OwnColumns<"ProgramParticipant", { ProgramParticipant: "status" | "inventoryHeldAt" }>, "status" | "inventoryHeldAt">
>;

// The column accepts only the brand, in every arm of the data union.
type UpdateData = SealData<"OrgMembership", Prisma.OrgMembershipUpdateArgs["data"], TestRegistry>;
export type _BrandOnly = Expect<Equal<UpdateData["status"], WrittenOnlyByItsMachine | undefined>>;

// Each write method refuses the column and accepts the others.
export type _UpdateRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "ACTIVE" } }, Args["update"]>, false>>;
export type _UpdateAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { isVolunteerFamily: true } }, Args["update"]>, true>>;
export type _UpdateManyRefuses = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "DENIED" } }, Args["updateMany"]>, false>>;
export type _UpdateManyAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { notRenewingYear: null } }, Args["updateMany"]>, true>>;
export type _CreateRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; memberSince: Date; status: "ACTIVE" } }, Args["create"]>, false>>;
export type _CreateAccepts = Expect<Equal<Assignable<{ data: { householdId: 1; memberSince: Date } }, Args["create"]>, true>>;
export type _CreateManyArrayRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; memberSince: Date; status: "ACTIVE" }[] }, Args["createMany"]>, false>>;
export type _CreateManyOneRefuses = Expect<Equal<Assignable<{ data: { householdId: 1; memberSince: Date; status: "ACTIVE" } }, Args["createMany"]>, false>>;
export type _CreateManyAccepts = Expect<Equal<Assignable<{ data: { householdId: 1; memberSince: Date }[]; skipDuplicates: true }, Args["createMany"]>, true>>;
export type _UpsertUpdateRefuses = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { status: "ACTIVE" }; create: { householdId: 1; memberSince: Date } }, Args["upsert"]>, false>
>;
export type _UpsertCreateRefuses = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { isVolunteerFamily: true }; create: { householdId: 1; memberSince: Date; status: "ACTIVE" } }, Args["upsert"]>, false>
>;
export type _UpsertAccepts = Expect<
    Equal<Assignable<{ where: { householdId: 1 }; update: { isVolunteerFamily: true }; create: { householdId: 1; memberSince: Date } }, Args["upsert"]>, true>
>;

// A nested write that sets the column is refused at any depth; other nested writes are not.
export type _NestedUpdateRefuses = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { orgMembership: { update: { status: "ACTIVE" } } } }, HouseholdArgs["update"]>, false>
>;
export type _NestedCreateRefuses = Expect<
    Equal<Assignable<{ data: { name: "x"; orgMembership: { create: { memberSince: Date; status: "ACTIVE" } } } }, HouseholdArgs["create"]>, false>
>;
export type _NestedUpsertRefuses = Expect<
    Equal<
        Assignable<
            { where: { id: 1 }; data: { orgMembership: { upsert: { create: { memberSince: Date; isVolunteerFamily: true }; update: { status: "ACTIVE" } } } } },
            HouseholdArgs["update"]
        >,
        false
    >
>;
export type _NestedOtherFieldAccepts = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { orgMembership: { update: { isVolunteerFamily: true } } } }, HouseholdArgs["update"]>, true>
>;
export type _NestedConnectAccepts = Expect<
    Equal<Assignable<{ data: { name: "x"; orgMembership: { connect: { id: 1 } } } }, HouseholdArgs["create"]>, true>
>;
export type _HouseholdAccepts = Expect<Equal<Assignable<{ where: { id: 1 }; data: { name: "x" } }, HouseholdArgs["update"]>, true>>;

export type _TwoHopRefuses = Expect<
    Equal<
        Assignable<
            { where: { id: 1 }; data: { household: { update: { orgMembership: { update: { status: "ACTIVE" } } } } } },
            PersonArgs["update"]
        >,
        false
    >
>;
export type _TwoHopAccepts = Expect<
    Equal<
        Assignable<
            { where: { id: 1 }; data: { household: { update: { orgMembership: { update: { notRenewingYear: 2027 } } } } } },
            PersonArgs["update"]
        >,
        true
    >
>;
export type _ThreeHopRefuses = Expect<
    Equal<
        Assignable<
            {
                where: { id: 1 };
                data: { person: { update: { household: { update: { orgMembership: { create: { memberSince: Date; status: "ACTIVE" } } } } } } };
            },
            VisitArgs["update"]
        >,
        false
    >
>;
export type _ConnectOrCreateRefuses = Expect<
    Equal<
        Assignable<
            {
                where: { id: 1 };
                data: {
                    person: {
                        connectOrCreate: {
                            where: { id: 2 };
                            create: { name: "x"; household: { create: { name: "x"; orgMembership: { create: { memberSince: Date; status: "ACTIVE" } } } } };
                        };
                    };
                };
            },
            VisitArgs["update"]
        >,
        false
    >
>;
export type _ConnectOrCreateAccepts = Expect<
    Equal<
        Assignable<
            {
                where: { id: 1 };
                data: {
                    person: {
                        connectOrCreate: {
                            where: { id: 2 };
                            create: { name: "x"; household: { create: { name: "x"; orgMembership: { create: { memberSince: Date; isVolunteerFamily: true } } } } };
                        };
                    };
                };
            },
            VisitArgs["update"]
        >,
        true
    >
>;
export type _ThreeHopConnectAccepts = Expect<
    Equal<Assignable<{ where: { id: 1 }; data: { person: { connect: { id: 2 } } } }, VisitArgs["update"]>, true>
>;

// The delegate's methods take the sealed arguments, and the `…AndReturn` writes are gone.
type Delegate = Tx["orgMembership"];
export type _DelegateUpdate = Expect<Equal<Assignable<{ where: { id: 1 }; data: { status: "ACTIVE" } }, Parameters<Delegate["update"]>[0]>, false>>;
export type _DelegateUpdateOk = Expect<Equal<Assignable<{ where: { id: 1 }; data: { isVolunteerFamily: true } }, Parameters<Delegate["update"]>[0]>, true>>;
export type _NoAndReturn = Expect<Equal<"updateManyAndReturn" extends keyof Delegate ? true : false, false>>;
export type _ReadsUnchanged = Expect<Equal<Delegate["findUnique"], PrismaClient["orgMembership"]["findUnique"]>>;

// Neither client can build an extended client, which would carry Prisma's full delegates.
export type _NoExtendsOnClient = Expect<Equal<"$extends" extends keyof SealedClient ? true : false, false>>;
export type _NoExtendsOnTx = Expect<Equal<"$extends" extends keyof SealedTx ? true : false, false>>;
export type _NoExtendsSealed = Expect<Equal<"$extends" extends keyof Client ? true : false, false>>;

// A sealed client cannot be handed to code typed with Prisma's full client.
export type _TxNotFull = Expect<Equal<Assignable<Tx, Prisma.TransactionClient>, false>>;
export type _ClientNotFull = Expect<Equal<Assignable<Client, PrismaClient>, false>>;

// Both forms of $transaction: the callback receives the sealed client, the array form unwraps its promises.
type CallbackTx = Parameters<Parameters<Client["$transaction"]>[0]>[0];
export type _CallbackSealed = Expect<Equal<Assignable<Tx, CallbackTx>, true>>;
// A savepoint opened from a transaction hands over the sealed client too, not Prisma's full one.
type SavepointTx = Parameters<Parameters<Tx["$transaction"]>[0]>[0];
export type _SavepointSealed = Expect<Equal<SavepointTx, Tx>>;
// The root client stands in wherever a transaction client is taken.
export type _ClientIsTx = Expect<Equal<Assignable<Client, Tx>, true>>;
declare const client: Client;
declare const countA: Prisma.PrismaPromise<number>;
declare const nameB: Prisma.PrismaPromise<string>;
const batched = () => client.$transaction([countA, nameB]);
export type _ArrayForm = Expect<Equal<Awaited<ReturnType<typeof batched>>, [number, string]>>;

describe("sealed client types", () => {
    it("compiles", () => {
        expect(batched).toBeInstanceOf(Function);
    });
});
