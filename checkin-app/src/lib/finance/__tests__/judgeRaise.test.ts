import { judgeRaise } from "@/lib/finance/reconcile/rules/exceptions";

type Args = Parameters<typeof judgeRaise>;
type Existing = NonNullable<Args[0]>;
type Case = [name: string, existing: Existing | null, ref: Args[1], severity: Args[2], hasOrder: boolean, expected: ReturnType<typeof judgeRaise>];

const evidence = (disputes: number, refunded = 0) => `refunded=${refunded};disputes=${disputes};cancelled=`;
const open = (over: Partial<Existing> = {}): Existing => ({ status: "OPEN", severity: "WARN", evidence: "a", reason: "old", ...over });
const resolved = (over: Partial<Existing> = {}): Existing => open({ status: "RESOLVED", ...over });

const LEAVE = { action: "leave" } as const;

describe("judgeRaise", () => {
    it.each<Case>([
        ["with an order", null, { evidence: "a", reason: "new" }, "WARN", true, { action: "create" }],
        ["with no order", null, {}, "CRITICAL", false, { action: "create" }],
    ])("creates a row when there is none, %s", (_name, existing, ref, severity, hasOrder, expected) => {
        expect(judgeRaise(existing, ref, severity, hasOrder)).toEqual(expected);
    });

    it.each<Case>([
        ["the same evidence", resolved(), { evidence: "a" }, "WARN", true, LEAVE],
        ["no evidence given", resolved(), {}, "WARN", true, LEAVE],
        ["no evidence given or stored", resolved({ evidence: null }), {}, "WARN", true, LEAVE],
        ["only the reason changing", resolved(), { evidence: "a", reason: "new" }, "WARN", true, LEAVE],
        ["the severity rising", resolved(), { evidence: "a" }, "CRITICAL", true, LEAVE],
        ["the severity falling", resolved({ severity: "CRITICAL" }), { evidence: "a" }, "WARN", true, LEAVE],
        ["the dispute count staying", resolved({ evidence: evidence(2) }), { evidence: evidence(2) }, "CRITICAL", true, LEAVE],
        ["the dispute count falling", resolved({ evidence: evidence(2) }), { evidence: evidence(1) }, "CRITICAL", true, { action: "adoptEvidence", evidence: evidence(1) }],
        ["the first evidence seen", resolved({ evidence: null }), { evidence: "a", reason: "new" }, "CRITICAL", true, { action: "adoptEvidence", evidence: "a" }],
    ])("keeps a resolved row on an order resolved: %s", (_name, existing, ref, severity, hasOrder, expected) => {
        expect(judgeRaise(existing, ref, severity, hasOrder)).toEqual(expected);
    });

    it.each<Case>([
        ["new evidence", resolved(), { evidence: "b", reason: "new" }, "WARN", true, { action: "reopen", evidence: "b", reason: "new" }],
        ["new evidence, keeping the stored reason", resolved(), { evidence: "b" }, "WARN", true, { action: "reopen", evidence: "b", reason: "old" }],
        ["new evidence at a lower severity", resolved({ severity: "CRITICAL" }), { evidence: "b" }, "WARN", true, { action: "reopen", evidence: "b", reason: "old" }],
        ["new evidence at a higher severity", resolved(), { evidence: "b" }, "CRITICAL", true, { action: "reopen", evidence: "b", reason: "old" }],
        ["the dispute count rising", resolved({ evidence: evidence(1) }), { evidence: evidence(2) }, "CRITICAL", true, { action: "reopen", evidence: evidence(2), reason: "old" }],
        ["the refund changing as the dispute count falls", resolved({ evidence: evidence(3) }), { evidence: evidence(0, 500) }, "WARN", true, { action: "reopen", evidence: evidence(0, 500), reason: "old" }],
        ["a person asking, with the same evidence", resolved(), { evidence: "a", reopen: true }, "WARN", true, { action: "reopen", evidence: "a", reason: "old" }],
        ["a person asking, with no evidence given", resolved(), { reopen: true }, "WARN", true, { action: "reopen", evidence: "a", reason: "old" }],
        ["a person asking, with no evidence stored", resolved({ evidence: null }), { evidence: "a", reopen: true }, "WARN", true, { action: "reopen", evidence: "a", reason: "old" }],
        ["no order, with the same evidence", resolved(), { evidence: "a" }, "WARN", false, { action: "reopen", evidence: "a", reason: "old" }],
        ["no order, with no evidence or reason at all", resolved({ evidence: null, reason: null }), {}, "WARN", false, { action: "reopen", evidence: null, reason: null }],
    ])("reopens a resolved row: %s", (_name, existing, ref, severity, hasOrder, expected) => {
        expect(judgeRaise(existing, ref, severity, hasOrder)).toEqual(expected);
    });

    it.each<Case>([
        ["nothing changing", open(), { evidence: "a", reason: "old" }, "WARN", true, LEAVE],
        ["no evidence or reason given", open(), {}, "WARN", true, LEAVE],
        ["a person asking for it to be tracked", open(), { reopen: true }, "WARN", true, LEAVE],
        ["no order", open(), {}, "WARN", false, LEAVE],
        ["critical staying critical", open({ severity: "CRITICAL" }), {}, "CRITICAL", true, LEAVE],
        ["critical raised again as a warning", open({ severity: "CRITICAL" }), {}, "WARN", true, LEAVE],
        ["an acknowledged row", open({ status: "ACKNOWLEDGED" }), {}, "WARN", true, LEAVE],
        ["only the reason changing", open(), { reason: "new" }, "WARN", true, { action: "update", evidence: "a", reason: "new", escalated: false }],
        ["only the evidence changing", open(), { evidence: "b" }, "WARN", true, { action: "update", evidence: "b", reason: "old", escalated: false }],
        ["the dispute count falling", open({ evidence: evidence(2) }), { evidence: evidence(1) }, "WARN", true, { action: "update", evidence: evidence(1), reason: "old", escalated: false }],
        ["a warning turning critical", open(), {}, "CRITICAL", true, { action: "update", evidence: "a", reason: "old", escalated: true }],
        ["a warning turning critical, with no order", open(), {}, "CRITICAL", false, { action: "update", evidence: "a", reason: "old", escalated: true }],
        ["new evidence on a critical row raised as a warning", open({ severity: "CRITICAL" }), { evidence: "b" }, "WARN", true, { action: "update", evidence: "b", reason: "old", escalated: false }],
    ])("brings an open row up to date and never lowers it: %s", (_name, existing, ref, severity, hasOrder, expected) => {
        expect(judgeRaise(existing, ref, severity, hasOrder)).toEqual(expected);
    });
});
