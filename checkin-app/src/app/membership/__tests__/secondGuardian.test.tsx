jest.mock("next/navigation", () => jest.requireActual<typeof import("@/test-helpers/rtl")>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<typeof import("@/test-helpers/rtl")>("@/test-helpers/rtl").authMock());

import { act, renderHook, waitFor } from "@testing-library/react";
import { mockFetchJson, resetRtl, setSession } from "@/test-helpers/rtl";
import { blankPerson, type IntakePrefill, type PersonFields } from "../membershipForm";
import { useMembershipPage } from "../useMembershipPage";

const YOUTH = "We saved this person's details, but someone under 18 can't be a parent/guardian on the household, so they were added as a household member instead.";
const LEAD_LIMIT = "We saved this person's details, but your household already lists the maximum of 2 parents/guardians, so they weren't added as a second guardian.";
const NAME_REQUIRED = "A name is required for the second parent / guardian.";

const applicant = { id: 1, name: "Pat Parent", email: "pat@example.com", dob: "1980-01-01", over25: false, allergies: null };
const sam = { id: 7, name: "Sam Second", email: null, dob: "2012-03-04", over25: false, allergies: null };
const typedSam: PersonFields = { ...blankPerson, name: "Sam Second", dob: "2012-03-04" };

const intakeState = (people: Partial<IntakePrefill> = {}) => ({
  hasHousehold: true, isLead: true, hasAdultLead: true, membershipStatus: null, external: null, personAgreement: null,
  process: { id: 1, kind: "INITIAL", status: "INTAKE" },
  household: null, primaryParent: applicant, secondaryParent: null, children: [],
  ...people,
});

/** Types a second guardian into a loaded application and saves it; the save answers `saved` and `rejection`. */
async function saveGuardian(typed: PersonFields, saved: Partial<IntakePrefill>, rejection?: string) {
  let onFile = intakeState();
  const fetchMock = mockFetchJson({
    "/api/membership/intake": () => {
      onFile = intakeState(saved);
      return { state: onFile, rejections: rejection ? [{ message: rejection }] : [] };
    },
    "/api/membership": () => onFile,
  });
  const { result } = renderHook(() => useMembershipPage());
  await waitFor(() => expect(result.current.form.values.primary.name).toBe("Pat Parent"));
  act(() => {
    result.current.form.setHasSecondary(true);
    result.current.form.setSecondary(typed);
  });
  await act(() => result.current.save());

  const saveBodies = () => fetchMock.mock.calls
    .filter(([url]) => String(url).includes("/intake"))
    .map(([, init]) => JSON.parse(String(init?.body)));
  return { result, saveBodies };
}

beforeEach(() => { resetRtl(); sessionStorage.clear(); setSession({ id: 1 }); });

describe("a second guardian after Save progress", () => {
  it.each([
    ["under 18", typedSam, YOUTH],
    ["under 18, with an email", { ...typedSam, email: "sam@example.com" }, YOUTH],
    ["over the household's lead limit", { ...typedSam, dob: "", over25: true }, LEAD_LIMIT],
  ])("isn't sent again once saved as an ordinary member: %s", async (_case, typed, rejection) => {
    const member = { ...sam, email: typed.email || null, dob: typed.dob || null, over25: typed.over25 };
    const { result, saveBodies } = await saveGuardian(typed, { children: [member] }, rejection);

    expect(result.current.warnings).toEqual([rejection]);
    const dirtyAfterSave = result.current.form.isDirty;

    await act(() => result.current.save());
    const [first, second] = saveBodies();
    expect(first.secondaryParent).toMatchObject({ name: "Sam Second" });
    expect(second.secondaryParent).toBeNull();
    expect(second.children).toEqual([expect.objectContaining({ id: 7, name: "Sam Second" })]);
    expect(result.current.form.values).toMatchObject({ hasSecondary: false, secondary: blankPerson });
    expect(dirtyAfterSave).toBe(false);
  });

  it("stays in the form, as an unsaved change, when left out of the save for want of a name", async () => {
    const typed = { ...blankPerson, dob: "1982-02-02", allergies: "peanuts" };
    const { result } = await saveGuardian(typed, {}, NAME_REQUIRED);

    expect(result.current.warnings).toEqual([NAME_REQUIRED]);
    expect(result.current.form.values).toMatchObject({ hasSecondary: true, secondary: typed });
    expect(result.current.form.isDirty).toBe(true);
  });

  it("loads with their id once they are a household lead", async () => {
    const lead = { ...sam, dob: "1982-02-02" };
    const { result } = await saveGuardian({ ...typedSam, dob: "1982-02-02" }, { secondaryParent: lead });

    expect(result.current.form.values).toMatchObject({ hasSecondary: true, secondary: { id: 7, name: "Sam Second" } });
    expect(result.current.form.isDirty).toBe(false);
  });
});
