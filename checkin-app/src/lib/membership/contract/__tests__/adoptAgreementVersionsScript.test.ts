/**
 * @jest-environment node
 */
import { AdoptionRefused, runAgreementVersionAdoption } from "../agreementVersionAdoption";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { boardSettings: { findUnique: jest.fn(async () => ({ id: 1 })) } },
}));
jest.mock("../agreementVersionAdoption", () => ({
    ...jest.requireActual("../agreementVersionAdoption"),
    runAgreementVersionAdoption: jest.fn(),
}));

async function runScript(args: string[]) {
    const argv = process.argv;
    process.argv = ["node", "adopt-agreement-versions", ...args];
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const exited = new Promise<number | undefined>((resolve) => {
        jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
            resolve(code);
            return undefined as never;
        }) as typeof process.exit);
    });
    try {
        await jest.isolateModulesAsync(async () => {
            await import("../../../../../scripts/adopt-agreement-versions");
        });
        return { code: await exited, errors: error.mock.calls, logs: log.mock.calls };
    } finally {
        process.argv = argv;
    }
}

describe("adopt-agreement-versions script", () => {
    afterEach(() => jest.restoreAllMocks());

    it.each([[[]], [["--adopted-by=abc"]], [["--adopted-by=0"]]])("refuses %j without touching the database", async (args) => {
        const { code, errors } = await runScript(args);
        expect(code).toBe(1);
        expect(errors[0][0]).toMatch(/^adopt-agreement-versions refused: --adopted-by=<personId> is required/);
        expect(runAgreementVersionAdoption).not.toHaveBeenCalled();
    });

    it("prints a refusal's reason", async () => {
        jest.mocked(runAgreementVersionAdoption).mockRejectedValue(new AdoptionRefused("Membership agreement PDF not found."));
        const { code, errors } = await runScript(["--adopted-by=12"]);
        expect(code).toBe(1);
        expect(errors).toEqual([["adopt-agreement-versions refused: Membership agreement PDF not found."]]);
        expect(runAgreementVersionAdoption).toHaveBeenCalledWith(expect.anything(), 12);
    });

    it("prints the result and exits 0", async () => {
        jest.mocked(runAgreementVersionAdoption).mockResolvedValue({ outcome: "already-adopted" });
        const { code, logs } = await runScript(["--adopted-by=12"]);
        expect(code).toBe(0);
        expect(JSON.parse(logs[0][0] as string)).toEqual({ outcome: "already-adopted" });
    });
});
