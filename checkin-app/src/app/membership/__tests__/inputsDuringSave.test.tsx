jest.mock("next/navigation", () => jest.requireActual<typeof import("@/test-helpers/rtl")>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<typeof import("@/test-helpers/rtl")>("@/test-helpers/rtl").authMock());

import { fireEvent, screen } from "@testing-library/react";
import { mockHeldSave } from "@/test-helpers/heldSave";
import { renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import MembershipPage from "../page";

const person = { email: null, over25: false, allergies: null };
const application = (emergencyContactName: string) => ({
  hasHousehold: true, isLead: true, hasAdultLead: true, membershipStatus: null, external: null, personAgreement: null,
  process: { id: 1, kind: "INITIAL", status: "INTAKE" },
  household: {
    name: null, line1: "1 Treehouse Ln", line2: null, city: "Austin", state: "TX", postalCode: "78701",
    emergencyContactName, emergencyContactPhone: "512-555-1234", emergencyContactEmail: null,
  },
  primaryParent: { ...person, id: 1, name: "Pat Parent", dob: "1980-01-01" },
  secondaryParent: { ...person, id: 2, name: "Sam Second", dob: "1982-02-02" },
  children: [{ ...person, id: 3, name: "Kit Child", dob: "2016-03-03" }],
});

/** What a read of the application answers. */
let onFile = application("Aunt Jo");

const contactName = () => screen.getByLabelText(/Emergency contact name/);

/** Every input and button of the intake panel, Save and Submit included. */
function controls() {
  const card = screen.getByText("Your household").closest(".mantine-Card-root");
  if (!card) throw new Error("No intake panel");
  const found = [...card.querySelectorAll<HTMLElement>("input, select, textarea, button")];
  expect(found).toEqual(expect.arrayContaining([
    contactName(), screen.getByLabelText(/Street address/), screen.getByLabelText("Add a second parent / guardian"),
    screen.getByRole("button", { name: "+ Add child" }), screen.getByRole("button", { name: "Remove" }),
  ]));
  return found;
}
const expectAllDisabled = () => controls().forEach((control) => expect(control).toBeDisabled());
const expectAllEnabled = () => controls().forEach((control) => expect(control).toBeEnabled());

/** Types an emergency contact into a loaded application and presses `button`, leaving its request unanswered. */
async function press(button: string) {
  const save = mockHeldSave({ "/api/membership": () => onFile });
  renderWithProviders(<MembershipPage />);
  await screen.findByText("Your household");
  expectAllEnabled();
  fireEvent.change(contactName(), { target: { value: "Uncle Bo" } });
  fireEvent.click(screen.getByRole("button", { name: button }));
  expectAllDisabled();
  return save;
}

beforeEach(() => { resetRtl(); sessionStorage.clear(); setSession({ id: 1 }); onFile = application("Aunt Jo"); });

describe("the intake panel's inputs during a save", () => {
  it("are disabled until Save progress succeeds", async () => {
    const save = await press("Save progress");
    onFile = application("From server");
    await save.answer(200, { state: onFile, rejections: [] });

    expect(contactName()).toHaveValue("From server");
    expectAllEnabled();
  });

  it.each([
    ["is refused", 400],
    ["gets no answer", "offline"],
  ] as const)("work again, still holding what was typed, once Save progress %s", async (_case, status) => {
    const save = await press("Save progress");
    await save.answer(status, { error: "Not saved" });

    expectAllEnabled();
    expect(contactName()).toHaveValue("Uncle Bo");
  });

  it("are disabled through both of Submit's requests, and work again once it fails", async () => {
    const save = await press("Submit & continue");
    await save.answer(200, { state: application("From server"), rejections: [] });
    expect(save.writes).toHaveLength(2);
    expectAllDisabled();

    await save.answer(400, { error: "Not submitted" });
    expectAllEnabled();
    expect(contactName()).toHaveValue("Uncle Bo");
  });
});
