/**
 * @jest-environment node
 */
// The CLI seed (prisma/seed.ts) runs where no Google credentials are set, so the modules it loads must not load auth-options.
describe("CLI seed modules without Google credentials", () => {
    const saved = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
    beforeEach(() => {
        delete process.env.GOOGLE_CLIENT_ID;
        delete process.env.GOOGLE_CLIENT_SECRET;
    });
    afterEach(() => {
        for (const [key, value] of [["GOOGLE_CLIENT_ID", saved.id], ["GOOGLE_CLIENT_SECRET", saved.secret]] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    it("auth-options refuses to load", async () => {
        await jest.isolateModulesAsync(async () => {
            await expect(import("@/lib/auth-options")).rejects.toThrow("GOOGLE_CLIENT_ID");
        });
    });

    it.each(["../seedLibraries", "../seedPipeline", "../bindLibraries", "../seed-helpers"])("%s loads", async (path) => {
        await jest.isolateModulesAsync(async () => {
            await expect(import(path)).resolves.toBeDefined();
        });
    });
});
