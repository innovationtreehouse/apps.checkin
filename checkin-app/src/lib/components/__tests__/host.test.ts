import { getServerSession } from "next-auth";
import { config } from "@/lib/config";

const findMany = jest.fn();
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: { org: { findMany } } }));

// The library's root entry pulls in its generated Prisma client, which the jest env does not build.
jest.mock("@checkin/global-catalog", () => ({}));
jest.mock("@/lib/auth-options", () => ({ authOptions: {} }));
jest.mock("@/lib/config", () => ({
  config: { isStaging: jest.fn(() => false), isDeployedDev: jest.fn(() => false), orgId: jest.fn(() => "treehouse") },
  isStagingAccessAllowed: jest.requireActual("@/lib/config").isStagingAccessAllowed,
  isVerifiedOrgAccount: jest.requireActual("@/lib/config").isVerifiedOrgAccount,
}));

const mockSession = getServerSession as jest.Mock;
const mockIsStaging = config.isStaging as jest.Mock;
const mockOrgId = config.orgId as jest.Mock;

type Host = typeof import("../host");

describe("getOrg", () => {
  // The org is cached per module instance, so each test needs a fresh one.
  const withFreshHost = (run: (host: Host) => Promise<void>) =>
    jest.isolateModulesAsync(async () => run(await import("../host")));

  const TREEHOUSE = { id: "treehouse", name: "Treehouse" };

  beforeEach(() => {
    findMany.mockReset();
    mockOrgId.mockReturnValue("treehouse");
  });

  it("resolves the one configured Org row on first use and caches it", () =>
    withFreshHost(async ({ getOrg }) => {
      findMany.mockResolvedValue([TREEHOUSE]);
      await expect(getOrg()).resolves.toEqual(TREEHOUSE);
      await getOrg();
      expect(findMany).toHaveBeenCalledTimes(1);
    }));

  it("resolves the org a deployment configures", () =>
    withFreshHost(async ({ getOrg }) => {
      mockOrgId.mockReturnValue("acme");
      findMany.mockResolvedValue([{ id: "acme", name: "Acme" }]);
      await expect(getOrg()).resolves.toEqual({ id: "acme", name: "Acme" });
    }));

  it("fails on a DB error instead of returning a default org, and retries next time", () =>
    withFreshHost(async ({ getOrg }) => {
      findMany.mockRejectedValueOnce(new Error("db unreachable"));
      await expect(getOrg()).rejects.toThrow("db unreachable");
      findMany.mockResolvedValueOnce([TREEHOUSE]);
      await expect(getOrg()).resolves.toEqual(TREEHOUSE);
    }));

  it("fails when the Org registry is empty", () =>
    withFreshHost(async ({ getOrg }) => {
      findMany.mockResolvedValue([]);
      await expect(getOrg()).rejects.toThrow(/Org registry is empty; seed the configured org "treehouse"/);
    }));

  it("fails when the one Org row is not the configured org, and caches nothing", () =>
    withFreshHost(async ({ getOrg }) => {
      findMany.mockResolvedValue([{ id: "acme", name: "Acme" }]);
      await expect(getOrg()).rejects.toThrow(/holds "acme", not the configured org "treehouse"/);
      await expect(getOrg()).rejects.toThrow(/not the configured org/);
      expect(findMany).toHaveBeenCalledTimes(2);
    }));

  it("fails when the Org registry holds two rows, even if one is the configured org", () =>
    withFreshHost(async ({ getOrg }) => {
      findMany.mockResolvedValue([{ id: "acme", name: "Acme" }, TREEHOUSE]);
      await expect(getOrg()).rejects.toThrow(/more than one row; this deployment serves only the configured org "treehouse"/);
    }));
});

describe("getPrincipal", () => {
  beforeEach(() => {
    mockSession.mockReset();
    mockIsStaging.mockReturnValue(false);
  });

  const signedIn = (user: Record<string, unknown>) => mockSession.mockResolvedValue({ user });
  const getPrincipal = async () => (await import("../host")).getPrincipal();

  it("returns the principal for a live session", async () => {
    signedIn({ id: 7, name: "Ada" });
    await expect(getPrincipal()).resolves.toEqual({ id: 7, name: "Ada" });
  });

  it("returns null without a session", async () => {
    mockSession.mockResolvedValue(null);
    await expect(getPrincipal()).resolves.toBeNull();
  });

  it.each([0, -3, 1.5, Number.NaN, "7", undefined])("returns null for session id %p", async (id) => {
    signedIn({ id, name: "Ada" });
    await expect(getPrincipal()).resolves.toBeNull();
  });

  it("returns null for a denied household", async () => {
    signedIn({ id: 7, name: "Ada", denied: true });
    await expect(getPrincipal()).resolves.toBeNull();
  });

  it("applies the staging gate on staging", async () => {
    mockIsStaging.mockReturnValue(true);
    signedIn({ id: 7, name: "Ada" });
    await expect(getPrincipal()).resolves.toBeNull();
    signedIn({ id: 7, name: "Ada", canAccessStaging: true });
    await expect(getPrincipal()).resolves.toEqual({ id: 7, name: "Ada" });
  });
});
