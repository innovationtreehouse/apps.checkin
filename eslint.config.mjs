import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import money from "./scripts/eslint-plugin-money.mjs";
import time from "./scripts/eslint-plugin-time.mjs";

// Bare error logs regress silently: console.error(err) and .catch(console.error)
// emit a stack with no stable context prefix, so grepping prod logs for a
// failure site turns up nothing. Require a literal prefix string —
// console.error("Failed to X:", err) passes. Shared so the api-routes block
// (which replaces, not merges, this rule for its files) stays a superset.
const bareConsoleErrorRules = [
  {
    selector:
      "CallExpression[callee.object.name='console'][callee.property.name='error'][arguments.length=1][arguments.0.type='Identifier']",
    message:
      'Do not log a bare error — add a stable context prefix: console.error("Failed to X:", err).',
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'][arguments.0.object.name='console'][arguments.0.property.name='error']",
    message:
      'Do not pass console.error as a handler — wrap it: .catch((err) => console.error("Failed to X:", err)).',
  },
];

// Every deployed instance — prod, cloud-dev, ops-stg — runs the same production
// image, so NODE_ENV is 'production' everywhere and cannot tell them apart.
// CHECKIN_ENV is the only fuse. Shared for the same replace-not-merge reason as
// bareConsoleErrorRules.
const nodeEnvRules = [
  {
    selector:
      "MemberExpression[object.object.name='process'][object.property.name='env'][property.name='NODE_ENV']",
    message:
      "Environment branches gate on config.checkinEnv(), never NODE_ENV — every deployed instance runs the same production image. (Test-harness plumbing in src/lib/prisma.ts is the only exception.)",
  },
];

// The lifecycle modules are imported by client components, so a Prisma VALUE
// reaching them drags the generated client into a page bundle. Types are erased
// at build, so `import type` stays legal. The regex covers the `@/` alias, any
// relative path to the same directory, and `@prisma/client` for the shared package.
const noPrismaValueImport = [
  {
    regex: "(^@/|/)generated/prisma(/|$)|^@prisma/client(/|$)",
    message:
      "Client-safe module: use `import type` for Prisma — a value import pulls the Prisma client into the page bundle.",
    allowTypeImports: true,
  },
];

// The fixture client writes columns only a state machine may write, so only tests
// and the dev seed import it. The regex covers the `@/` alias and relative paths.
const fixtureClientImport = [
  {
    regex: "(^|/)dev/fixtureClient$",
    message: "Only tests and the dev seed write fixtures through lib/dev/fixtureClient; app code writes through @/lib/prisma.",
  },
];

// One reviewer's background-check rejection is the Board's and the reviewers' to know
// until it is decided, so only the files listed below read rejections. Types stay
// importable. The regex covers the `@/` alias and relative paths.
const checkRejectionsImport = [
  {
    regex: "(^|/)checkRejections(\\.js)?$",
    message:
      "Only the files listed in eslint.config.mjs read background-check rejections. Ask by the check date alone: checkDateValid with checkValidFor, checkValidForApplication or checkValidForLiveYear (lib/membership/checkStanding), or peopleLackingCurrentCheck (lib/membership/positionCheck).",
    allowTypeImports: true,
  },
];

// Files that read rejections, one reason each.
const checkRejectionsReaders = [
  // Board's applications list: shows each review's decisions.
  "checkin-app/src/app/api/membership-ops/applications/route.ts",
  // Board's household page: says when a rejection counts against someone in it.
  "checkin-app/src/app/api/membership-ops/households/route.ts",
  // Refuses to close a review whose rejection closing would erase.
  "checkin-app/src/lib/membership/archive.ts",
  // Works out the stored check gate of an application.
  "checkin-app/src/lib/membership/checkGate.ts",
  // Board's compliance report.
  "checkin-app/src/lib/membership/compliance/households.ts",
  "checkin-app/src/lib/membership/compliance/people.ts",
  // Keeps a denied household's rejected reviews open.
  "checkin-app/src/lib/membership/denial.ts",
  // Decides whether a payment activates the household.
  "checkin-app/src/lib/membership/payment.ts",
  // Decides whether a revoked household may be reactivated.
  "checkin-app/src/lib/membership/reactivate.ts",
  // The review itself: decisions, resets and closing.
  "checkin-app/src/lib/membership/review.ts",
  // Moves an application when its people's reviews change.
  "checkin-app/src/lib/membership/settleHouseholdBg.ts",
  // Refuses a merge that would lose or move a rejection.
  "checkin-app/src/lib/person/merge/execute.ts",
  // Decides who may be named a program's leader or administrator.
  "checkin-app/src/lib/programs/leaderEligibility.ts",
];

// A page's role gate comes from its nav section module, so the page and the nav
// cannot drift. An empty list is the plain sign-in gate.
const literalRoleGateRules = [
  {
    selector: "CallExpression[callee.name='useRequireRole'] > ArrayExpression[elements.length>0]",
    message: "Pass the role constant exported by the page's nav section (lib/nav/sections), not a literal list.",
  },
];

// Pages tell a person what happened through the kit's showSuccess / showWarning /
// showError, so every message looks and behaves the same.
const rawNotificationImport = [
  {
    name: "@mantine/notifications",
    message: "Use showSuccess, showWarning or showError from @checkin/component-ui.",
  },
];

// A route file pulls server code with it, so shared types live in src/types or a lib module. The
// regex covers the `@/` alias and relative paths.
const routeFileImport = [
  {
    regex: "(^@/app/|/app/|^(\\.\\.?/)+)api/(.*/)?route(\\.[jt]sx?)?$",
    message: "Do not import an API route file outside src/app/api — move the shared type or helper to src/types or src/lib.",
  },
];

// Client code reads through useLoad and writes through api(), so a write re-reads
// every load on screen and a failure arrives as the route's words. The app and the
// packages bind those two in different places, so each names its own in the message.
const rawFetchRules = (message) => ({
  "no-restricted-globals": ["error", { name: "fetch", message }],
  "no-restricted-properties": [
    "error",
    ...["window", "globalThis", "self"].map((object) => ({ object, property: "fetch", message })),
  ],
});

// Files that still call fetch, one reason each.
const rawFetchExemptions = [
  // Reads the payments and sync status on load; only the sync-run lookup, billed per wake, runs from a button.
  "checkin-app/src/app/finance-ops/payments/page.tsx",
  // Billed diagnostics behind buttons, public GitHub calls outside the app's routes, and a Retry whose refusal body HttpError cannot hold.
  "checkin-app/src/components/admin/SystemHealthPanels.tsx",
  // Its read wakes the database on purpose, on its own schedule.
  "checkin-app/src/components/DbWakeNotice.tsx",
  // It re-checks on every path change, which useLoad's dedupe would skip.
  "checkin-app/src/components/OnboardingGate.tsx",
  // A 409 refusal carries the matching people, which HttpError cannot hold.
  "checkin-app/src/app/membership-ops/volunteer-memberships/page.tsx",
  // The kit's own request function, which api() and useLoad call.
  "packages/component-ui/src/http.ts",
  // Shows a text file's body; api() and useLoad read only JSON.
  "packages/receipt/src/components/ReceiptFile.tsx",
];

// A rules file decides from the values it is handed; its caller reads the database, settings and clock.
const rulesImports = [
  {
    regex: "(^|/)(db|db-client|db/client|prisma|logger|config|settings|settingsService|appSettings|outbox|emailOutbox)(\\.js)?$",
    message: "A rules file takes loaded rows and settings, and logs and sends nothing.",
  },
  {
    // The generated client's enums and types stay importable.
    regex: "(^|/)generated/[^/]*prisma/client(\\.js)?$|^@prisma/client$|^@checkin/s-ingest-core/client$",
    importNames: ["PrismaClient"],
    message: "A rules file takes loaded rows; its caller reads the database.",
  },
];
const rulesSyntax = [
  {
    selector: ":function[async=true], AwaitExpression, ForOfStatement[await=true], ImportExpression",
    message: "A rules file is synchronous; its caller does the waiting.",
  },
  {
    selector:
      "NewExpression[callee.name='Date'][arguments.length=0], CallExpression[callee.name='Date'], MemberExpression[object.name='Date'][property.name='now']",
    message: "Take today or now as a parameter.",
  },
];
const rulesGlobals = [
  "process", "console", "fetch", "performance", "globalThis",
  "setTimeout", "setInterval", "setImmediate", "queueMicrotask",
].map((name) => ({ name, message: "A rules file reads nothing but its arguments." }));

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next. Globs are **-prefixed so
  // they match in the workspace layout whether eslint runs from the repo root
  // or inside checkin-app/ (build output is checkin-app/.next).
  globalIgnores([
    // Default ignores of eslint-config-next:
    "**/.next/**",
    "**/out/**",
    "**/build/**",
    "**/next-env.d.ts",
    // Generated Prisma client — emitted by `prisma generate`, never linted.
    "**/src/generated/**",
    // Package/function build output (tsc/esbuild) and test coverage reports.
    "**/dist/**",
    "**/coverage/**",
  ]),
  // A rest sibling (`const { id: _id, ...rest } = row`) is how an object omits keys.
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...bareConsoleErrorRules,
        ...nodeEnvRules,
        ...literalRoleGateRules,
      ],
    },
  },
  // The no-restricted-imports blocks below replace this rule for their files, so each restates it.
  {
    files: ["**/*.{ts,tsx,js,jsx,mjs,cjs}"],
    ignores: [
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
      "checkin-app/{e2e,flow-tests,kiosk-flow,shopify-live,test,tests,test-support}/**",
    ],
    rules: {
      "no-restricted-imports": ["error", { patterns: routeFileImport }],
    },
  },
  {
    // The root layout mounts the Notifications provider; tests render it to read messages.
    files: ["checkin-app/src/**/*.{ts,tsx}"],
    ignores: [
      "checkin-app/src/app/layout.tsx",
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": ["error", { paths: rawNotificationImport, patterns: routeFileImport }],
    },
  },
  {
    // Routes import from each other.
    files: ["checkin-app/src/app/api/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { paths: rawNotificationImport }],
    },
  },
  {
    // A day, an hour or a wall-clock time comes from lib/time.ts, which names the zone;
    // no other code reads the zone the process runs in. Hits that predate the rule are
    // counted in scripts/time-baseline.json, whose entries only shrink. See
    // docs/conventions.md, "A day is not a moment".
    files: ["checkin-app/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}", "checkin-app/src/lib/time.ts"],
    plugins: { time },
    rules: { "time/no-server-zone": ["error", { baseline: "scripts/time-baseline.json" }] },
  },
  {
    // Only @checkin/money converts between dollars and cents. Hits that stay are counted in
    // scripts/money-baseline.json, whose entries only shrink. See docs/conventions.md,
    // "Money is converted in one place".
    files: [
      "checkin-app/src/**/*.{ts,tsx}",
      "checkin-app/e2e/**/*.{ts,tsx}",
      "packages/*/src/**/*.{ts,tsx}",
      "packages/*/scripts/**/*.{ts,tsx,mjs}",
    ],
    ignores: ["packages/money/**", "**/__tests__/**", "**/*.test.{ts,tsx}"],
    plugins: { money },
    rules: { "money/no-hand-conversion": ["error", { baseline: "scripts/money-baseline.json" }] },
  },
  {
    // dangerouslySetInnerHTML skips React's escaping, so app and package code never render raw HTML.
    files: ["checkin-app/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
    rules: { "react/no-danger": "error" },
  },
  {
    // The kit wraps @mantine/notifications for every package page.
    files: ["packages/*/src/**/*.{ts,tsx}"],
    ignores: ["packages/component-ui/**", "**/__tests__/**", "**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { paths: rawNotificationImport, patterns: routeFileImport }],
    },
  },
  {
    files: [
      "checkin-app/src/app/**/*.{ts,tsx}",
      "checkin-app/src/components/**/*.{ts,tsx}",
      "checkin-app/src/hooks/**/*.{ts,tsx}",
    ],
    ignores: [
      "checkin-app/src/app/api/**",
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
      ...rawFetchExemptions,
    ],
    rules: rawFetchRules("Use api() or useLoad from @/lib/api."),
  },
  {
    // A package's client code. Its server code (lib, services, routes) calls outside services with fetch.
    files: ["packages/*/src/{pages,components,hooks}/**/*.{ts,tsx}", "packages/component-ui/src/**/*.{ts,tsx}"],
    ignores: ["**/__tests__/**", "**/*.test.{ts,tsx}", ...rawFetchExemptions],
    rules: rawFetchRules("Use the package's api() or useLoad, bound with createClient from @checkin/component-ui."),
  },
  // API routes must log through @/lib/logger (console sink + logBackendError),
  // not raw console. Scoped to server routes only — client code can't use the
  // prisma-backed sink. Broadening to all of src is a follow-up.
  {
    files: ["**/src/app/api/**/*.ts"],
    rules: { "no-console": "warn" },
  },
  {
    files: ["checkin-app/**/*.{ts,tsx}"],
    ignores: [
      "**/__tests__/**",
      "**/*.test.{ts,tsx}",
      "checkin-app/tests/**",
      "checkin-app/src/lib/dev/**",
      "checkin-app/prisma/seed.ts",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [...fixtureClientImport, ...checkRejectionsImport] }],
    },
  },
  {
    files: checkRejectionsReaders,
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: fixtureClientImport }],
    },
  },
  {
    // Lifecycle definitions are shared server/client, so they stay Prisma-free at
    // runtime. Tests are excluded: they are not the client bundle and may value-
    // import the generated enum (see lifecycle/enumParity.ts). Flat config
    // replaces a same-named rule, so this block re-spreads the fixture-client pattern.
    files: [
      "**/src/lib/lifecycle/**/*.ts",
      "**/packages/lifecycle/src/**/*.ts",
      "**/src/lib/membership/lifecycle.ts",
      "**/src/lib/programs/enrollmentState.ts",
      "**/src/lib/programs/priceEdit.ts",
      "**/src/lib/programs/reservationRules.ts",
    ],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [...noPrismaValueImport, ...fixtureClientImport, ...checkRejectionsImport] },
      ],
    },
  },
  {
    // P3-1: error responses must go through apiError() (@/lib/api-response) so the
    // { error, details? } shape stays uniform. Bans re-growing a raw
    // NextResponse.json({ error }) / ({ error, details }) in the route surface.
    // Multi-key error bodies (e.g. { error, code }, { error, requiresOverride })
    // are intentional richer contracts and are NOT flagged.
    //
    // Flat config replaces (does not merge) a same-named rule, and api files
    // also match the src-wide block above, so this array carries the shared
    // bare-console-error rules too — otherwise this block would silence them.
    files: ["**/src/app/api/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='NextResponse'][callee.property.name='json'] > ObjectExpression:has(Property[key.name='error']):not(:has(Property[key.name!='error'][key.name!='details']))",
          message:
            "Return errors via apiError(message, status[, details]) from @/lib/api-response, not a raw NextResponse.json({ error }).",
        },
        ...bareConsoleErrorRules,
        ...nodeEnvRules,
      ],
    },
  },
  {
    // Flat config replaces a same-named rule, so each list restates what the blocks above set for these files.
    files: ["checkin-app/src/lib/**/rules/**/*.ts", "packages/*/src/**/rules/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", { patterns: [...rulesImports, ...fixtureClientImport, ...checkRejectionsImport] }],
      "no-restricted-syntax": [
        "error",
        ...rulesSyntax,
        ...bareConsoleErrorRules,
        ...nodeEnvRules,
        ...literalRoleGateRules,
      ],
      "no-restricted-globals": ["error", ...rulesGlobals],
    },
  },
  {
    // The app's screens import its rules files, so those and the lifecycle ones also stay free of Prisma values.
    files: ["checkin-app/src/lib/**/rules/**/*.ts", "packages/lifecycle/src/**/rules/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [...rulesImports, ...noPrismaValueImport, ...fixtureClientImport, ...checkRejectionsImport] },
      ],
    },
  },
  // NODE_ENV exemptions. prisma.ts reads it as test-harness/dev-server plumbing
  // (pool sizing, adapter disposal, the dev global), not as an environment fuse;
  // tests set and read it to exercise both builds. Both blocks re-spread the
  // rules they still need, since flat config replaces the array.
  {
    files: ["**/src/lib/prisma.ts"],
    rules: { "no-restricted-syntax": ["error", ...bareConsoleErrorRules] },
  },
  {
    files: ["**/src/**/*.test.{ts,tsx}"],
    rules: { "no-restricted-syntax": ["error", ...bareConsoleErrorRules] },
  },
]);

export default eslintConfig;
