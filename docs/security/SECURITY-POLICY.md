# Security Policy Layer

## Why this exists

Three production bugs leaked PII through API responses (#129, #127, #122). The pattern was the same each time: a route handler returned more fields than it should have, no automated check caught it, and a contributor PR sailed through review.

This layer makes that class of bug unmergeable without maintainer review.

## How it works

```
prisma/schema.prisma          ← /// @sensitivity:<tier> on every field
        │ prisma generate
        ▼
src/security/generated/       ← classifications.ts (don't edit by hand)
        │ imported by
        ▼
src/security/registry.ts      ← role × token-grant matrix per endpoint
        │ enforced by
        ▼
src/security/handler.ts       ← every route wraps its logic in handler()
                                — only legal way to ship a response
```

Plus:

- **`scripts/check-route-coverage.ts`** (CI lint) — fails the build on a new unregistered route (older ones are frozen in `scripts/legacy-authz-routes.txt`), direct `NextResponse.json` in migrated routes, or a third-party host named outside the files listed in `src/security/egressAllowlist.ts`.
- **`tests/security/policy.contract.integration.test.ts`** — calls registered JSON route handlers in-process, against a real database, as a test persona for each role in the route's view. It asserts that a successful response carries no undeclared field and no tier the view cannot grant. It skips much of the registry; see [what this layer does not cover](#what-this-layer-does-not-cover-yet).
- **`.github/CODEOWNERS`** — every file above requires maintainer approval to change.

## The token model

Schema annotations classify *data*. Registry views grant *access* in the form of permission tokens.

**Tier** (intrinsic to the field — pure data classification):

| Tier | Meaning |
|---|---|
| `public` | Anyone can see it (Person.name, Program prices, public roles) |
| `member` | Signed-in members can see it, anonymous and kiosk views cannot (`ToolStatus.level`, `HouseholdPage.boardReplyTo`) |
| `pii` | Contact identity (email, phone, googleId) |
| `personal` | Intimate data (date of birth, emergency contacts, visit times) |
| `internal` | Role, process and audit metadata (sysadmin flag, lastBackgroundCheck, audit logs), and a household's home address |
| `hardship` | Whether a person or household asked for, holds, was granted or was refused help with a fee: a payment plan, a scholarship, a comp. Granted only to Board and finance views, and to a family on its own rows |
| `finance` | Text only finance may read, such as a QuickBooks fault's own words. Granted only as `everyones:finance`, only to an `isFinance` view entry of a JSON route, and never to a file route or an outbound surface; registration refuses any other grant |
| `secret` | Cryptographic — never returned to any client (oauth tokens) |

**Scope** (per-row, computed by the handler for each row in the response):

| Scope | Reads as |
|---|---|
| `everyones` | "everyone's …" — no relationship check (broad grant). A row-scoped model whose row lacks its scope key fails closed and does not hold it |
| `their_own` | "their own …" — row owner is the caller |
| `their_households` | "their households' …" — caller and row owner share a household |
| `led_households` | "their led households' …" — caller is a **lead** of the row owner's household. Strictly narrower than `their_households`: a non-lead member of the same household does not hold it. Use it where acting for another member is the capability, not merely sharing a home |
| `their_program_participants` | "their program participants' …" — caller leads/coreVols a program containing the row owner |
| `their_program_households` | "their program households' …" — caller leads/coreVols a program a member of the row's household is enrolled in; on Person, only household-lead rows |
| `their_administered_participants` | "their administered participants' …" — caller is a program administrator (`ProgramAdministrator`) of a program containing the row owner, or of the row's program. Separate from `their_program_participants`, so an administrator holds no leader or core-volunteer grant |
| `their_administered_households` | "their administered households' …" — on Person, a household lead of a participant in a program the caller administers |
| `their_led_program_staff` | "their led program's staff …" — on ProgramStaffCheck only, the caller leads the run the row belongs to. A run's core volunteers and administrators do not hold it |
| `keyholders` | "keyholders' …" — caller is a keyholder; no relationship to the row is checked |
| `all_current_visitors` | "all current visitors' …" — keyholder view of people currently in the building |

**Token grammar:**
- `'public'` — bare. Public-tier fields, no row gate.
- `'<scope>:<tier>'` — `tier ∈ {pii, personal, internal, hardship, finance}`. Grant applies on rows where the caller holds `<scope>`.
- `'member'` — bare. Member-tier fields (`ToolStatus.level`, `HouseholdPage.boardReplyTo`), no row gate. Signed-in views hold it; anonymous and kiosk views do not.
- `'roster'` — bare. The view receives the rows of the route's `rosterModels`: rows whose every field is public but whose existence says who is enrolled. A view without it gets none of those rows (a relation key is left out, a top-level key is empty); counts stay. Registration refuses the token without `rosterModels`, `rosterModels` with no view holding the token, and the token on a file route.
- `'secret'` — never appears in any view (type error at registration).

**Field visibility per row:** a field is exposed iff one of:
1. `field.tier === 'public'` AND view contains `'public'`.
2. `field.tier === 'member'` AND view contains `'member'`.
3. View contains `'<scope>:<field.tier>'` for some `<scope>` the caller holds on this row, `everyones` included.

A `secret` field is never exposed.

## Contributor cheatsheet

### Adding a new route

1. Create `src/app/api/your-route/route.ts`:

    ```ts
    import { handler, notFound } from '@/security/handler';
    import prisma from '@/lib/prisma';

    export const GET = handler('GET /api/your-route', async ({ auth }) => {
        const data = await prisma.someModel.findMany();
        return { SomeModel: data };
    });
    ```

2. Register it in `src/security/registry.ts` (this PR will trip CODEOWNERS — that's expected):

    ```ts
    defineRoute({
        endpoint: 'GET /api/your-route',
        authorize: 'authenticated',
        envelope: 'data',
        orderedView: [
            ['sysadmin',      ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public']],
            ['authenticated', ['their_own:pii', 'their_own:personal', 'public']],
            ['anyone',        ['public']],
        ],
    });
    ```

3. Add the endpoint key to `checkin-app/scripts/migrated-routes.txt`.

4. Open the PR. CI will:
    - Run `prisma generate` and assert no diff in `src/security/generated/`.
    - Run the route-coverage lint.
    - Run the contract test (`tests/security/policy.contract.integration.test.ts`) with the other integration tests.
    - Run the existing suite.

### Adding a new field to a model

1. Add the field in `prisma/schema.prisma` with a `/// @sensitivity:<tier>` comment above it.
2. Run `npx prisma generate` and commit the regenerated `src/security/generated/classifications.ts`.
3. If the field should be exposed: nothing else to do unless its tier isn't already covered. Every existing view that grants `*:<that-tier>` will now expose it automatically. A schema tier change is the policy change; maintainer reviews under CODEOWNERS.
4. If the field is a finance amount actually charged, paid, given or moved, or names a person or company tied to money, add `/// @financeMark` beside its `@sensitivity`. A synthetic view model lists its marked fields in its file's `marks` export. A GET response that carries a marked field on a row that is not the viewer's own writes a finance view log row; nothing on the route needs flagging. What carries the mark:
    - every amount actually charged, paid, given or moved, with any discount, waiver, scholarship amount, processor or platform fee, and the discount codes a buyer used;
    - the people and companies tied to money: a submitter, the person reimbursed, an expense's vendor (a receipt's `retailer` included), a donor's name and comment text, a company that gave or matched, a Shopify buyer, and a mailed receipt's sender;
    - payment-plan and scholarship requests and their outcomes, membership plans included, though they carry no amount;
    - stored files (a receipt image, a mail item's file, a donation upload) and stored text that copies amounts or names (received payloads, a stored receipt, change-history values).

    Not marked: book prices, fee schedules and thresholds (policy, not a price paid), the ids and names of those who approved, reviewed or comped a record, a picker's list of candidate people, and a catalog item's `retailer`.

### Declaring a finance view's records

By default a logged row names its own model and `id`. Where that is wrong (a view model, a pointer to another record, a composite id, an id in the path or nested), declare `financeView.records` on the route; `financeView.query` lists the query parameters that pick the screen. Registration refuses a route that can send a marked field on top-level rows with no `id` and no declaration, a declared field that is not classified, a model that is neither classified nor an outside name (`QuickBooks.Transaction`, `Benevity.Disbursement`), and an id that a role able to see a marked field cannot see. A page whose panels should fold into one log entry goes in `src/security/pageViewFolds.ts`.

The browser tags every same-origin `/api` call with a page-view id and the page's path (`src/lib/pageViewTagging.ts`, installed by `src/instrumentation-client.ts`), minting a new id whenever the URL's path or query changes. The server merges one person's tagged calls into one entry for 30 seconds, under one path, and only from routes the page's `pageViewFolds.ts` list names. A call that fails any of those limits, or carries no tag, writes a row of its own. The tag comes from the browser, so a false one can cost an entry its page name or its timing, never which records were seen.

### Sending data to a third party

Use `outboundCall` from `@/security/outbound`:

```ts
// e.g. src/lib/shopify/products.ts (illustrative)
import { outboundCall } from '@/security/outbound';
export async function createShopifyOrder(person, program) {
    return outboundCall('shopify.order.create',
        { Person: person, Program: program },
        async (stripped) => fetch(...));
}
```

Register the surface in `src/security/registry.ts` with the tier list you actually need on the wire — anything else (and `secret` regardless) is stripped before `fetch` ever sees it.

A surface is enforced only where its caller goes through `outboundCall`, and its registry entry says so. Many existing callers, in the app as well as the packages, still build their request and call `fetch` or an SDK directly; for those, the entry's tiers are not applied at runtime. Check an entry's comment before relying on its tiers.

```ts
defineOutbound({
    surface: 'shopify.order.create',
    tiers: ['public'], // Only public fields leave to Shopify.
});
```

A library in `packages/*` or a Lambda in a root-level `*-function` dir cannot call `outboundCall`, so its surface is registered and its caller is confined instead: add the `defineOutbound` entry (comment names the file, the host and what data leaves), and map the file (path from the repo root) to that surface in `PACKAGE_EGRESS_FILES` in `src/security/egressAllowlist.ts`. The lint fails on any non-loopback URL literal, named third-party host or listed API SDK in `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs` source there outside those files (tests, fixtures and generated code excluded), and on a mapped surface with no `defineOutbound` entry. An SDK hides its host, so a new one goes into `THIRD_PARTY_SDK_RE` in the same PR as its surface. AWS SDK clients are not listed: they reach only AWS, where the code runs.

An unenforced surface, in a package or in the app, is an inventory, not a guarantee. Nothing strips its payload by tier, so its `defineOutbound` tiers record what the code sends today; re-tiering the entry changes nothing on the wire, and adding a field to its payload changes no test or stripper. Review such a payload change against its entry's comment. The lint also cannot see a host built from config, and an OAuth scope named in a comment (Gmail's `gmail.readonly`) is not checked at runtime. The allowlists and patterns live in `src/security/egressAllowlist.ts`, which is in the security boundary set: widening one ships in its own PR.

### Serving a stored file

Files are not JSON. A stored file (a receipt image, a PDF) leaves only through a **file route**: `defineFileRoute` in the registry plus `fileHandler` in the route, never `handler()`.

```ts
// registry/<lib>.ts
defineFileRoute({
    endpoint: 'GET /api/things/[id]/file',
    authorize: 'authenticated',             // never 'public' or 'kiosk'
    orderedView: [['authenticated', ['their_own:pii']]],
    file: { model: 'Thing', field: 'fileBlob' },
});

// src/app/api/things/[id]/file/route.ts
export const GET = fileHandler('GET /api/things/[id]/file', async ({ params }) => {
    const row = await prisma.thing.findUnique({
        where: { id: Number(params.id) },
        select: { fileBlob: true, mimeType: true, personId: true }, // + the row's scope keys
    });
    if (!row) throw notFound();
    return { row, contentType: row.mimeType as FileContentType, filename: 'receipt.pdf' };
});
```

- **Same gates as `handler()`.** Authenticate, `authorize`, pick the first matching `orderedView` role, then a per-row check: the view must cover the served field's tier on this row (`fieldVisible` + `scopesHeld`), else 404. The row must carry the fields its scope bindings read.
- **Identified callers only.** Unauthenticated, kiosk, and id-less sessions (no integer `user.id`) get 401.
- **File-only.** A field named by a file route is dropped by the JSON stripper on every route; `src/security/__tests__/file-route.test.ts` sweeps every registered JSON route's views to prove it. A `secret` field cannot be served at all.
- **Headers are fixed per content type** (owner-approved allowlist; any other type is a 500). Every response carries `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`.

| Content type | `Content-Disposition` | `Content-Security-Policy` |
|---|---|---|
| `image/jpeg`, `image/png`, `image/gif`, `image/webp` | `inline` | `sandbox` |
| `application/pdf` | `inline` | none (Chrome's PDF viewer refuses a sandboxed document) |
| `text/plain` (sent as `; charset=utf-8`) | `attachment` | none |

The file route is registered and migrated like any route: the route-coverage lint counts `defineFileRoute` entries, and the endpoint goes in `checkin-app/scripts/migrated-routes.txt`. When the served field carries `/// @financeMark` and the row is not the caller's own, the handler records the view in the finance view log, and a failed write is an opaque 500. The handler does not check magic bytes or stream from storage; those are the route's job (see `docs/architecture/RECEIPT.md`, "File storage").

### Comparing secrets

Compare a signature, HMAC, token or secret only through `constantTimeEqual` in `src/lib/signatureCompare.ts`. It hashes both sides with SHA-256 and passes the digests to `crypto.timingSafeEqual`, so the time a comparison takes reveals neither where the inputs differ nor how long the secret is. Never compare one with `===` or `!==`, which stop at the first differing character, and never check lengths before comparing, which tells a caller the secret's length. Two empty strings compare equal, so a caller whose secret may be unset refuses that case before it compares.

## What this layer does NOT cover (yet)

- **Error responses & logs.** The handler returns opaque `Internal Server Error` 500s, but a richer per-route policy (`errorDetail: 'admin-only'`) is future work. Each opaque 500 that `handler()` or `fileHandler()` answers, including the ones for a finance view that can't be recorded and for a throw in sign-in, the caller context, the admission gate or the stripper, writes one `ErrorLog` row under the request's method and path, without the query string (`src/security/serverError.ts`). An `ApiResponseError` renders as `{ error }`, plus `code` and `fields` when its thrower passed them; nothing derives a code from any other error. `fields` holds the names of refused inputs, never their submitted values. An error body skips the stripper, so its thrower answers for what it holds. A log line carries metadata only: a masked recipient, a subject, ids and a status. It never carries an email or message body, a sign-in or magic link, or a person's details, because console output and log rows reach readers the data's tier does not admit.
- **AuditLog content.** `oldData`/`newData` JSON blobs can carry any field — they're written before this layer sees them.
- **Server Components.** All pages are currently `"use client"` and hit `/api/`, so the registry covers everything. A future Server Component reading Prisma directly needs to register too.
- **Per-row scope correctness in the generic contract test.** `policy.contract.integration.test.ts` checks that each field it sees has a tier the view can grant, but not that the caller holds the scope on that row. Route-specific tests in `src/security/__tests__/` (e.g. `visit-program-scope.test.ts`) cover scopes.
- **Most of the registry in the generic contract test.** It passes without asserting anything when the role has no persona (`isFinance`, `isInventoryManager` and the program and household roles, for example), when the route belongs to a library in `libraries.json`, when the call returns 400 or higher, or when the body is an array or matches no single model. It sends no request body or query string, uses `1` for every path parameter, and does not drive file routes. `tests/security/registryAuthz.integration.test.ts` checks who each JSON route admits, library routes excepted, not which fields come back.
- **Inbound webhook signature verification.** Already handled at `src/app/api/webhooks/shopify/route.ts`.

## Accepted risks

### Page navigation can admit a revoked staging exception

Accepted 2026-07-21. After a sysadmin revokes someone's staging exception (`canAccessStaging`), their browser can keep opening ops-stg pages for up to 8 hours after its session cookie was last refreshed. That can run past 8 hours from sign-in, because each refresh gives the cookie a new 8-hour lifetime.

This happens because the middleware gates pages by decoding the cookie, which holds the claims from the last refresh, and never consults the database. API routes do not share this window for the exception: they rebuild the session from the database on every request, so the revocation applies to the next API call. A page that opens during the window therefore has its data calls refused.

### Lost org standing keeps API access on ops-stg

Acceptance confirmed by the owner 2026-10-30. Someone admitted to ops-stg as a verified org member (`hd`, `emailVerified`) keeps that admission after losing org standing at Google, on API routes as well as pages.

Both claims are written to the token only at sign-in or at a dev persona mint, and the rebuild on each API request does not refresh them. API access therefore lasts until the session ends, at most 8 hours from sign-in. Page access lasts until the cookie's own expiry, which the refreshes described above can push past that point.

### ErrorLog rows keep stack traces

`logBackendError` (`src/lib/logger.ts`) stores the thrown error's `Error.stack` in the `ErrorLog` table, beside its route, message and context. Every `ErrorLog` field is `internal` tier, and the only route that reads the table is `GET /api/system-status/errors`, a `handler()` route whose registry entry admits sysadmin and board alone. Their System Status page is the operators' main diagnostic surface, because the volunteers who run the app don't have day-to-day access to CloudWatch, where production console output goes. Removing the stack would blank that page's diagnostics while protecting nothing from an attacker: a caller who already holds a sysadmin or board session can see far more than file paths.

Reopen this if a stack becomes readable below the sysadmin and board gate, if any `ErrorLog` field is re-tiered out of `internal`, or if a stack appears in any response other than that route's.

## What to do if you hit a wall

You found a case the policy doesn't fit cleanly. Don't disable it — open an issue or message a maintainer. The cost of refining the framework is small; the cost of routing around it is the next #129.
