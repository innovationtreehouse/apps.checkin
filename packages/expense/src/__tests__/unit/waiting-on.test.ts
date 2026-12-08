import { describe, expect, it } from "vitest";
import type { LineHold } from "../../lib/signoff-facts";
import { waitingOnLabel } from "../../lib/waiting-on";

const hold = (lines: LineHold[], { reimburseeUnknown = false, taxWaits = false } = {}) => ({ reimburseeUnknown, taxWaits, lines });

describe("waitingOnLabel", () => {
  it("names an unknown reimbursee before any seat", () => {
    expect(waitingOnLabel("qb_pending", hold(["SUBMITTER", "TREASURER"], { reimburseeUnknown: true }))).toBe("Reimbursee not found");
  });

  it("names the submitter's missing confirmation", () => {
    expect(waitingOnLabel("qb_pending", hold(["TREASURER", "SUBMITTER"]))).toBe("Awaiting submitter confirmation");
  });

  it("names the unsigned Treasurer seat", () => {
    expect(waitingOnLabel("qb_pending", hold(["BOARD", "TREASURER"]))).toBe("Awaiting Treasurer signature");
  });

  it("names the unsigned Board seat", () => {
    expect(waitingOnLabel("qb_pending", hold(["BOARD_APPROVAL", "BOARD"]))).toBe("Awaiting Board signature");
  });

  it("names the Board's missing approval", () => {
    expect(waitingOnLabel("qb_pending", hold(["BOARD_APPROVAL"]))).toBe("Awaiting Board approval");
  });

  it("names tax awaiting finance once every seat is signed", () => {
    expect(waitingOnLabel("qb_pending", hold([], { taxWaits: true }))).toBe("Awaiting tax approval");
  });

  it("reads Ready to post when nothing holds the expense", () => {
    expect(waitingOnLabel("qb_pending", hold([]))).toBe("Ready to post");
    expect(waitingOnLabel("qb_pending", undefined)).toBe("Ready to post");
  });

  it("keeps another state's label whatever its holds", () => {
    expect(waitingOnLabel("owner_approval", hold(["TREASURER"], { reimburseeUnknown: true }))).toBe("Owner Approval");
  });
});
