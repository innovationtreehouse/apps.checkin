/** The disbursement machine's checked-in artifact matches a fresh render; `UPDATE_ARTIFACTS=1` rewrites it. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderMachineArtifact } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { DISBURSEMENT_SPEC } from "../../workflows/disbursement.artifacts";

const path = fileURLToPath(new URL(`../../../../../docs/generated/lifecycle/${DISBURSEMENT_SPEC.name}.md`, import.meta.url));

describe("bulk-donation lifecycle artifact", () => {
  it("is current", () => {
    const fresh = renderMachineArtifact(DISBURSEMENT_SPEC);
    if (process.env.UPDATE_ARTIFACTS === "1") writeFileSync(path, fresh, "utf8");
    expect(readFileSync(path, "utf8")).toBe(fresh);
  });
});
