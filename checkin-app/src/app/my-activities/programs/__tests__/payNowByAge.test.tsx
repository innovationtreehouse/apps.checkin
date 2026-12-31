/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { screen } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
import { mockFetchJson, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import MyProgramsDashboard from "../page";

const LEAD_PAYS = "A household lead must pay for this place";

function openAs(age: object) {
    resetRtl();
    setSession({ id: 101, ageBand: "adult", householdLead: false });
    mockFetchJson({
        "/api/programs/mine": [
            { programId: 5, personId: 101, status: "PENDING", person: { id: 101, name: "Sam Member" }, program: { id: 5, name: "Robotics Club", startAt: null, endAt: null } },
        ],
        "/api/household": { household: { householdMembers: [{ id: 101, dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, isHouseholdLead: false, ...age }] } },
    });
    renderWithProviders(<MyProgramsDashboard />);
}

describe("MyProgramsDashboard for a member who isn't a household lead", () => {
    it("offers Pay now to someone over 25", async () => {
        openAs({ isDeclaredAdult: true });
        expect(await screen.findByText("Pay now")).toBeInTheDocument();
        expect(screen.queryByText(LEAD_PAYS)).not.toBeInTheDocument();
    });

    it("says a lead must pay to an adult whose exact age is to come", async () => {
        openAs({ ageToCome: "ADULT" });
        expect(await screen.findByText(LEAD_PAYS)).toBeInTheDocument();
        expect(screen.queryByText("Pay now")).not.toBeInTheDocument();
    });
});
