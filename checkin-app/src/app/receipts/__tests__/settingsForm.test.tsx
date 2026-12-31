import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import ReceiptSettingsPage from "@checkin/receipt/pages/settings";

const mockSend = jest.fn<Promise<boolean>, unknown[]>();
const mockSettings = { taxExempt: true, requireFinanceReviewWithTax: true, enforceReceiptAgeLimit: true, receiptAgeLimitDays: 30 };

jest.mock("@checkin/receipt/components/api", () => ({
  ...jest.requireActual("@checkin/receipt/components/api"),
  useLoad: () => ({ data: mockSettings, error: null, reload: jest.fn() }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
  send: (...args: unknown[]) => mockSend(...args),
}));

const REFUSAL = "Enter a whole number of days from 1 to 2,147,483,647";
const ageBox = () => screen.getByLabelText("Age limit (days)");
const typeAge = (value: string) => fireEvent.change(ageBox(), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSend.mockResolvedValue(true);
  render(<MantineProvider><ReceiptSettingsPage /></MantineProvider>);
});

describe("the receipt age limit", () => {
  it.each(["0", "-5", "", "2147483648"])("refuses %j on the box and sends nothing", (typed) => {
    typeAge(typed);
    // Leaving the box must not change what was typed.
    fireEvent.blur(ageBox());
    expect(ageBox()).toHaveValue(typed);
    save();
    expect(screen.getByText(REFUSAL)).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("takes no decimals: the box keeps only the whole number, and nothing is sent", () => {
    typeAge("7.5");
    expect(ageBox()).toHaveValue("7");
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("clears the refusal once the box is edited, and sends only the corrected limit", async () => {
    typeAge("0");
    save();
    typeAge("45");
    expect(screen.queryByText(REFUSAL)).not.toBeInTheDocument();
    save();
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/settings", "PUT", { receiptAgeLimitDays: 45 }, "Settings saved", "Couldn't save the settings"));
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("sends the largest limit the column holds", async () => {
    typeAge("2147483647");
    save();
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/settings", "PUT", { receiptAgeLimitDays: 2147483647 }, "Settings saved", "Couldn't save the settings"));
  });

  it("sends a changed checkbox alone", async () => {
    fireEvent.click(screen.getByLabelText("The organization is tax-exempt"));
    save();
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/settings", "PUT", { taxExempt: false }, "Settings saved", "Couldn't save the settings"));
  });
});
