import type { SealedClient, SealedTx } from "@/lib/lifecycle/sealed";

/**
 * Shared root-or-tx client types. A transaction client exposes `$transaction`
 * too (calling it opens a savepoint), so {@link isRootClient} tells them apart
 * by identity: a root client is one passed to {@link registerRootClient}
 * (the `@/lib/prisma` singleton registers itself).
 */
export type TxClient = SealedTx;
export type DbClient = SealedClient | TxClient;

const rootClients = new WeakSet<object>();

/** Mark a standalone client (the prisma singleton, the seed script's own) as a root client. */
export function registerRootClient<T extends SealedClient>(client: T): T {
    rootClients.add(client);
    return client;
}

export function isRootClient(db: DbClient): db is SealedClient {
    return rootClients.has(db);
}

/**
 * Run `fn` under `db`: opens a new transaction if `db` is a root client, or a
 * SAVEPOINT inside the caller's transaction if `db` is already a tx client.
 * Either way the work commits or rolls back with the caller, and an inner
 * failure the caller catches rolls back only the inner writes.
 */
export function withTx<T>(db: DbClient, fn: (tx: TxClient) => Promise<T>): Promise<T> {
    return "$transaction" in db ? db.$transaction(fn) : fn(db);
}
