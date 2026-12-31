import { acceptedAgeToCome, AGE_ON_FILE_REFUSAL, ageGroupRefusal, CHILD_DECLARATION_REFUSAL, CHILD_LEADS_HOUSEHOLD_REFUSAL, changesAge, mayDeclareAges, normalizeAdultDob, over25Refusal, UNDER_18_DECLARATION_REFUSAL } from "@/lib/person/adultDob";
import { APP_TIMEZONE, calendarDayIn } from "@/lib/time";
import { pinTimezone } from "@/test-helpers/tz";

const today = calendarDayIn(new Date(), APP_TIMEZONE);

// No DoB above the program-age ceiling (25). The boundary is the whole point.
describe("normalizeAdultDob", () => {
  const yearsAgo = (n: number) => {
    const d = new Date();
    d.setFullYear(d.getFullYear() - n);
    // step off the birthday so age math is unambiguous mid-year
    d.setDate(d.getDate() - 1);
    return d;
  };

  // toStrictEqual, because an absent key is what leaves the stored field alone.
  describe.each([
    { over25: undefined, flag: {} },
    { over25: true, flag: { isDeclaredAdult: true, ageToCome: null } },
    { over25: false, flag: { isDeclaredAdult: false } },
  ])("over25 $over25", ({ over25, flag }) => {
    it("writes only the declaration when no date was submitted", () => {
      expect(normalizeAdultDob(undefined, today, over25)).toStrictEqual(flag);
    });

    it.each([null, ""])("clears the date and writes the declaration for dob %j", (dob) => {
      expect(normalizeAdultDob(dob, today, over25)).toStrictEqual({ dateOfBirth: null, ...flag });
    });

    it("lets a date under the ceiling supersede the declaration", () => {
      const dob = yearsAgo(14);
      expect(normalizeAdultDob(dob, today, over25)).toStrictEqual({ dateOfBirth: dob, isDeclaredAdult: false, ageToCome: null });
    });

    it("strips a date over the ceiling and declares adult regardless", () => {
      expect(normalizeAdultDob(yearsAgo(26), today, over25)).toStrictEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
    });
  });

  it("keeps a declaration when a form with no over-25 box saves a blank date", () => {
    expect(normalizeAdultDob(null, today)).not.toHaveProperty("isDeclaredAdult");
  });

  it("writes nothing when neither field was submitted", () => {
    expect(normalizeAdultDob(undefined, today)).toStrictEqual({});
  });

  it("keeps a real DoB and un-declares for age <= 25", () => {
    const dob = yearsAgo(25);
    expect(normalizeAdultDob(dob, today)).toEqual({ dateOfBirth: dob, isDeclaredAdult: false, ageToCome: null });
    const teen = yearsAgo(14);
    expect(normalizeAdultDob(teen, today)).toEqual({ dateOfBirth: teen, isDeclaredAdult: false, ageToCome: null });
  });

  it("strips the DoB and declares adult for age > 25", () => {
    expect(normalizeAdultDob(yearsAgo(26), today)).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
    expect(normalizeAdultDob(yearsAgo(40), today)).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
  });

  // This is the choke-point that owns the calendar-date storage convention
  // for interactive DoB writes. One convention, or the same person's stored DoB
  // shifts by a calendar day depending on which form last touched it — and a
  // non-midnight DoB silently fails SQL age filters cut at UTC midnight.
  it("stores a date-only string at UTC midnight", () => {
    const teenBirthYear = new Date().getUTCFullYear() - 14;
    expect(normalizeAdultDob(`${teenBirthYear}-05-04`, today).dateOfBirth!.toISOString())
      .toBe(`${teenBirthYear}-05-04T00:00:00.000Z`);
  });

  // The 26th-birthday boundary decides a persisted DoB strip, so a UTC-midnight
  // DoB read through local calendar fields would destroy the date a day early.
  describe("26th-birthday boundary west of UTC", () => {
    pinTimezone("America/Chicago");
    const DOB = "2000-07-24T00:00:00.000Z";

    it("keeps the DoB at noon on the day before the 26th birthday", () => {
      expect(normalizeAdultDob(DOB, calendarDayIn("2026-07-23T17:00:00.000Z", "America/Chicago"))).toEqual({ dateOfBirth: new Date(DOB), isDeclaredAdult: false, ageToCome: null });
    });

    it("strips the DoB on the 26th birthday", () => {
      expect(normalizeAdultDob(DOB, calendarDayIn("2026-07-24T17:00:00.000Z", "America/Chicago"))).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
    });
  });

  describe("a declaration with no submitted date", () => {
    it("is displaced by a date on file", () => {
      expect(normalizeAdultDob(undefined, today, true, yearsAgo(14))).toEqual({ isDeclaredAdult: false });
    });

    it("sets the flag when no date is on file", () => {
      expect(normalizeAdultDob(undefined, today, true, null)).toEqual({ isDeclaredAdult: true, ageToCome: null });
    });

    it("yields to an explicit blank date", () => {
      expect(normalizeAdultDob("", today, true, yearsAgo(14))).toEqual({ dateOfBirth: null, isDeclaredAdult: true, ageToCome: null });
    });
  });
});

describe("mayDeclareAges", () => {
  it("lets anyone set ages in a household with no lead", () => {
    expect(mayDeclareAges(1, [])).toBe(true);
  });
  it("lets a lead set ages, their own included", () => {
    expect(mayDeclareAges(1, [1, 2])).toBe(true);
  });
  it("refuses a non-lead once the household has a lead", () => {
    expect(mayDeclareAges(3, [1])).toBe(false);
  });
});

describe("changesAge", () => {
  const dob = new Date("2012-05-01");
  const onFile = { dateOfBirth: dob, isDeclaredAdult: false };

  it("sees no change in the same date resubmitted", () => {
    expect(changesAge(normalizeAdultDob("2012-05-01", today, false, dob), onFile)).toBe(false);
  });
  it("sees no change when nothing is submitted", () => {
    expect(changesAge(normalizeAdultDob(undefined, today), onFile)).toBe(false);
  });
  it("sees a new date", () => {
    expect(changesAge(normalizeAdultDob("2010-05-01", today, false, dob), onFile)).toBe(true);
  });
  it("sees a blanked date", () => {
    expect(changesAge(normalizeAdultDob("", today, false, dob), onFile)).toBe(true);
  });
  it("sees a new over-25 declaration", () => {
    expect(changesAge(normalizeAdultDob("", today, true), { dateOfBirth: null, isDeclaredAdult: false })).toBe(true);
  });
  it("sees no change in a declaration resubmitted", () => {
    expect(changesAge(normalizeAdultDob("", today, true), { dateOfBirth: null, isDeclaredAdult: true })).toBe(false);
  });
  it("treats any age on a new person as a change, and none as no change", () => {
    expect(changesAge(normalizeAdultDob("2012-05-01", today), null)).toBe(true);
    expect(changesAge(normalizeAdultDob("", today), null)).toBe(false);
  });
});

describe("an age to come", () => {
  it("is cleared by a date of birth or an over-25 declaration, and by nothing else", () => {
    expect(normalizeAdultDob("2012-05-01", today)).toHaveProperty("ageToCome", null);
    expect(normalizeAdultDob("", today, true)).toHaveProperty("ageToCome", null);
    expect(normalizeAdultDob("", today, false)).not.toHaveProperty("ageToCome");
    expect(normalizeAdultDob(undefined, today)).not.toHaveProperty("ageToCome");
  });

  it("is accepted only as one of the groups the form allows", () => {
    expect(acceptedAgeToCome("ADULT", ["ADULT"])).toBe("ADULT");
    expect(acceptedAgeToCome("CHILD", ["ADULT"])).toBeNull();
    expect(acceptedAgeToCome("ADULT", [])).toBeNull();
    expect(acceptedAgeToCome(["ADULT"], ["ADULT"])).toBeNull();
  });
});

describe("over25Refusal", () => {
  const owed = (ageToCome: "ADULT" | "CHILD" | null) => ({ dateOfBirth: null, isDeclaredAdult: false, ageToCome });

  it("refuses declaring a recorded child over 25, but takes their date of birth", () => {
    expect(over25Refusal("", true, owed("CHILD"), today)).toBe(CHILD_DECLARATION_REFUSAL);
    expect(over25Refusal(undefined, true, owed("CHILD"), today)).toBe(CHILD_DECLARATION_REFUSAL);
    expect(over25Refusal("2015-05-01", false, owed("CHILD"), today)).toBeNull();
  });

  it("lets a recorded adult, or someone with nothing on file, be declared over 25", () => {
    expect(over25Refusal("", true, owed("ADULT"), today)).toBeNull();
    expect(over25Refusal("", true, owed(null), today)).toBeNull();
  });

  it("refuses blanking an under-18 date", () => {
    const youth = { dateOfBirth: new Date("2015-05-01"), isDeclaredAdult: false, ageToCome: null };
    expect(over25Refusal("", true, youth, today)).toBe(UNDER_18_DECLARATION_REFUSAL);
  });
});

describe("ageGroupRefusal", () => {
  const owed = { dateOfBirth: null, isDeclaredAdult: false, isHouseholdLead: false };

  it.each(["ADULT", "CHILD"] as const)("allows %s for someone whose age is still owed", (group) => {
    expect(ageGroupRefusal(group, owed)).toBeNull();
  });

  it.each([{ dateOfBirth: new Date("2015-01-01") }, { isDeclaredAdult: true }])("refuses either group beside an age on file: %j", (age) => {
    expect(ageGroupRefusal("ADULT", { ...owed, ...age })).toBe(AGE_ON_FILE_REFUSAL);
    expect(ageGroupRefusal("CHILD", { ...owed, ...age })).toBe(AGE_ON_FILE_REFUSAL);
  });

  it("refuses a household lead as a child, and allows them as an adult", () => {
    expect(ageGroupRefusal("CHILD", { ...owed, isHouseholdLead: true })).toBe(CHILD_LEADS_HOUSEHOLD_REFUSAL);
    expect(ageGroupRefusal("ADULT", { ...owed, isHouseholdLead: true })).toBeNull();
  });
});
