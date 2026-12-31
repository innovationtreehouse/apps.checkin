jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { CategoriesClient, GlobalInventoryClient, ProvisionalProposalsClient } from "@checkin/global-catalog/components";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";

const CATEGORY = { id: 2, letter: "T", name: "Tools", archivedAt: null };
const SUBCATEGORY = { id: 4, number: 1, name: "Blades", categoryId: 2, archivedAt: null };
const ITEM = {
  gtin13: "0200030200427",
  name: "Saw",
  categoryId: 2,
  subcategoryId: 4,
  usageBehavior: "Durable",
  archivedAt: null,
  category: { name: "Tools", letter: "T" },
  subcategory: { name: "Blades", number: 1 },
};
const PROPOSAL = {
  id: 9,
  provisionalGtin13: "2990000000123",
  orgId: "org-1",
  orgName: "Treehouse",
  proposedName: "Hex bolt",
  proposedCategoryId: 2,
  proposedSubcategoryId: 4,
  proposedUsageBehavior: "Durable",
  partNumber: null,
  manufacturer: null,
  retailer: null,
  proposedAt: "2026-10-01T00:00:00Z",
  status: "pending",
  resultGtin13: null,
  conversionFactor: 1,
};

let writes: { method: string; path: string; body: unknown }[];

beforeEach(() => {
  resetRtl();
  setSession({ id: 3, isInventoryManager: true });
  writes = [];
  const reads: [string, unknown][] = [
    ["/items/count", { total: 1 }],
    ["/provisional-items?", [PROPOSAL]],
    ["/items?", [ITEM]],
    ["/subcategories", [SUBCATEGORY]],
    ["/categories", [CATEGORY]],
  ];
  global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "POST" || init?.method === "PUT") {
      writes.push({ method: init.method, path: path.replace("/api/catalog", ""), body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    }
    return new Response(JSON.stringify(reads.find(([part]) => path.includes(part))?.[1] ?? []), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => act(() => notifications.clean()));

const dialog = () => within(screen.getByRole("dialog"));
const box = (name: RegExp) => dialog().getByRole("textbox", { name });
const type = (name: RegExp, value: string) => fireEvent.change(box(name), { target: { value } });
const press = (name: string) => fireEvent.click(dialog().getByRole("button", { name }));
async function choose(select: RegExp, option: string) {
  fireEvent.click(box(select));
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
/** Clicks the page's nth button of that name and waits for the dialog it opens. */
async function openDialog(button: string, nth = 0) {
  fireEvent.click((await screen.findAllByRole("button", { name: button }))[nth]);
  await screen.findByRole("dialog");
}
async function openSubcategoryDialog(button: string) {
  fireEvent.click(await screen.findByRole("button", { name: "T — Tools" }));
  await screen.findByText("01 — Blades");
  await openDialog(button, 1);
}
async function expectSent(method: string, path: string, body: unknown) {
  await waitFor(() => expect(writes).toEqual([{ method, path, body }]));
}

describe("category form", () => {
  beforeEach(() => { renderWithProviders(<CategoriesClient />); });

  it("names both problems, sends nothing and keeps the text, then sends the corrected category", async () => {
    await openDialog("Add");
    type(/^Name/, "   ");
    type(/^Letter/, "1");
    press("Create");
    expect(dialog().getByText("Enter a name")).toBeInTheDocument();
    expect(dialog().getByText("Enter one letter, A to Z")).toBeInTheDocument();
    expect(box(/^Name/)).toHaveValue("   ");
    expect(box(/^Letter/)).toHaveValue("1");
    expect(writes).toEqual([]);

    type(/^Name/, " Fasteners ");
    expect(dialog().queryByText("Enter a name")).not.toBeInTheDocument();
    type(/^Letter/, "f");
    press("Create");
    await expectSent("POST", "/categories", { name: " Fasteners ", letter: "F" });
  });

  it("checks an edited category the same way", async () => {
    await openDialog("Rename");
    type(/^Name/, "   ");
    press("Save");
    expect(dialog().getByText("Enter a name")).toBeInTheDocument();
    expect(writes).toEqual([]);

    type(/^Name/, "Hand tools");
    press("Save");
    await expectSent("PUT", "/categories/2", { name: "Hand tools", letter: "T" });
  });
});

describe("subcategory form", () => {
  beforeEach(() => { renderWithProviders(<CategoriesClient />); });

  it("refuses a number over 99 and sends the corrected subcategory", async () => {
    await openSubcategoryDialog("Add");
    type(/^Name/, "Drills");
    type(/^Number/, "100");
    fireEvent.blur(box(/^Number/));
    press("Create");
    expect(dialog().getByText("Enter a whole number from 1 to 99")).toBeInTheDocument();
    expect(box(/^Name/)).toHaveValue("Drills");
    expect(box(/^Number/)).toHaveValue("100");
    expect(writes).toEqual([]);

    type(/^Number/, "12");
    press("Create");
    await expectSent("POST", "/subcategories", { name: "Drills", number: 12, categoryId: 2 });
  });

  it("does not take a decimal number", async () => {
    await openSubcategoryDialog("Add");
    type(/^Number/, "2.5");
    expect(box(/^Number/)).not.toHaveValue("2.5");
  });

  it("checks a renamed subcategory and sends only its name", async () => {
    await openSubcategoryDialog("Rename");
    type(/^Name/, "   ");
    press("Save");
    expect(dialog().getByText("Enter a name")).toBeInTheDocument();
    expect(writes).toEqual([]);

    type(/^Name/, "Saw blades");
    press("Save");
    await expectSent("PUT", "/subcategories/4", { name: "Saw blades" });
  });
});

describe("item form", () => {
  beforeEach(() => { renderWithProviders(<GlobalInventoryClient />); });

  it("names every field left to fill, sends nothing, then sends the completed item", async () => {
    await openDialog("Add Item");
    type(/^Name/, "   ");
    press("Create");
    for (const problem of ["Enter a name", "Select a usage behavior", "Select a category", "Select a subcategory"]) {
      expect(dialog().getByText(problem)).toBeInTheDocument();
    }
    expect(box(/^Name/)).toHaveValue("   ");
    expect(writes).toEqual([]);

    type(/^Name/, "Drill");
    await choose(/^Usage Behavior/, "Durable");
    await choose(/^Category/, "T — Tools");
    await choose(/^Subcategory/, "01 — Blades");
    press("Create");
    await expectSent("POST", "/items", { name: "Drill", categoryId: 2, subcategoryId: 4, usageBehavior: "Durable" });
  });

  it("checks an edited item the same way", async () => {
    await openDialog("Edit");
    type(/^Name/, "   ");
    press("Save");
    expect(dialog().getByText("Enter a name")).toBeInTheDocument();
    expect(writes).toEqual([]);

    type(/^Name/, "Hand saw");
    press("Save");
    await expectSent("PUT", "/items/0200030200427", { name: "Hand saw", usageBehavior: "Durable" });
  });
});

describe("provisional item forms", () => {
  beforeEach(() => { renderWithProviders(<ProvisionalProposalsClient />); });

  it("refuses to approve under a space-only name, then sends the corrected approval", async () => {
    await openDialog("Approve");
    type(/^Item Name/, "   ");
    press("Approve & Create Item");
    expect(dialog().getByText("Enter a name")).toBeInTheDocument();
    expect(box(/^Item Name/)).toHaveValue("   ");
    expect(writes).toEqual([]);

    type(/^Item Name/, "Hex bolt M6");
    press("Approve & Create Item");
    await expectSent("POST", "/provisional-items/9/approve", { name: "Hex bolt M6", usageBehavior: "Durable", categoryId: 2, subcategoryId: 4 });
  });

  it("holds Reject and says why while the reason is only spaces", async () => {
    await openDialog("Reject");
    type(/^Reason/, "   ");
    expect(dialog().getByText("Enter a reason")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Reject" })).toBeDisabled();
    expect(box(/^Reason/)).toHaveValue("   ");

    type(/^Reason/, "Duplicate");
    expect(dialog().queryByText("Enter a reason")).not.toBeInTheDocument();
    press("Reject");
    await expectSent("POST", "/provisional-items/9/reject", { rejectionReason: "Duplicate" });
  });
});
