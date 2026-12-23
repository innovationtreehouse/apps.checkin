/** The audit log's `?before=` paging bound, read from the query. No database. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog } from "../../routes";
import { receiptService } from "../../services/receiptService";

const read = vi.spyOn(receiptService, "auditLog");
const get = (query: string) => auditLog({ req: new Request(`http://localhost/api/workflow-mapping/audit-log${query}`), params: {} });

beforeEach(() => {
  read.mockReset().mockResolvedValue([]);
});

describe("auditLog before", () => {
  it.each(["not-a-date", "2026-02-31", "2026-02-31T10:00:00.000Z", "2026-03-01T25:00:00.000Z"])("refuses %s with a 400 and reads nothing", async (before) => {
    await expect(get(`?before=${before}`)).rejects.toMatchObject({ status: 400 });
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["2026-03-01T10:20:30.456Z", "2026-03-01T10:20:30Z", "2026-03-01T10:20:30-06:00", "2026-03-01"])("pages back from %s", async (before) => {
    await get(`?before=${before}`);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ before: new Date(before) }));
  });

  it.each(["", "?before="])("does not narrow for %j", async (query) => {
    await get(query);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ before: null }));
  });
});
