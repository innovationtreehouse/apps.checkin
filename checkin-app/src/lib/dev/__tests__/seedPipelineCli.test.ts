/**
 * @jest-environment node
 */
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { seedPipelineFromCli } from "../seedPipeline";

describe("seedPipelineFromCli", () => {
    // Every other call on the default prisma mock rejects, so seeding past the check would fail the test.
    it("skips when the scenario's people and buckets are not all there", async () => {
        jest.spyOn(fixtureClient.person, "count").mockResolvedValue(4);
        jest.spyOn(fixtureClient.budgetOwner, "count").mockResolvedValue(1);

        await expect(seedPipelineFromCli(fixtureClient)).resolves.toBe("Receipt pipeline skipped: run the dashboard reset");
    });
});
