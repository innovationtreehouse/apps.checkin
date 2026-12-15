import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import type { SealedClient, SealedTransaction, SealedTx } from "@/lib/lifecycle/sealed";

/**
 * The client tests and the dev seed write fixtures through: its writes may set a
 * state machine's columns, which the app's sealed client refuses. It also passes
 * wherever app code takes the sealed client, so one client both builds a fixture
 * and drives the code under test. Production code never imports this module.
 */
export type FixtureTx = Prisma.TransactionClient & SealedTx;
export type FixtureClient = Omit<PrismaClient, "$transaction"> &
    Omit<SealedClient, "$transaction"> & { $transaction: SealedTransaction<FixtureTx> };

/** `client` typed as a fixture client: the app's singleton, the seed script's own, or a test's second connection. */
export function asFixtureClient(client: PrismaClient | SealedClient): FixtureClient {
    return client as FixtureClient;
}

/** The app's client as a fixture client. */
export const fixtureClient = asFixtureClient(prisma);
