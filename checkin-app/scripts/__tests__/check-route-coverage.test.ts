import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    countDirectJsonEntries,
    extractExportedVerbs,
    extractRegistryFirstMarkers,
    findBareIncludeLegs,
    findDirectJsonCalls,
    findRegisteredNotHandlerServed,
    extractHandlerServedEndpoints,
    findStaleDirectJsonEntries,
    findOrphanRegistryEntries,
    findRegistryFirstMarkerErrors,
    findPackageEgressLines,
    findUnregisteredPackageSurfaces,
    findUnregisteredBareIncludeLegs,
    listEgressScanFiles,
    REGISTRY_ENTRY_RE,
} from "../check-route-coverage";

describe("extractExportedVerbs", () => {
    it("reads declaration exports", () => {
        expect(extractExportedVerbs(`export const GET = h;\nexport async function POST() {}`).sort())
            .toEqual(["GET", "POST"]);
    });

    it("reads an export list with several aliased specifiers", () => {
        expect(extractExportedVerbs(`export { _guardedPATCH as PATCH, _guardedDELETE as DELETE };`).sort())
            .toEqual(["DELETE", "PATCH"]);
    });

    it("reads one local exported under two verbs, and a bare verb specifier", () => {
        expect(extractExportedVerbs(`export { handler as GET, handler as POST };\nexport { PUT };`).sort())
            .toEqual(["GET", "POST", "PUT"]);
    });

    it("ignores non-verb exports and a verb that is only the local name", () => {
        expect(extractExportedVerbs(`export { authOptions };\nexport { GET as helper };`)).toEqual([]);
    });

    it("reads a destructured export, renamed or with a default", () => {
        expect(extractExportedVerbs(`export const { GET, handler: POST, PUT = h } = handlers;`).sort())
            .toEqual(["GET", "POST", "PUT"]);
    });

    it("reads a specifier with a comment beside it", () => {
        expect(extractExportedVerbs(`export { h as GET /* c */, k as POST };`).sort()).toEqual(["GET", "POST"]);
    });

    it("ignores commented-out exports", () => {
        expect(extractExportedVerbs(`// export { GET };\n/* export const POST = h; */`)).toEqual([]);
    });

    it("reads a multi-line export list", () => {
        expect(extractExportedVerbs(`export {\n    a as GET,\n    b as POST,\n};`).sort())
            .toEqual(["GET", "POST"]);
    });
});

describe("direct-json baseline", () => {
    const FILE = "src/app/api/x/route.ts";
    const baseline = () => countDirectJsonEntries(
        `# comment\n\n${FILE} return NextResponse.json({\n`);

    it("excuses the one listed line and leaves no stale entry", () => {
        const allowance = baseline();
        expect(findDirectJsonCalls(FILE, `    return NextResponse.json({\n    ok: 1 });`, allowance)).toEqual([]);
        expect(findStaleDirectJsonEntries(allowance)).toEqual([]);
    });

    it("errors on a second occurrence of the same line", () => {
        const src = `return NextResponse.json({\n});\nreturn NextResponse.json({\n});`;
        expect(findDirectJsonCalls(FILE, src, baseline())).toEqual([{ line: 3, caller: "NextResponse" }]);
    });

    it("does not excuse the line in another file", () => {
        expect(findDirectJsonCalls("src/app/api/y/route.ts", `return NextResponse.json({`, baseline()))
            .toEqual([{ line: 1, caller: "NextResponse" }]);
    });

    it("warns on an entry that matches nothing", () => {
        const allowance = baseline();
        findDirectJsonCalls(FILE, `return Response.json({ a: 1 });`, allowance);
        expect(findStaleDirectJsonEntries(allowance)).toEqual([
            expect.objectContaining({ severity: "warn", rule: "stale-direct-json-baseline" }),
        ]);
    });
});

describe("REGISTRY_ENTRY_RE", () => {
    it.each(["defineRoute", "defineFileRoute"])("reads the endpoint of a %s entry", fn => {
        expect(REGISTRY_ENTRY_RE.exec(`${fn}({\n    endpoint: 'GET /api/x/[id]/file',`)?.[1])
            .toBe("GET /api/x/[id]/file");
    });

    it("does not read an outbound surface as a route", () => {
        expect(REGISTRY_ENTRY_RE.exec(`defineOutbound({ surface: 'shopify.order' })`)).toBeNull();
    });
});

const names = (src: string) => findBareIncludeLegs(src).map(l => l.name);

describe("findBareIncludeLegs", () => {
    it("flags a bare-true leg directly inside include", () => {
        expect(names(`prisma.person.findMany({ include: { rel: true } })`)).toEqual(["rel"]);
    });

    it("ignores a fully-projected query with no include at all", () => {
        expect(names(`prisma.person.findMany({ select: { rel: { select: { id: true } } } })`)).toEqual([]);
    });

    it("ignores a bare-true leg inside select — that is how you narrow a query", () => {
        expect(names(`select: { id: true, name: true, isHouseholdLead: true }`)).toEqual([]);
    });

    it("ignores _count, which returns integers rather than rows", () => {
        expect(names(`include: { _count: { select: { visits: true } } }`)).toEqual([]);
    });

    // The case that actually pins the block-kind tracking: one include block
    // containing a nested-block leg, a nested include, and a nested select.
    it("tracks the nearest enclosing block through nesting", () => {
        const src = `
            include: {
                household: {
                    include: {
                        householdMembers: true,
                    },
                    select: { id: true, name: true },
                },
                _count: { select: { visits: true } },
                orgMembership: true,
            }
        `;
        expect(names(src)).toEqual(["householdMembers", "orgMembership"]);
    });

    it("reports the line of the offending leg", () => {
        expect(findBareIncludeLegs("a\nb\ninclude: {\n  rel: true,\n}")).toEqual([{ name: "rel", line: 4 }]);
    });

    it("does not let braces in a blanked comment skew the brace stack", () => {
        const src = `
            select: {
                // include: { leaked: true
                id: true,
            }
        `;
        expect(names(src)).toEqual([]);
    });

    it("does not match true legs mid-identifier", () => {
        expect(names(`include: { a_rel: true }`)).toEqual(["a_rel"]);
        expect(names(`include: { x.rel: true }`)).toEqual([]);
    });
});

describe("findUnregisteredBareIncludeLegs", () => {
    const BODY = `export async function GET() { return prisma.p.findMany({ include: { rel: true } }) }`;

    it("flags the leg when no verb of the route is registered", () => {
        const legs = findUnregisteredBareIncludeLegs(BODY, ["GET"], "/api/thing", new Set());
        expect(legs.map(l => l.name)).toEqual(["rel"]);
    });

    it("stays silent on a registered route — handler()'s stripper covers it", () => {
        const registered = new Set(["GET /api/thing"]);
        expect(findUnregisteredBareIncludeLegs(BODY, ["GET"], "/api/thing", registered)).toEqual([]);
    });

    it("stays silent on a file that exports no verbs", () => {
        expect(findUnregisteredBareIncludeLegs(BODY, [], "/api/thing", new Set())).toEqual([]);
    });
});

describe("findOrphanRegistryEntries", () => {
    const orphans = (registered: string[], methods: string[], paths: string[]) =>
        findOrphanRegistryEntries(registered, new Set(methods), new Set(paths));

    it("stays silent when a route method serves the entry", () => {
        expect(orphans(["GET /api/thing"], ["GET /api/thing"], ["/api/thing"])).toEqual([]);
    });

    // Severity is the register-first contract: a --strict run only fails on
    // 'error', so an entry whose route file has not landed must be a 'warn'.
    it("warns when no route file exists yet — the register-first state", () => {
        const found = orphans(["PATCH /api/thing/[id]"], [], []);
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("warn");
        expect(found[0].rule).toBe("orphan-registry");
        expect(found[0].message).toContain("PATCH /api/thing/[id]");
        expect(found[0].message).toContain("register-first");
    });

    // The other half of the split: policy claims a verb the live file no longer
    // serves. Inert it is not — the ratchet must keep blocking here.
    it("errors when the route file exists but no longer exports the verb", () => {
        const found = orphans(["PATCH /api/thing/[id]"], ["GET /api/thing/[id]"], ["/api/thing/[id]"]);
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("error");
        expect(found[0].message).toContain("stale");
        expect(found[0].message).toContain("exports no PATCH");
    });

    it("errors when the route file was deleted", () => {
        const found = findOrphanRegistryEntries(
            ["DELETE /api/gone"], new Set(), new Set(), new Set(), new Set(["/api/gone"]));
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("error");
        expect(found[0].message).toContain("was deleted");
    });

    it("trusts a live route file over a deletion in its history", () => {
        const found = findOrphanRegistryEntries(
            ["GET /api/back"], new Set(["GET /api/back"]), new Set(["/api/back"]), new Set(), new Set(["/api/back"]));
        expect(found).toEqual([]);
    });
});

describe("registry-first markers", () => {
    const entry = "POST /api/thing";
    const route = `export const GET = h;\n// registry-first: POST\n`;

    it("reads a marker line, and ignores one after code or with an unknown verb", () => {
        expect(extractRegistryFirstMarkers(route)).toEqual(["POST"]);
        expect(extractRegistryFirstMarkers(`const x = 1; // registry-first: POST\n// registry-first: FETCH`)).toEqual([]);
    });

    it("rule 1: warns when the marker names the registered verb the file lacks", () => {
        const verbs = extractExportedVerbs(route);
        expect(verbs).toEqual(["GET"]);
        expect(findRegistryFirstMarkerErrors("route.ts", ["POST"], verbs, "/api/thing", new Set([entry]))).toEqual([]);
        const found = findOrphanRegistryEntries(
            [entry], new Set(["GET /api/thing"]), new Set(["/api/thing"]), new Set([entry]));
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("warn");
        expect(found[0].message).toContain("marked registry-first");
    });

    it("rule 2: errors when the file exports the marked verb", () => {
        const found = findRegistryFirstMarkerErrors(
            "route.ts", ["POST"], ["GET", "POST"], "/api/thing", new Set([entry]));
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("error");
        expect(found[0].message).toContain("remove the marker");
    });

    it("rule 3: errors when the marked verb has no registry entry", () => {
        const found = findRegistryFirstMarkerErrors("route.ts", ["PUT"], ["GET"], "/api/thing", new Set([entry]));
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("error");
        expect(found[0].message).toContain("PUT /api/thing has no registry entry");
    });

    it("rule 4: a marker for another verb leaves the missing verb an error", () => {
        const found = findOrphanRegistryEntries(
            [entry], new Set(["GET /api/thing"]), new Set(["/api/thing"]), new Set(["PATCH /api/thing"]));
        expect(found).toHaveLength(1);
        expect(found[0].severity).toBe("error");
        expect(found[0].message).toContain("registry-first: POST");
    });
});

describe("registered verb served by the old wrapper", () => {
    const key = "GET /api/thing";
    const old = `export const GET = withAuth(async () => ok());`;
    const run = (src: string, legacy: string[]) =>
        findRegisteredNotHandlerServed("route.ts", extractExportedVerbs(src), "/api/thing", src, new Set([key]), new Set(legacy));

    it("warns while the key is still in the legacy baseline", () => {
        expect(run(old, [key]).map(f => [f.severity, f.rule])).toEqual([["warn", "registered-not-handler"]]);
    });

    it("errors once the key is out of the legacy baseline", () => {
        expect(run(old, []).map(f => f.severity)).toEqual(["error"]);
    });

    it("passes a verb served by handler(), literal or typed", () => {
        expect(run(`export const GET = handler("${key}", async () => x);`, [])).toEqual([]);
        expect(run(`export const GET = handler<{ id: string }>(\n  '${key}',\n  async () => x);`, [])).toEqual([]);
    });

    it("passes a handler() call inside a wrapper function, endpoint held in a constant", () => {
        const src = `const ENDPOINT = "${key}";\nexport async function GET(req) {\n  const res = await handler(ENDPOINT, async () => x);\n  return res(req);\n}`;
        expect(run(src, [])).toEqual([]);
        expect(extractHandlerServedEndpoints(src)).toEqual(new Map([["GET", new Set([key])]]));
    });

    it("passes a fileHandler() route", () => {
        expect(run(`export const GET = fileHandler("${key}", async () => x);`, [])).toEqual([]);
    });

    it("checks each verb: handler() on one does not cover another", () => {
        const src = `export const GET = handler("${key}", h);\nexport const POST = withAuth(h);`;
        const found = findRegisteredNotHandlerServed("route.ts", ["GET", "POST"], "/api/thing", src,
            new Set([key, "POST /api/thing"]), new Set());
        expect(found.map(f => f.message)).toEqual([expect.stringContaining("POST /api/thing is in the security registry")]);
    });

    it("does not let another export's handler() call cover a verb", () => {
        const src = `export const POST = handler("${key}", h);\nexport const GET = withAuth(h);`;
        expect(run(src, []).map(f => f.message)).toEqual([expect.stringContaining(`${key} is in the security registry`)]);
    });

    it("ignores an unregistered verb and a commented-out handler()", () => {
        expect(findRegisteredNotHandlerServed("r.ts", ["GET"], "/api/thing", old, new Set(), new Set())).toEqual([]);
        expect(run(`// handler("${key}", h)\n${old}`, [key]).map(f => f.severity)).toEqual(["warn"]);
    });
});

describe("findPackageEgressLines", () => {
    it("flags a QuickBooks host held in a constant, away from any fetch", () => {
        expect(findPackageEgressLines(`const BASE = "https://sandbox-quickbooks.api.intuit.com";\nawait fetch(BASE);`))
            .toEqual([1]);
    });

    it("flags the Anthropic host and an Anthropic SDK import", () => {
        expect(findPackageEgressLines(`import Anthropic from "@anthropic-ai/sdk";\nconst u = "https://api.anthropic.com/v1";`))
            .toEqual([1, 2]);
    });

    it("flags the existing Shopify and Resend hosts", () => {
        expect(findPackageEgressLines(`a("x.myshopify.com");\nb("https://api.resend.com");`)).toEqual([1, 2]);
    });

    it("flags any non-loopback URL, including an unlisted host and a templated one", () => {
        expect(findPackageEgressLines('a("https://www.zohoapis.com/crm");\nb(`https://${shop}/admin`);\nc("http://api.stripe.com");'))
            .toEqual([1, 2, 3]);
    });

    it("ignores a bare scheme prefix and a placeholder", () => {
        expect(findPackageEgressLines(`probe("https://" + host);\n<TextInput placeholder="https://…" />`)).toEqual([]);
    });

    it("allows loopback URLs", () => {
        expect(findPackageEgressLines(`a("http://localhost:8087/cb");\nb("http://127.0.0.1:4000");\nc("http://[::1]:5432");`))
            .toEqual([]);
        expect(findPackageEgressLines(`a("https://localhost.evil.com");`)).toEqual([1]);
    });

    it("flags the Gmail host and a Google API SDK import", () => {
        expect(findPackageEgressLines(`const B = "https://gmail.googleapis.com/gmail/v1";\nimport { google } from "googleapis";\nimport { gmail } from "@googleapis/gmail";`))
            .toEqual([1, 2, 3]);
        expect(findPackageEgressLines(`const host = "gmail.googleapis.com";`)).toEqual([1]);
        expect(findPackageEgressLines(`const HOSTS = ["storage.googleapis.com"];`)).toEqual([]);
    });

    it("flags the Google OAuth hosts but not the scope identifier's host", () => {
        expect(findPackageEgressLines(`const A = "accounts.google.com/o/oauth2/v2/auth";\nconst T = "oauth2.googleapis.com/token";`))
            .toEqual([1, 2]);
        expect(findPackageEgressLines(`const SCOPE = "https://" + "www.googleapis.com/auth/gmail.readonly";`)).toEqual([]);
    });

    it("flags an import of the resend SDK", () => {
        expect(findPackageEgressLines(`import { Resend } from "resend";`)).toEqual([1]);
    });

    it("ignores comments and look-alike identifiers", () => {
        expect(findPackageEgressLines(`// see quickbooks.api.intuit.com\n/* @anthropic-ai/sdk */\nres.headers.get("intuit_tid");`))
            .toEqual([]);
    });
});

describe("listEgressScanFiles", () => {
    let root: string;
    const put = (rel: string, body = "") => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), body);
    };
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "egress-scan-")); });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it("covers .js/.mjs/.cjs source and every root-level *-function dir", () => {
        put("packages/a/src/client.mjs", `fetch("https://api.example.com");`);
        put("packages/a/src/b.cjs");
        put("packages/a/src/c.js");
        put("packages/a/src/d.tsx");
        put("x-function/src/token.ts", `fetch("https://shop.example.com/admin");`);
        put("checkin-app/src/e.ts");
        const files = listEgressScanFiles(root).sort();
        expect(files).toEqual([
            "packages/a/src/b.cjs", "packages/a/src/c.js", "packages/a/src/client.mjs",
            "packages/a/src/d.tsx", "x-function/src/token.ts",
        ]);
        const hits = files.filter(f => findPackageEgressLines(fs.readFileSync(path.join(root, f), "utf-8")).length);
        expect(hits).toEqual(["packages/a/src/client.mjs", "x-function/src/token.ts"]);
    });

    it("skips tests, fixtures and generated code in any extension", () => {
        put("packages/a/src/x.test.mjs");
        put("packages/a/src/y.spec.js");
        put("packages/a/src/z.test.ts");
        put("y-function/test/setup.ts");
        put("packages/a/tests/t.ts");
        put("y-function/src/__fixtures__/f.js");
        put("packages/a/src/generated/g.cjs");
        put("packages/a/node_modules/m/index.js");
        expect(listEgressScanFiles(root)).toEqual([]);
    });
});

describe("findUnregisteredPackageSurfaces", () => {
    it("errors on a mapped surface with no defineOutbound entry", () => {
        const files = new Map([["q/src/client.ts", ["quickbooks.query", "quickbooks.ghost"]]]);
        const found = findUnregisteredPackageSurfaces(files, new Set(["quickbooks.query"]));
        expect(found.map(f => [f.severity, f.file, f.message.includes("quickbooks.ghost")]))
            .toEqual([["error", "q/src/client.ts", true]]);
    });
});
