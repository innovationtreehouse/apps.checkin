// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { jsonBody } from "@/test-helpers/jsonBody";
import OnboardingGate, { needsAgeStep, nextOwedAge } from "../OnboardingGate";

const CHILD = "child-marker";
const renderGate = () =>
  renderWithProviders(
    <OnboardingGate>
      <div>{CHILD}</div>
    </OnboardingGate>,
  );

beforeEach(() => {
  resetRtl();
  sessionStorage.clear();
});

describe("OnboardingGate", () => {
  it("lets a signed-in, fully-onboarded user through with no modal", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false } });
    renderGate();

    expect(screen.getByText(CHILD)).toBeInTheDocument();
    // Give the status fetch a tick to resolve, then confirm the modal never opens.
    await waitFor(() => expect(screen.queryByText("Action Required")).not.toBeInTheDocument());
  });

  it("shows only the household question while it is open, naming only the household", async () => {
    setSession({ id: 1, householdJoinPending: true });
    const fetchSpy = mockFetchJson({ "/api/profile/household-question": { household: { name: "Rivera Household" } } });
    renderGate();

    expect(await screen.findByText(/Rivera Household/)).toBeInTheDocument();
    expect(screen.queryByText(CHILD)).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalledWith("/api/profile/onboarding-status", expect.anything());
  });

  it("renders children immediately (no fetch) when unauthenticated", () => {
    setSession(null);
    const fetchSpy = mockFetchJson({});
    renderGate();

    expect(screen.getByText(CHILD)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks with the onboarding modal when the profile needs a phone number", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: true, needsEmergencyContact: false } });
    renderGate();

    expect(await screen.findByText("Action Required")).toBeInTheDocument();
    expect(screen.getByLabelText(/Your Phone Number/i)).toBeInTheDocument();
    expect(screen.queryByText("Household Emergency Contact")).not.toBeInTheDocument();
  });

  it("submits a valid phone and POSTs onboarding data", async () => {
    setSession({ id: 1 });
    const fetchSpy = mockFetchJson({
      "/api/profile/onboarding-status": { needsPhone: true, needsEmergencyContact: false },
      "/api/profile/onboarding": { ok: true },
    });
    renderGate();

    await screen.findByText("Action Required");
    fireEvent.change(screen.getByLabelText(/Your Phone Number/i), { target: { value: "5551234567" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & Continue/i }));

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/profile/onboarding",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("flags an invalid phone on its field and does not submit", async () => {
    setSession({ id: 1 });
    const fetchSpy = mockFetchJson({
      "/api/profile/onboarding-status": { needsPhone: true, needsEmergencyContact: false },
    });
    renderGate();

    await screen.findByText("Action Required");
    const field = screen.getByLabelText(/Your Phone Number/i);
    fireEvent.change(field, { target: { value: "123" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & Continue/i }));

    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveFocus();
    expect(screen.getByText("Enter a valid 10-digit US phone number.")).toBeInTheDocument();
    // Only the initial status fetch happened; the invalid submit never posted.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("flags a bad emergency contact email on its field and does not submit", async () => {
    setSession({ id: 1 });
    const fetchSpy = mockFetchJson({
      "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: true },
    });
    renderGate();

    await screen.findByText("Action Required");
    fireEvent.change(screen.getByLabelText(/Contact Name/i), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByLabelText(/Contact Phone/i), { target: { value: "5559876543" } });
    const email = screen.getByLabelText(/Contact Email/i);
    fireEvent.change(email, { target: { value: "jane@example" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & Continue/i }));

    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(email).toHaveFocus();
    expect(screen.getByLabelText(/Contact Phone/i)).not.toHaveAttribute("aria-invalid", "true");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("puts a server refusal on the input it names and clears it on change", async () => {
    setSession({ id: 1 });
    const reply = (status: number, body: unknown) =>
      ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) }) as Response;
    global.fetch = jest.fn(async (input: RequestInfo | URL) =>
      String(input).includes("onboarding-status")
        ? reply(200, { needsPhone: false, needsEmergencyContact: true })
        : reply(400, { error: "A server phone message.", fields: ["emergencyContactPhone"] }),
    ) as unknown as typeof fetch;
    renderGate();

    await screen.findByText("Action Required");
    fireEvent.change(screen.getByLabelText(/Contact Name/i), { target: { value: "Jane Doe" } });
    const phone = screen.getByLabelText(/Contact Phone/i);
    fireEvent.change(phone, { target: { value: "5559876543" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & Continue/i }));

    expect(await screen.findByText("A server phone message.")).toBeInTheDocument();
    expect(phone).toHaveAttribute("aria-invalid", "true");
    expect(phone).toHaveFocus();
    expect(screen.getByLabelText(/Contact Name/i)).not.toHaveAttribute("aria-invalid", "true");

    fireEvent.change(phone, { target: { value: "5559876544" } });
    expect(phone).not.toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByText("A server phone message.")).not.toBeInTheDocument();
  });

  it("'Ask me next time' dismisses the modal and remembers the skip in sessionStorage", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: true, needsEmergencyContact: false } });
    renderGate();

    await screen.findByText("Action Required");
    fireEvent.click(screen.getByRole("button", { name: /Ask me next time/i }));

    // Mantine's Modal unmounts its content after an exit transition (not instant in jsdom).
    await waitFor(() => expect(screen.queryByText("Action Required")).not.toBeInTheDocument());
    expect(sessionStorage.getItem("onboarding_skipped")).toBe("true");
  });

  it("tells a lead about a missing age in the household without blocking the page", async () => {
    setSession({ id: 1, householdAgeMissing: true });
    mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false } });
    renderGate();

    expect(screen.getByText(/no date of birth or over-25 on file/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add it on My Household." })).toHaveAttribute("href", "/my-household");
    expect(screen.getByText(CHILD)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Action Required")).not.toBeInTheDocument());
  });

  describe("age step", () => {
    it("shows only the age step while the session owes its first age", () => {
      setSession({ id: 1, ageStepPending: true });
      mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false } });
      renderGate();

      expect(screen.getByText("Your date of birth")).toBeInTheDocument();
      expect(screen.queryByText(CHILD)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Sign out/i })).toBeInTheDocument();
    });

    it("refuses an empty answer without calling the server", () => {
      setSession({ id: 1, ageStepPending: true });
      const fetchSpy = mockFetchJson({ "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false } });
      renderGate();

      fireEvent.click(screen.getByRole("button", { name: /Save & continue/i }));
      expect(screen.getByText(/Enter your date of birth/)).toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalledWith("/api/profile", expect.anything());
    });

    it("saves an over-25 declaration through the profile endpoint", async () => {
      setSession({ id: 1, ageStepPending: true });
      const fetchSpy = mockFetchJson({
        "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false },
        "/api/profile": { profile: {} },
      });
      renderGate();

      fireEvent.click(screen.getByLabelText("I am over 25"));
      fireEvent.click(screen.getByRole("button", { name: /Save & continue/i }));

      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          "/api/profile",
          expect.objectContaining({ method: "PATCH", body: JSON.stringify({ dob: null, over25: true }) }),
        ),
      );
    });

    it("shows why an age was refused, and keeps the step up to try again", async () => {
      setSession({ id: 1, ageStepPending: true });
      global.fetch = jest.fn(async () => ({ ok: false, status: 400, ...jsonBody({ error: "Enter a date of birth in the past." }) }) as Response) as unknown as typeof fetch;
      renderGate();

      fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "2999-01-01" } });
      fireEvent.click(screen.getByRole("button", { name: /Save & continue/i }));

      expect(await screen.findByText("Enter a date of birth in the past.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Save & continue/i })).toBeEnabled();
      expect(screen.queryByText(CHILD)).not.toBeInTheDocument();
    });

    it("applies only to someone who created a new household and has no age yet", () => {
      expect(needsAgeStep({ ageStepPending: true })).toBe(true);
      expect(needsAgeStep({ ageStepPending: false })).toBe(false);
      expect(needsAgeStep({})).toBe(false);
      expect(needsAgeStep({ ageStepPending: true, denied: true })).toBe(false);
      expect(needsAgeStep({ ageStepPending: true, householdJoinPending: true })).toBe(false);
      expect(needsAgeStep(undefined)).toBe(false);
    });
  });

  describe("an age the lead must give", () => {
    const ADULT = { id: 1, name: "Pat", ageToCome: "ADULT" as const };
    const KID = { id: 8, name: "Sam", ageToCome: "CHILD" as const };
    const start = (user: Record<string, unknown>) => {
      setSession({ id: 1, ...user });
      const fetchSpy = mockFetchJson({
        "/api/profile/onboarding-status": { needsPhone: false, needsEmergencyContact: false },
        "/api/household/member": { member: {} },
      });
      renderGate();
      return fetchSpy;
    };
    const expectSaved = (fetchSpy: jest.Mock, body: unknown) => waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith("/api/household/member", expect.objectContaining({ method: "PATCH", body: JSON.stringify(body) })));

    it("blocks every page for a child, asking for a birthdate and never for over 25", async () => {
      const fetchSpy = start({ agesToCome: [KID] });
      expect(screen.getByText("Date of birth for Sam")).toBeInTheDocument();
      expect(screen.queryByText(CHILD)).not.toBeInTheDocument();
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "2015-05-01" } });
      fireEvent.click(screen.getByRole("button", { name: /Save & continue/i }));
      await expectSaved(fetchSpy as unknown as jest.Mock, { personId: 8, dob: "2015-05-01", over25: false });
    });

    it("takes over 25 for an adult, the lead themselves first", async () => {
      const fetchSpy = start({ agesToCome: [ADULT, KID] });
      expect(screen.getByText("Your date of birth")).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText("I am over 25"));
      fireEvent.click(screen.getByRole("button", { name: /Save & continue/i }));
      await expectSaved(fetchSpy as unknown as jest.Mock, { personId: 1, dob: null, over25: true });
    });

    it("offers over 25 for another adult by name", () => {
      start({ agesToCome: [{ ...ADULT, id: 5 }] });
      expect(screen.getByLabelText("Pat is over 25")).toBeInTheDocument();
    });

    it("asks nothing of a session with no age to give, denied, or yet to join", () => {
      expect(nextOwedAge(undefined)).toBeNull();
      expect(nextOwedAge({ agesToCome: [] })).toBeNull();
      expect(nextOwedAge({ agesToCome: [KID], denied: true })).toBeNull();
      expect(nextOwedAge({ agesToCome: [KID], householdJoinPending: true })).toBeNull();
      expect(nextOwedAge({ agesToCome: [KID] })).toEqual(KID);
    });
  });
});
