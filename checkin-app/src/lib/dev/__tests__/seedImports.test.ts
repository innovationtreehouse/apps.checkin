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
        process.env.GOOGLE_CLIENT_ID = saved.id;
        process.env.GOOGLE_CLIENT_SECRET = saved.secret;
    });

    it("auth-options refuses to load", async () => {
        await jest.isolateModulesAsync(async () => {
            await expect(import("@/lib/auth-options")).rejects.toThrow("GOOGLE_CLIENT_ID");
        });
    });

    it.each(["../seedLibraries", "../bindLibraries", "../seed-helpers"])("%s loads", async (path) => {
        await jest.isolateModulesAsync(async () => {
            await expect(import(path)).resolves.toBeDefined();
        });
    });
});
