/**
 * The app's sealed client: `@checkin/lifecycle`'s seal over the app's generated
 * client, with the app's registries. {@link Governed} names each machine's
 * columns; {@link Removed} names the models whose rows only `remove` deletes.
 */
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type * as lifecycle from "@checkin/lifecycle";

export type { RemovedOnlyByItsMachine, WrittenOnlyByItsMachine } from "@checkin/lifecycle";

type TM = Prisma.TypeMap;

export type ModelName = lifecycle.ModelName<TM>;
export type Scalars<N extends ModelName> = lifecycle.Scalars<TM, N>;

/** Each governed model and the columns its machine owns. */
export type Registry = lifecycle.Registry<TM>;

/** The machine registry the app's client is sealed by. */
export type Governed = { OrgMembership: "status"; ProgramParticipant: "status" | "inventoryHeldAt" | "isPaymentPlanRequested" | "paymentPlanDeniedAt" | "feeHelpRequest" };

/** The models whose rows only their machine's `remove` deletes. */
export type Removed = "ProgramParticipant";

export type SealedModels<G extends Registry, X extends ModelName = never> = lifecycle.SealedModels<TM, G, X>;
export type OwnColumns<N extends ModelName, G extends Registry> = lifecycle.OwnColumns<N, G>;
export type SealData<N extends ModelName, D, G extends Registry, X extends ModelName = never> = lifecycle.SealData<TM, N, D, G, X>;
export type SealedWriteArgs<N extends ModelName, G extends Registry, X extends ModelName = never> = lifecycle.SealedWriteArgs<TM, N, G, X>;
export type SealedDelegate<N extends ModelName, D, G extends Registry, X extends ModelName = never> = lifecycle.SealedDelegate<TM, N, D, G, X>;
export type SealedTransaction<Tx> = lifecycle.SealedTransaction<TM, Tx>;
export type SealedTxOf<G extends Registry, X extends ModelName = never> = lifecycle.SealedTxOf<TM, PrismaClient, G, X>;
export type SealedClientOf<G extends Registry, X extends ModelName = never> = lifecycle.SealedClientOf<TM, PrismaClient, G, X>;

/** The transaction client sealed by {@link Governed} and {@link Removed}. */
export type SealedTx = SealedTxOf<Governed, Removed>;
/** The root client sealed by {@link Governed} and {@link Removed}. */
export type SealedClient = SealedClientOf<Governed, Removed>;
