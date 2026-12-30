import { fireEvent, screen, waitFor } from "@testing-library/react";
import { mockFetchJson, renderWithProviders } from "@/test-helpers/rtl";
import FirstTimeIntakePanel from "../FirstTimeIntakePanel";

const DOB_ERROR = "Enter each participant's date of birth.";

type AgeOnFile = { dob: string | null; over25: boolean };

const prefillWith = (age: AgeOnFile) => ({
    household: { name: "Smith Household", emergencyContactName: "Aunt May", emergencyContactPhone: "5125550000", emergencyContactEmail: null },
    primaryParent: { id: 500, name: "Sam Smith", dob: null, over25: true, allergies: null },
    secondaryParent: null,
    children: [{ id: 501, name: "Casey Smith", allergies: null, ...age }],
});

async function openPanel(age: AgeOnFile) {
    const fetchMock = mockFetchJson({ "/api/household/intake": prefillWith(age) });
    const onSaved = jest.fn();
    renderWithProviders(<FirstTimeIntakePanel ageGated onSaved={onSaved} />);
    await screen.findByText("Finish setting up your household");
    const save = () => fireEvent.click(screen.getByRole("button", { name: "Save & continue to enroll" }));
    const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)));
    return { save, posts, onSaved };
}

describe("FirstTimeIntakePanel in an age-gated program", () => {
    it("asks no birth date for a household member declared over 25", async () => {
        const { save, posts, onSaved } = await openPanel({ dob: null, over25: true });
        save();

        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        expect(posts()[0].children).toEqual([{ id: 501, name: "Casey Smith", dob: null, allergies: null }]);
    });

    it("sends a birth date typed for a declared adult", async () => {
        const { save, posts, onSaved } = await openPanel({ dob: null, over25: true });
        fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "2004-05-01" } });
        save();

        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        expect(posts()[0].children).toEqual([{ id: 501, name: "Casey Smith", dob: "2004-05-01", allergies: null }]);
    });

    it("asks the birth date of a household member with no age on file", async () => {
        const { save, posts } = await openPanel({ dob: null, over25: false });
        save();

        expect(await screen.findByText(DOB_ERROR)).toBeInTheDocument();
        expect(posts()).toHaveLength(0);
    });

    it("asks the birth date of someone newly added", async () => {
        const { save, posts } = await openPanel({ dob: null, over25: true });
        fireEvent.click(screen.getByRole("button", { name: "+ Add household member" }));
        fireEvent.change(screen.getAllByLabelText("Full name")[1], { target: { value: "New Kid" } });
        save();

        expect(await screen.findByText(DOB_ERROR)).toBeInTheDocument();
        expect(posts()).toHaveLength(0);
    });
});
