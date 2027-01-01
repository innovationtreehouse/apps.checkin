jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import CommentRulesPage from "@checkin/bulk-donation/pages/commentRules";
import { mockFetchJson, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

it("asks before deleting a comment rule, naming its comment and owner", async () => {
  const fetchMock = mockFetchJson({
    "/api/donations/comment-rules": [{ id: 4, comment: "For robotics", budgetOwnerId: 7, createdAt: "2026-01-01T00:00:00.000Z" }],
    "/api/budget-owners": [{ id: 7, name: "Robotics team" }],
  });
  const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);
  setSession({ id: 1, isFinance: true });
  renderWithProviders(<CommentRulesPage />);
  await screen.findByText("Robotics team");

  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete this rule?" });
  expect(dialog).toHaveTextContent("New gifts with the comment For robotics will no longer go to Robotics team at upload.");
  expect(deletes()).toEqual([]);

  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(deletes()).toEqual(["/api/donations/comment-rules/4"]));
});
