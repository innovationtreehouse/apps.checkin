import type { ComponentType } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceiptDetailPage from "@checkin/receipt/pages/detail";
import ReceiptMailQueuePage from "@checkin/receipt/pages/mail";

const mockSend = jest.fn<Promise<boolean>, unknown[]>();
const mockReload = jest.fn();
let mockLoads: Record<string, unknown> = {};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "r1" }),
  usePathname: () => "/receipts/r1",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 2, ageBand: "adult" } } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
jest.mock("@checkin/receipt/components/ReceiptFile", () => ({ __esModule: true, default: () => <figure /> }));
jest.mock("@checkin/receipt/components/ReceiptEditor", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("@checkin/receipt/components/MailCatchUp", () => ({ __esModule: true, default: () => <div /> }));
jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: (path: string | null) => ({ data: path === null ? null : (mockLoads[path] ?? null), error: null, reload: mockReload }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
  send: (...args: unknown[]) => mockSend(...args),
  api: async (path: string) => mockLoads[path],
}));

const receipt = {
  id: "r1", uploadedAt: "2026-10-02T00:00:00Z", uploadedByUserId: 1, fileHash: "aaaaaaaaaaaaffff", mimeType: "application/pdf",
  retailer: "Acme", receiptDate: "2026-10-01", receiptNumber: "R-9", orderNumber: null, currency: "USD",
  receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0, state: "financial_review",
  needsReimbursement: false, isInKind: false, financialReviewReasons: [], lineItems: [],
};
const match = { ...receipt, id: "r0", uploadedAt: "2026-09-30T00:00:00Z", uploadedByUserId: 3, state: "submitter_review" };
const member = (id: string, state: string) => ({ id, state, label: state, copyOfId: null, uploaderName: null });
const usedUp = { id: 1, action: "ocr_delayed", userId: 1, username: "u", fieldChanged: null, valueBefore: null, valueAfter: "daily limit reached", changedAt: "2026-10-02T00:00:00Z" };
const heldMail = {
  id: 4, senderAddress: "stranger@example.com", receivedAt: "2026-11-20T09:00:00.000Z", status: "held", holdReason: "not_a_submitter",
  dmarcVerdict: "pass", mimeType: null, refusal: null, heldAt: null,
};

const detail = (state: string, loads: Record<string, unknown> = {}) => ({
  "/r1": { ReceiptView: { ...receipt, state } },
  "/r1/audit-logs": [],
  "/r1/duplicate-group": { members: [], dismissed: [] },
  ...loads,
});

interface Box {
  loads: Record<string, unknown>;
  Page: ComponentType;
  /** The button that opens the dialog the box is in. */
  opens?: string;
  label: string | RegExp;
  buttons: string[];
  path: string;
  max: number;
}

const BOXES: [string, Box][] = [
  ["rejecting a receipt", { loads: detail("financial_review"), Page: ReceiptDetailPage, label: "Reason to reject", buttons: ["Reject"], path: "/r1/reject", max: 2000 }],
  [
    "rejecting a matching copy",
    {
      loads: detail("duplicate_flagged", {
        "/r1/duplicate-group": { members: [member("r0", "submitter_review"), member("r1", "duplicate_flagged")], dismissed: [] },
        "/r0": { ReceiptView: match },
      }),
      Page: ReceiptDetailPage,
      label: "Reason to reject match 1",
      buttons: ["Reject match 1"],
      path: "/r0/reject",
      max: 2000,
    },
  ],
  [
    "ignoring a file",
    { loads: detail("discarded"), Page: ReceiptDetailPage, label: "Why this file is never a receipt", buttons: ["Ignore this file from now on"], path: "/r1/ignore-file", max: 500 },
  ],
  [
    "discarding mail",
    { loads: { "/mail-items": [heldMail] }, Page: ReceiptMailQueuePage, label: "Discard reason", buttons: ["Discard", "Discard and ignore this file from now on"], path: "/mail-items/4/discard", max: 500 },
  ],
  [
    "resetting an allowance",
    {
      loads: detail("ocr_queued", { "/r1/audit-logs": [usedUp] }),
      Page: ReceiptDetailPage,
      opens: "Reset reading allowance",
      label: /^Reason/,
      buttons: ["Reset allowance"],
      path: "/allowance/1/reset",
      max: 500,
    },
  ],
];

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
  mockSend.mockReset().mockResolvedValue(false);
});

async function typeReason({ loads, Page, opens, label, buttons }: Box, text: string) {
  mockLoads = loads;
  await act(async () => {
    render(<MantineProvider><Page /></MantineProvider>);
  });
  if (opens) fireEvent.click(screen.getByRole("button", { name: opens }));
  const area = within(opens ? await screen.findByRole("dialog") : document.body);
  const field = area.getByRole("textbox", { name: label });
  fireEvent.change(field, { target: { value: text } });
  return { field, buttons: buttons.map((name) => area.getByRole("button", { name })) };
}

describe.each(BOXES)("the reason for %s", (_what, box) => {
  it("can be sent at its limit, with the spaces around it not counted", async () => {
    const text = "x".repeat(box.max);
    const { buttons } = await typeReason(box, `  ${text}  `);
    expect(screen.queryByText(/^Enter at most/)).toBeNull();
    for (const button of buttons) {
      expect(button).toBeEnabled();
      mockSend.mockClear();
      await act(async () => {
        fireEvent.click(button);
      });
      const [path, , body] = mockSend.mock.calls[0] as [string, string, { reason: string }];
      expect(path).toBe(box.path);
      expect(body.reason.trim()).toBe(text);
    }
  });

  it("shows the limit and can't be sent one character over it, with the text kept whole", async () => {
    const text = "x".repeat(box.max + 1);
    const { field, buttons } = await typeReason(box, text);
    expect(screen.getByText(`Enter at most ${box.max} characters`)).toBeInTheDocument();
    expect(field).toBeInvalid();
    expect(field).toHaveValue(text);
    for (const button of buttons) expect(button).toBeDisabled();
  });
});
