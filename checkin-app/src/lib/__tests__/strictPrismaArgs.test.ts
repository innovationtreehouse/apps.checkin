/**
 * An unknown key at any depth of a Prisma query's arguments is a compile error, for the
 * plain and the sealed client. The type assertions run under tsc; the jest case checks
 * that every schema lists the generator that makes its client strict.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import type { SealedClient } from "@/lib/lifecycle/sealed";
import type { Equal, Expect } from "@/lib/lifecycle";

declare const plain: PrismaClient;
declare const sealed: SealedClient;
const flag = Boolean(process.env.CI);

/** Whether a call with arguments `T` compiles, given the method's parameters when `T` is its type argument. */
type Compiles<T, Params extends unknown[]> = [T] extends [Params[0]] ? true : false;

export const valid = {
    where: { OR: [{ name: "x" }, { household: { is: { name: { contains: "x" } } } }], ...(flag && { isHouseholdLead: true }) },
    select: { id: true, household: { select: { name: true } } },
};
export const staleWhere = { where: { id: 1, STALE: 1 } };
export const staleNestedWhere = { where: { household: { is: { name: "x", STALE: 1 } } } };
export const staleOr = { where: { OR: [{ id: 1 }, { STALE: 1 }] } };
export const staleSpread = { where: { id: 1, ...(flag && { STALE: 1 }) } };
export const staleSelect = { select: { id: true, STALE: true } };
export const staleNestedSelect = { select: { household: { select: { name: true, STALE: true } } } };

type Plain<T extends object> = Compiles<T, Parameters<typeof plain.person.findMany<T>>>;
type Sealed<T extends object> = Compiles<T, Parameters<typeof sealed.person.findMany<T>>>;
type Reads<T extends object> = [Plain<T>, Sealed<T>];
export type _ValidRead = Expect<Equal<Reads<typeof valid>, [true, true]>>;
export type _StaleWhere = Expect<Equal<Reads<typeof staleWhere>, [false, false]>>;
export type _StaleNestedWhere = Expect<Equal<Reads<typeof staleNestedWhere>, [false, false]>>;
export type _StaleOr = Expect<Equal<Reads<typeof staleOr>, [false, false]>>;
export type _StaleSpread = Expect<Equal<Reads<typeof staleSpread>, [false, false]>>;
export type _StaleSelect = Expect<Equal<Reads<typeof staleSelect>, [false, false]>>;
export type _StaleNestedSelect = Expect<Equal<Reads<typeof staleNestedSelect>, [false, false]>>;

export const validWrite = { where: { id: 1 }, data: { name: "x", visits: { updateMany: { where: { id: 1 }, data: { deletedAt: null } } } }, select: { id: true } };
export const staleData = { where: { id: 1 }, data: { name: "x", STALE: 1 } };
export const staleAny = { where: { id: 1 }, data: { STALE: JSON.parse("1") } };
export const staleNestedData = { where: { id: 1 }, data: { visits: { updateMany: { where: { id: 1 }, data: { deletedAt: null, STALE: 1 } } } } };

type PlainWrite<T extends { where: { id: number }; data: object }> = Compiles<T, Parameters<typeof plain.person.update<T>>>;
type SealedWrite<T extends { where: { id: number }; data: object }> = Compiles<T, Parameters<typeof sealed.person.update<T>>>;
type Writes<T extends { where: { id: number }; data: object }> = [PlainWrite<T>, SealedWrite<T>];
export type _ValidWrite = Expect<Equal<Writes<typeof validWrite>, [true, true]>>;
export type _StaleData = Expect<Equal<Writes<typeof staleData>, [false, false]>>;
export type _StaleAny = Expect<Equal<Writes<typeof staleAny>, [false, false]>>;
export type _StaleNestedData = Expect<Equal<Writes<typeof staleNestedData>, [false, false]>>;

export type _StaleCount = Expect<Equal<Compiles<typeof staleWhere, Parameters<typeof plain.person.count<typeof staleWhere>>>, false>>;

// A call infers its own argument type, so its result has only the selected columns.
export const read = () => plain.person.findMany({ where: { household: { is: { name: "x" } } }, select: { id: true } });
export const write = () => sealed.person.update({ where: { id: 1 }, data: { name: "x" }, select: { id: true } });
export type _ReadInfers = Expect<Equal<Awaited<ReturnType<typeof read>>, { id: number }[]>>;
export type _WriteInfers = Expect<Equal<Awaited<ReturnType<typeof write>>, { id: number }>>;

const repo = path.resolve(__dirname, "../../../..");
const schemas = ["checkin-app", ...readdirSync(path.join(repo, "packages")).map((name) => `packages/${name}`)]
    .map((dir) => `${dir}/prisma/schema.prisma`)
    .filter((file) => existsSync(path.join(repo, file)));

describe("strict Prisma arguments", () => {
    it.each(schemas)("%s lists the strict-args generator after its clients", (file) => {
        const providers = [...readFileSync(path.join(repo, file), "utf8").matchAll(/^\s*provider\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
        const strict = providers.findIndex((p) => p.endsWith("lifecycle/scripts/strict-args-generator.mjs"));
        expect(strict).toBeGreaterThan(providers.lastIndexOf("prisma-client"));
    });
});
