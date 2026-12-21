// Run: node --test .github/scripts/vendor-issues.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    CHECKOUT,
    applyActions,
    couldNotRunTitle,
    failingTitle,
    manualReminder,
    manualTitle,
    mergeReports,
    openIssues,
    parseRegister,
    plan,
    previousReports,
    vendorReports,
} from './vendor-issues.mjs';

const register = parseRegister(
    [
        '| ID | Assumption | Relied on by | Check |',
        '|---|---|---|---|',
        '| SHOP-01 | Version served as itself. | `client.ts` | `canary.shopify-live.ts` |',
        '| SHOP-03 | Keyed resend applies once. | `stock.ts` | `idempotency.shopify-live.ts` |',
        '| SHOP-04 | Key kept 24 h \\| docs. | `stock.ts` | unchecked: needs a 24-hour wait |',
        '| QBO-03 | Sandbox only. | `qbo.ts` | `x.qbo-live.ts` |',
    ].join('\n'),
);
const run = { url: 'https://run', sha: 'abc' };
const report = (...tests) => ({
    testResults: [{ assertionResults: tests.map(([title, status]) => ({ title, status })) }],
});
const kinds = (actions) => actions.map((a) => `${a.kind} ${a.title}`).sort();
const shopify = (fields) => ({ shopify: { result: 'success', previous: [null, null], ...fields } });

test('parses rows, escaped pipes and whether the Check names files', () => {
    assert.equal(register.get('SHOP-04').assumption, 'Key kept 24 h \\| docs.');
    assert.equal(register.get('SHOP-01').live, true);
    assert.equal(register.get('SHOP-04').live, false);
});

test('a failing ID opens or comments; a passing one closes its open issue', () => {
    const actions = plan({
        register,
        run,
        open: new Map([[failingTitle('SHOP-03'), 7], [failingTitle('SHOP-01'), 8]]),
        vendors: shopify({
            result: 'failure',
            report: report(['[SHOP-01] a', 'failed'], ['[SHOP-01] b', 'passed'], ['[SHOP-03] c', 'passed']),
        }),
    });
    assert.deepEqual(kinds(actions), [`close ${failingTitle('SHOP-03')}`, `comment ${failingTitle('SHOP-01')}`]);
    assert.match(actions.find((a) => a.kind === 'comment').body, /- \[SHOP-01\] a\n/);
    assert.doesNotMatch(actions.find((a) => a.kind === 'comment').body, /\[SHOP-01\] b/);
});

test('no report opens could-not-run and touches no per-ID issue', () => {
    const actions = plan({
        register,
        run,
        open: new Map([[failingTitle('SHOP-01'), 1]]),
        vendors: shopify({ result: 'failure', report: null }),
    });
    assert.deepEqual(kinds(actions), [`create ${couldNotRunTitle('shopify')}`]);
});

test('a report closes could-not-run', () => {
    const actions = plan({
        register,
        run,
        open: new Map([[couldNotRunTitle('shopify'), 2]]),
        vendors: shopify({ report: report(['[SHOP-01] a', 'passed'], ['[SHOP-03] c', 'passed']) }),
    });
    assert.deepEqual(kinds(actions), [`close ${couldNotRunTitle('shopify')}`]);
});

test('a skipped vendor closes its own issues only', () => {
    const open = new Map([
        [failingTitle('SHOP-01'), 1],
        [couldNotRunTitle('shopify'), 2],
        [failingTitle('QBO-03'), 3],
    ]);
    const actions = plan({ register, run, open, vendors: { shopify: { result: 'skipped', report: null, previous: [] } } });
    assert.deepEqual(kinds(actions), [`close ${failingTitle('SHOP-01')}`, `close ${couldNotRunTitle('shopify')}`]);
    assert.ok(actions.every((a) => /disabled/.test(a.body)));
});

test('no sample opens only after three reports in a row without the ID', () => {
    const only01 = report(['[SHOP-01] a', 'passed'], ['[SHOP-03] skipped', 'pending']);
    const twice = plan({ register, run, open: new Map(), vendors: shopify({ report: only01, previous: [only01, null] }) });
    assert.deepEqual(twice, []);
    const thrice = plan({ register, run, open: new Map(), vendors: shopify({ report: only01, previous: [only01, only01] }) });
    assert.deepEqual(kinds(thrice), [`create ${failingTitle('SHOP-03')}`]);
    assert.match(thrice[0].body, /No sample/);
});

test('a failing reset check opens its own issue and holds back No sample for the tests it skipped', () => {
    const reset = parseRegister(
        ['| QBO-03 | Sandbox only. | `qbo.ts` | `x.qbo-live.ts` |', '| QBO-19 | Not reset. | `qbo.ts` | `reset.qbo-live.ts` |'].join('\n'),
    );
    const skipped = report(['[QBO-19] intact', 'failed'], ['[QBO-03] a', 'pending']);
    const actions = plan({
        register: reset,
        run,
        open: new Map(),
        vendors: { quickbooks: { result: 'failure', report: skipped, previous: [skipped, skipped] } },
    });
    assert.deepEqual(kinds(actions), [`create ${failingTitle('QBO-19')}`]);
});

const playwright = (...tests) => ({
    suites: [{ title: 'checkout.shopify-checkout.ts', specs: [], suites: [{ title: 'live', specs: tests.map(([title, status]) => ({ title, tests: [{ status }] })) }] }],
});

test('the checkout report joins the suite report', () => {
    const { report: merged, checkout } = mergeReports(
        report(['[SHOP-01] a', 'passed']),
        playwright(['[SHOP-03] c', 'unexpected'], ['[SHOP-03] d', 'expected'], ['[SHOP-03] e', 'skipped']),
    );
    assert.ok(checkout);
    const actions = plan({ register, run, open: new Map(), vendors: shopify({ report: merged }) });
    assert.deepEqual(kinds(actions), [`create ${failingTitle('SHOP-03')}`]);
    assert.match(actions[0].body, /- \[SHOP-03\] c\n/);
    assert.doesNotMatch(actions[0].body, /\[SHOP-03\] [de]/);
});

test('a checkout with no test run (load error, bot challenge, missing) could not run; the suite still reports', () => {
    const suite = report(['[SHOP-01] a', 'passed']);
    for (const pw of [null, { suites: [], errors: [{ message: 'x' }] }, playwright(['[SHOP-03] c', 'skipped'])]) {
        const { report: merged, checkout } = mergeReports(suite, pw);
        assert.equal(checkout, null);
        assert.equal(merged, suite);
        const actions = plan({
            register,
            run,
            open: new Map(),
            vendors: { ...shopify({ report: merged }), [CHECKOUT]: { result: 'success', report: checkout, previous: [] } },
        });
        assert.deepEqual(kinds(actions), [`create ${couldNotRunTitle(CHECKOUT)}`]);
    }
});

test('a checkout that reports closes its could-not-run', () => {
    const { checkout } = mergeReports(report(), playwright(['[SHOP-03] c', 'expected']));
    const actions = plan({
        register,
        run,
        open: new Map([[couldNotRunTitle(CHECKOUT), 4]]),
        vendors: { [CHECKOUT]: { result: 'success', report: checkout, previous: [] } },
    });
    assert.deepEqual(kinds(actions), [`close ${couldNotRunTitle(CHECKOUT)}`]);
});

test('a checkout that ran no test opens no No sample issue for its IDs', () => {
    const reg = parseRegister(
        [
            '| SHOP-01 | Version served as itself. | `client.ts` | `canary.shopify-live.ts` |',
            '| SHOP-14 | Checkout takes stock. | `route.ts` | `checkout.shopify-checkout.ts` |',
        ].join('\n'),
    );
    const only01 = report(['[SHOP-01] a', 'passed']);
    const vendors = (checkoutRan) => ({
        shopify: { result: 'success', report: only01, previous: [only01, only01], checkoutRan },
        [CHECKOUT]: { result: 'success', report: null, previous: [] },
    });
    const held = plan({ register: reg, run, open: new Map(), vendors: vendors(false) });
    assert.deepEqual(kinds(held), [`create ${couldNotRunTitle(CHECKOUT)}`]);
    const ran = plan({ register: reg, run, open: new Map(), vendors: vendors(true) });
    assert.deepEqual(kinds(ran), [`create ${couldNotRunTitle(CHECKOUT)}`, `create ${failingTitle('SHOP-14')}`].sort());
});

test('a lone vendor artifact is read from its own folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reports-'));
    mkdirSync(join(dir, 'vendor-report-shopify'));
    writeFileSync(join(dir, 'vendor-report-shopify', 'report.json'), JSON.stringify(report(['[SHOP-01] ok', 'passed'])));
    assert.notEqual(vendorReports(dir, 'shopify').report, null);
    assert.equal(vendorReports(dir, 'quickbooks').report, null);
});

test('a report unpacked outside any vendor folder throws, not could-not-run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reports-'));
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report(['[SHOP-01] ok', 'passed'])));
    assert.throws(() => vendorReports(dir, 'shopify'), /no vendor folder/);
});

test('a gmail report is read from its folder; a skipped message check counts toward No sample', () => {
    const reg = parseRegister(
        [
            '| GMAIL-01 | Readonly token. | `gmailToken.ts` | `mailbox.gmail-live.ts` |',
            '| GMAIL-02 | Label change refused. | `RECEIPT.md` | `message.gmail-live.ts` |',
            '| GMAIL-10 | Google writes the topmost header. | `mailIntake.ts` | `message.gmail-live.ts` |',
            '| GMAIL-11 | A week of history. | `mailIntake.ts` | unchecked: Google\'s docs |',
        ].join('\n'),
    );
    const dir = mkdtempSync(join(tmpdir(), 'reports-'));
    mkdirSync(join(dir, 'vendor-report-gmail'));
    const gmail = report(['[GMAIL-01] scopes', 'passed'], ['[GMAIL-02] refused', 'skipped'], ['[GMAIL-10] header', 'failed']);
    writeFileSync(join(dir, 'vendor-report-gmail', 'report.json'), JSON.stringify(gmail));
    const { report: read, checkout } = vendorReports(dir, 'gmail');
    assert.deepEqual(read, gmail);
    assert.equal(checkout, null);

    const actions = plan({
        register: reg,
        run,
        open: new Map([[failingTitle('GMAIL-01'), 5]]),
        vendors: { gmail: { result: 'failure', report: read, previous: [gmail, gmail] } },
    });
    assert.deepEqual(kinds(actions), [`close ${failingTitle('GMAIL-01')}`, `create ${failingTitle('GMAIL-02')}`, `create ${failingTitle('GMAIL-10')}`]);
    assert.match(actions.find((a) => a.title === failingTitle('GMAIL-02')).body, /No sample/);
});

test('the quarter opens one manual-checks issue listing every manual: row, none once it exists', () => {
    const reg = parseRegister(
        [
            '| QBO-01 | Minor version served. | `client.ts` | manual: quarterly, Intuit\'s page |',
            '| QBO-03 | Sandbox only. | `qbo.ts` | `x.qbo-live.ts` |',
            '| QBO-14 | 500,000 calls a month. | `pacer.ts` | manual: quarterly, dashboard |',
        ].join('\n'),
    );
    const date = new Date('2026-12-21T08:17:00Z');
    assert.equal(manualTitle(date), 'Manual vendor checks due 2026-Q4');
    assert.equal(manualTitle(new Date('2027-01-04T08:17:00Z')), 'Manual vendor checks due 2027-Q1');
    const action = manualReminder({ register: reg, date, exists: false });
    assert.equal(action.kind, 'create');
    assert.equal(action.title, 'Manual vendor checks due 2026-Q4');
    assert.match(action.body, /\*\*QBO-01\*\*: Minor version served\./);
    assert.match(action.body, /\*\*QBO-14\*\*/);
    assert.doesNotMatch(action.body, /QBO-03/);
    assert.equal(manualReminder({ register: reg, date, exists: true }), null);
    assert.equal(manualReminder({ register, date, exists: false }), null);
});

test('open issues are read from every page, leaving out pull requests', () => {
    const calls = [];
    const pages = Array.from({ length: 6 }, (_, p) =>
        Array.from({ length: 100 }, (_, i) => ({ number: p * 100 + i, title: `Issue ${p * 100 + i}` })),
    );
    pages[5].push({ number: 9999, title: 'A pull request', pull_request: {} });
    const open = openIssues((args) => {
        calls.push(args);
        return JSON.stringify(pages);
    });
    assert.equal(open.size, 600);
    assert.equal(open.get('Issue 599'), 599);
    assert.equal(open.has('A pull request'), false);
    assert.ok(calls[0].includes('--paginate') && calls[0].includes('--slurp'));
});

test('a failed action does not stop the ones after it, and is returned', () => {
    const ran = [];
    const actions = [
        { kind: 'create', title: 'A', body: 'a' },
        { kind: 'comment', title: 'B', body: 'b' },
        { kind: 'close', title: 'C', body: 'c' },
    ];
    const failed = applyActions(actions, new Map([['B', 2], ['C', 3]]), (args) => {
        ran.push(args.slice(0, 2).join(' '));
        if (args[1] === 'comment') throw new Error('HTTP 502');
    });
    assert.deepEqual(ran, ['label create', 'issue create', 'issue comment', 'issue close']);
    assert.deepEqual(failed, [actions[1]]);
});

test('a failed label create is returned and the issues are still attempted', () => {
    const ran = [];
    const failed = applyActions([{ kind: 'create', title: 'A', body: 'a' }], new Map(), (args) => {
        ran.push(args[0]);
        if (args[0] === 'label') throw new Error('HTTP 403');
    });
    assert.deepEqual(ran, ['label', 'issue']);
    assert.deepEqual(failed, [{ kind: 'label', title: 'vendor-assumption' }]);
});

test('earlier reports: a run with no report gives null; a failed download is named', () => {
    const fake = (artifacts, downloadFails) => (args) => {
        if (args[0] === 'api' && args[1].includes('/workflows/')) {
            return JSON.stringify({ workflow_runs: [{ id: 30 }, { id: 20 }, { id: 10 }] });
        }
        if (args[0] === 'api') return JSON.stringify({ total_count: artifacts[args[1].split('/')[5]] });
        if (downloadFails.includes(args[2])) throw new Error('HTTP 500');
        const dir = args[args.indexOf('-D') + 1];
        writeFileSync(join(dir, 'report.json'), JSON.stringify(report(['[SHOP-01] a', 'passed'])));
        return '';
    };
    const ok = previousReports('shopify', 30, fake({ 20: 1, 10: 0 }, []));
    assert.equal(ok.reports.length, 2);
    assert.ok(ok.reports[0].testResults);
    assert.equal(ok.reports[1], null);
    assert.deepEqual(ok.failed, []);

    const broken = previousReports('shopify', 30, fake({ 20: 1, 10: 1 }, ['10']));
    assert.equal(broken.reports[1], null);
    assert.deepEqual(broken.failed, ['10']);
});
