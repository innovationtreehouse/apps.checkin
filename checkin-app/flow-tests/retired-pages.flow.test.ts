/**
 * Retired page paths: the running server answers each old path with a permanent redirect to
 * the page that replaced it, so a bookmark still lands. Real HTTP against the dev server.
 */
import { BASE } from "./helpers";

const RETIRED: Array<[string, string]> = [
  ["/my-programs/attendance", "/programs-i-lead/attendance"],
  ["/inventory/received-deltas", "/inventory/inventory-log?view=applies"],
  ["/expense/settings", "/settings/finance"],
  ["/inventory/in-kind", "/donations/in-kind-gifts"],
  ["/catalog/proposals", "/catalog/item-reference-proposals"],
];

describe("retired page paths", () => {
  it.each(RETIRED)("redirects %s to %s", async (from, to) => {
    const res = await fetch(`${BASE}${from}`, { redirect: "manual" });
    const location = new URL(res.headers.get("location") ?? "", BASE);
    expect([res.status, `${location.pathname}${location.search}`]).toEqual([308, to]);
  });
});
