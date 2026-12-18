/**
 * PrismaClient for the receipt database (Postgres via @prisma/adapter-pg), built lazily from
 * RECEIPT_DATABASE_URL on first use so importing it never connects — `next build` loads route modules
 * with no database. The env-read wiring is guarded by db-client-construction.test.ts.
 * In production RECEIPT_DATABASE_URL should route through RDS Proxy / pgBouncer
 * (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed}: a receipt's state is written only by its machine.
 * `getPrisma` returns the same client unsealed, for dev scripts and tests.
 */
import { PrismaClient, type Prisma } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createLazyPrisma } from "@checkin/pg-kit";
import type { SealedClientOf, SealedTxOf, SealedWriteArgs } from "@checkin/lifecycle";

/** Each governed model and the columns its machine owns. */
export type Governed = { ReceiptDetail: "state" | "legacyState" };

export type Db = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed>;
export type Tx = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed>;
/** The data a sealed update of a receipt takes. */
export type ReceiptUpdate = SealedWriteArgs<Prisma.TypeMap, "Receipt", Governed>["update"]["data"];

const lazy = createLazyPrisma(
  "RECEIPT_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__receiptPrisma",
);

export const getPrisma = lazy.getPrisma;
export const db = lazy.prisma as unknown as Db;
