// The endpoint strings MUST match their src/security/registry/receipt.ts entries.
import { addOwnMailAlias, listOwnMailAliases } from "@/lib/receipt/mailAliases";
import { readJson, sessionId } from "@/lib/receipt/route";
import { handler } from "@/security/handler";

export const GET = handler("GET /api/household/mail-aliases", async (ctx) => ({ PersonMailAlias: await listOwnMailAliases(sessionId(ctx)) }));

export const POST = handler("POST /api/household/mail-aliases", async (ctx) => ({
  PersonMailAlias: await addOwnMailAlias(sessionId(ctx), await readJson(ctx)),
}));
