// The core areas of checkin-app/src/lib and src/types, and which of them each may import.
// An area imports itself, the areas before it in CORE_AREAS, and packages. It
// never imports a later area, or a file with no area (those belong to the app).
// Type imports count. Test files are not checked.
// core-area-exceptions.json lists the imports that break this rule today, as
// "file > target": count. A new one fails, and so does an entry the code no
// longer matches, so the list only shrinks.
// Run by check-library-boundaries.mjs.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const CORE_AREAS = ['core', 'people', 'mail', 'store', 'payment-ledger', 'membership', 'attendance', 'shop', 'programs', 'payments', 'core-flows'];

// First match wins; null leaves the file with the app. Paths are relative to checkin-app/src.
const RULES = [
  [/^lib\/membership\/intakeResponse\.ts$/, null],
  [/^lib\/lifecycle\/(machineSpecs|generate)\.ts$/, null],
  [/^lib\/(emailNormalize|prismaEmailNormalize)\.ts$/, 'core'],

  [/^lib\/(person\/merge\/|household\/(archiveAction|joinQuestion)\.ts$|outreach\/)/, 'core-flows'],
  [/^lib\/shop\//, 'shop'],

  [/^lib\/(shopify\/(client|products|placeNotice|accessScopes|accountIds|productSlug)\.ts$|shopifyRead\/|shopifyWebhookReceipt\.ts$)/, 'store'],
  [/^lib\/finance\/reconcile\/(exceptions|liveOrder|orderStatus|reasons)\.ts$/, 'payment-ledger'],
  [/^lib\/finance\/(reconcile\/|matchAudit\.ts$|paymentPlanHistory)/, 'payments'],
  [/^lib\/(programs?\/|shopify\/(stock|discounts)\.ts$|programAnnounce\.ts$|programCheckout\.ts$|scholarship)/, 'programs'],

  [/^lib\/(membership\/|trusted-adult\/|emergencyContacts\/notifications\.ts$|(purchaseOutcomeMail|orgMembership|volunteer|changeNotices)\.ts$)/, 'membership'],

  [/^lib\/(attendance|presence\/|visit\/(overlap|significance|scope)|getFull|getKiosk|kiosk-names|kioskSeen|kioskProtocolSeen|supervision|visitTimes|facilityLock|scanProtocol|postEventEmails|notifications\.ts$)/, 'attendance'],

  [/^lib\/(email|dev\/sentMail\.ts$)/, 'mail'],
  [/^lib\/(person\/|household\/|emergencyContacts\/|intake\/|(conflictOfInterest|peopleSearch|address|roles|roleChecks|orgAccount)\.ts$)/, 'people'],

  [/^generated\/prisma\//, 'core'],
  [/^lib\/(lifecycle\/|visit\/filters\.ts$|prisma|db-client|auroraResume|auditActor|auditPayload|lockOrder|appSettings|logger|config\.ts$|time\.ts$|timePeriods|programYear|programAge|phone|lifecycleDriftClasses|staleCache|specTrace|signatureCompare|searchId|corrections|healthCheck|api-response|organizationName|donorLetterOrgName)/, 'core'],
  // auth.ts takes its shape from the augmentation in next-auth.d.ts without importing it, so both are listed.
  [/^types\/(auth|next-auth\.d)\.ts$/, 'core'],
];

const SRC = 'checkin-app/src/';
const EXCEPTIONS = 'scripts/core-area-exceptions.json';
const TEST = /(^|\/)__(tests|mocks)__\/|\.test\.tsx?$/;
// ponytail: regex over the text, not a TS parser, so the check needs no install.
// A computed import() slips; use ts.preProcessFile if that ever matters.
const SPEC = /\b(?:from|import|require)\s*\(?\s*(['"`])((?:@\/|\.)[^'"`]*)\1/g;
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*).*$/gm;

const areaOf = (rel) => RULES.find(([re]) => re.test(rel))?.[1] ?? null;

/** Every import that breaks the area order and is not listed, and every listed one that is gone. */
export function checkCoreAreas(root) {
  const src = join(root, SRC);
  const toRel = (p) => relative(src, p).split(sep).join('/');
  const resolveSpec = (file, spec) => {
    const base = spec.startsWith('@/') ? join(src, spec.slice(2)) : join(dirname(file), spec);
    const hit = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map((ext) => base + ext).find((p) => existsSync(p) && statSync(p).isFile());
    return toRel(hit ?? base); // the generated Prisma client may not exist yet
  };

  const found = {};
  const files = ['lib', 'types'].map((dir) => join(src, dir)).filter((dir) => existsSync(dir))
    .flatMap((dir) => readdirSync(dir, { recursive: true }).map((name) => join(dir, name)));
  for (const file of files) {
    const rel = toRel(file);
    const area = /\.tsx?$/.test(rel) && !TEST.test(rel) ? areaOf(rel) : null;
    if (!area) continue;
    for (const [, , spec] of readFileSync(file, 'utf8').replace(COMMENT_LINE, '').matchAll(SPEC)) {
      const target = resolveSpec(file, spec);
      const to = areaOf(target);
      if (to && CORE_AREAS.indexOf(to) <= CORE_AREAS.indexOf(area)) continue;
      const key = `${SRC}${rel} > ${SRC}${target}`;
      found[key] ??= { count: 0, why: `${area} may not import ${to ?? 'the app'}` };
      found[key].count += 1;
    }
  }

  const listFile = join(root, EXCEPTIONS);
  const allowed = existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')) : {};
  const problems = [];
  for (const key of new Set([...Object.keys(found), ...Object.keys(allowed)])) {
    const now = found[key]?.count ?? 0;
    const max = allowed[key] ?? 0;
    if (now > max) problems.push(`${key} (${found[key].why}: move the shared code to an area both may import, or pass it in from the caller; order in scripts/check-core-areas.mjs)`);
    if (now < max) problems.push(`${key} (${EXCEPTIONS} allows ${max}, the code has ${now}: ${now ? `lower it to ${now}` : 'delete the entry'})`);
  }
  return problems;
}
