jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import UploadsPage from "@checkin/bulk-donation/pages/uploads";
import { mockFetchJson, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

it("asks before deleting a duplicate upload's stored file, naming it, and deletes only once confirmed", async () => {
  const fetchMock = mockFetchJson({
    "/api/donations/uploaded-files": [{
      id: 6, uploadedAt: "2026-10-02T12:00:00.000Z", originalFilename: "october.csv",
      rowCount: 2, newRowCount: 0, duplicateRowCount: 2, allDuplicate: true, blobDeleted: false,
    }],
  });
  const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);
  setSession({ id: 1, isFinance: true });
  renderWithProviders(<UploadsPage />);

  fireEvent.click(await screen.findByRole("button", { name: "Delete stored file" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete this stored file?" });
  expect(dialog).toHaveTextContent("This deletes the stored copy of october.csv, uploaded");
  expect(deletes()).toEqual([]);

  fireEvent.click(within(dialog).getByRole("button", { name: "Delete stored file" }));
  await waitFor(() => expect(deletes()).toEqual(["/api/donations/uploaded-files/6/blob"]));
});
