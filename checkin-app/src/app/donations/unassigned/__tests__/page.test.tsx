jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import UnassignedPage from "@checkin/bulk-donation/pages/unassigned";
import { mockFetchJson, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

it("asks before marking a gift organizational-level, naming it, and marks it only once confirmed", async () => {
  const fetchMock = mockFetchJson({
    "/api/donations/transactions": [{
      id: 9, donorFirstName: "Pat", donorLastName: "Doe", companyName: "Acme", donorComment: "For the kids",
      donationAmountCents: 5000, matchAmountCents: 2500, budgetOwnerId: null, isOrganizationalLevel: false,
    }],
    "/api/budget-owners": [{ id: 7, name: "Robotics team" }],
  });
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([url]) => url);
  setSession({ id: 1, isFinance: true });
  renderWithProviders(<UnassignedPage />);

  fireEvent.click(await screen.findByRole("button", { name: "Org level" }));
  const dialog = await screen.findByRole("dialog", { name: "Mark this gift organizational-level?" });
  expect(dialog).toHaveTextContent(
    "the gift from donor Pat Doe, company Acme, with a donation of $50.00 and a match of $25.00, can never be assigned an owner afterwards.",
  );
  expect(patches()).toEqual([]);

  fireEvent.click(within(dialog).getByRole("button", { name: "Org level" }));
  await waitFor(() => expect(patches()).toEqual(["/api/donations/transactions/9/organizational-level"]));
});
