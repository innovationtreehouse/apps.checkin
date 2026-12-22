# Counts that stay current without being told

## Problem

The numbers in the menu, on the tabs and in the to-do card go out of date and
stay that way. A program leader confirms attendance, returns to the list, and
the menu still says there is attendance to confirm. A finance holder assigns a
donation, and the donations tab still counts it. When someone else does the
work, or a payment or signature arrives from outside, nothing changes until the
person reloads the page.

The cause is that a number refreshes only when the screen that changed it
remembers to ask. Many screens forget, and nobody else's screen is ever told.

The server has the same weakness. It keeps a copy of the list of who is in the
building, and every save that could affect the list must remember to clear the
copy.

## Objective

- A count on a visible page is at most one minute old, whoever or whatever
  changed it, until the page has gone 5 minutes untouched.
- A person's own save shows in the counts at once.
- No save has to ask for a refresh, so none can forget.

## Executive summary

| Who | What changes | What stays |
|---|---|---|
| Everyone signed in | Menu, tab and to-do counts refresh after any save, on every page change, on return to the tab, and once a minute, stopping when the tab is hidden or after 5 minutes untouched | What each count means and who sees it |
| Keyholders and the kiosk | The building list is read fresh each time | The kiosk itself, its polling and its display |
| People adding a screen or a save | Nothing to call. 53 refresh calls and 36 cache clears go away | The shared fetch helpers |
| The database | A few more small reads while someone is working | It still sleeps when nobody is |

The recommendation is to put the counts on the shared page loader, which already
re-reads everything after a save, add a one-minute timer that stops when the
tab is hidden or after 5 idle minutes, and delete the building list's cache. The work is six
small PRs with no new dependency, table or service. The first one fixes most of
what people notice.

## Decisions

The owner settled these.

1. **A count may be up to one minute out of date while someone is on the page.**
   The home page and the building page already refresh at that pace.
2. **The counts stop refreshing after 5 minutes with no mouse, touch, scroll or
   keyboard, and refresh as soon as the person comes back.** Without this, one
   forgotten tab keeps the database awake all night.
3. **Programs I Lead shows the program page's total, with the unpaid and
   reserved places listed beside it.** Today "Total Enrolled" leaves those
   places out, so the two pages disagree with nothing out of date.
4. **The menu's "active programs" number counts only programs the viewer can
   see.** Today it counts every running program, including members-only ones
   hidden from that viewer.

Decisions 1 and 2 are built in PR 1, and decisions 3 and 4 in PR 6.

## Design

### Menu, tab and to-do counts

After any successful save, the shared fetch helper re-reads every load on the
page (`packages/component-ui/src/http.ts:63`). The counts miss out because
`checkin-app/src/hooks/useTodoCounts.ts` predates that: it calls `fetch` itself,
keeps its own copy, and listens for its own event.

1. `useTodoCounts` reads through `useLoad`, keeping its check that the answer is
   for the current viewer. It passes `expireOn401: false`, because it is mounted
   on every page.
2. `AppFrame`, which is mounted once, re-reads the counts when the path changes
   and through the existing `usePolling` hook: every 60 seconds, paused while
   the tab is hidden, stopped after 5 idle minutes, and fired at once on
   return. The app's shared idle limit (`POLL_IDLE_STOP_MS` in `usePolling.ts`)
   is 10 minutes today; PR 1 changes it to 5. The building page and the
   QuickBooks codes page use the same limit, so they stop at 5 minutes too. The
   kiosk display has no idle stop and keeps none.
3. The event, both functions that send it and all 53 calls are deleted.

A failed read keeps the last number, as now, but the loader retries it and the
next minute tries again, so one failure no longer lasts until a reload.

**Database cost.** One read is roughly 15 small queries for a family and 60 to
80 for someone holding every role (estimated from the code, not measured). Five
people with every role, all active, would make about seven queries a second.
None of them calls QuickBooks, Shopify or the billed store copy, so the
convention against paid checks on a timer holds.

**Sleep.** The database pauses after about five minutes with no queries or
connections. A hidden tab sends nothing. A visible, abandoned one keeps the
database awake for 5 more minutes, then stops, so the database can pause about
10 minutes after the last touch. The home page already works this way, with a
10-minute stop. A slower timer would save nothing: any interval under five minutes
keeps the database awake equally.

### The building list and certification grid

Delete both caches (`getFullAttendance.ts`, `getKioskCertifications.ts`,
`invalidatableCache.ts`) and every call that clears them.

You might expect the cache to let the database sleep while the building is
empty; it no longer does. Every kiosk roster request already reads the last
nightly close and the scans needing review, and every signed-in request re-reads
the person's roles. The kiosk proxy provides the real rest: it answers its own
screens while the building is known empty. Reading fresh costs a handful of
queries per roster request, and about 25 a minute for a grid on display.

One gap must close in the same PR. The certifications page polls every 10
seconds with no idle stop, even on an ordinary laptop, so it gets the same
5-minute stop everywhere except the kiosk display.

### Other server copies

| Copy | Oldest it gets | Decision |
|---|---|---|
| Problems count (`problems.ts:443`) | 1 minute | Keep; it is the costliest part of the counts |
| Organization time zone (`appSettings.ts:24`) | 1 minute | Keep; it rarely changes |
| QuickBooks health (`quickbooks/health.ts:19`) | 1 minute | Keep; it calls an outside service |
| Public program list (`staleCache.ts`) | **No limit** | Fix in PR 5 |

The public list answers from its saved copy at any age and refreshes afterwards.
The first signed-out visitor after a quiet night can see yesterday's prices and
open or closed state. PR 5 waits up to 2.5 seconds for a fresh read once the
copy is over a minute old, then falls back to the copy. The route already waits
that long for its seat counts.

### Guard tests

Three guards allow a whole file: `enrolledParticipantDriftGuard`,
`liveVisitDriftGuard` and `lifecycleStatusLiteralAllowlist`. Once a file is
listed, any new unfiltered read in it passes. `lib/programs/events.ts` is listed
for one deliberate exception and holds seven visit queries.

Each entry gains the exact number of exceptions it covers, and the test fails
when the number goes up or down. `auditInTransaction`, `noRawStatusWrites` and
`householdLeadFilterGuard` already work this way. The failure message lists the
line numbers. One hole remains: removing one exception and adding another in the
same file leaves the count equal, so review must catch it.

`personIdMintGuard` is also per file, but it lists only seed and test helpers,
so it stays.

## Where counts go stale today

**Confirmed** means the code path was read end to end and nothing refreshes the
count. None was reproduced in a running app.

| Change | Count left wrong | Why | Fixed by |
|---|---|---|---|
| Anyone else's save, in any screen | All | No trigger | PR 1 |
| Shopify payment, signature or bounced-email webhook | Applications, payments due, undeliverable emails | No trigger | PR 1 |
| Nightly and scheduled jobs | Problems, payment problems, expiring trusted adults | No trigger | PR 1 |
| Leader confirms attendance (`program-ops/sessions/[id]/page.tsx:62`) | Attendance to confirm | No call | PR 1 |
| Every save in donations (`packages/bulk-donation/src/pages`) | Unassigned, holds | No call in the package | PR 1 |
| Family answers, renews or withdraws a trusted adult (`TrustedAdultPanel.tsx`) | Household to-dos, Safety | No call | PR 1 |
| Household member added; phone saved on the profile page | Household to-dos | No call | PR 1 |
| Board denies, archives or merges, or corrects an email | Applications, refunds, undeliverable emails | No call | PR 1 |
| Email settings saved; program store switched | System Status, Program Ops | No call | PR 1 |
| Board edits or removes a visit; unsynced scan recorded | People in the building | No call | PR 1 |
| Family asks for a membership payment plan (`useMembershipPage.ts:411`) | Household to-dos | Raw `fetch`, no call | PR 1 within a minute, PR 2 at once |
| Return from signing the agreement (`useMembershipPage.ts:196`) | Household to-dos | Raw `fetch`, no call | PR 1 within a minute, PR 2 at once |
| Household denied or revoked while its keyholder is inside | "Building open", up to 1 minute | Cache not cleared | PR 3 |
| First sign-in; household archived or restored | All-members certification grid, until the next clear | Cache not cleared, and it never expires | PR 3 |
| Program renamed; nightly removal of birth dates | Building list, up to 1 minute | Cache not cleared | PR 3 |

**Suspected**, not proven:

- Some saves clear the building list before their transaction commits, so a read
  at that moment could store the old list again. The nightly job's comment
  describes this race. PR 3 removes it.
- During a deploy the old and new app both serve requests, each with its own
  copy, so one can miss a clear made in the other. PR 3 removes this too.

**Looks stale but isn't.** These numbers differ because they count different
things, and no refresh will make them agree:

| Two places | Difference | Decision |
|---|---|---|
| "Total Enrolled" on Programs I Lead; the count on program pages | Paid places only; every place not withdrawn | Decision 3, PR 6 |
| "Active programs" in the menu; the Programs page | All running programs; those the viewer may see | Decision 4, PR 6 |
| Trusted adults in the menu; the Safety page's list | Waiting on the Board; also waiting on the family, and expired | Leave; the count is the Board's work |
| System Status in the menu; the Problems card | Stuck over a day, plus setup and job faults; everything listed | Leave; deliberate |
| "Blocked applications" on the home page; the menu | Same question, asked in two separate requests | PR 1 reads both from one |
| A library whose count fails to load; an empty queue | Both show no number | Left out, below |

## Build order

Each PR stands alone and can stop there.

| PR | Contents | Check that proves it |
|---|---|---|
| 1 | `useTodoCounts` on `useLoad`; page-change and timer refresh in `AppFrame`; the shared idle limit cut from 10 minutes to 5; the home page's blocked count read from the same data. Existing refresh calls keep working | A hook test where the server's count changes with no event sent: it shows after a save through `api()`, after a path change, and after 60 seconds, and nothing is requested while hidden or after 5 idle minutes |
| 2 | Delete the event, both senders and all 53 calls. Move the membership and Problems saves from raw `fetch` to `api()`; a save that must stay raw calls `invalidateLoads()`. Loops that turn off the automatic refresh turn it back on or refresh once at the end | ESLint already bans raw `fetch`: `useTodoCounts` and `useMembershipPage` come off its exemption list and lint passes. A page test asks for a payment plan and sees the to-do go |
| 3 | Delete the building and certification caches; the 5-minute idle stop on the certifications page, except on the kiosk display; correct backlog row PL24, which suggests reusing the cache | An integration test that changes a present person directly in the database and sees it in the next read |
| 4 | Exact counts in the three guards | A second unfiltered read added to a listed file fails |
| 5 | The public list's wait | An old copy is not served while the database answers, and is served when it doesn't |
| 6 | Decisions 3 and 4: the lead page's total with unpaid and reserved places beside it, and the menu's program number limited to what the viewer can see | The lead page and the program page show the same total for one seeded program, and a members-only program is not counted for a viewer who can't see it |

PR 1 briefly reads the counts twice after some saves, once from the helper and
once from the old event. PR 2 ends that.

PR 3 changes no kiosk code, but it touches files described in
`KIOSK_OWNS_PRESENCE.md`, so whoever builds it checks that work first.

## Options not chosen

**For the menu counts**

- *Only refresh centrally after a save.* This is half of the recommendation. On
  its own it never shows another person's work, a webhook or a nightly job.
- *Only a timer and page changes.* A person's own save could take a minute to
  show, which reads as a failed save.
- *The server pushes changes.* Every save, webhook, job and library would have
  to announce itself, which is the same thing to forget, moved to the server. It
  also needs an open connection per tab.

**For the building list**

- *A short expiry on everything.* It limits the damage of forgetting to a
  minute, but keeps all the clearing calls for anyone who wants it immediate.
  This is the fallback if PR 3 proves too costly.
- *Clear it from one central database hook.* The hook runs before a transaction
  commits, so the old list can be stored again. It also misses the building
  close, which is raw SQL, and needs a list of every table the roster reads.

## If a second app server is added

The counts and, after PR 3, the building list work unchanged. These still assume
one server and would need shared storage first:

- the kiosk's last-seen time, so pages would wrongly say the building can't be
  confirmed (`kioskSeen.ts`);
- the check that a signed kiosk request isn't replayed (`verify-kiosk.ts:40`),
  which is a security control;
- sign-in rate limits, which would allow more attempts (`rate-limit.ts`);
- the marker that the nightly close is still running (`nightlyClose.ts`).

## Left out on purpose

- **Refreshing whole pages on a timer.** Only the counts refresh. Re-reading a
  list under someone working in it moves rows, and some lists record each view.
- **Marking a count as "couldn't load".** A library whose count fails shows no
  number, as today. It is logged, and the next minute tries again.
- **Removing the unused notifications route.** PR 1 leaves it with no caller.
  Its removal touches the security registry, so it ships alone.
- **Sharing data between servers.** The app runs one.
