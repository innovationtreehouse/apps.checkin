let mockSession: { user: { id: number } } | null = { user: { id: 1 } };
let mockPathname = "/";
jest.mock("next-auth/react", () => ({
  useSession: () => ({ data: mockSession, status: mockSession ? "authenticated" : "unauthenticated" }),
}));
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }));

import { act, render, screen } from "@testing-library/react";
import { ViewerProvider } from "@checkin/component-ui";
import { viewerFromSession } from "@/components/AuthProvider";
import { api } from "@/lib/api";
import { NAV_COUNTS_EVENT } from "@/lib/nav-refresh";
import { useTodoCounts, useTodoCountsRefresh } from "../useTodoCounts";

const MINUTE = 60_000;

/** What the server would answer now. Tests change it without telling the page. */
let server: { personId: number; building: number; status: number };
let held: Array<() => void> | null;
let countReads: number;

const answer = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  headers: new Headers(),
  text: () => Promise.resolve(JSON.stringify(body)),
});

function Count({ enabled = true, name = "count" }: { enabled?: boolean; name?: string }) {
  const counts = useTodoCounts(enabled);
  return <p data-testid={name}>{counts ? counts.building : "none"}</p>;
}

function Frame({ enabled = true, children }: { enabled?: boolean; children: React.ReactNode }) {
  useTodoCountsRefresh(enabled);
  return <>{children}</>;
}

const page = (children: React.ReactNode = <Count />, enabled = true) => (
  <ViewerProvider viewer={viewerFromSession(mockSession as Parameters<typeof viewerFromSession>[0])}>
    <Frame enabled={enabled}>{children}</Frame>
  </ViewerProvider>
);

const shown = (name = "count") => screen.getByTestId(name).textContent;
const pass = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const settle = () => pass(50);

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  jest.useFakeTimers();
  mockSession = { user: { id: 1 } };
  mockPathname = "/";
  server = { personId: 1, building: 4, status: 200 };
  held = null;
  countReads = 0;
  global.fetch = jest.fn((url: string) => {
    if (url !== "/api/nav/todo-counts") return Promise.resolve(answer(200, {}));
    countReads += 1;
    const { status, ...body } = server;
    const res = answer(status, body);
    if (!held) return Promise.resolve(res);
    const waiting = held;
    return new Promise((resolve) => waiting.push(() => resolve(res)));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  setVisibility("visible");
  jest.useRealTimers();
});

describe("useTodoCounts", () => {
  it("reads once for every consumer on the page", async () => {
    render(page(<><Count /><Count name="second" /></>));
    await settle();
    expect(shown()).toBe("4");
    expect(shown("second")).toBe("4");
    expect(countReads).toBe(1);
  });

  it("requests nothing and shows nothing while disabled or signed out", async () => {
    const { rerender } = render(page(<Count enabled={false} />, false));
    await pass(2 * MINUTE);
    expect(shown()).toBe("none");

    mockSession = null;
    rerender(page());
    await pass(2 * MINUTE);
    expect(shown()).toBe("none");
    expect(countReads).toBe(0);
  });

  it("keeps the last number when a read fails, and shows the next good one", async () => {
    render(page());
    await settle();
    server = { personId: 1, building: 9, status: 500 };
    await pass(MINUTE);
    expect(countReads).toBeGreaterThan(1);
    expect(shown()).toBe("4");

    server.status = 200;
    await pass(MINUTE);
    expect(shown()).toBe("9");
  });

  it("shows nothing from the previous viewer once another tab switches the session", async () => {
    const { rerender } = render(page());
    await settle();
    expect(shown()).toBe("4");

    held = [];
    server = { personId: 2, building: 6, status: 200 };
    mockSession = { user: { id: 2 } };
    rerender(page());
    await settle();
    expect(shown()).toBe("none");

    held.forEach((release) => release());
    await settle();
    expect(shown()).toBe("6");
  });

  it("shows nothing when the server answered for someone other than the viewer", async () => {
    server.personId = 2;
    render(page());
    await settle();
    expect(countReads).toBe(1);
    expect(shown()).toBe("none");
  });
});

describe("useTodoCountsRefresh", () => {
  /** A page already showing 4, with 7 waiting on the server. */
  async function openThenChange() {
    const view = render(page());
    await settle();
    expect(shown()).toBe("4");
    server.building = 7;
    countReads = 0;
    return view;
  }

  it("shows a change after a save through api(), with no event sent", async () => {
    await openThenChange();
    await act(async () => { await api("/profile", { method: "PATCH", body: "{}" }); });
    await settle();
    expect(shown()).toBe("7");
    expect(countReads).toBe(1);
  });

  it("shows a change after a path change, in one request even when the new page reads counts too", async () => {
    const { rerender } = await openThenChange();
    await pass(10_000);
    mockPathname = "/donations";
    rerender(page(<><Count /><Count name="tab" /></>));
    await settle();
    expect(shown()).toBe("7");
    expect(shown("tab")).toBe("7");
    expect(countReads).toBe(1);
  });

  it("shows a change after 60 seconds", async () => {
    await openThenChange();
    await pass(MINUTE);
    expect(shown()).toBe("7");
    expect(countReads).toBe(1);
  });

  it("requests nothing while hidden, and reads at once when shown again", async () => {
    await openThenChange();
    act(() => setVisibility("hidden"));
    await pass(20 * MINUTE);
    expect(countReads).toBe(0);

    act(() => setVisibility("visible"));
    await settle();
    expect(countReads).toBe(1);
    expect(shown()).toBe("7");
  });

  it("requests nothing after 5 idle minutes, and reads at once on the next touch", async () => {
    await openThenChange();
    await pass(5 * MINUTE);
    countReads = 0;
    server.building = 8;
    await pass(20 * MINUTE);
    act(() => { window.dispatchEvent(new Event("online")); });
    await settle();
    expect(countReads).toBe(0);

    act(() => { window.dispatchEvent(new Event("pointerdown")); });
    await settle();
    expect(countReads).toBe(1);
    expect(shown()).toBe("8");
  });

  it("sends one request for NAV_COUNTS_EVENT, however many consumers there are", async () => {
    render(page(<><Count /><Count name="second" /></>));
    await settle();
    server.building = 7;
    countReads = 0;
    act(() => { window.dispatchEvent(new Event(NAV_COUNTS_EVENT)); });
    await settle();
    expect(shown("second")).toBe("7");
    expect(countReads).toBe(1);
  });
});
