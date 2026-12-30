/**
 * PrismaClient for the local-inventory database (Postgres via @prisma/adapter-pg), built lazily from
 * LOCAL_INVENTORY_DATABASE_URL on first use so importing it never connects — `next build` loads route modules
 * with no database. The env-read wiring is guarded by db-client-construction.test.ts.
 * In production LOCAL_INVENTORY_DATABASE_URL should route through RDS Proxy / pgBouncer
 * (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed}: a provisional item's and a merge conflict's status are written
 * only by their machines. `getPrisma` returns the same client unsealed, for the seeds and tests.
 */
import { PrismaClient, type Prisma } from "../../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createLazyPrisma } from "@checkin/pg-kit";
import type { SealedClientOf, SealedTxOf } from "@checkin/lifecycle";

/** Each governed model and the columns its machine owns. */
export type Governed = { InventoryProvisionalItem: "status"; InventoryMergeConflict: "status" };

export type Db = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed>;
export type Tx = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed>;

const lazy = createLazyPrisma(
  "LOCAL_INVENTORY_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__localInventoryPrisma",
);

export const getPrisma = lazy.getPrisma;
export const db = lazy.prisma as unknown as Db;

export { isUniqueConstraintError, isRecordNotFoundError } from "@checkin/pg-kit";
