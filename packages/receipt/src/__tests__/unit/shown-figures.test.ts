import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftedReceipt, EMPTY_DRAFT, EMPTY_LINE, type Draft, type ServerReceipt } from "../../components/receiptDraft";
import { shownFigures, showsFigures } from "../../lib/shownFigures";
import { receiptRepo } from "../../repositories/receipt";
import { ports } from "../../runtime";
import { receiptService } from "../../services/receiptService";

const tx = { $queryRaw: vi.fn() };
vi.mock("../../db", () => ({ db: { $transaction: vi.fn((work: (t: typeof tx) => unknown) => work(tx)) } }));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  requireActor: vi.fn().mockResolvedValue({ id: 7 }),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
  ports: vi.fn(),
}));
vi.mock("../../repositories/receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../repositories/receipt")>()),
  receiptRepo: { find: vi.fn(), move: vi.fn(), listLineItems: vi.fn() },
  audit: vi.fn(),
}));

const line = { id: 1, lineNumber: 1, description: "Bolt", partNumber: null, manufacturer: null, quantity: 2, unitPriceCents: 1000, totalPriceCents: 2000, isDelayed: false };
const receipt = {
  retailer: "Acme", receiptDate: "2026-10-01", receiptTotalCents: 4000, usdTotalCents: null as number | null,
  shippingCents: 0, taxCents: 0, tipCents: 0, feeCents: 0, discountCents: 0, lineItems: [line],
};

describe("the figures a confirmation or an approval stands for", () => {
  it.each([
    { receiptDate: "2026-10-02" }, { currency: "EUR" }, { shippingCents: 1 }, { taxCents: 1 }, { tipCents: 1 }, { feeCents: 1 }, { discountCents: 1 },
    { receiptTotalCents: 4500 }, { usdTotalCents: 4500 }, { lineItems: [] },
    { lineItems: [{ ...line, description: "Nut" }] }, { lineItems: [{ ...line, quantity: 3 }] }, { lineItems: [{ ...line, unitPriceCents: 1 }] }, { lineItems: [{ ...line, totalPriceCents: 1 }] },
  ])("differ after a change to %o", (change) => {
    expect(showsFigures(shownFigures(receipt), { ...receipt, ...change })).toBe(false);
  });

  it("are the same after a change to the retailer or a line's part number, maker or backorder mark", () => {
    const booked = { ...receipt, retailer: "Acme Tools", lineItems: [{ ...line, partNumber: "B-1", manufacturer: "Bolts Inc", isDelayed: true }] };
    expect(showsFigures(shownFigures(receipt), booked)).toBe(true);
  });

  it.each([undefined, null, {}, "4000"])("are not shown by a request holding %o", (shown) => {
    expect(showsFigures(shown, receipt)).toBe(false);
  });
});

describe("the figures of a receipt confirmed with unsaved edits", () => {
  const draftOf = (over: Partial<Draft>): Draft => ({ ...EMPTY_DRAFT, ...over });
  const shows = (r: ServerReceipt & { usdTotalCents?: number | null }, draft: Draft, saved: Parameters<typeof showsFigures>[1]) => showsFigures(shownFigures(draftedReceipt(r, draft)), saved);

  it("are the saved ones when nothing is edited", () => {
    expect(shows(receipt, EMPTY_DRAFT, receipt)).toBe(true);
  });

  it("are the ones the server stores for the edits", () => {
    const draft = draftOf({
      header: { receiptDate: " 2026-10-03 ", tax: "1.50", receiptTotal: "46.50" },
      lines: { 1: { quantity: "3" } },
      added: [{ ...EMPTY_LINE, key: 1, description: " Nut ", quantity: "2", unitPrice: "7.50" }],
    });
    const saved = {
      ...receipt, receiptDate: "2026-10-03", taxCents: 150, receiptTotalCents: 4650,
      lineItems: [{ ...line, quantity: 3, totalPriceCents: 3000 }, { description: "Nut", quantity: 2, unitPriceCents: 750, totalPriceCents: 1500 }],
    };
    expect(shows(receipt, draft, saved)).toBe(true);
    expect(shows(receipt, draft, { ...saved, shippingCents: 500 })).toBe(false);
  });

  it("drop a removed line", () => {
    const two = { ...receipt, lineItems: [line, { ...line, id: 2, lineNumber: 2, description: "Nut" }] };
    expect(shows(two, draftOf({ removed: [2] }), receipt)).toBe(true);
  });

  it("lose finance's dollar total when a figure is edited, and keep it when only the retailer or date is", () => {
    const foreign = { ...receipt, usdTotalCents: 4300 };
    expect(shows(foreign, draftOf({ header: { tax: "1.00" } }), { ...foreign, taxCents: 100, usdTotalCents: null })).toBe(true);
    expect(shows(foreign, draftOf({ header: { retailer: "Acme Tools", receiptDate: "2026-10-02" } }), { ...foreign, receiptDate: "2026-10-02" })).toBe(true);
  });
});

describe("finance's dollar total on a receipt with a value typed again", () => {
  const foreign = { ...receipt, taxCents: 150, usdTotalCents: 4300, lineItems: [{ ...line, partNumber: "B-1" }] };
  const after = (draft: Partial<Draft>) => draftedReceipt(foreign, { ...EMPTY_DRAFT, ...draft }).usdTotalCents;

  it.each<Partial<Draft>>([
    { header: { tax: "1.5" } }, { header: { receiptTotal: "$40" } }, { header: { currency: "USD" } },
    { lines: { 1: { quantity: "2.0" } } }, { lines: { 1: { unitPrice: "10" } } }, { lines: { 1: { total: "20" } } }, { lines: { 1: { description: " Bolt " } } },
  ])("stays for %o, which stores the same value", (draft) => {
    expect(after(draft)).toBe(4300);
  });

  it.each<Partial<Draft>>([
    { header: { tax: "1.51" } }, { header: { currency: "EUR" } },
    { lines: { 1: { quantity: "3" } } }, { lines: { 1: { total: "20.01" } } }, { lines: { 1: { partNumber: "B-2" } } }, { removed: [1] },
  ])("goes for %o, which stores another", (draft) => {
    expect(after(draft)).toBeNull();
  });
});

describe("a finance approval whose receipt changed after the page loaded", () => {
  const CHANGED = { status: 409, message: "This receipt changed since you opened it; check it and approve again" };
  const row = { ...receipt, id: "r-1", orgId: "org-1", uploadedByUserId: 8, reimburseePersonId: null, needsReimbursement: false, pushedAt: null, state: "financial_review" };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(receiptRepo.listLineItems).mockResolvedValue([line] as never);
    vi.mocked(ports).mockReturnValue({
      households: { householdOf: async (ids: number[]) => ids },
      personIds: { liveIds: async (ids: number[]) => new Map(ids.map((id) => [id, id])) },
    } as never);
  });

  it.each([
    ["shows earlier figures", { shown: receipt }],
    ["names no figures", {}],
  ])("is refused from the figures under the lock when it %s", async (_what, body) => {
    vi.mocked(receiptRepo.find).mockResolvedValueOnce(row as never).mockResolvedValueOnce({ ...row, receiptTotalCents: 4500 } as never);
    await expect(receiptService.approveFinancial("r-1", body)).rejects.toMatchObject(CHANGED);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(receiptRepo.move).not.toHaveBeenCalled();
  });
});

describe("a confirmation whose receipt changed after the page loaded", () => {
  const CHANGED = { status: 409, message: "This receipt changed since you opened it; check it and confirm again" };
  const row = { ...receipt, id: "r-1", orgId: "org-1", uploadedByUserId: 7, reimburseePersonId: 7, needsReimbursement: true, reimbursementFor: "Bob", pushedAt: null, state: "submitter_review" };
  const signed = vi.fn().mockResolvedValue(true);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(receiptRepo.listLineItems).mockResolvedValue([line] as never);
    const awaiting = async () => [{ receiptId: "r-1", reimburseePersonId: 7, changedFields: [] }];
    vi.mocked(ports).mockReturnValue({
      submitterConfirmations: { awaiting, awaitingFor: awaiting, confirm: signed },
      personIds: { liveIds: async (ids: number[]) => new Map(ids.map((id) => [id, id])) },
    } as never);
  });

  it.each([
    ["the uploader", (shown: unknown) => receiptService.submitterConfirm("r-1", shown)],
    ["the person reimbursed", (shown: unknown) => receiptService.confirmAsReimbursee("r-1", shown)],
  ])("by %s is refused from the figures under the lock", async (_who, confirm) => {
    vi.mocked(receiptRepo.find).mockResolvedValueOnce(row as never).mockResolvedValueOnce({ ...row, receiptTotalCents: 4500 } as never);
    await expect(confirm(receipt)).rejects.toMatchObject(CHANGED);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(receiptRepo.move).not.toHaveBeenCalled();
  });

  it("is refused once the expense exists, and signs nothing there", async () => {
    vi.mocked(receiptRepo.find).mockResolvedValue({ ...row, state: "receipt_finalized", pushedAt: new Date(), receiptTotalCents: 4500 } as never);
    await expect(receiptService.confirmAsReimbursee("r-1", receipt)).rejects.toMatchObject(CHANGED);
    expect(signed).not.toHaveBeenCalled();
    await receiptService.confirmAsReimbursee("r-1", { ...receipt, receiptTotalCents: 4500 });
    expect(signed).toHaveBeenCalledTimes(1);
  });
});
