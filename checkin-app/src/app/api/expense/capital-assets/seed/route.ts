import { ApiResponseError, handler } from "@/security/handler";

/** POST /api/expense/capital-assets/seed — refused for every caller its registry entry admits; it reads and writes nothing. */
export const POST = handler("POST /api/expense/capital-assets/seed", async () => {
  throw new ApiResponseError(410, "The capital asset import has been removed.");
});
