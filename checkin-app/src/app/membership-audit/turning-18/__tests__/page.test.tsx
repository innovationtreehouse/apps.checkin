import { screen } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import TurningEighteenPage from "../page";

beforeEach(() => resetRtl());

const ROUTE = "/api/membership-audit/turning-18";

describe("membership-audit/turning-18 page", () => {
  it("lists a household member with a birthdate", async () => {
    mockFetchJson({
      [ROUTE]: {
        BoardSettings: { orgMembershipYearBoundary: "2026-09-01T00:00:00.000Z" },
        Person: [{ id: 7, name: "Sam Young", dateOfBirth: "2008-03-01", household: { id: 3, name: "Young" }, programParticipants: [] }],
      },
    });
    renderWithProviders(<TurningEighteenPage />);
    expect(await screen.findByText("Sam Young")).toBeInTheDocument();
  });

  it("shows the failure, not an empty roster, when the load fails", async () => {
    mockFetchJson({});
    renderWithProviders(<TurningEighteenPage />);
    expect(await screen.findByText("Couldn't load the roster")).toBeInTheDocument();
    expect(screen.queryByText(/Nobody with a birthdate/)).not.toBeInTheDocument();
  });

  describe("the Turns 18 mark", () => {
    beforeEach(() => jest.useFakeTimers({ advanceTimers: true, now: new Date("2026-12-22T12:00:00Z") }));
    afterEach(() => jest.useRealTimers());

    it("marks whoever was under 18 at this year's start, birthday passed or not, and nobody already 18 then", async () => {
      const born = (id: number, name: string, dateOfBirth: string) => ({
        id, name, dateOfBirth, household: { id: 3, name: "Young" },
        programParticipants: [], programVolunteers: [], programsLed: [], programsAdministered: [], instancesLed: [],
      });
      mockFetchJson({
        [ROUTE]: {
          BoardSettings: { orgMembershipYearBoundary: "2026-09-01T00:00:00.000Z" },
          Person: [
            born(1, "Birthday Passed", "2008-09-02"),
            born(2, "Birthday Ahead", "2009-09-01"),
            born(3, "Already Adult", "2008-09-01"),
          ],
        },
      });
      renderWithProviders(<TurningEighteenPage />);

      expect((await screen.findByText("Birthday Passed")).closest("tr")).toHaveTextContent("Turns 18");
      expect(screen.getByText("Birthday Ahead").closest("tr")).toHaveTextContent("Turns 18");
      expect(screen.getByText("Already Adult").closest("tr")).not.toHaveTextContent("Turns 18");
    });
  });
});
