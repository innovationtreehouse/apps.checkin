import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import TurningEighteenPage from "../page";

beforeEach(() => resetRtl());

const ROUTE = "/api/membership-audit/turning-18";

const robotics = { id: 1, name: "Robotics" };
const person = (id: number, name: string, over: object = {}) => ({
  id,
  name,
  dateOfBirth: "2008-03-01",
  ageToCome: null,
  household: { id: 3, name: "Young" },
  programParticipants: [],
  programVolunteers: [],
  programsLed: [],
  programsAdministered: [],
  instancesLed: [],
  ...over,
});

async function renderPeople(...people: ReturnType<typeof person>[]) {
  mockFetchJson({
    [ROUTE]: { BoardSettings: { orgMembershipYearBoundary: "2026-09-01T00:00:00.000Z" }, Person: people },
  });
  renderWithProviders(<TurningEighteenPage />);
  await screen.findByRole("checkbox", { name: "Hide those not in a program" });
}

const rowOf = (name: string) => within(screen.getByText(name).closest("tr")!);

describe("membership-audit/turning-18 page", () => {
  it("lists a household member with a birthdate", async () => {
    await renderPeople(person(7, "Sam Young"));
    expect(rowOf("Sam Young").getByText("Not in a program")).toBeInTheDocument();
  });

  it.each([
    ["a place", { programParticipants: [{ program: robotics }] }, "Robotics"],
    ["volunteering", { programVolunteers: [{ program: robotics }] }, "Robotics (volunteer)"],
    ["leading", { programsLed: [robotics] }, "Robotics (leader)"],
    ["administering", { programsAdministered: [{ program: robotics }] }, "Robotics (administrator)"],
    ["leading a run", { instancesLed: [{ program: robotics }] }, "Robotics (run leader)"],
    ["leading two runs", { instancesLed: [{ program: robotics }, { program: robotics }] }, "Robotics (run leader)"],
    ["a place and volunteering", { programParticipants: [{ program: robotics }], programVolunteers: [{ program: robotics }] }, "Robotics (participant, volunteer)"],
    ["leading and volunteering", { programsLed: [robotics], programVolunteers: [{ program: robotics }] }, "Robotics (leader, volunteer)"],
  ])("names the program once for %s", async (_part, over, label) => {
    await renderPeople(person(7, "Sam Young", over));
    const programs = rowOf("Sam Young").getAllByText(/Robotics/);
    expect(programs.map((el) => el.textContent)).toEqual([label]);
    expect(screen.queryByText("Not in a program")).not.toBeInTheDocument();
  });

  it("hides only those with no part in a program while the checkbox is on", async () => {
    await renderPeople(
      person(1, "Pat Place", { programParticipants: [{ program: robotics }] }),
      person(2, "Val Volunteer", { programVolunteers: [{ program: robotics }] }),
      person(3, "Lee Leader", { programsLed: [robotics] }),
      person(4, "Nia None"),
      person(5, "Ada Admin", { programsAdministered: [{ program: robotics }] }),
      person(6, "Rae Runs", { instancesLed: [{ program: robotics }] }),
    );
    const checkbox = screen.getByRole("checkbox", { name: "Hide those not in a program" });

    fireEvent.click(checkbox);
    for (const name of ["Pat Place", "Val Volunteer", "Lee Leader", "Ada Admin", "Rae Runs"]) expect(screen.getByText(name)).toBeInTheDocument();
    expect(screen.queryByText("Nia None")).not.toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(screen.getByText("Nia None")).toBeInTheDocument();
  });

  it("names the people whose age is unknown with their household, whatever the checkbox says", async () => {
    await renderPeople(
      person(1, "Una Known", { dateOfBirth: null, household: { id: 5, name: "Known" } }),
      person(2, "Uri Known", { dateOfBirth: null, household: { id: 6, name: null } }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide those not in a program" }));

    const list = screen.getByRole("list", { name: "People whose age is unknown" });
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Una Known, Known", "Uri Known, Household #6"]);
  });

  it("keeps a recorded adult in the table with their mark, under the same program rule", async () => {
    const recordedAdult = { dateOfBirth: null, ageToCome: "ADULT" };
    await renderPeople(
      person(1, "Ana Adult", { ...recordedAdult, programVolunteers: [{ program: robotics }] }),
      person(2, "Abe Adult", recordedAdult),
    );
    expect(screen.queryByText("Ages we cannot judge")).not.toBeInTheDocument();
    for (const [name, programs] of [["Ana Adult", "Robotics (volunteer)"], ["Abe Adult", "Not in a program"]]) {
      expect(rowOf(name).getByText("Adult, exact age to come")).toBeInTheDocument();
      expect(rowOf(name).getByText(programs)).toBeInTheDocument();
      expect(rowOf(name).queryByText("Turns 18")).not.toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("checkbox", { name: "Hide those not in a program" }));
    expect(screen.getByText("Ana Adult")).toBeInTheDocument();
    expect(screen.queryByText("Abe Adult")).not.toBeInTheDocument();
  });

  it("lists a recorded child among the unknown ages, not in the table", async () => {
    await renderPeople(person(1, "Cal Child", { dateOfBirth: null, ageToCome: "CHILD" }));
    const list = screen.getByRole("list", { name: "People whose age is unknown" });
    expect(within(list).getByText("Cal Child")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Adult, exact age to come")).not.toBeInTheDocument();
  });

  it("shows no unknown-age note when every age is known", async () => {
    await renderPeople(person(7, "Sam Young"));
    expect(screen.queryByText("Ages we cannot judge")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "People whose age is unknown" })).not.toBeInTheDocument();
  });

  it("only reads: no button to act on a person, and nothing is sent", async () => {
    const fetchMock = mockFetchJson({
      [ROUTE]: {
        BoardSettings: { orgMembershipYearBoundary: "2026-09-01T00:00:00.000Z" },
        Person: [{
          id: 7, name: "Sam Young", dateOfBirth: "2008-03-01", household: { id: 3, name: "Young" },
          programParticipants: [], programVolunteers: [], programsLed: [], programsAdministered: [], instancesLed: [],
        }],
      },
    });
    renderWithProviders(<TurningEighteenPage />);
    expect(await screen.findByText("Sam Young")).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual([[ROUTE, "GET"]]);
  });

  it("shows the failure, not an empty roster, when the load fails", async () => {
    mockFetchJson({});
    renderWithProviders(<TurningEighteenPage />);
    expect(await screen.findByText("Couldn't load the roster")).toBeInTheDocument();
    expect(screen.queryByText(/Nobody with a birthdate/)).not.toBeInTheDocument();
  });

  describe("with nobody to show", () => {
    const NOBODY_TURNS_18 = "Nobody with a birthdate on file turns 18 by the next Membership Year.";
    const NOBODY_IN_A_PROGRAM = "Nobody in this table is in a program.";
    const hideCheckbox = () => screen.getByRole("checkbox", { name: "Hide those not in a program" });

    it("says nobody turns 18, whatever the checkbox says", async () => {
      await renderPeople();
      expect(screen.getByText(NOBODY_TURNS_18)).toBeInTheDocument();

      fireEvent.click(hideCheckbox());
      expect(screen.getByText(NOBODY_TURNS_18)).toBeInTheDocument();
      expect(screen.queryByText(NOBODY_IN_A_PROGRAM)).not.toBeInTheDocument();
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
    });

    it("says nobody listed is in a program when the checkbox hides everyone", async () => {
      await renderPeople(person(4, "Nia None"));
      expect(screen.queryByText(NOBODY_IN_A_PROGRAM)).not.toBeInTheDocument();

      fireEvent.click(hideCheckbox());
      expect(screen.getByText(NOBODY_IN_A_PROGRAM)).toBeInTheDocument();
      expect(screen.queryByText(NOBODY_TURNS_18)).not.toBeInTheDocument();
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
    });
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
