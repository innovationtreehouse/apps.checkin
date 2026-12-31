jest.mock("next-auth/react", () => ({ useSession: jest.fn() }));

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { mockFetchJson, renderWithProviders } from "@/test-helpers/rtl";
import HouseholdMembersSection from "../HouseholdMembersSection";
import { validateHouseholdMemberFields, type HouseholdMember, type MemberFieldErrors } from "../household";

const today = new Date("2026-06-15T00:00:00.000Z");
const form = { name: "Robin Smith", email: "", dob: "", over25: false };
const AGE_ERROR = "Date of birth is required for anyone under 25.";

describe("validateHouseholdMemberFields", () => {
  it("asks for an age when adding someone", () => {
    expect(validateHouseholdMemberFields(form)).toEqual({ dob: AGE_ERROR });
    expect(validateHouseholdMemberFields({ ...form, dob: "2015-01-01" })).toEqual({});
    expect(validateHouseholdMemberFields({ ...form, over25: true })).toEqual({});
  });

  const born = { dateOfBirth: "2012-05-01T00:00:00.000Z", isDeclaredAdult: false };
  const declared = { isDeclaredAdult: true };

  it.each<[string, Partial<HouseholdMember>, Partial<typeof form>, MemberFieldErrors]>([
    ["keeps an owed age owed", {}, {}, {}],
    ["keeps the birth date on file", born, { dob: "2012-05-01" }, {}],
    ["replaces the birth date on file", born, { dob: "2013-05-01" }, {}],
    ["keeps the declaration on file", declared, { over25: true }, {}],
    ["replaces the declaration with a birth date", declared, { dob: "2004-05-01" }, {}],
    ["refuses clearing the birth date on file", born, {}, { dob: AGE_ERROR }],
    ["refuses unticking over 25 with no date", declared, {}, { dob: AGE_ERROR }],
    ["refuses a date the calendar lacks", {}, { dob: "2012-02-31" }, { dob: "Enter the date of birth as a date." }],
  ])("on an edit, %s", (_what, onFile, typed, errors) => {
    expect(validateHouseholdMemberFields({ ...form, ...typed }, { onFile, today })).toEqual(errors);
  });
});

describe("HouseholdMembersSection edit form", () => {
  function editMember(member: HouseholdMember) {
    const fetchMock = mockFetchJson({ "/api/household/member": {} });
    renderWithProviders(
      <HouseholdMembersSection
        members={[member]}
        userId={10}
        viewerIsLead
        agesLocked={false}
        boardReplyTo={null}
        onClearMessage={() => {}}
        onWarn={() => {}}
        onContactWarning={() => false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    return fetchMock;
  }

  it.each<[string, Partial<HouseholdMember>]>([
    ["nothing recorded", {}],
    ["a child whose birthdate is to come", { ageToCome: "CHILD" }],
    ["an adult whose exact age is to come", { ageToCome: "ADULT" }],
  ])("renames a member whose age is owed: %s", async (_what, age) => {
    const fetchMock = editMember({ id: 12, name: "Casy Smith", ...age });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Casey Smith" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/household/member", expect.objectContaining({ method: "PATCH" })));
    const [, init] = fetchMock.mock.calls.find(([, i]) => i?.method === "PATCH")!;
    expect(JSON.parse(String(init!.body))).toMatchObject({ personId: 12, name: "Casey Smith", dob: "", over25: false });
    // The form closes once the save answers.
    await waitFor(() => expect(screen.queryByLabelText("Name")).not.toBeInTheDocument());
  });

  it("refuses clearing the birth date on file and sends nothing", () => {
    const fetchMock = editMember({ id: 12, name: "Casey Smith", dateOfBirth: "2012-05-01T00:00:00.000Z" });
    fireEvent.change(screen.getByLabelText("Date of Birth"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByText(AGE_ERROR)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
