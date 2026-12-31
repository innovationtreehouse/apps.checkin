#!/usr/bin/env node
/**
 * Prisma generator that makes the generated clients refuse an unknown key at any depth
 * of a query's arguments, by swapping Prisma's one-level argument types for `StrictArgs`
 * (../src/strictArgs.ts). List it after the client generators in schema.prisma: it edits
 * their output, and throws when that output lacks a type it expects to edit.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import helper from "@prisma/generator-helper";

const MARKER = "\n/* Strict query arguments, added by packages/lifecycle/scripts/strict-args-generator.mjs */\n";
const SHALLOW = `{
  [key in keyof T]: key extends keyof U ? T[key] : never
} &`;
const STRICT = "StrictArgs<T, U> &";
const STRICT_TYPES = readFileSync(new URL("../src/strictArgs.ts", import.meta.url), "utf8");

function expectPattern(found, file, what) {
  if (!found) {
    throw new Error(`${file} has no ${what}. Prisma's generated types changed: update packages/lifecycle/scripts/strict-args-generator.mjs, or unknown query keys stop failing tsc.`);
  }
}

function patchClient(dir) {
  const namespaceFile = join(dir, "internal/prismaNamespace.ts");
  const namespace = readFileSync(namespaceFile, "utf8").split(MARKER)[0].replaceAll(SHALLOW, STRICT);
  for (const name of ["SelectSubset<T, U>", "SubsetIntersection<T, U, K>"]) {
    expectPattern(namespace.includes(`export type ${name} = ${STRICT}`), namespaceFile, `${name} in the expected form`);
  }
  writeFileSync(namespaceFile, namespace + MARKER + STRICT_TYPES);

  // `Prisma.Subset` itself also types the PrismaClient constructor, whose adapter must stay unchecked.
  for (const name of readdirSync(join(dir, "models"))) {
    const file = join(dir, "models", name);
    const model = readFileSync(file, "utf8").replaceAll("Prisma.Subset<", "Prisma.StrictArgs<");
    expectPattern(/ findMany<.*\(args\?: Prisma\.SelectSubset<T, /.test(model), file, "findMany taking SelectSubset");
    expectPattern(/ args\?: Prisma\.StrictArgs<T, \w+CountArgs>/.test(model), file, "count taking Subset");
    expectPattern(/ aggregate<.*\(args: Prisma\.StrictArgs<T, /.test(model), file, "aggregate taking Subset");
    expectPattern(/\(args: Prisma\.SubsetIntersection<T, \w+GroupByArgs, /.test(model), file, "groupBy taking SubsetIntersection");
    writeFileSync(file, model);
  }
}

helper.generatorHandler({
  // Prisma requires an output; this one holds the clients it edits.
  onManifest: () => ({ prettyName: "Strict query arguments", defaultOutput: "../src/generated" }),
  onGenerate: async ({ otherGenerators }) => {
    // Under `--generator` this lists only the selected generators, so a client must be selected with this one.
    const clients = otherGenerators.filter((g) => g.provider.value === "prisma-client");
    if (!clients.length) throw new Error("strict-args-generator found no prisma-client generator: run it together with the schema's client generators.");
    clients.forEach((g) => patchClient(g.output.value));
  },
});
