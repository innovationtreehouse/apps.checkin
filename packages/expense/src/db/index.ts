/**
 * PrismaClient for the expense database (Postgres via @prisma/adapter-pg), built lazily from
 * EXPENSE_DATABASE_URL on first use so importing it never connects — `next build` loads route modules
 * with no database. The env-read wiring is guarded by db-client-construction.test.ts.
 * In production EXPENSE_DATABASE_URL should route through RDS Proxy / pgBouncer
 * (`?pgbouncer=true&connection_limit=1`).
 *
 * `db` is sealed by {@link Governed}: an expense's state is written only by its machine.
 * `getPrisma` returns the same client unsealed, for dev scripts and tests.
 */
import { PrismaClient, type Prisma } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { createLazyPrisma } from "@checkin/pg-kit";
import type { ModelName, SealedClientOf, SealedTxOf, SealedWriteArgs } from "@checkin/lifecycle";

/** Each governed model and the columns its machine owns. */
export type Governed = { Expense: "state" | "stage" };

export type Client = SealedClientOf<Prisma.TypeMap, PrismaClient, Governed>;
export type Tx = SealedTxOf<Prisma.TypeMap, PrismaClient, Governed>;
/** Client or interactive-transaction client: what repositories and in-tx helpers accept. */
export type Db = Client | Tx;
/** The data a sealed `create` or `update` of model `N` takes: no write through it can set a governed column. */
export type SealedData<N extends ModelName<Prisma.TypeMap>, O extends "create" | "update"> = SealedWriteArgs<Prisma.TypeMap, N, Governed>[O] extends { data: infer D } ? D : never;

const lazy = createLazyPrisma(
  "EXPENSE_DATABASE_URL",
  (connectionString) => new PrismaClient({ adapter: new PrismaPg({ connectionString }) }),
  "__expensePrisma",
);

export const getPrisma = lazy.getPrisma;
export const db = lazy.prisma as unknown as Client;

export { isUniqueConstraintError } from "@checkin/pg-kit";
