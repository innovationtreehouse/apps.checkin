/** Each inventory machine's checked-in artifact matches a fresh render; `UPDATE_ARTIFACTS=1` rewrites them. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderMachineArtifact } from "@checkin/lifecycle";
import { describe, expect, it } from "vitest";
import { INVENTORY_SPECS } from "../../workflows/artifacts";

describe("local-inventory lifecycle artifacts", () => {
  it.each(INVENTORY_SPECS)("$name is current", (spec) => {
    const path = fileURLToPath(new URL(`../../../../../docs/generated/lifecycle/${spec.name}.md`, import.meta.url));
    const fresh = renderMachineArtifact(spec);
    if (process.env.UPDATE_ARTIFACTS === "1") writeFileSync(path, fresh, "utf8");
    expect(readFileSync(path, "utf8")).toBe(fresh);
  });
});
