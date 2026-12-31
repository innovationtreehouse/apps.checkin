import { beforeEach, describe, expect, it, vi } from "vitest";

const { show, hide } = vi.hoisted(() => ({ show: vi.fn(), hide: vi.fn() }));
vi.mock("@mantine/notifications", () => ({ notifications: { show, hide, update: vi.fn() } }));

const { FLOW_FAILED_MESSAGE, NOT_DELIVERED_MESSAGE, send } = await import("../../components/api");

const respond = (status: number, body: string) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));

beforeEach(() => {
  show.mockClear();
  hide.mockClear();
  vi.stubGlobal("window", new EventTarget());
});

describe("send()", () => {
  it("raises a red chip that stays, titled with what failed and giving the server's reason", async () => {
    respond(403, JSON.stringify({ error: "You cannot decide on a receipt that you or your household uploaded or is reimbursed for" }));
    expect(await send("/r1/not-this-one", "POST", {}, "Dismissed", "Couldn't dismiss this match")).toBe(false);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Couldn't dismiss this match",
      message: "You cannot decide on a receipt that you or your household uploaded or is reimbursed for",
      color: "red",
      autoClose: false,
    }));
  });

  it("gives the fixed text when the server gives no reason", async () => {
    respond(502, "");
    await send("/settings", "PUT", {}, "Settings saved", "Couldn't save the settings");
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't save the settings", message: "Something went wrong. Try again.", autoClose: false }));
  });

  it("shows a green chip on success", async () => {
    respond(200, "{}");
    expect(await send("/settings", "PUT", {}, "Settings saved", "Couldn't save the settings")).toBe(true);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Settings saved", color: "green" }));
  });

  it("raises a red chip that stays when a saved step's flow left the receipt in flow_error", async () => {
    respond(200, JSON.stringify({ id: "r1", state: "flow_error" }));
    expect(await send("/r1/approve", "POST", {}, "Approved", "Couldn't approve this receipt", { runsFlow: true })).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Approved, but the next step failed",
      message: FLOW_FAILED_MESSAGE,
      color: "red",
      autoClose: false,
    }));
  });

  it("shows the green chip when the flow ran through", async () => {
    respond(200, JSON.stringify({ id: "r1", state: "financial_review" }));
    await send("/r1/submitter-confirm", "POST", {}, "Confirmed", "Couldn't confirm this receipt", { runsFlow: true });
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Confirmed", color: "green" }));
  });

  it("reads no flow outcome from a write that runs no flow", async () => {
    respond(200, JSON.stringify({ id: "r1", state: "flow_error" }));
    await send("/r1/notes", "POST", {}, "Note added", "Couldn't add the note");
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Note added", color: "green" }));
  });

  it("raises a red chip that stays when the receipt was not delivered, and returns true so the page reloads", async () => {
    respond(200, JSON.stringify({ pushed: false }));
    expect(await send("/r1/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream")).toBe(true);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Couldn't send this receipt downstream",
      message: NOT_DELIVERED_MESSAGE,
      color: "red",
      autoClose: false,
    }));
  });

  it("clears that receipt's red chip once it is delivered", async () => {
    respond(200, JSON.stringify({ pushed: false }));
    await send("/r1/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream");
    const { id } = show.mock.calls[0][0];
    show.mockClear();
    respond(200, JSON.stringify({ pushed: true }));
    expect(await send("/r1/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream")).toBe(true);
    expect(hide).toHaveBeenCalledWith(id);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Sent", color: "green" }));
  });

  it("clears the red chip of a send that failed outright once the receipt is delivered", async () => {
    respond(502, "");
    expect(await send("/r1/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream")).toBe(false);
    const { id } = show.mock.calls[0][0];
    expect(id).toBeTruthy();
    show.mockClear();
    respond(200, JSON.stringify({ pushed: true }));
    expect(await send("/r1/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream")).toBe(true);
    expect(hide).toHaveBeenCalledWith(id);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ message: "Sent", color: "green" }));
  });

  it("keeps separate red chips for two actions that share a path", async () => {
    respond(502, "");
    await send("/mail-items/m1/assign", "POST", {}, "Receipt created", "Couldn't assign this mail");
    await send("/mail-items/m1/assign", "POST", { remember: true }, "Receipt created", "Couldn't assign this mail and remember the address");
    expect(show).toHaveBeenCalledTimes(2);
    expect(show.mock.calls[0][0].id).not.toBe(show.mock.calls[1][0].id);
    expect(hide).not.toHaveBeenCalled();
  });
});
