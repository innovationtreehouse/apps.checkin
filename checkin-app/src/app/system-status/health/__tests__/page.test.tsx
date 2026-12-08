// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
import { screen } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import SystemStatusHealthPage from "../page";

beforeEach(() => resetRtl());

describe("SystemStatusHealthPage", () => {
    it("reads config health once for the Problems, Integration Config and Scheduled Jobs boxes", async () => {
        const fetchFn = mockFetchJson({
            "/api/system-status/kiosk-version": { version: "dev" },
            "/api/system-status/health": { days: [], leadEmail: { households: 2, programs: 0 } },
            "/api/system-status/kiosk-heartbeat": { heartbeat: { SystemMetricLog: [], KioskProtocolSeen: [] } },
            "/api/system-status/config-health": {
                checks: [{ id: "email", label: "Email transport", ok: true, detail: "SMTP set" }],
                problems: { items: [], unread: [], notices: [] },
                cronJobs: [{ job: "nightly", lastSuccessAt: "2026-11-07T12:00:00.000Z", stale: false }],
            },
        });
        renderWithProviders(<SystemStatusHealthPage />);

        expect(await screen.findByText("Nothing is stuck.")).toBeInTheDocument();
        expect(await screen.findByText("Email transport")).toBeInTheDocument();
        expect(await screen.findByText("nightly")).toBeInTheDocument();
        expect(await screen.findByText("Badge Scan Response Times (Last 30 Days)")).toBeInTheDocument();
        expect(await screen.findByText("Member households with no lead who has an email")).toBeInTheDocument();
        expect(screen.getByText("2")).toBeInTheDocument();
        expect(fetchFn.mock.calls.filter(([url]) => String(url).includes("config-health"))).toHaveLength(1);
    });

    it("shows no hard-coded health card or quick stats", () => {
        mockFetchJson({});
        renderWithProviders(<SystemStatusHealthPage />);

        expect(screen.queryByText("System Health")).not.toBeInTheDocument();
        expect(screen.queryByText("Quick Stats")).not.toBeInTheDocument();
        expect(screen.queryByText(/Operational|Last Backup/)).not.toBeInTheDocument();
    });
});
