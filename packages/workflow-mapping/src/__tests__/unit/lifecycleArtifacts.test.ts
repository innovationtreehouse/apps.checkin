/** The received-receipt machine's checked-in artifact matches a fresh render; `UPDATE_ARTIFACTS=1` rewrites it. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderMachineArtifact } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { RECEIVED_RECEIPT_SPEC } from "../../workflows/received-receipt.artifacts";

const path = fileURLToPath(new URL(`../../../../../docs/generated/lifecycle/${RECEIVED_RECEIPT_SPEC.name}.md`, import.meta.url));

describe("workflow-mapping lifecycle artifact", () => {
  it("is current", () => {
    const fresh = renderMachineArtifact(RECEIVED_RECEIPT_SPEC);
    if (process.env.UPDATE_ARTIFACTS === "1") writeFileSync(path, fresh, "utf8");
    expect(readFileSync(path, "utf8")).toBe(fresh);
  });
});
