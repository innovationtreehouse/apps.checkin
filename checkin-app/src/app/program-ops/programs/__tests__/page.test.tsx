// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

import { screen, fireEvent } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl, router, setSession } from "@/test-helpers/rtl";
import { settleAfter } from "@/test-helpers/settle";
import AdminProgramsIndex from "../page";

beforeEach(() => resetRtl());

const programs = [
  {
    id: 1, name: "Robotics Club", phase: "RUNNING", enrollmentStatus: "OPEN", orgMemberOnly: false,
    startAt: "2026-01-10T00:00:00.000Z", endAt: "2026-05-10T00:00:00.000Z",
    _count: { participants: 4, events: 2 },
  },
  {
    id: 2, name: "Pottery (finished)", phase: "FINISHED", enrollmentStatus: "CLOSED", orgMemberOnly: true,
    startAt: null, endAt: null,
    _count: { participants: 1, events: 0 },
  },
];

describe("AdminProgramsIndex", () => {
  it("loads and lists programs", async () => {
    mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<AdminProgramsIndex />);

    expect(await screen.findByText("Robotics Club")).toBeInTheDocument();
    expect(screen.getByText("Pottery (finished)")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText("Treehouse Members Only")).toBeInTheDocument();
  });

  it("hides finished programs when Only show active is checked", async () => {
    mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<AdminProgramsIndex />);
    await screen.findByText("Robotics Club");

    fireEvent.click(screen.getByLabelText("Only show active"));
    expect(screen.queryByText("Pottery (finished)")).not.toBeInTheDocument();
    expect(screen.getByText("Robotics Club")).toBeInTheDocument();
  });

  // [maxParticipants, enrolled, rendered]
  const capacityCases: [number | null, number, string][] = [
    [null, 3, "3"],   // uncapped: no slash
    [0, 3, "3/0"],    // a 0 cap is a real cap, not "uncapped"
    [6, 3, "3/6"],
    [6, 6, "6/6"],
    [6, 7, "7/6"],    // over capacity renders as-is, unclamped
  ];

  it.each(capacityCases)("shows capacity in Participants: max %p with %i enrolled renders %s", async (maxParticipants, participants, expected) => {
    mockFetchJson({
      "/api/programs": [{ ...programs[0], maxParticipants, _count: { participants, events: 2 } }],
    });
    renderWithProviders(<AdminProgramsIndex />);
    await screen.findByText("Robotics Club");
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  describe("broken-checkout badge while the Board has closed the store to program seats", () => {
    const priced = (id: number, name: string, claimantShopifyVariantId: string | null) => ({
      ...programs[0], id, name, nonOrgMemberPriceCents: 1500, shopifyVariantId: `pub-${id}`, claimantShopifyVariantId,
    });
    const render = async (programStoreClosedAt: string | null) => {
      setSession({ id: 1, isBoardMember: true });
      mockFetchJson({
        "/api/programs": [priced(10, "With reserved seat", "claim-10"), priced(11, "Public item only", null)],
        "/api/settings/membership": { settings: { BoardSettings: { programStoreClosedAt } } },
      });
      renderWithProviders(<AdminProgramsIndex />);
      await screen.findByText("With reserved seat");
    };

    it("flags only the program missing its reserved-seat variant", async () => {
      await render("2026-11-17T00:00:00.000Z");
      expect(await screen.findByText("⚠️ Broken checkout")).toBeInTheDocument();
      expect(screen.getAllByText("⚠️ Broken checkout")).toHaveLength(1);
      expect(screen.getByText("Public item only").closest("tr")).toHaveTextContent("Broken checkout");
    });

    it("flags neither while the store is open, since both have a public variant", async () => {
      await render(null);
      await settleAfter("/api/settings/membership");
      expect(screen.queryByText("⚠️ Broken checkout")).not.toBeInTheDocument();
    });
  });

  it("hides create-program from a sysadmin off the Board", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<AdminProgramsIndex />);
    await screen.findByText("Robotics Club");

    expect(screen.queryByRole("button", { name: "+ New Program" })).not.toBeInTheDocument();
  });

  it("navigates to the create-program page", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ "/api/programs": programs });
    renderWithProviders(<AdminProgramsIndex />);
    await screen.findByText("Robotics Club");

    fireEvent.click(screen.getByRole("button", { name: "+ New Program" }));
    expect(router.push).toHaveBeenCalledWith("/program-ops/new");
  });
});

describe("failed load", () => {
  it("shows the empty state, not an error, when there are no programs", async () => {
    mockFetchJson({ "/api/programs": [] });
    renderWithProviders(<AdminProgramsIndex />);

    expect(await screen.findByText("No programs found. Create your first one!")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an error with a retry, never the empty state", async () => {
    mockFetchJson({});
    renderWithProviders(<AdminProgramsIndex />);

    await settleAfter("/api/programs");
    expect(screen.queryByText("No programs found. Create your first one!")).not.toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load programs");

    mockFetchJson({ "/api/programs": programs });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Robotics Club")).toBeInTheDocument();
  });
});
