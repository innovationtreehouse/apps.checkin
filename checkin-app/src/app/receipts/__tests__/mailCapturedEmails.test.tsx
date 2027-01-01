import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { HttpError } from "@checkin/component-ui";
import ReceiptMailQueuePage from "@checkin/receipt/pages/mail";

const mockReload = jest.fn();
const mockReloads: Record<string, jest.Mock> = {};
const mockApi = jest.fn();
const mockSend = jest.fn<Promise<boolean>, unknown[]>();
const mockQueue: Record<string, unknown[]> = {};

jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@checkin/receipt/components/MailCatchUp", () => ({
  __esModule: true,
  default: ({ onDone }: { onDone: () => void }) => <button onClick={onDone}>Mail run finished</button>,
}));
jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  api: (...args: unknown[]) => mockApi(...args),
  send: (...args: unknown[]) => mockSend(...args),
  useLoad: (path: string) => {
    mockReloads[path] ??= jest.fn(() => mockReload());
    return { data: path === "/mail-messages" ? EMAILS : (mockQueue[path] ?? []), error: null, reload: mockReloads[path] };
  },
}));

const EMAILS = [
  { id: 3, receivedAt: "2026-08-01T09:00:00.000Z", capturedAt: "2026-08-01T09:05:00.000Z", expired: true, expiresAt: "2026-08-31T09:05:00.000Z" },
  { id: 7, receivedAt: "2026-11-20T09:00:00.000Z", capturedAt: "2026-11-20T09:05:00.000Z", expired: false, processError: "system: people lookup down", expiresAt: "2026-12-20T09:05:00.000Z" },
];

const show = jest.mocked(notifications.show);

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
});

beforeEach(() => {
  mockReload.mockClear();
  Object.values(mockReloads).forEach((reload) => reload.mockClear());
  mockApi.mockReset();
  mockSend.mockReset().mockResolvedValue(true);
  Object.keys(mockQueue).forEach((path) => delete mockQueue[path]);
  show.mockClear();
});

const page = () => render(<MantineProvider><ReceiptMailQueuePage /></MantineProvider>);

async function processAgain() {
  page();
  fireEvent.click(screen.getByRole("button", { name: "Process again" }));
  await waitFor(() => expect(show).toHaveBeenCalled());
}

describe("captured emails not yet processed on the mail page", () => {
  it("offers Process again only for an email inside retention, and marks the expired one", () => {
    page();
    expect(screen.getAllByRole("button", { name: "Process again" })).toHaveLength(1);
    expect(screen.getByText("Expired, can't be replayed. The original email is still in the org mailbox.")).toBeTruthy();
  });

  it("shows when each email's stored copy expires", () => {
    page();
    for (const e of EMAILS) expect(screen.getByText(new Date(e.expiresAt).toLocaleDateString())).toBeTruthy();
  });

  it("shows why an email's last processing failed, only on the email that failed", () => {
    page();
    expect(screen.getAllByText("system: people lookup down")).toHaveLength(1);
  });

  it("replays the email and refreshes the list on success", async () => {
    mockApi.mockResolvedValue({ status: "processed" });
    await processAgain();
    expect(mockApi).toHaveBeenCalledWith("/mail-messages/7/replay", { method: "POST" });
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Processed", color: "green" }));
    expect(mockReload).toHaveBeenCalled();
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["an expired outcome", async () => ({ status: "expired", message: "This email's stored copy expired 30 days after capture." }), "This email's stored copy expired 30 days after capture."],
    ["a 404", async () => { throw new HttpError("No such captured email.", 404); }, "No such captured email."],
    ["a 409", async () => { throw new HttpError("The receipt mailbox is not set up.", 409); }, "The receipt mailbox is not set up."],
    [
      "a server failure",
      async () => { throw new HttpError("Internal Server Error", 500); },
      "Processing it again failed. The reason is shown on the email; try again later",
    ],
  ])("shows %s as a red chip that stays, with its own reason", async (_case, outcome, text) => {
    mockApi.mockImplementation(outcome);
    await processAgain();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't process this email again", message: text, color: "red", autoClose: false }));
    expect(mockReload).toHaveBeenCalled();
  });

  it("shows a waiting outcome as a yellow notice, not a refusal", async () => {
    mockApi.mockResolvedValue({ status: "waiting" });
    await processAgain();
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Processed; a file waits for a later run",
        message: "Processed again, but a file in it waits for a later run: a sender's daily upload limit or the held-mail limit put it off",
        color: "yellow",
        autoClose: false,
      }),
    );
    expect(show).not.toHaveBeenCalledWith(expect.objectContaining({ color: "red" }));
    expect(mockReload).toHaveBeenCalled();
  });

  it("reloads the captured emails and the queue when a mail run finishes", () => {
    page();
    fireEvent.click(screen.getByRole("button", { name: "Mail run finished" }));
    expect(mockReloads["/mail-messages"]).toHaveBeenCalled();
    expect(mockReloads["/mail-items"]).toHaveBeenCalled();
  });
});

describe("held mail from an address a person added as theirs", () => {
  const held = (id: number, senderAddress: string) => ({
    id, senderAddress, receivedAt: "2026-11-20T09:00:00.000Z", status: "held", holdReason: "not_a_submitter", dmarcVerdict: "pass", mimeType: null, refusal: null, heldAt: null,
  });

  it("names the person who added it, only on mail from that address", () => {
    mockQueue["/mail-items"] = [held(1, "Pat.Home@example.com"), held(2, "stranger@example.com")];
    mockQueue["/mail-items/claims"] = [{ address: "pat.home@example.com", person: { id: 5, name: "Pat Example" } }];
    page();
    const claim = screen.getByText("Pat Example added this address as theirs");
    const card = screen.getByText("Pat.Home@example.com").closest(".mantine-Paper-root");
    expect(card?.contains(claim)).toBe(true);
  });

  it("asks before Not theirs, naming the mail and the claim, and sends only once confirmed", async () => {
    mockQueue["/mail-items"] = [held(1, "pat.home@example.com")];
    mockQueue["/mail-items/claims"] = [{ address: "pat.home@example.com", person: { id: 5, name: "Pat Example" } }];
    page();
    fireEvent.click(screen.getByRole("button", { name: "Not theirs" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard this mail and remove the claim?" });
    expect(dialog).toHaveTextContent("This discards the mail from pat.home@example.com");
    expect(dialog).toHaveTextContent("removes Pat Example's claim to that address");
    expect(mockSend).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Not theirs" }));
    await waitFor(() => expect(mockReloads["/mail-items/claims"]).toHaveBeenCalled());
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith("/mail-items/1/discard", "POST", { reason: "Not the claimant's", notTheirs: true }, "Discarded; their claim is removed", "Couldn't discard this mail and remove the claim");
  });
});

describe("the ignore list", () => {
  it("asks before removing a file, naming it and its reason, and sends only once confirmed", async () => {
    mockQueue["/ignored-files"] = [{ id: 9, fileHash: "abcdef0123456789", reason: "Company logo", createdAt: "2026-11-20T09:00:00.000Z" }];
    page();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this file from the ignore list?" });
    expect(dialog).toHaveTextContent("Mail intake will stop skipping file abcdef012345, ignored for: Company logo.");
    expect(mockSend).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mockReloads["/ignored-files"]).toHaveBeenCalled());
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith("/ignored-files/9", "DELETE", undefined, "Removed from the ignore list", "Couldn't remove the file from the ignore list");
  });
});
