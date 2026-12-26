import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceiptsLayout from "../layout";
import Page from "../[id]/page";

const UPLOADER = 1;
const REIMBURSED = 2;
let mockUser: Record<string, unknown> = {};
const mockPush = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "r1" }),
  usePathname: () => "/receipts/r1",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ status: "authenticated", data: { user: mockUser } }) }));

const receipt = {
  id: "r1", uploadedAt: "2026-10-01T00:00:00Z", uploadedByUserId: UPLOADER, reimburseePersonId: REIMBURSED, retailer: "Acme", receiptDate: "2026-10-01",
  receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0, mimeType: "image/png", rotation: 0,
  needsReimbursement: true, isInKind: false, financialReviewReasons: [], lineItems: [],
};

const realFetch = global.fetch;
let calls: string[] = [];

/** Serves the calls the server admits a reimbursee with no membership and no role to, refuses the rest, and answers which were refused. */
const serve = (state: string) => {
  const answers: Record<string, unknown> = {
    "GET /api/nav/todo-counts": { personId: REIMBURSED },
    "GET /api/receipts/r1": { ReceiptView: { ...receipt, state } },
    "PUT /api/receipts/r1/rotation": {},
  };
  global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const call = `${init?.method ?? "GET"} ${String(url)}`;
    calls.push(call);
    const admitted = call in answers;
    return new Response(JSON.stringify(admitted ? answers[call] : { error: "Forbidden" }), { status: admitted ? 200 : 403, headers: { "content-type": "application/json" } });
  });
  return () => calls.filter((c) => !(c in answers));
};

const open = async () => {
  render(<MantineProvider><ReceiptsLayout><Page /></ReceiptsLayout></MantineProvider>);
  await screen.findByRole("heading", { name: "Acme" });
};

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  mockUser = { id: REIMBURSED, ageBand: "adult" };
  mockPush.mockReset();
  calls = [];
});

afterEach(() => {
  global.fetch = realFetch;
});

const STATES = ["ocr_queued", "auto_upload", "uploaded", "ocr_failed", "duplicate_flagged", "validation_failed", "submitter_review", "financial_review", "flow_error", "discarded", "rejected", "receipt_finalized"];

describe("a person reimbursed with no membership and no role opening the receipt", () => {
  it.each(STATES)("sees it with no refused call and only the image to turn while it is %s", async (state) => {
    const refused = serve(state);
    await open();
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Rotate left", "Rotate right"]);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Rotate right" }));
    await waitFor(() => expect(calls).toContain("PUT /api/receipts/r1/rotation"));
    expect(screen.getByRole("img", { name: "Receipt" }).style.transform).toBe("rotate(90deg)");
    expect(refused()).toEqual([]);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("goes back to To confirm, the list they can open", async () => {
    serve("financial_review");
    await open();
    expect(screen.getByRole("link", { name: "← To confirm" })).toHaveAttribute("href", "/receipts/confirm");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([expect.stringContaining("To confirm")]);
  });
});

it("goes back to My receipts for a person reimbursed who can submit receipts", async () => {
  mockUser = { id: REIMBURSED, ageBand: "adult", isActiveOrgMember: true };
  serve("financial_review");
  await open();
  expect(screen.getByRole("link", { name: "← My receipts" })).toHaveAttribute("href", "/receipts");
  expect(calls).toContain("GET /api/receipts/settings/ocr");
});
