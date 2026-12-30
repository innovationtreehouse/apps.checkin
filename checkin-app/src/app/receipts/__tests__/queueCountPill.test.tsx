import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueueCount } from "@checkin/receipt/pages/financeQueue";

describe("QueueCount", () => {
  it("caps the pill at 99+ and keeps the exact count in its accessible name", () => {
    render(
      <MantineProvider>
        <QueueCount badge={{ count: 250, intent: "action" }} />
      </MantineProvider>,
    );
    expect(screen.getByLabelText("250 to act on")).toHaveTextContent(/^99\+$/);
  });

  it("never shrinks, so a narrow tab cannot clip the count out of the pill", () => {
    render(
      <MantineProvider>
        <QueueCount badge={{ count: 3, intent: "info" }} />
      </MantineProvider>,
    );
    expect(screen.getByLabelText("3 in this queue")).toHaveStyle({ flexShrink: "0" });
  });
});
