type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, act, waitFor } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { ModalsProvider } from "@mantine/modals";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import { pinTimezone } from "@/test-helpers/tz";
import { TimezoneProvider } from "@/components/TimezoneProvider";
import { jsonBody } from "@/test-helpers/jsonBody";
import { settleAfter } from "@/test-helpers/settle";
import { grantableYears } from "@/lib/programYear";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import CompliancePage from "../page";

// modals.openConfirmModal is a no-op without a provider, so the confirmed action
// would silently never fire.
const renderPage = () => renderWithProviders(<ModalsProvider><CompliancePage /></ModalsProvider>);

beforeEach(() => resetRtl());

const blanketStamped = [
  {
    processId: 7,
    householdId: 3,
    householdName: "Rivera Household",
    bgClearedAt: "2026-07-14T00:00:00.000Z",
    consentRecorded: true,
    leads: [
      { personId: 11, name: "Alex Rivera", email: "alex@example.com", likelySubject: true },
      { personId: 12, name: "Sam Rivera", email: "sam@example.com", likelySubject: false },
    ],
  },
];

describe("membership-audit/compliance page", () => {
  pinTimezone();

  it("renders a UTC-midnight lastBackgroundCheck as its own calendar day, not the day before", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        households: [{ id: 1, name: "The Days", reasons: ["STALE_BG"], lastBackgroundCheck: "2024-08-15T00:00:00.000Z", leads: [] }],
      },
    });
    const { container } = renderWithProviders(<CompliancePage />);
    await screen.findByText("The Days");

    expect(container.textContent).toContain("8/15/2024");
    expect(container.textContent).not.toContain("8/14/2024");
  });

  it("labels each reason a household is listed, and shows its last check only when expired", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        households: [{ id: 1, name: "The Days", reasons: ["BG_AWAITING_REVIEWER", "BG_DISPUTED"], lastBackgroundCheck: "2026-08-15T00:00:00.000Z", leads: [] }],
      },
    });
    renderPage();
    await screen.findByText("The Days");

    expect(screen.getByText("Check waiting for a reviewer")).toBeInTheDocument();
    expect(screen.getByText("Background check disputed")).toBeInTheDocument();
    expect(screen.queryByText("Background check expired")).not.toBeInTheDocument();
    expect(screen.queryByText(/Last background check/)).not.toBeInTheDocument();
  });

  it("lists each upcoming lapse by name, household and the day it lapses, under its own anchor", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        upcomingLapses: {
          policySet: true,
          boundary: "2027-09-01T00:00:00.000Z",
          people: [{ personId: 5, name: "Jo Lapse", householdId: 9, lastBackgroundCheck: "2025-07-10T00:00:00.000Z", lapsesOn: "2027-09-01T00:00:00.000Z" }],
        },
      },
    });
    const { container } = renderPage();
    await screen.findByText("Jo Lapse");

    expect(container.querySelector("#upcoming-lapses")).not.toBeNull();
    expect(container.textContent).toContain("Checked 7/10/2025 · Household #9");
    expect(screen.getByText("Lapses 9/1/2027")).toBeInTheDocument();
  });

  it("lists every program a person needing a check staffs, with their role on each", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        peopleNeedingBgCheck: [{
          personId: 28, name: "Dee Staff", householdId: 7, programId: 4, programName: "Robotics Spring", reason: "PERSON_BG_NEEDED",
          programs: [
            { programId: 9, programName: "Summer Camp", role: "ADMINISTRATOR" },
            { programId: 4, programName: "Robotics Spring", role: "CORE_VOLUNTEER" },
          ],
        }],
      },
    });
    const { container } = renderPage();
    await screen.findByText("Dee Staff");

    expect(container.textContent).toContain("Administrator: Summer Camp · Core volunteer: Robotics Spring · Household #7");
  });

  it("says the policy is unset instead of listing upcoming lapses", async () => {
    mockFetchJson({ "/api/membership-audit/compliance": { upcomingLapses: { policySet: false } } });
    renderPage();

    expect(await screen.findByText(/no lapse dates can be worked out/)).toBeInTheDocument();
  });

  it("dates a free-time visit in the org's zone, not the compiled-in one", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        peopleFreeTimeWithoutAgreement: [
          { personId: 21, name: "Kai Visit", householdId: 6, programId: null, programName: null, reason: "FREE_TIME", lastVisitAt: "2026-11-30T03:00:00.000Z" },
        ],
      },
    });
    const { container } = renderWithProviders(<ModalsProvider><CompliancePage /></ModalsProvider>, {
      wrapper: ({ children }) => <TimezoneProvider value="Asia/Tokyo">{children}</TimezoneProvider>,
    });
    await screen.findByText("Kai Visit");

    expect(container.textContent).toContain("Last free-time visit: Nov 30, 2026");
    expect(container.textContent).not.toContain("Nov 29, 2026");
  });

  it("dates a clearance in the organization's zone when the browser's is a day behind", async () => {
    mockFetchJson({ "/api/membership-audit/compliance": { blanketStamped: [{ ...blanketStamped[0], bgClearedAt: "2026-07-14T20:00:00.000Z" }] } });
    renderWithProviders(<ModalsProvider><CompliancePage /></ModalsProvider>, {
      wrapper: ({ children }) => <TimezoneProvider value="Asia/Tokyo">{children}</TimezoneProvider>,
    });

    expect(await screen.findByText(/^Cleared \d/)).toHaveTextContent("Cleared 7/15/2026");
  });

  it("renders the everyone-in-compliance empty state", async () => {
    mockFetchJson({ "/api/membership-audit/compliance": {} });
    renderPage();

    expect(await screen.findByText(/Everyone is in compliance/)).toBeInTheDocument();
  });

  it("shows the failure and a retry in place of the page when the load is refused", async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 403, ...jsonBody({ error: "Forbidden" }) }) as Response) as unknown as typeof fetch;
    renderPage();

    expect(await screen.findByText("Couldn't load compliance data")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(/Households out of compliance/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Everyone is in compliance/)).not.toBeInTheDocument();
  });

  it("labels the likely subject of a blanket-stamped household and never pre-selects one", async () => {
    const fetchMock = mockFetchJson({ "/api/membership-audit/compliance": { blanketStamped } });
    renderPage();

    expect(await screen.findByText("Rivera Household")).toBeInTheDocument();
    expect(screen.getByText(/Submitted their own consent/)).toBeInTheDocument();
    expect(screen.getByText(/No evidence either way/)).toBeInTheDocument();
    // Board ruling B5/B25: the date is never changed in the app, so the list only labels evidence.
    expect(screen.queryByRole("button", { name: "Remove this date" })).not.toBeInTheDocument();
    // The board's confirmed cutoff is the default, so the list starts narrowed.
    // Unfiltered on load: a list that already hides everything before the cutoff
    // cannot be used to confirm the cutoff.
    expect(fetchMock.mock.calls[0][0]).not.toContain("bgClearedSince");
  });

  it("reloads with the Cleared since date when it changes", async () => {
    const fetchMock = mockFetchJson({ "/api/membership-audit/compliance": { blanketStamped } });
    renderPage();
    await screen.findByText("Rivera Household");

    fireEvent.change(screen.getByLabelText("Cleared since"), { target: { value: "2026-07-01" } });

    expect(await screen.findByText("Rivera Household")).toBeInTheDocument();
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/membership-audit/compliance?bgClearedSince=2026-07-01");
  });

  it("shows a UTC-midnight merge-inherited check date as its own calendar day to a viewer west of UTC", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        mergeInheritedBgChecks: [
          { personId: 20, name: "Jo Chen", householdId: 4, lastBackgroundCheck: "2026-06-01T00:00:00.000Z", fromName: "Jo Chen (duplicate)" },
        ],
      },
    });
    renderPage();

    expect(await screen.findByText(/Checked 6\/1\/2026/)).toBeInTheDocument();
    expect(screen.queryByText(/5\/31\/2026/)).not.toBeInTheDocument();
  });

  it("shows merge-inherited dates as a separate, permanent list", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        mergeInheritedBgChecks: [
          { personId: 20, name: "Jo Chen", householdId: 4, lastBackgroundCheck: "2026-06-01T00:00:00.000Z", fromName: "Jo Chen (duplicate)" },
        ],
      },
    });
    renderPage();

    expect(await screen.findByText("Jo Chen")).toBeInTheDocument();
    expect(screen.getByText(/from Jo Chen \(duplicate\)/)).toBeInTheDocument();
    expect(screen.getByText("Unverified provenance")).toBeInTheDocument();
  });

  it("lists people with a disputed check, and the list alone is not the empty state", async () => {
    mockFetchJson({
      "/api/membership-audit/compliance": {
        peopleWithDisputedCheck: [{ personId: 30, name: "Pat Lee", householdId: 5, programId: null, programName: null, reason: "BG_DISPUTED" }],
      },
    });
    renderPage();

    expect(await screen.findByRole("heading", { name: "Background check disputed" })).toBeInTheDocument();
    expect(screen.getByText("Pat Lee")).toBeInTheDocument();
    expect(screen.queryByText(/Everyone is in compliance/)).not.toBeInTheDocument();
  });
});

describe("the Cleared since filter while the list reloads", () => {
  const answer = (body: unknown) => ({ ok: true, status: 200, ...jsonBody(body) }) as Response;
  const household = (name: string) => [{ ...blanketStamped[0], householdName: name }];

  it("lists position holders needing attention first, and filters to current ones", async () => {
    const row = (personId: number, name: string, standing: string) => ({
      personId, name, householdId: 4, year: 2026, lastBackgroundCheck: null, standing,
      positions: [{ kind: "KEYHOLDER", label: "Role: Keyholder", year: 2026 }, { kind: "VOLUNTEER", label: "Volunteer: Robotics", year: 2026 }],
    });
    mockFetchJson({ "/api/membership-audit/compliance": { positionHolders: [row(1, "Lapsed Lee", "NOT_CURRENT"), row(2, "Current Cam", "CURRENT"), row(3, "Ageless Ash", "NO_AGE"), row(4, "Undecided Uma", "BOARD_DECISION_NEEDED")] } });
    renderPage();

    expect(await screen.findByText("Lapsed Lee")).toBeInTheDocument();
    expect(screen.getByText("Ageless Ash")).toBeInTheDocument();
    expect(screen.getByText("No age on file")).toBeInTheDocument();
    expect(screen.getByText("Undecided Uma")).toBeInTheDocument();
    expect(screen.getByText("Board decision needed")).toBeInTheDocument();
    expect(screen.getAllByText("Role: Keyholder · Volunteer: Robotics")).toHaveLength(3);
    expect(screen.queryByText("Current Cam")).not.toBeInTheDocument();
    expect(screen.queryByText(/Everyone is in compliance/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Current"));
    expect(await screen.findByText("Current Cam")).toBeInTheDocument();
    expect(screen.queryByText("Lapsed Lee")).not.toBeInTheDocument();
    expect(screen.queryByText("Ageless Ash")).not.toBeInTheDocument();
    expect(screen.queryByText("Undecided Uma")).not.toBeInTheDocument();
  });

  it("stays mounted and focused while the filtered list loads", async () => {
    let finish: () => void = () => {};
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("bgClearedSince")) {
        return new Promise<Response>((resolve) => { finish = () => resolve(answer({ blanketStamped: household("Narrowed Household") })); });
      }
      return answer({ blanketStamped });
    }) as unknown as typeof fetch;
    renderPage();
    await screen.findByText("Rivera Household");

    const input = screen.getByLabelText("Cleared since");
    input.focus();
    fireEvent.change(input, { target: { value: "2026-07-01" } });

    expect(screen.getByLabelText("Cleared since")).toBe(input);
    expect(document.activeElement).toBe(input);
    await act(async () => { finish(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(await screen.findByText("Narrowed Household")).toBeInTheDocument();
    expect(screen.getByLabelText("Cleared since")).toBe(input);
  });

  it("keeps the latest date's rows when an earlier date answers last", async () => {
    let finishEarlier: () => void = () => {};
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const since = new URL(String(input), "http://localhost").searchParams.get("bgClearedSince");
      if (since === "2026-06-01") {
        return new Promise<Response>((resolve) => { finishEarlier = () => resolve(answer({ blanketStamped: household("June Household") })); });
      }
      if (since === "2026-07-01") return answer({ blanketStamped: household("July Household") });
      return answer({ blanketStamped });
    }) as unknown as typeof fetch;
    renderPage();
    await screen.findByText("Rivera Household");

    const input = screen.getByLabelText("Cleared since");
    fireEvent.change(input, { target: { value: "2026-06-01" } });
    fireEvent.change(input, { target: { value: "2026-07-01" } });
    expect(await screen.findByText("July Household")).toBeInTheDocument();

    await act(async () => { finishEarlier(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText("June Household")).not.toBeInTheDocument();
    expect(screen.getByText("July Household")).toBeInTheDocument();
  });
});

describe("acting on a person listed", () => {
  const BOUNDARY = "2000-09-01T00:00:00.000Z";
  const COMPLIANCE = "/api/membership-audit/compliance";
  const row = { personId: 28, name: "Dee Staff", householdId: 7, programId: null, programName: null };
  const lists = {
    peopleNeedingBgCheck: [{ ...row, reason: "PERSON_BG_NEEDED" }],
    peopleFreeTimeWithoutAgreement: [{ ...row, reason: "FREE_TIME", lastVisitAt: "2026-11-30T18:00:00.000Z" }],
  };

  /** Answers both writes, or refuses them with `refusal`. */
  const open = async (list: keyof typeof lists, refusal?: string) => {
    const answered = mockFetchJson({
      [COMPLIANCE]: { [list]: lists[list] },
      "/api/settings/membership": { settings: { BoardSettings: { orgMembershipYearBoundary: BOUNDARY } } },
      "/api/membership-audit/person-": {},
    });
    const fetchMock = jest.fn(async (...[input, init]: Parameters<typeof fetch>) =>
      refusal && init?.method === "POST" ? { ok: false, status: 409, ...jsonBody({ error: refusal }) } as Response : answered(input, init));
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPage();
    await screen.findByText("Dee Staff");
    return () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [url, JSON.parse(String(init?.body))]);
  };

  /** Asks for the agreement and picks the first year offered; returns that year. */
  const requestAgreement = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request individual agreement" }));
    await settleAfter("/api/settings/membership");
    const [{ year, label }] = grantableYears(new Date(BOUNDARY), calendarDayIn(new Date(), APP_TIMEZONE));
    fireEvent.click(await screen.findByRole("textbox", { name: /^Membership year this agreement is for/ }));
    fireEvent.click(await screen.findByRole("option", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "Open agreement" }));
    return year;
  };

  beforeEach(() => jest.mocked(notifications.show).mockClear());

  it("submits an external check for review, and then offers no second submit", async () => {
    const posts = await open("peopleNeedingBgCheck");
    fireEvent.click(screen.getByRole("button", { name: "Record external check & submit" }));

    expect(await screen.findByText("Submitted for review")).toBeInTheDocument();
    expect(posts()).toEqual([["/api/membership-audit/person-bg", { personId: 28 }]]);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Submitted for background-check review." }));
    expect(screen.queryByRole("button", { name: "Record external check & submit" })).not.toBeInTheDocument();
  });

  it("requests an agreement for the year picked, and then offers no second request", async () => {
    const posts = await open("peopleFreeTimeWithoutAgreement");
    const year = await requestAgreement();

    expect(await screen.findByText("Agreement requested")).toBeInTheDocument();
    expect(posts()).toEqual([["/api/membership-audit/person-agreement", { personId: 28, year }]]);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Individual agreement requested." }));
    expect(screen.queryByRole("button", { name: "Request individual agreement" })).not.toBeInTheDocument();
  });

  it.each([
    ["check submit", "peopleNeedingBgCheck", "Record external check & submit", "Submitted for review"],
    ["agreement request", "peopleFreeTimeWithoutAgreement", "Request individual agreement", "Agreement requested"],
  ] as const)("shows why a %s was refused, and leaves it to try again", async (_what, list, button, done) => {
    await open(list, "This person already has one open.");
    if (list === "peopleNeedingBgCheck") fireEvent.click(screen.getByRole("button", { name: button }));
    else await requestAgreement();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "This person already has one open." })));
    await waitFor(() => expect(screen.getByRole("button", { name: button })).toBeEnabled());
    expect(screen.queryByText(done)).not.toBeInTheDocument();
  });
});
