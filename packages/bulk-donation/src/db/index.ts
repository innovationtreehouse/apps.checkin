/**
 * PrismaClient for the bulk-donation database (Postgres via @prisma/adapter-pg), built lazily from
 * BULK_DONATION_DATABASE_URL on first use so importing it never connects — `next build` loads route modules
 * with no database. The env-read wiring is guarded by db-client-construction.test.ts.
 * In production BULK_DONATION_DATABASE_URL should route through RDS Proxy / pgBouncer
 * (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed} and {@link Removed}: a disbursement's state is written only by
 * its machine, and its status row is never deleted. `getPrisma` returns the same client unsealed, for
 * the seed and tests.
 */
import { PrismaClient, type Prisma } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createLazyPrisma } from "@checkin/pg-kit";
import type { SealedClientOf, SealedTxOf } from "@checkin/lifecycle";

/** Each governed model and the columns its machine owns. */
export type Governed = { DisbursementSnapshot: "state" };
/** The models whose rows nothing deletes. */
export type Removed = "DisbursementSnapshot";

export type Client = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed, Removed>;
export type PrismaTransactionClient = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed, Removed>;
export type DbOrTx = Client | PrismaTransactionClient;

const lazy = createLazyPrisma(
  "BULK_DONATION_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__bulkDonationPrisma",
);

export const getPrisma = lazy.getPrisma;
export const db = lazy.prisma as unknown as Client;

export { isUniqueConstraintError } from "@checkin/pg-kit";
