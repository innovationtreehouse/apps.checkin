import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-helpers/rtl";
import { ReservationPanel, type ReservedPlace } from "../ReservationPanel";

const renderPanel = (places: ReservedPlace[], over: Partial<Parameters<typeof ReservationPanel>[0]> = {}) => renderWithProviders(
  <ReservationPanel programId={1} places={places} deadline="2099-09-20" orgMemberPriceCents={4000} nonOrgMemberPriceCents={5000} memberPlaceFree={false} onChanged={async () => {}} {...over} />,
);

describe("ReservationPanel", () => {
  it("offers Confirm and Decline on a place the viewer may act on", () => {
    renderPanel([{ personId: 2, name: "Kid", canAct: true }]);
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Decline" })).toBeInTheDocument();
  });

  it("tells a viewer who may not act who does, with no buttons", () => {
    renderPanel([{ personId: 2, name: "Kid", canAct: false }]);
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.getByText(/a lead of your household confirms or declines/)).toBeInTheDocument();
  });

  it("asks no payment of a household that gets a $0 member price, and does of any other", () => {
    const places = [{ personId: 2, name: "Kid", canAct: true }];
    const { unmount } = renderPanel(places, { orgMemberPriceCents: 0, memberPlaceFree: true });
    expect(screen.getByText(/free for your household as Treehouse Members/)).toBeInTheDocument();
    expect(screen.queryByText(/you will pay/)).not.toBeInTheDocument();
    unmount();
    renderPanel(places, { orgMemberPriceCents: 0 });
    expect(screen.getByText(/you will pay for the place/)).toBeInTheDocument();
  });

  it("shows nothing when the household holds no reservation", () => {
    renderPanel([]);
    expect(screen.queryByText("Reserved for your household")).not.toBeInTheDocument();
  });
});
