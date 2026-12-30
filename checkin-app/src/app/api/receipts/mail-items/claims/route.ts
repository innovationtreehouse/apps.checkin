// The endpoint string MUST match its src/security/registry/receipt.ts entry.
import { listMailClaims } from "@/lib/receipt/mailAliases";
import { handler } from "@/security/handler";

export const GET = handler("GET /api/receipts/mail-items/claims", async () => ({ PersonMailAlias: await listMailClaims() }));
