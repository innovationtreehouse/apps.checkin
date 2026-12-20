import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-helpers/rtl";
import JoinTreehouseBanner from "../JoinTreehouseBanner";

describe("JoinTreehouseBanner", () => {
  it("tells a household whose paid application is owed a refund that the refund is on its way", () => {
    renderWithProviders(<JoinTreehouseBanner processStatus="PENDING_REFUND" />);
    expect(screen.getByText("Membership application — refund owed")).toBeInTheDocument();
    expect(screen.queryByText(/No application started yet|Get started/)).not.toBeInTheDocument();
  });
});
