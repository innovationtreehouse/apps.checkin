/** Benevity uploads: list, import, the stored-CSV download, and dropping an all-duplicate blob. */
import { httpError, mapServiceErrors, pageArgs, parseId, query } from "@checkin/component-kit";
import { readCapped } from "@checkin/utils";
import { db } from "../db";
import { csvIssuesMessage, readBenevityCsv } from "../lib/csv-parser";
import { uploadedFileService } from "../services/uploadedFileService";
import { getOrgId } from "../runtime";
import type { DonationFileRouteHandler, DonationRouteHandler } from "../contract";
import { auditContext } from "./_shared";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Room over the file cap for the multipart framing. */
const FORM_OVERHEAD_BYTES = 512 * 1024;
/** Browsers label a .csv as any of these; Excel on Windows says vnd.ms-excel, some send none. */
const CSV_MIME_TYPES = new Set(["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel", ""]);

const tooLarge = () => httpError(413, "File is larger than 10 MB");

export const list: DonationRouteHandler = async ({ req }) => ({
  UploadedFile: await uploadedFileService.listFiles(await getOrgId(), pageArgs(query(req))),
});

export const upload: DonationRouteHandler = async ({ req }) => {
  const chunks = await readCapped(req.body, req.headers.get("content-length"), MAX_UPLOAD_BYTES + FORM_OVERHEAD_BYTES, tooLarge);
  let form: FormData;
  try {
    form = await new Response(new Blob(chunks), {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    throw httpError(400, "Expected a multipart upload");
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw httpError(400, "file is required");
  if (file.size > MAX_UPLOAD_BYTES) throw tooLarge();
  if (!file.name.toLowerCase().endsWith(".csv") || !CSV_MIME_TYPES.has(file.type.split(";")[0].trim().toLowerCase())) {
    throw httpError(415, "Upload a Benevity .csv file");
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const audit = await auditContext(req);
  let read;
  try {
    read = readBenevityCsv(buffer);
  } catch (err) {
    console.error(`[bulk-donation] upload ${audit.correlationId} ("${file.name}") failed in the CSV parser`, err);
    const fault = httpError(
      500,
      `The import failed because of an error in the app, not a problem with the file. Nothing was imported. Reference: ${audit.correlationId}`,
    );
    fault.cause = err;
    throw fault;
  }
  if (!read.ok) throw httpError(400, csvIssuesMessage(read.issues));
  const { rows } = read;
  const orgId = await getOrgId();
  const result = await mapServiceErrors(() =>
    uploadedFileService.processUpload(
      orgId, audit.actorUserId, audit.actorUsername, file.name, buffer, rows, audit.correlationId ?? null,
    ),
  );
  return { UploadedFile: { ...result, originalFilename: file.name } };
};

export const download: DonationFileRouteHandler = async ({ params }) => {
  const id = parseId(params.id);
  const orgId = await getOrgId();
  const file = await db.uploadedFile.findFirst({
    where: { id, orgId },
    select: { id: true, orgId: true, originalFilename: true, fileBlob: true },
  });
  if (!file?.fileBlob) throw httpError(404, "File not found");
  return { row: file, contentType: "text/plain", filename: file.originalFilename };
};

export const deleteBlob: DonationRouteHandler = async ({ req, params }) => {
  const id = parseId(params.id);
  const orgId = await getOrgId();
  const audit = await auditContext(req);
  return { UploadedFile: await mapServiceErrors(() => uploadedFileService.deleteBlob(orgId, id, audit)) };
};
