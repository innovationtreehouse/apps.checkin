import { handler } from "@/security/handler";
import { postingAging } from "@/lib/finance/postingAging";

export const dynamic = "force-dynamic";

export const GET = handler("GET /api/finance/quickbooks/aging", async () => ({ QuickBooksPostingAging: await postingAging() }));
