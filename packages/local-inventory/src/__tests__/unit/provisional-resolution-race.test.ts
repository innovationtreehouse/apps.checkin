/** A resolution write that loses the create race is still stored. Stubbed db. */
import { expect, it, vi } from "vitest";
import type { Db } from "../../lib/db/index";
import { createProvisionalResolutionRepository } from "../../lib/repositories/provisionalResolutionRepository";

function repoWith(upsertError: unknown) {
  const update = vi.fn().mockResolvedValue({ id: 1 });
  const db = { inventoryProvisionalResolution: { upsert: vi.fn().mockRejectedValue(upsertError), update } };
  return { repo: createProvisionalResolutionRepository(db as unknown as Db), update };
}

it("updates the winning row with the losing write after a P2002", async () => {
  const { repo, update } = repoWith({ code: "P2002" });

  await expect(repo.upsert("org-1", "0200000000011", { kind: "rejected", rejectionReason: "duplicate" })).resolves.toEqual({ id: 1 });

  expect(update).toHaveBeenCalledWith({
    where: { provisional_resolution_org_gtin_unique: { orgId: "org-1", provisionalGtin13: "0200000000011" } },
    data: { kind: "rejected", rejectionReason: "duplicate", realGtin13: null, sourceEventId: null, conversionFactor: null },
  });
});

it("throws any other error without writing", async () => {
  const boom = new Error("boom");
  const { repo, update } = repoWith(boom);

  await expect(repo.upsert("org-1", "0200000000011", { kind: "rejected" })).rejects.toBe(boom);
  expect(update).not.toHaveBeenCalled();
});
