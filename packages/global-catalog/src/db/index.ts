/**
 * PrismaClient for the global-catalog database (Postgres via @prisma/adapter-pg), built lazily
 * from CATALOG_DATABASE_URL on first use so importing `@/db` (which every route does) never
 * connects — `next build` loads route modules with no database. The env-read wiring is
 * guarded by db-client-construction.test.ts. In production CATALOG_DATABASE_URL should route
 * through RDS Proxy / pgBouncer (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed}: a machine's columns are written only by its machine.
 * `prisma` and `getPrisma` are the same client unsealed, for fixtures.
 */
import { PrismaClient, type Prisma } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { ServiceError } from "@checkin/component-kit";
import type { ModelName, SealedClientOf, SealedTxOf, SealedWriteArgs } from "@checkin/lifecycle";
import { createLazyPrisma, isUniqueConstraintError, retryOnUniqueRace } from "@checkin/pg-kit";

/** Each governed model and the columns its machine owns. */
export type Governed = {
  ProvisionalItem: "status";
  ItemReferenceProposal: "status";
  ConversionChallenge: "status";
  ReferenceConflict: "resolvedAt" | "resolution";
};

export type Client = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed>;
export type Tx = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed>;
/** Client or interactive-transaction client: what in-tx helpers accept. */
export type Db = Client | Tx;
/** Write data for model `N`, without the columns its machine owns. */
export type WriteData<N extends ModelName<Prisma.TypeMap>, Op extends "create" | "update"> = SealedWriteArgs<Prisma.TypeMap, N, Governed>[Op] extends { data: infer D } ? D : never;

export const { getPrisma, prisma } = createLazyPrisma(
  "CATALOG_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__gcPrisma",
);

export const db = prisma as unknown as Client;

/**
 * Self-seed the singleton provisional_part_sequence row (id=1), idempotently. The schema
 * itself is applied out-of-band — by the test harness (`prisma migrate deploy` into a
 * throwaway Postgres) and by migrations in production. It is a no-op when no database URL
 * is configured, so a Docker-less test run (where the DB-gated suites skip) doesn't connect.
 */
export async function initDb(): Promise<void> {
  if (!process.env.CATALOG_DATABASE_URL) return;
  // upsert is SELECT-then-INSERT; multiple server replicas running register() at cold start can
  // both miss the row and race the create. retryOnUniqueRace keeps the seed idempotent.
  await retryOnUniqueRace(() =>
    db.provisionalPartSequence.upsert({
      where: { id: 1 },
      create: { id: 1 },
      update: {},
    }),
  );
  // Postgres SERIAL sequences are NOT advanced by an explicit-id insert. Allocation works
  // by inserting a bare row to claim the next id (see db/sequence.ts), so without this the
  // first allocation's nextval would return 1 and collide with the seeded row. Align the
  // sequence to MAX(id) so the next allocation lands at 2.
  await db.$executeRawUnsafe(
    `SELECT setval(pg_get_serial_sequence('provisional_part_sequence', 'id'), (SELECT COALESCE(MAX(id), 1) FROM provisional_part_sequence))`,
  );
}

export { isUniqueConstraintError, retryOnUniqueRace };

/**
 * Runs a check-then-write once more when a concurrent writer wins its unique index, so the
 * rerun's checks name the row that won; a 409 with `message` if the index refuses it again.
 */
export async function conflictOnUniqueRace<T>(op: () => Promise<T>, message: string): Promise<T> {
  try {
    return await retryOnUniqueRace(op);
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new ServiceError(409, message);
    throw err;
  }
}
