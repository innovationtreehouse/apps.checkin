/**
 * PrismaClient for the workflow-mapping database (Postgres via @prisma/adapter-pg), built lazily from
 * WORKFLOW_MAPPING_DATABASE_URL on first use so importing it never connects — `next build` loads route modules
 * with no database. The env-read wiring is guarded by db-client-construction.test.ts.
 * In production WORKFLOW_MAPPING_DATABASE_URL should route through RDS Proxy / pgBouncer
 * (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed}: a received receipt's state is written only by its machine.
 * `getPrisma` returns the same client unsealed, for the seed and tests.
 */
import { PrismaClient, type Prisma } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createLazyPrisma } from "@checkin/pg-kit";
import type { SealedClientOf, SealedTxOf } from "@checkin/lifecycle";

/** Each governed model and the columns its machine owns. */
export type Governed = { ReceivedReceipt: "state" };

export type Client = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed>;
export type Tx = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed>;
/** Client or interactive-transaction client: what in-tx helpers accept. */
export type Db = Client | Tx;

const lazy = createLazyPrisma(
  "WORKFLOW_MAPPING_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__wmPrisma",
);

export const getPrisma = lazy.getPrisma;
export const db = lazy.prisma as unknown as Client;

export { isUniqueConstraintError, retryOnUniqueRace } from "@checkin/pg-kit";
