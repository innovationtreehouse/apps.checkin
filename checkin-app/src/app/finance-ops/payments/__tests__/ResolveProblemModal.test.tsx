import { useState } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-helpers/rtl";
import { ResolveProblemModal } from "../ResolveProblemModal";

function Harness({ onConfirm, disputeWon }: { onConfirm: () => void; disputeWon: boolean }) {
    const [note, setNote] = useState("");
    return (
        <ResolveProblemModal
            opened
            onClose={() => {}}
            problemKind="REFUND"
            disputeWon={disputeWon}
            note={note}
            onNoteChange={setNote}
            onConfirm={onConfirm}
            saving={false}
        />
    );
}

describe("ResolveProblemModal", () => {
    it.each([
        { disputeWon: false, label: /What was done about it\?/, button: "Mark as handled" },
        { disputeWon: true, label: /How do you know the dispute was won\?/, button: "Record dispute won" },
    ])("$button stays disabled until the note says something", async ({ disputeWon, label, button }) => {
        const onConfirm = jest.fn();
        renderWithProviders(<Harness onConfirm={onConfirm} disputeWon={disputeWon} />);
        const note = await screen.findByLabelText(label);
        const confirm = screen.getByRole("button", { name: button });

        expect(note).toBeRequired();
        expect(confirm).toBeDisabled();

        fireEvent.change(note, { target: { value: "   " } });
        expect(confirm).toBeDisabled();

        fireEvent.change(note, { target: { value: "Refunded in the store" } });
        fireEvent.click(confirm);
        expect(onConfirm).toHaveBeenCalledTimes(1);
    });
});
