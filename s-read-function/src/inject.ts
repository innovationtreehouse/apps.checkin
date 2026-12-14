/**
 * The attributed inject both CLI paths share: one ADMIN sync_run carrying the actor and
 * reason, with injectFile's guards deciding what the target copy accepts.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  prisma,
  loadDbConfig,
  loadCutoverDate,
  injectFile,
  withSyncRun,
  SyncKind,
  HISTORIC_LOAD_SCOPE,
} from "@checkin/s-ingest-core";

export interface InjectRequest {
  file: string;
  test: boolean;
  historic: boolean;
  actor: string;
  reason: string;
}

export interface InjectSummary {
  file: string;
  source: "TEST_LOADED" | "HAND_LOADED";
  historic: boolean;
  count: number;
  inserted: number;
  gids: string[];
}

/** `objectScope` names the ADMIN sync_run; only HISTORIC_LOAD_SCOPE may write the production copy. */
export async function runInject(req: InjectRequest, objectScope = "inject"): Promise<InjectSummary> {
  const { storeId } = loadDbConfig();
  const historicCutover = req.historic ? loadCutoverDate() : undefined;
  return withSyncRun(
    prisma,
    storeId,
    SyncKind.ADMIN,
    objectScope,
    async (syncRunId) => {
      const results = await injectFile(prisma, req.file, { storeId, test: req.test, syncRunId, historicCutover });
      return {
        file: req.file,
        source: req.test ? "TEST_LOADED" : "HAND_LOADED",
        historic: req.historic,
        count: results.length,
        inserted: results.filter((r) => r.inserted).length,
        gids: results.map((r) => r.shopifyGid),
      } satisfies InjectSummary;
    },
    { actor: req.actor, reason: req.reason },
  );
}

export interface HistoricLoadEnv {
  bucket: string;
  key: string;
  reason: string;
  actor: string;
}

const HISTORIC_LOAD_VARS = {
  bucket: "HISTORIC_LOAD_BUCKET",
  key: "HISTORIC_LOAD_KEY",
  reason: "HISTORIC_LOAD_REASON",
  actor: "HISTORIC_LOAD_ACTOR",
} as const;

/** Reads the historic-load settings, refusing when any is unset or blank. */
export function loadHistoricLoadEnv(env: NodeJS.ProcessEnv = process.env): HistoricLoadEnv {
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`historic-load refused: ${name} is required`);
    return value;
  };
  return {
    bucket: read(HISTORIC_LOAD_VARS.bucket),
    key: read(HISTORIC_LOAD_VARS.key),
    reason: read(HISTORIC_LOAD_VARS.reason),
    actor: read(HISTORIC_LOAD_VARS.actor),
  };
}

async function fetchObject(s3: S3Client, bucket: string, key: string): Promise<string> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) throw new Error(`historic-load refused: s3://${bucket}/${key} has no body`);
  return res.Body.transformToString("utf8");
}

/**
 * The one-time historic load: fetches the converted fixtures file from S3 and injects it
 * as a historic, never a test, load.
 */
export async function runHistoricLoad(
  env: HistoricLoadEnv,
  s3: S3Client = new S3Client({}),
): Promise<InjectSummary & { actor: string; reason: string }> {
  const body = await fetchObject(s3, env.bucket, env.key);
  const dir = await mkdtemp(join(tmpdir(), "historic-load-"));
  try {
    const file = join(dir, "fixtures.json");
    await writeFile(file, body, "utf8");
    const summary = await runInject(
      { file, test: false, historic: true, actor: env.actor, reason: env.reason },
      HISTORIC_LOAD_SCOPE,
    );
    return { ...summary, file: `s3://${env.bucket}/${env.key}`, actor: env.actor, reason: env.reason };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
