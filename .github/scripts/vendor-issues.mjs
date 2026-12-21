#!/usr/bin/env node
// Files and closes the vendor-check issues, and opens the quarter's manual-checks
// issue, for one vendor-live.yml run, as
// docs/ops/vendor-assumptions.md "Failure path" describes. Issue text is public:
// it carries IDs, the register's sentence, test titles and links, never a
// vendor's response or a failure message.
//
// Env: NEEDS (toJSON(needs) of the report job), REPORTS_DIR (holding
// vendor-report-<vendor>/report.json, and for shopify checkout-report.json), REGISTER, EVENT_NAME, RUN_ID, RUN_URL, HEAD_SHA,
// GH_REPO. Only a scheduled run writes to issues; any other run logs the plan.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LABEL = 'vendor-assumption';
export const VENDOR_BY_PREFIX = { SHOP: 'shopify', QBO: 'quickbooks', GMAIL: 'gmail', GWS: 'workspace' };
// A failing reset check skips the vendor's other tests, so it holds back their No sample issues.
export const RESET_CHECK = { quickbooks: 'QBO-19' };
const TITLE_ID = /^\[([A-Z]+-\d+)\] /;
const FILE_CHECK = /^`[^`/]+`(, `[^`/]+`)*$/;
const CHECKOUT_FILE = /\.shopify-checkout\.ts`/;

export const failingTitle = (id) => `Vendor assumption failing: ${id}`;
export const couldNotRunTitle = (vendor) => `Vendor checks could not run: ${vendor}`;
export const manualTitle = (date) => `Manual vendor checks due ${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
export const vendorOf = (id) => VENDOR_BY_PREFIX[id.split('-')[0]];

/**
 * Register rows: id → { assumption, check, live, checkout, manual }: live when the Check names files,
 * checkout when one is the checkout spec, manual when it is a `manual:` check.
 */
export function parseRegister(markdown) {
    const rows = new Map();
    for (const line of markdown.split('\n')) {
        if (!/^\|\s*[A-Z]+-\d+\s*\|/.test(line)) continue;
        const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
        const check = cells[cells.length - 1];
        rows.set(cells[0], {
            assumption: cells[1],
            check,
            live: FILE_CHECK.test(check),
            checkout: CHECKOUT_FILE.test(check),
            manual: check.startsWith('manual:'),
        });
    }
    return rows;
}

/** The issue unit for the Playwright checkout, which runs inside the shopify job. */
export const CHECKOUT = 'shopify-checkout';

/** id → { failed: titles[], passed: titles[] } from a jest or vitest JSON report. */
export function resultsById(report) {
    const out = new Map();
    for (const file of report.testResults ?? []) {
        for (const test of file.assertionResults ?? []) {
            const id = TITLE_ID.exec(test.title)?.[1];
            if (!id || (test.status !== 'passed' && test.status !== 'failed')) continue;
            if (!out.has(id)) out.set(id, { failed: [], passed: [] });
            out.get(id)[test.status].push(test.title);
        }
    }
    return out;
}

/** A Playwright JSON report in the jest shape resultsById reads; null when no test passed or failed. */
export function fromPlaywright(report) {
    const assertionResults = [];
    const walk = (suite) => {
        for (const spec of suite.specs ?? []) {
            for (const t of spec.tests ?? []) {
                const status = { expected: 'passed', unexpected: 'failed' }[t.status];
                if (status) assertionResults.push({ title: spec.title, status });
            }
        }
        for (const child of suite.suites ?? []) walk(child);
    };
    for (const suite of report?.suites ?? []) walk(suite);
    return assertionResults.length ? { testResults: [{ assertionResults }] } : null;
}

/**
 * One vendor's report from its runner reports: the checkout's results join the
 * shopify suite's, and `checkout` is null when the checkout could not run.
 */
export function mergeReports(report, checkoutReport) {
    const checkout = fromPlaywright(checkoutReport);
    if (!report || !checkout) return { report, checkout };
    return { report: { testResults: [...(report.testResults ?? []), ...checkout.testResults] }, checkout };
}

/**
 * The issue actions for one run. `vendors` maps vendor → { result, report,
 * previous: [report|null, report|null], checkoutRan? }; `open` maps open issue
 * title → number. checkoutRan false holds back No sample for the checkout's IDs,
 * which its own could-not-run already covers.
 * Each action is { kind: 'comment'|'create'|'close', title, body }.
 */
export function plan({ register, vendors, open, run }) {
    const actions = [];
    const where = `Run: ${run.url}\nCommit: \`${run.sha}\``;
    const touch = (title, body) =>
        actions.push({ kind: open.has(title) ? 'comment' : 'create', title, body });
    const resolve = (title, body) => {
        if (open.has(title)) actions.push({ kind: 'close', title, body });
    };

    for (const [vendor, { result, report, previous, checkoutRan = true }] of Object.entries(vendors)) {
        const ownIds = [...register.keys()].filter((id) => vendorOf(id) === vendor);

        if (result === 'skipped') {
            const body = `Vendor checks disabled for ${vendor}; closing until a run reports again.\n\n${where}`;
            for (const id of ownIds) resolve(failingTitle(id), body);
            resolve(couldNotRunTitle(vendor), body);
            continue;
        }
        if (!report) {
            touch(
                couldNotRunTitle(vendor),
                `The ${vendor} checks ended (${result}) before the runner wrote a report: a guard refused, ` +
                    `credentials failed, a checkout met a bot challenge, or the job broke earlier. See the run's log.\n\n${where}`,
            );
            continue;
        }
        resolve(couldNotRunTitle(vendor), `The ${vendor} checks report again.\n\n${where}`);

        const now = resultsById(report);
        const reset = Boolean(now.get(RESET_CHECK[vendor])?.failed.length);
        const before = previous.map((r) => (r ? resultsById(r) : null));
        for (const id of ownIds) {
            const { assumption, live, checkout } = register.get(id);
            const res = now.get(id);
            const head = `**${id}**: ${assumption}`;
            if (res?.failed.length) {
                const titles = res.failed.map((t) => `- ${t}`).join('\n');
                touch(failingTitle(id), `${head}\n\nFailing tests:\n${titles}\n\n${where}`);
            } else if (res) {
                resolve(failingTitle(id), `The ${id} check passes again.\n\n${where}`);
            } else if (live && !reset && !(checkout && !checkoutRan) && before.length === 2 && before.every((b) => b && !b.has(id))) {
                touch(
                    failingTitle(id),
                    `${head}\n\nNo sample: no test carrying ${id} passed or failed in this run or the two before it.\n\n${where}`,
                );
            }
        }
    }
    return actions;
}

/** The quarter's manual-checks issue, listing every `manual:` row; null when the register has none or `exists`. */
export function manualReminder({ register, date, exists }) {
    const rows = [...register].filter(([, row]) => row.manual);
    if (exists || !rows.length) return null;
    const list = rows.map(([id, { assumption, check }]) => `- [ ] **${id}**: ${assumption} (${check})`).join('\n');
    return {
        kind: 'create',
        title: manualTitle(date),
        body: `These register rows are checked by hand. Check each, record the result in docs/ops/vendor-assumptions.md, then close this issue.\n\n${list}`,
    };
}

const gh = (args, opts = {}) => execFileSync('gh', args, { encoding: 'utf8', ...opts });

function readJson(path) {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

const readReports = (dir) => mergeReports(readJson(join(dir, 'report.json')), readJson(join(dir, 'checkout-report.json')));

/** A vendor's reports from REPORTS_DIR/vendor-report-<vendor>/; throws on a report outside any vendor folder. */
export function vendorReports(reportsDir, vendor) {
    if (existsSync(join(reportsDir, 'report.json'))) {
        throw new Error(`${reportsDir}/report.json has no vendor folder; each artifact must unpack into ${reportsDir}/<name>/`);
    }
    return readReports(join(reportsDir, `vendor-report-${vendor}`));
}

/**
 * The given vendor's reports from the two scheduled runs before this one, and
 * the runs whose report exists but could not be downloaded. A run that uploaded
 * no report gives null; so does one whose download failed, which No sample
 * cannot judge.
 */
export function previousReports(vendor, runId, run = gh) {
    const name = `vendor-report-${vendor}`;
    const runs = JSON.parse(
        run(['api', `repos/{owner}/{repo}/actions/workflows/vendor-live.yml/runs?event=schedule&status=completed&per_page=3`]),
    )
        .workflow_runs.map((r) => String(r.id))
        .filter((id) => id !== String(runId))
        .slice(0, 2);
    const failed = [];
    const reports = runs.map((id) => {
        try {
            const { total_count } = JSON.parse(run(['api', `repos/{owner}/{repo}/actions/runs/${id}/artifacts?name=${name}`]));
            if (!total_count) return null;
            const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'prev-'));
            run(['run', 'download', id, '-n', name, '-D', dir], { stdio: 'pipe' });
            return readReports(dir).report;
        } catch {
            failed.push(id);
            return null;
        }
    });
    return { reports, failed };
}

/** Open issue title → number for every open issue carrying LABEL, across all pages. */
export function openIssues(run = gh) {
    const pages = JSON.parse(
        run(['api', '--paginate', '--slurp', `repos/{owner}/{repo}/issues?state=open&labels=${LABEL}&per_page=100`]),
    );
    return new Map(
        pages
            .flat()
            .filter((i) => !i.pull_request)
            .map((i) => [i.title, i.number]),
    );
}

/** Runs each action, carrying on past a failed one; returns the actions that failed. */
export function applyActions(actions, open, run = gh) {
    const failed = [];
    const attempt = (action, args) => {
        try {
            run(args);
        } catch {
            failed.push(action);
        }
    };
    if (actions.some((a) => a.kind === 'create')) {
        const description = 'A weekly vendor check failed';
        attempt({ kind: 'label', title: LABEL }, ['label', 'create', LABEL, '--color', 'B60205', '--description', description, '--force']);
    }
    for (const a of actions) {
        console.log(`${a.kind}: ${a.title}`);
        if (a.kind === 'create') attempt(a, ['issue', 'create', '--title', a.title, '--label', LABEL, '--body', a.body]);
        if (a.kind === 'comment') attempt(a, ['issue', 'comment', String(open.get(a.title)), '--body', a.body]);
        if (a.kind === 'close') attempt(a, ['issue', 'close', String(open.get(a.title)), '--comment', a.body]);
    }
    return failed;
}

function main() {
    const env = process.env;
    const live = env.EVENT_NAME === 'schedule';
    const register = parseRegister(readFileSync(env.REGISTER, 'utf8'));
    const needs = JSON.parse(env.NEEDS);
    const vendors = {};
    const problems = [];
    for (const [vendor, { result }] of Object.entries(needs)) {
        const { report, checkout } = vendorReports(env.REPORTS_DIR, vendor);
        const previous = report ? previousReports(vendor, env.RUN_ID) : { reports: [], failed: [] };
        for (const id of previous.failed) {
            problems.push(`could not check No sample for ${vendor}: the report of run ${id} failed to download`);
        }
        vendors[vendor] = { result, report, previous: previous.reports, checkoutRan: checkout !== null };
        // A shopify job that wrote no report already opens its own could-not-run.
        if (vendor === 'shopify' && (report || result === 'skipped')) {
            vendors[CHECKOUT] = { result, report: checkout, previous: [] };
        }
    }
    const open = openIssues();
    const actions = plan({ register, vendors, open, run: { url: env.RUN_URL, sha: env.HEAD_SHA } });
    const date = new Date();
    // Any state: a quarter's issue closed once its checks are done must not reopen.
    const exists = JSON.parse(
        gh(['issue', 'list', '--state', 'all', '--label', LABEL, '--search', `"${manualTitle(date)}" in:title`, '--json', 'title']),
    ).some((i) => i.title === manualTitle(date));
    const reminder = manualReminder({ register, date, exists });
    if (reminder) actions.push(reminder);

    if (!live) {
        console.log(`${env.EVENT_NAME} run: issues are left alone. A scheduled run would do:`);
        for (const a of actions) console.log(`- ${a.kind}: ${a.title}`);
    } else {
        for (const a of applyActions(actions, open)) problems.push(`${a.kind} failed: ${a.title}`);
    }
    if (problems.length) {
        for (const p of problems) console.error(`::error::${p}`);
        process.exitCode = 1;
    }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
