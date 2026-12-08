#!/usr/bin/env node
// Files and closes the vendor-check issues for one vendor-live.yml run, as
// docs/ops/vendor-assumptions.md "Failure path" describes. Issue text is public:
// it carries IDs, the register's sentence, test titles and links, never a
// vendor's response or a failure message.
//
// Env: NEEDS (toJSON(needs) of the report job), REPORTS_DIR (holding
// vendor-report-<vendor>/report.json), REGISTER, EVENT_NAME, RUN_ID, RUN_URL, HEAD_SHA,
// GH_REPO. Only a scheduled run writes to issues; any other run logs the plan.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LABEL = 'vendor-assumption';
export const VENDOR_BY_PREFIX = { SHOP: 'shopify', QBO: 'quickbooks', GMAIL: 'gmail', GWS: 'workspace' };
const TITLE_ID = /^\[([A-Z]+-\d+)\] /;
const FILE_CHECK = /^`[^`/]+`(, `[^`/]+`)*$/;

export const failingTitle = (id) => `Vendor assumption failing: ${id}`;
export const couldNotRunTitle = (vendor) => `Vendor checks could not run: ${vendor}`;
export const vendorOf = (id) => VENDOR_BY_PREFIX[id.split('-')[0]];

/** Register rows: id → { assumption, live }, where live means the Check names files. */
export function parseRegister(markdown) {
    const rows = new Map();
    for (const line of markdown.split('\n')) {
        if (!/^\|\s*[A-Z]+-\d+\s*\|/.test(line)) continue;
        const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
        rows.set(cells[0], { assumption: cells[1], live: FILE_CHECK.test(cells[cells.length - 1]) });
    }
    return rows;
}

// ponytail: reads the jest/vitest JSON shape only; the Playwright checkout (vendor PR 3) adds its own.
/** id → { failed: titles[], passed: titles[] } from a runner's JSON report. */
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

/**
 * The issue actions for one run. `vendors` maps vendor → { result, report,
 * previous: [report|null, report|null] }; `open` maps open issue title → number.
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

    for (const [vendor, { result, report, previous }] of Object.entries(vendors)) {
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
                    `credentials failed, or the job broke earlier. See the run's log.\n\n${where}`,
            );
            continue;
        }
        resolve(couldNotRunTitle(vendor), `The ${vendor} checks report again.\n\n${where}`);

        const now = resultsById(report);
        const before = previous.map((r) => (r ? resultsById(r) : null));
        for (const id of ownIds) {
            const { assumption, live } = register.get(id);
            const res = now.get(id);
            const head = `**${id}**: ${assumption}`;
            if (res?.failed.length) {
                const titles = res.failed.map((t) => `- ${t}`).join('\n');
                touch(failingTitle(id), `${head}\n\nFailing tests:\n${titles}\n\n${where}`);
            } else if (res) {
                resolve(failingTitle(id), `The ${id} check passes again.\n\n${where}`);
            } else if (live && before.length === 2 && before.every((b) => b && !b.has(id))) {
                touch(
                    failingTitle(id),
                    `${head}\n\nNo sample: no test carrying ${id} passed or failed in this run or the two before it.\n\n${where}`,
                );
            }
        }
    }
    return actions;
}

const gh = (args, opts = {}) => execFileSync('gh', args, { encoding: 'utf8', ...opts });

function readJson(path) {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/** The given vendor's reports from the two scheduled runs before this one. */
function previousReports(vendor, runId) {
    const runs = JSON.parse(
        gh(['api', `repos/{owner}/{repo}/actions/workflows/vendor-live.yml/runs?event=schedule&status=completed&per_page=3`]),
    )
        .workflow_runs.map((r) => String(r.id))
        .filter((id) => id !== String(runId))
        .slice(0, 2);
    return runs.map((id) => {
        const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? '.', 'prev-'));
        try {
            gh(['run', 'download', id, '-n', `vendor-report-${vendor}`, '-D', dir], { stdio: 'pipe' });
        } catch {
            return null;
        }
        return readJson(join(dir, 'report.json'));
    });
}

function main() {
    const env = process.env;
    const live = env.EVENT_NAME === 'schedule';
    const register = parseRegister(readFileSync(env.REGISTER, 'utf8'));
    const needs = JSON.parse(env.NEEDS);
    const vendors = Object.fromEntries(
        Object.entries(needs).map(([vendor, { result }]) => {
            const report = readJson(join(env.REPORTS_DIR, `vendor-report-${vendor}`, 'report.json'));
            return [vendor, { result, report, previous: report ? previousReports(vendor, env.RUN_ID) : [] }];
        }),
    );
    const open = new Map(
        JSON.parse(gh(['issue', 'list', '--state', 'open', '--label', LABEL, '--limit', '500', '--json', 'number,title'])).map(
            (i) => [i.title, i.number],
        ),
    );
    const actions = plan({ register, vendors, open, run: { url: env.RUN_URL, sha: env.HEAD_SHA } });

    if (!live) {
        console.log(`${env.EVENT_NAME} run: issues are left alone. A scheduled run would do:`);
        for (const a of actions) console.log(`- ${a.kind}: ${a.title}`);
        return;
    }
    if (actions.some((a) => a.kind === 'create')) {
        gh(['label', 'create', LABEL, '--color', 'B60205', '--description', 'A weekly vendor check failed', '--force']);
    }
    for (const a of actions) {
        console.log(`${a.kind}: ${a.title}`);
        if (a.kind === 'create') gh(['issue', 'create', '--title', a.title, '--label', LABEL, '--body', a.body]);
        if (a.kind === 'comment') gh(['issue', 'comment', String(open.get(a.title)), '--body', a.body]);
        if (a.kind === 'close') gh(['issue', 'close', String(open.get(a.title)), '--comment', a.body]);
    }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
