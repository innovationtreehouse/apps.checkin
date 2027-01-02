import type { TokenSpec, TokenSpecs } from "./tokens";

/**
 * The contract and default copy of every templated email. An `EmailTemplate`
 * row overrides a key's subject/body once the Board saves one; until then the
 * defaults here are what sends. Bodies are plain text: a blank line starts a
 * paragraph, a single newline is a line break. Client-safe (no server imports)
 * so the admin preview can read it.
 */

export interface TemplateSpec {
    allowedTokens: TokenSpecs;
    /** Example values for every allowed token; drives the admin preview. */
    sampleCtx: Record<string, string>;
    defaultSubject: string;
    defaultBody: string;
}

const text: TokenSpec = { kind: "text" };
const link = (label?: string): TokenSpec => (label ? { kind: "link", label } : { kind: "link" });
const SAMPLE_URL = "https://checkin.example.org/";

const ACK_SUBJECT = "We received your scholarship / payment-plan request";
const OUTREACH_TOKENS = { name: text, deadline: text, actionLink: link() };
const OUTREACH_SAMPLE = { name: "Jordan Rivera", deadline: "2027-01-01", actionLink: SAMPLE_URL };

export const REGISTRY = {
    // ── checkin (attendance) ────────────────────────────────────────────────
    "checkin.visit": {
        allowedTokens: { name: text, emoji: text, visitWord: text, action: text, date: text, time: text, via: text },
        sampleCtx: { name: "Alex Rivera", emoji: "✅", visitWord: "Started", action: "checked in to", date: "Saturday, March 7", time: "10:05 AM", via: "📍 via badge scan" },
        defaultSubject: "{{emoji}} {{name}} {{action}} Innovation Treehouse",
        defaultBody: "{{emoji}} Visit {{visitWord}}\n\n{{name}} {{action}} Innovation Treehouse.\n\n📅 {{date}}\n🕐 {{time}}\n\n{{via}}",
    },
    "checkin.householdMember": {
        allowedTokens: { leadName: text, memberName: text, emoji: text, arrivalWord: text, action: text, date: text, time: text, via: text },
        sampleCtx: { leadName: "Jordan Rivera", memberName: "Alex Rivera", emoji: "✅", arrivalWord: "Arrival", action: "checked in to", date: "Saturday, March 7", time: "10:05 AM", via: "📍 via badge scan" },
        defaultSubject: "{{emoji}} {{memberName}} {{action}} Innovation Treehouse",
        defaultBody: "{{emoji}} Household Member {{arrivalWord}}\n\nHi {{leadName}},\n\nYour household member {{memberName}} {{action}} Innovation Treehouse.\n\n📅 {{date}}\n🕐 {{time}}\n\n{{via}}",
    },
    "attendance.selfCorrectionFlag": {
        allowedTokens: { scope: text, change: text, visitId: text, actorName: text, verb: text, whose: text, score: text, detail: text },
        sampleCtx: { scope: "self", change: "edit", visitId: "4821", actorName: "Alex Rivera", verb: "changed", whose: "one of their own", score: "7", detail: "Mar 7, 10:05 AM → Mar 7, 8:00 AM" },
        defaultSubject: "Attendance: significant {{scope}}-{{change}} of visit #{{visitId}}",
        defaultBody: "{{actorName}} {{verb}} {{whose}} visit (significance {{score}}).\n\n{{detail}}\n\nFull before/after is in the audit trail (Visit #{{visitId}}).",
    },

    // ── programs ────────────────────────────────────────────────────────────
    "enrollment.confirm": {
        allowedTokens: { name: text, programName: text },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club" },
        defaultSubject: "Confirmed: Enrollment in {{programName}}",
        defaultBody: "Hi {{name}}, you have been successfully enrolled in {{programName}}.",
    },
    "enrollment.byHand": {
        allowedTokens: { name: text, programName: text, basis: text },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club", basis: "paid outside the store, by check or cash" },
        defaultSubject: "Confirmed: Enrollment in {{programName}}",
        defaultBody: "Hi {{name}}, your place in {{programName}} is confirmed.\n\n"
            + "The Board or finance recorded it as {{basis}}.",
    },
    "enrollment.leadConfirm": {
        allowedTokens: { name: text, participantName: text, programName: text },
        sampleCtx: { name: "Alex Rivera", participantName: "Sam Rivera", programName: "Robotics Club" },
        defaultSubject: "Confirmed: {{participantName}} is enrolled in {{programName}}",
        defaultBody: "Hi {{name}}, {{participantName}} has been successfully enrolled in {{programName}}.",
    },
    "enrollment.leadByHand": {
        allowedTokens: { name: text, participantName: text, programName: text, basis: text },
        sampleCtx: { name: "Alex Rivera", participantName: "Sam Rivera", programName: "Robotics Club", basis: "paid outside the store, by check or cash" },
        defaultSubject: "Confirmed: {{participantName}} is enrolled in {{programName}}",
        defaultBody: "Hi {{name}}, {{participantName}}'s place in {{programName}} is confirmed.\n\n"
            + "The Board or finance recorded it as {{basis}}.",
    },
    "program.assignment": {
        allowedTokens: { programName: text, actionLink: link("here") },
        sampleCtx: { programName: "Robotics Club", actionLink: SAMPLE_URL },
        defaultSubject: "Your Innovation Treehouse Program has been Created!",
        defaultBody: "Your Innovation Treehouse Program has been Created!\n\n"
            + "Congrats! Your program {{programName}} has been approved and initialized by Innovation Treehouse.\n\n"
            + "You can manage it {{actionLink}}.\n\n"
            + "We recommend adding the first couple of events to the program, and then marking it open for enrollment as soon as you can so our community can start signing up!\n\n"
            + "Thank you again for your commitment to teaching and fostering community with this upcoming program,\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "program.leaderAssigned": {
        allowedTokens: { name: text, programName: text, actionLink: link("here") },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club", actionLink: SAMPLE_URL },
        defaultSubject: "You now lead {{programName}}",
        defaultBody: "Hi {{name}},\n\n"
            + "You are now the leader of the Innovation Treehouse program {{programName}}.\n\n"
            + "You can manage it {{actionLink}}.\n\n"
            + "Thank you for your commitment to teaching and fostering community with this program,\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "program.leaderRemoved": {
        allowedTokens: { name: text, programName: text },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club" },
        defaultSubject: "You no longer lead {{programName}}",
        defaultBody: "Hi {{name}},\n\n"
            + "You are no longer the leader of the Innovation Treehouse program {{programName}}.\n\n"
            + "Thank you for your commitment to teaching and fostering community with this program,\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "program.coreVolunteerAdded": {
        allowedTokens: { name: text, programName: text, actionLink: link("here") },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club", actionLink: SAMPLE_URL },
        defaultSubject: "You are now a core volunteer for {{programName}}",
        defaultBody: "Hi {{name}},\n\n"
            + "You are now a core volunteer for the Innovation Treehouse program {{programName}}.\n\n"
            + "You can see the program {{actionLink}}.\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "program.coreVolunteerRemoved": {
        allowedTokens: { name: text, programName: text },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club" },
        defaultSubject: "You are no longer a core volunteer for {{programName}}",
        defaultBody: "Hi {{name}},\n\n"
            + "You are no longer a core volunteer for the Innovation Treehouse program {{programName}}.\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "program.announced": {
        allowedTokens: { name: text, programName: text },
        sampleCtx: { name: "Alex Rivera", programName: "Robotics Club" },
        defaultSubject: "New program: {{programName}}",
        defaultBody: "Hi {{name}}, a new program \"{{programName}}\" is now open for enrollment.",
    },
    "program.reservation.changes": {
        allowedTokens: { changes: text, link: link("Confirm or decline") },
        sampleCtx: {
            changes: "Alex Rivera: reserved on Robotics — Fall Training 2027 ($250.00 for Treehouse Members, $300.00 full price; confirm by Aug 15, 2027)",
            link: SAMPLE_URL,
        },
        defaultSubject: "Changes to your household's reserved program places",
        defaultBody: "The program's leader has changed the places held for your household:\n\n{{changes}}\n\n"
            + "A reserved place holds a seat and owes nothing until you confirm it. Confirm or decline each one by its deadline; a place not confirmed by then is released.\n\n"
            + "{{link}}",
    },
    "program.reservation.reminder": {
        allowedTokens: { programName: text, people: text, price: text, deadline: text, daysLeft: text, link: link("Confirm or decline") },
        sampleCtx: { programName: "Robotics — Fall Training 2027", people: "Alex Rivera", price: "$250.00 for Treehouse Members, $300.00 full price", deadline: "Aug 15, 2027", daysLeft: "14", link: SAMPLE_URL },
        defaultSubject: "Reminder: confirm your place on {{programName}} by {{deadline}}",
        defaultBody: "A place on {{programName}} is still reserved for {{people}}, and it needs your confirmation.\n\n"
            + "Price: {{price}}\nConfirm by: {{deadline}} ({{daysLeft}} days left)\n\n"
            + "A place not confirmed by the deadline is released.\n\n{{link}}",
    },
    "program.reservation.released": {
        allowedTokens: { programName: text, people: text, link: link("Open the program") },
        sampleCtx: { programName: "Robotics — Fall Training 2027", people: "Alex Rivera", link: SAMPLE_URL },
        defaultSubject: "Your reserved place on {{programName}} was released",
        defaultBody: "The confirmation deadline for {{programName}} has passed, so the place reserved for {{people}} was released.\n\n"
            + "You may still enroll if a seat is left.\n\n{{link}}",
    },
    "program.reservation.releasedSummary": {
        allowedTokens: { programName: text, count: text, people: text, link: link("Open the program") },
        sampleCtx: { programName: "Robotics — Fall Training 2027", count: "2", people: "Alex Rivera\nSam Lee", link: SAMPLE_URL },
        defaultSubject: "{{programName}}: {{count}} unconfirmed places released",
        defaultBody: "The confirmation deadline for {{programName}} has passed. These reserved places were never confirmed and have been released; each household has been told it may still enroll if a seat is left:\n{{people}}\n\n{{link}}",
    },
    "program.ongoingNoNextRun": {
        allowedTokens: { programName: text, endDate: text, link: link("Open the program") },
        sampleCtx: { programName: "Robotics — Summer 2026", endDate: "Aug 31, 2026", link: SAMPLE_URL },
        defaultSubject: "{{programName}} is ongoing and has no next run",
        defaultBody: "{{programName}} is ongoing, ends {{endDate}} and has no next run. The Board starts the next run or turns off ongoing; a program leader asks the Board to do one or the other.\n\n{{link}}",
    },
    "event.postEvent": {
        allowedTokens: { eventName: text, rsvpCount: text, checkinCount: text, actionLink: link("Review & Confirm Attendance") },
        sampleCtx: { eventName: "Robotics Club — Week 3", rsvpCount: "12", checkinCount: "10", actionLink: SAMPLE_URL },
        defaultSubject: "Action Required: Confirm Attendance for {{eventName}}",
        defaultBody: "Event Completed: {{eventName}}\n\n"
            + "The event {{eventName}} has finished.\n\n"
            + "Attendance Summary\nRSVPs (Attending): {{rsvpCount}}\nLogged Check-ins: {{checkinCount}}\n\n"
            + "Please review the automatically gathered attendance data and officially confirm it for our records. You can make any manual adjustments needed before confirming.\n\n"
            + "{{actionLink}}",
    },
    "participant.pendingWarning.day1": {
        allowedTokens: { programName: text },
        sampleCtx: { programName: "Robotics Club" },
        defaultSubject: "Reminder: Payment required for {{programName}}",
        defaultBody: "If not paid, your spot in {{programName}} may be released by the board. If you need a scholarship or payment plan, request one from the program's page — the Scholarship Review Team will follow up.",
    },
    "participant.pendingWarning.day3": {
        allowedTokens: { programName: text, daysLeft: text },
        sampleCtx: { programName: "Robotics Club", daysLeft: "4" },
        defaultSubject: "Please pay for {{programName}} within {{daysLeft}} days",
        defaultBody: "If not paid, your spot in {{programName}} may be released by the board. If you need a scholarship or payment plan, request one from the program's page — the Scholarship Review Team will follow up.",
    },
    "participant.pendingWarning.day6": {
        allowedTokens: { programName: text },
        sampleCtx: { programName: "Robotics Club" },
        defaultSubject: "FINAL WARNING: 24 hours left to pay for {{programName}}",
        defaultBody: "If not paid, your spot in {{programName}} may be released by the board. If you need a scholarship or payment plan, request one from the program's page — the Scholarship Review Team will follow up.",
    },

    // ── membership ──────────────────────────────────────────────────────────
    "membership.reviewNeeded": {
        allowedTokens: { actionLink: link() },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Membership: a background-check review is needed",
        defaultBody: "An application is ready for your background-check review. Please sign in to review it: {{actionLink}}",
    },
    "membership.paymentOpen": {
        allowedTokens: { actionLink: link() },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Background check complete — you can now pay your membership fee",
        defaultBody: "Good news — your household's background-check review is complete. The last step is paying your membership fee: {{actionLink}}",
    },
    "membership.paymentOpenExistingCheck": {
        allowedTokens: { actionLink: link() },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Your background check is on file — you can now pay your membership fee",
        defaultBody: "Good news — your household already holds a current background check, so no new one is needed. The last step is paying your membership fee: {{actionLink}}",
    },
    "membership.positionNeedsCheck": {
        allowedTokens: { name: text, positions: text, actionLink: link("Start your background check") },
        sampleCtx: { name: "Jordan Rivera", positions: "Board member, Finance", actionLink: SAMPLE_URL },
        defaultSubject: "Your new position needs a current background check",
        defaultBody: "Hi {{name}},\n\nYou've been given a position at the Innovation Treehouse that needs a current background check: {{positions}}. Yours isn't current.\n\nYou can start one yourself from your membership page: {{actionLink}}",
    },
    "membership.welcome": {
        allowedTokens: { actionLink: link("Visit your dashboard") },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Welcome to the Treehouse — your membership is active!",
        defaultBody: "Congratulations! Your household membership is now active. Welcome to the Innovation Treehouse community.\n\n{{actionLink}}",
    },
    "membership.renewed": {
        allowedTokens: { actionLink: link("Visit your dashboard") },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Thank you for renewing — your Treehouse membership is active!",
        defaultBody: "Thank you for renewing! Your household membership is active again — we're glad to have your family back at the Innovation Treehouse.\n\n{{actionLink}}",
    },

    // ── roles ───────────────────────────────────────────────────────────────
    "role.granted": {
        allowedTokens: { name: text, role: text },
        sampleCtx: { name: "Alex Rivera", role: "Keyholder" },
        defaultSubject: "You now hold {{role}}",
        defaultBody: "Hi {{name}},\n\nYou now hold the {{role}} role at the Innovation Treehouse.\n\nSincerely,\nInnovation Treehouse",
    },
    "role.revoked": {
        allowedTokens: { name: text, role: text },
        sampleCtx: { name: "Alex Rivera", role: "Keyholder" },
        defaultSubject: "You no longer hold {{role}}",
        defaultBody: "Hi {{name}},\n\nYou no longer hold the {{role}} role at the Innovation Treehouse.\n\nSincerely,\nInnovation Treehouse",
    },

    // ── shop tools ──────────────────────────────────────────────────────────
    "tool.certifierAdded": {
        allowedTokens: { name: text, toolName: text },
        sampleCtx: { name: "Alex Rivera", toolName: "Table Saw" },
        defaultSubject: "You are now a certifier on {{toolName}}",
        defaultBody: "Hi {{name}},\n\nYou are now a certifier on {{toolName}} at the Innovation Treehouse. You can set other people's levels on it.\n\nSincerely,\nInnovation Treehouse",
    },
    "tool.certifierRemoved": {
        allowedTokens: { name: text, toolName: text },
        sampleCtx: { name: "Alex Rivera", toolName: "Table Saw" },
        defaultSubject: "You are no longer a certifier on {{toolName}}",
        defaultBody: "Hi {{name}},\n\nYou are no longer a certifier on {{toolName}} at the Innovation Treehouse, so you can no longer set other people's levels on it.\n\nSincerely,\nInnovation Treehouse",
    },

    // ── board ───────────────────────────────────────────────────────────────
    "board.paidReject": {
        allowedTokens: { processId: text, actionLink: link("Open applications") },
        sampleCtx: { processId: "318", actionLink: SAMPLE_URL },
        defaultSubject: "Membership: a paid application was blocked at background check",
        defaultBody: "A household that already paid did not pass background-check review (application #{{processId}}). The membership has not been activated and a refund may be needed — please review and contact the household. {{actionLink}}",
    },
    "board.bgSettleStuck": {
        allowedTokens: { processId: text, actionLink: link("Open System Status") },
        sampleCtx: { processId: "318", actionLink: SAMPLE_URL },
        defaultSubject: "Membership: an application is stuck at its background-check step",
        defaultBody: "The background-check step for application #{{processId}} failed after the household's last change, so the application is waiting where it was. It is on the System Status Problems list; a sysadmin or Board member can press Retry there. {{actionLink}}",
    },
    "board.checkRejected": {
        allowedTokens: { personName: text, householdName: text, reviewId: text, actionLink: link("Open applications") },
        sampleCtx: { personName: "Alex Rivera", householdName: "Rivera", reviewId: "412", actionLink: SAMPLE_URL },
        defaultSubject: "Membership: one reviewer rejected a background check",
        defaultBody: "One reviewer rejected the background check of {{personName}} ({{householdName}}), review #{{reviewId}}. It is not decided: a second reviewer may still decide it, or the Board may reset it. Until then, only the Board and the background-check reviewers should know. {{actionLink}}",
    },
    "board.checkSplit": {
        allowedTokens: { personName: text, householdName: text, reviewId: text, actionLink: link("Open applications") },
        sampleCtx: { personName: "Alex Rivera", householdName: "Rivera", reviewId: "412", actionLink: SAMPLE_URL },
        defaultSubject: "Membership: reviewers disagree about a background check",
        defaultBody: "One reviewer approved and one rejected the background check of {{personName}} ({{householdName}}), review #{{reviewId}}. It waits for the Board to reset it, and then two reviewers decide again; the reviewer who rejected it may still change to approve instead. Until then, only the Board and the background-check reviewers should know. {{actionLink}}",
    },
    "board.checkRejectedTwice": {
        allowedTokens: { personName: text, householdName: text, reviewId: text, actionLink: link("Open applications") },
        sampleCtx: { personName: "Alex Rivera", householdName: "Rivera", reviewId: "412", actionLink: SAMPLE_URL },
        defaultSubject: "Membership: two reviewers rejected a background check",
        defaultBody: "Two reviewers rejected the background check of {{personName}} ({{householdName}}), review #{{reviewId}}. Any check date they held has ended, so they no longer count as a supervising adult. Positions they hold and the household's membership were not changed. Please decide what the Board does. Resetting the review brings the date back. {{actionLink}}",
    },
    "board.paymentException": {
        // blurb: the exception kind's fixed description, kept in code (decision B-1).
        allowedTokens: { kind: text, blurb: text, exceptionId: text, actionLink: link("Open payment problems") },
        sampleCtx: { kind: "CHARGEBACK", blurb: "a chargeback/dispute was filed against an active membership/enrollment's payment", exceptionId: "57", actionLink: SAMPLE_URL },
        defaultSubject: "Payment problem ({{kind}}) — board action needed",
        defaultBody: "A payment problem needs the board's attention: {{blurb}} (#{{exceptionId}}). Nothing was changed automatically. {{actionLink}}",
    },
    "board.pendingDigest": {
        allowedTokens: { approachingCount: text, overdueCount: text, approachingList: text, overdueList: text },
        sampleCtx: { approachingCount: "1", overdueCount: "1", approachingList: "Alex Rivera — Robotics Club (day 3)", overdueList: "Sam Lee — Pottery (day 8)" },
        defaultSubject: "Non-payment digest: {{approachingCount}} approaching deadline, {{overdueCount}} overdue",
        defaultBody: "Approaching deadline (3+ days unpaid, final warning at day 6)\n{{approachingList}}\n\n"
            + "Overdue (7+ days) — action needed: remove the enrollment or contact the household\n{{overdueList}}",
    },
    "board.unpaidClaims": {
        allowedTokens: { programName: text, names: text, actionLink: link("Open the program") },
        sampleCtx: { programName: "Robotics Club", names: "Alex Rivera\nSam Lee", actionLink: SAMPLE_URL },
        defaultSubject: "Unpaid program claims: {{programName}}",
        defaultBody: "The sale for {{programName}} ended a week ago. These claims are still unpaid:\n{{names}}\n\n{{actionLink}}",
    },
    "board.programAgeMisfit": {
        allowedTokens: { programName: text, count: text, people: text, actionLink: link("Open the program") },
        sampleCtx: { programName: "Robotics Club", count: "1", people: "Alex Rivera: 13 at the start date (paid)", actionLink: SAMPLE_URL },
        defaultSubject: "Program \"{{programName}}\": {{count}} enrolled no longer fit its ages",
        defaultBody: "An edit to the dates or age limits of {{programName}} leaves these enrolled people outside its ages at the start date. Nothing was changed; please decide with the program leader and the families.\n{{people}}\n\n{{actionLink}}",
    },

    "board.youthHouseholdLead": {
        allowedTokens: { personName: text, householdName: text, actionLink: link("Open the household") },
        sampleCtx: { personName: "Alex Rivera", householdName: "Rivera", actionLink: SAMPLE_URL },
        defaultSubject: "Household lead under 18: {{personName}}",
        defaultBody: "A date of birth saved for {{personName}}, a lead of {{householdName}}, shows they are under 18. They are still its lead; nothing was changed. Please decide with the household. {{actionLink}}",
    },

    "board.notRenewing": {
        allowedTokens: { householdName: text, personName: text, year: text, actionLink: link("Open the household") },
        sampleCtx: { householdName: "Rivera", personName: "Alex Rivera", year: "2027-2028", actionLink: SAMPLE_URL },
        defaultSubject: "Not renewing: {{householdName}} for {{year}}",
        defaultBody: "{{personName}}, a lead of {{householdName}}, says the household won't renew for {{year}}. Its membership continues to the end of the paid year, and renewal emails for {{year}} stop. There is nothing to approve; the family can still renew. {{actionLink}}",
    },

    "board.supervisionMonthly": {
        allowedTokens: { month: text, items: text },
        sampleCtx: {
            month: "November 2026",
            items: "Closed by the nightly run: Alex Rivera, checked in Nov 6, 2026, 4:10 PM\nA youth arrived while the room was short of two-deep: Nov 9, 2026, 5:05 PM\nLeft a youth without two-deep cover: Sam Lee checked out Nov 12, 2026, 7:45 PM",
        },
        defaultSubject: "Supervision report for {{month}}",
        defaultBody: "Supervision report for {{month}}.\n\n{{items}}",
    },

    // ── Problems list (lib/problems.ts) ─────────────────────────────────────
    // Ids, steps and dates only: no error text, amounts, donor or vendor names.
    "ops.problemsDigest": {
        allowedTokens: { count: text, items: text, actionLink: link("Open System Status") },
        sampleCtx: {
            count: "2",
            items: "expense, QuickBooks posting: 7f3c, stuck since Nov 6, 2026, 2:00 AM\nScheduled job qbo-posting: last ran Nov 5, 2026, 2:00 AM",
            actionLink: SAMPLE_URL,
        },
        defaultSubject: "Receipt flow: {{count}} problem(s) waiting on a person",
        defaultBody: "These are waiting on a person. System Status lists each one with a link to its page where it has one.\n\n{{items}}\n\n{{actionLink}}",
    },

    // ── finance ─────────────────────────────────────────────────────────────
    "finance.receiptMailCeiling": {
        allowedTokens: { unresolved: text, waiting: text, actionLink: link("Open the incoming receipt queue") },
        sampleCtx: { unresolved: "500", waiting: "4", actionLink: SAMPLE_URL },
        defaultSubject: "Receipts: mail intake paused",
        defaultBody: "{{unresolved}} mailed item(s) are held or deferred in the incoming receipt queue, the most the receipt mailbox stores. Mail intake has paused storing more: today's mail run left {{waiting}} file(s) from unknown or unverified senders, or from members over their daily upload limit, waiting in the mailbox. Nothing was refused, and no sender was told anything. Receipts from members within their limit are still read. Once queued items are resolved or released, the next run reads the waiting mail as if there had been no pause. {{actionLink}}",
    },
    "finance.receiptMailSenderCap": {
        allowedTokens: { sender: text, waiting: text, cap: text, actionLink: link("Open the incoming receipt queue") },
        sampleCtx: { sender: "pat@example.org", waiting: "50", cap: "50", actionLink: SAMPLE_URL },
        defaultSubject: "Receipts: one sender reached the mailed-receipt cap",
        defaultBody: "{{sender}} has {{waiting}} mailed receipt(s) waiting to be read or reviewed, at or over the cap of {{cap}} per sender. Their new mailed receipts are refused, and they are told to send more once those are done. Other senders are not affected. Almost no one has more than a few waiting, so this may be a taken-over account or a mistake: check with them. You get this once until they are under the cap again. {{actionLink}}",
    },
    "finance.incomePostCap": {
        allowedTokens: { created: text, limit: text, remaining: text, actionLink: link("Open income reconciliation") },
        sampleCtx: { created: "25", limit: "number of deposits", remaining: "3", actionLink: SAMPLE_URL },
        defaultSubject: "Income: deposit creation stopped at its per-run cap",
        defaultBody: "Today's income run created {{created}} QuickBooks deposit(s) and stopped at its per-run {{limit}} cap; {{remaining}} payout(s) are still waiting. Nothing else was posted. {{actionLink}}",
    },

    "finance.receiptMailAgeing": {
        // since: ", the oldest received <date>", or empty when the date is unknown.
        allowedTokens: { messages: text, since: text, actionLink: link("Open the incoming receipt queue") },
        sampleCtx: { messages: "6", since: ", the oldest received Sat, 07 Mar 2026 10:05:00 GMT", actionLink: SAMPLE_URL },
        defaultSubject: "Receipts: mailed receipts will be missed within 10 days",
        defaultBody: "Mail runs did not finish reading {{messages}} message(s) in the receipt mailbox{{since}}. The oldest are at least 20 days old and leave the 30-day reading window within 10 days; no receipt is made from a message once it has left. Open the receipt mailbox in Gmail and upload or forward them again. {{actionLink}}",
    },
    "finance.incomeBucketUnusable": {
        allowedTokens: { bucketName: text, issue: text, itemCount: text, actionLink: link("Open income items") },
        sampleCtx: { bucketName: "Robotics", issue: "is archived", itemCount: "4", actionLink: SAMPLE_URL },
        defaultSubject: "Income: a budget-owner bucket can't take sales",
        defaultBody: "The budget-owner bucket {{bucketName}} {{issue}}. {{itemCount}} store item(s) are assigned to it, and payouts with their sales wait until you restore the bucket or its Class, or reassign the items. {{actionLink}}",
    },
    "finance.bucketClassUnusable": {
        allowedTokens: { bucketName: text, issue: text, actionLink: link("Open budgets") },
        sampleCtx: {
            bucketName: "Robotics",
            issue: "Robotics's QuickBooks Class Programs:Robotics is inactive in QuickBooks. Lines in this bucket will wait until you pick an active Class or reactivate it in QuickBooks.",
            actionLink: SAMPLE_URL,
        },
        defaultSubject: "Budgets: the bucket {{bucketName}} can't take lines",
        defaultBody: "{{issue}} {{actionLink}}",
    },
    "finance.bucketApproverAdded": {
        allowedTokens: { name: text, role: text, bucketName: text, actionLink: link("here") },
        sampleCtx: { name: "Alex Rivera", role: "the owner", bucketName: "Robotics", actionLink: SAMPLE_URL },
        defaultSubject: "You are now {{role}} of the {{bucketName}} budget",
        defaultBody: "Hi {{name}},\n\n"
            + "You are now {{role}} of the Innovation Treehouse budget bucket {{bucketName}}, so you approve its expenses.\n\n"
            + "You can see it {{actionLink}}.\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "finance.bucketApproverRemoved": {
        allowedTokens: { name: text, role: text, bucketName: text },
        sampleCtx: { name: "Alex Rivera", role: "the owner", bucketName: "Robotics" },
        defaultSubject: "You are no longer {{role}} of the {{bucketName}} budget",
        defaultBody: "Hi {{name}},\n\n"
            + "You are no longer {{role}} of the Innovation Treehouse budget bucket {{bucketName}}, so you no longer approve its expenses.\n\n"
            + "Sincerely,\nInnovation Treehouse",
    },
    "finance.incomeSweepIncomplete": {
        allowedTokens: { since: text, actionLink: link("Open income reconciliation") },
        sampleCtx: { since: "2026-10-01", actionLink: SAMPLE_URL },
        defaultSubject: "Income: the daily check for stray QuickBooks deposits could not see them all",
        defaultBody: "QuickBooks returned more deposits created since {{since}} than the daily check reads at once, so a deposit the app created may sit in QuickBooks unlinked. Check recent deposits that carry a checkin key in their memo. {{actionLink}}",
    },
    "finance.expensePaymentAccount": {
        // accountKind: "a <type> account", or "not in QuickBooks".
        allowedTokens: { accountId: text, accountKind: text, actionLink: link("Open the books map") },
        sampleCtx: { accountId: "35", accountKind: "a Expense account", actionLink: SAMPLE_URL },
        defaultSubject: "Expenses: QuickBooks posting is off until the payment account is fixed",
        defaultBody: "The books map's \"Organisation card\" account (QuickBooks id {{accountId}}) is {{accountKind}}. Expenses post only from a Bank or Credit Card account, so none are posting. {{actionLink}}",
    },
    "finance.expenseSweepIncomplete": {
        allowedTokens: { since: text, actionLink: link("Open expenses") },
        sampleCtx: { since: "2026-10-01", actionLink: SAMPLE_URL },
        defaultSubject: "Expenses: the daily check for stray QuickBooks entries could not see them all",
        defaultBody: "QuickBooks returned more purchases or bills created since {{since}} than the daily check reads at once, so an entry the app created may sit in QuickBooks unlinked. Check recent purchases and bills that carry a checkin key in their memo. {{actionLink}}",
    },
    "finance.donationDepositHandOver": {
        allowedTokens: { batches: text, actionLink: link("Open booking batches") },
        sampleCtx: { batches: "D-1001: it has no disbursement date", actionLink: SAMPLE_URL },
        defaultSubject: "Donations: a finished giving-platform batch has no deposit",
        defaultBody: "These finished batches could not be handed over for booking, so no deposit is on its way for them: {{batches}}. Settle each one in QuickBooks by hand and record why. This message comes once for each batch. {{actionLink}}",
    },
    "finance.inKindSweepIncomplete": {
        allowedTokens: { since: text, actionLink: link("Open the in-kind queue") },
        sampleCtx: { since: "2026-10-01", actionLink: SAMPLE_URL },
        defaultSubject: "Gifts of goods: the daily check for stray QuickBooks journal entries could not see them all",
        defaultBody: "QuickBooks returned more journal entries created since {{since}} than the daily check reads at once, so a journal entry the app created for a gift of goods may sit in QuickBooks unlinked. Check recent journal entries that carry a checkin key in their memo. {{actionLink}}",
    },

    // ── donation ────────────────────────────────────────────────────────────
    // A gift of goods' thank-you letter. No token carries a value, a total or a bucket.
    "donation.inKindThanks": {
        allowedTokens: { goods: text, dateGiven: text, orgName: text, taxIdNumber: text, donorName: text },
        sampleCtx: { goods: "2 × drill press, 1 × shop vacuum", dateGiven: "March 7, 2026", orgName: "Example Makerspace", taxIdNumber: "12-3456789", donorName: "Alex Rivera (Rivera Tools)" },
        defaultSubject: "Thank you for your gift to {{orgName}}",
        defaultBody: "Thank you for your donation of {{goods}} on {{dateGiven}} to benefit the programs at the {{orgName}}. Your contribution is greatly appreciated! {{orgName}} is a non-profit corporation and is tax-exempt under Section 501(c)(3) of the Internal Revenue Code. Our Employer Identification Number is {{taxIdNumber}}.\n\nWe have not given you any goods or services as a direct result of your contribution to the {{orgName}}.\n\nThank you very much for your support!",
    },

    // ── receipt ─────────────────────────────────────────────────────────────
    "receipt.mailReplyCredited": {
        // from: "you emailed", or "emailed from <address>" when another address sent it.
        allowedTokens: { creditedName: text, from: text, when: text, actionLink: link("Review it in My receipts") },
        sampleCtx: { creditedName: "Alex Rivera", from: "you emailed", when: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Receipt received",
        defaultBody: "Hi {{creditedName}}, a receipt {{from}} on {{when}} is now in your receipts, credited to you. {{actionLink}}.\n\nNot yours? Discard it there, and reply to this message to tell us.",
    },
    "receipt.mailReplySender": {
        allowedTokens: { when: text, creditedName: text },
        sampleCtx: { when: "March 7, 2026", creditedName: "Alex Rivera" },
        defaultSubject: "Receipt received",
        defaultBody: "We received the receipt you emailed on {{when}}. It is credited to {{creditedName}}, who reviews it.\n\nIf you did not send this email, reply to this message and tell us.",
    },

    // address: an extra receipt address the person added for themself on their household page.
    "receipt.mailAliasConfirmed": {
        allowedTokens: { name: text, address: text },
        sampleCtx: { name: "Alex Rivera", address: "alex.work@example.com" },
        defaultSubject: "Receipt address confirmed",
        defaultBody: "Hi {{name}},\n\nFinance has confirmed {{address}} as one of your receipt addresses. Receipts you email from it are now credited to you.",
    },
    "receipt.mailAliasRemoved": {
        allowedTokens: { name: text, address: text },
        sampleCtx: { name: "Alex Rivera", address: "alex.work@example.com" },
        defaultSubject: "Receipt address removed",
        defaultBody: "Hi {{name}},\n\nFinance has removed {{address}} from your receipt addresses, so receipts emailed from it are no longer credited to you. If it is yours, add it again on your household page.",
    },

    // The refused files are listed after this text by the sender, whatever the Board saves here.
    "receipt.mailRefused": {
        allowedTokens: { when: text },
        sampleCtx: { when: "March 7, 2026" },
        defaultSubject: "Receipt not accepted",
        defaultBody: "We read the email you sent to the receipt mailbox on {{when}}.",
    },

    // receipt: "your receipt" to its uploader, "a receipt for your reimbursement" to the person reimbursed.
    "receipt.rejected": {
        allowedTokens: { name: text, receipt: text, retailer: text, date: text, actionLink: link("Open the receipt") },
        sampleCtx: { name: "Alex Rivera", receipt: "your receipt", retailer: "Hardware Depot", date: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Receipt not accepted",
        defaultBody: "Hi {{name}},\n\nFinance did not accept {{receipt}}.\n\nRetailer: {{retailer}}\nDate: {{date}}\n\nThe reason is on the receipt. {{actionLink}}",
    },

    // To the person reimbursed alone, so the copy names no one else.
    "receipt.confirmationRequested": {
        allowedTokens: { name: text, receipt: text, retailer: text, date: text, actionLink: link("Check and confirm the receipt") },
        sampleCtx: { name: "Alex Rivera", receipt: "a receipt for your reimbursement", retailer: "Hardware Depot", date: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Please confirm a receipt for your reimbursement",
        defaultBody: "Hi {{name}},\n\nPlease confirm {{receipt}}. It is waiting for you, and it can't be approved or paid until you do.\n\nRetailer: {{retailer}}\nDate: {{date}}\n\n{{actionLink}}",
    },
    "receipt.confirmationReminder": {
        allowedTokens: { name: text, receipt: text, retailer: text, date: text, actionLink: link("Check and confirm the receipt") },
        sampleCtx: { name: "Alex Rivera", receipt: "a receipt for your reimbursement", retailer: "Hardware Depot", date: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Reminder: please confirm a receipt for your reimbursement",
        defaultBody: "Hi {{name}},\n\nPlease confirm {{receipt}}. It has been waiting for you for at least a week, and it can't be approved or paid until you do.\n\nRetailer: {{retailer}}\nDate: {{date}}\n\n{{actionLink}}",
    },

    // ── expense ─────────────────────────────────────────────────────────────
    // receipt: as for receipt.rejected.
    "expense.lineRejected": {
        allowedTokens: { name: text, receipt: text, retailer: text, date: text, actionLink: link("Open the receipt") },
        sampleCtx: { name: "Alex Rivera", receipt: "your receipt", retailer: "Hardware Depot", date: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Receipt reviewed: a line was not approved",
        defaultBody: "Hi {{name}},\n\nFinance has finished reviewing {{receipt}}, and at least one of its lines was not approved.\n\nRetailer: {{retailer}}\nDate: {{date}}\n\nWhat was not approved, and why, is on the receipt. {{actionLink}}",
    },
    "expense.reimbursementComplete": {
        allowedTokens: { name: text, receipt: text, retailer: text, date: text, actionLink: link("Open the receipt") },
        sampleCtx: { name: "Alex Rivera", receipt: "your receipt", retailer: "Hardware Depot", date: "March 7, 2026", actionLink: SAMPLE_URL },
        defaultSubject: "Reimbursement approved",
        defaultBody: "Hi {{name}},\n\nFinance has signed off {{receipt}} and sent it to the books. The reimbursement is approved and with finance to pay; it has not been paid yet.\n\nRetailer: {{retailer}}\nDate: {{date}}\n\n{{actionLink}}",
    },

    // ── shopify ─────────────────────────────────────────────────────────────
    "shopify.error": {
        allowedTokens: { intro: text, errorDetail: text },
        sampleCtx: { intro: "An error occurred in the Shopify integration while creating the variant for program: Robotics Club.", errorDetail: "Shopify API returned 422: Variant price is invalid" },
        defaultSubject: "Shopify Integration Error",
        defaultBody: "{{intro}}\n\nError details:\n\n{{errorDetail}}",
    },

    // ── trustedAdult ────────────────────────────────────────────────────────
    "trustedAdult.boardReview": {
        allowedTokens: { actionLink: link("Review it") },
        sampleCtx: { actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult: a disclosure needs board review",
        defaultBody: "A trusted-adult disclosure is awaiting board review. {{actionLink}}.",
    },
    "trustedAdult.requestInfo": {
        allowedTokens: { note: text, actionLink: link("View your trusted adults") },
        sampleCtx: { note: "Please add a phone number for this adult.", actionLink: SAMPLE_URL },
        defaultSubject: "The board needs more information about a trusted adult",
        defaultBody: "{{note}}\n\n{{actionLink}}.",
    },
    "trustedAdult.deniedRevoked": {
        allowedTokens: { adultName: text, actionLink: link("View your trusted adults") },
        sampleCtx: { adultName: "Pat Morgan", actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult no longer authorized: {{adultName}}",
        defaultBody: "The board did not approve {{adultName}}, and any prior approval has been revoked. They are no longer authorized at the front desk. You may submit a new request if things change.\n\n{{actionLink}}.",
    },
    "trustedAdult.changeNotApproved": {
        // until: " (valid until YYYY-MM-DD)", or empty when the approval has no end date.
        allowedTokens: { adultName: text, until: text, actionLink: link("View your trusted adults") },
        sampleCtx: { adultName: "Pat Morgan", until: " (valid until 2027-06-30)", actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult change not approved: {{adultName}}",
        defaultBody: "The board did not approve your recent change to {{adultName}}. The previously approved arrangement{{until}} remains in effect. You can submit a new change any time.\n\n{{actionLink}}.",
    },
    "trustedAdult.notApproved": {
        allowedTokens: { adultName: text, actionLink: link("View your trusted adults") },
        sampleCtx: { adultName: "Pat Morgan", actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult not approved: {{adultName}}",
        defaultBody: "The board did not approve {{adultName}}. You may submit a new request if things change.\n\n{{actionLink}}.",
    },
    "trustedAdult.overrideDecided": {
        allowedTokens: { adultName: text, action: text, actionLink: link("View your trusted adults") },
        sampleCtx: { adultName: "Pat Morgan", action: "revoked", actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult no longer authorized: {{adultName}}",
        defaultBody: "The board has {{action}} {{adultName}}. They are no longer authorized at the front desk. You may submit a new request if things change.\n\n{{actionLink}}.",
    },
    "trustedAdult.expiring": {
        allowedTokens: { deadline: text, actionLink: link("View your trusted adults") },
        sampleCtx: { deadline: "2027-06-30", actionLink: SAMPLE_URL },
        defaultSubject: "A trusted adult approval is expiring soon",
        defaultBody: "This board-approved trusted adult expires on {{deadline}}. You can resubmit it for board review in one click — no need to re-enter anything.\n\n{{actionLink}}.",
    },
    "trustedAdult.expired": {
        allowedTokens: { adultName: text, actionLink: link("View your trusted adults") },
        sampleCtx: { adultName: "Pat Morgan", actionLink: SAMPLE_URL },
        defaultSubject: "Trusted adult approval expired: {{adultName}}",
        defaultBody: "The board's approval of {{adultName}} has expired. They are no longer authorized at the front desk. You can resubmit them for board review in one click — no need to re-enter anything.\n\n{{actionLink}}.",
    },

    // ── scholarship ─────────────────────────────────────────────────────────
    "scholarship.membershipReview": {
        allowedTokens: { householdId: text, requestKind: text, actionLink: link() },
        sampleCtx: { householdId: "42", requestKind: "Payment plan", actionLink: SAMPLE_URL },
        defaultSubject: "New membership scholarship / payment-plan request (household {{householdId}})",
        defaultBody: "The Scholarship Review Team has a new membership scholarship / payment-plan request to review.\n\n"
            + "What they asked for: {{requestKind}}\n\n"
            + "Review it here: {{actionLink}}",
    },
    "scholarship.programReview": {
        allowedTokens: { personName: text, programName: text, requestKind: text, actionLink: link() },
        sampleCtx: { personName: "Alex Rivera", programName: "Robotics Club", requestKind: "Payment plan", actionLink: SAMPLE_URL },
        defaultSubject: "New scholarship / payment-plan request: {{personName}} — {{programName}}",
        defaultBody: "The Scholarship Review Team has a new request to review.\n\n"
            + "{{personName}} requested a scholarship / payment plan for {{programName}}.\n\n"
            + "What they asked for: {{requestKind}}\n\n"
            + "Review it here: {{actionLink}}",
    },
    "scholarship.ackMembership": {
        allowedTokens: {},
        sampleCtx: {},
        defaultSubject: ACK_SUBJECT,
        defaultBody: "Hi — we've received your household's scholarship / payment-plan request for your Treehouse membership fee. "
            + "The Scholarship Review Team will review it and follow up.",
    },
    "scholarship.ackProgram": {
        allowedTokens: { programName: text },
        sampleCtx: { programName: "Robotics Club" },
        defaultSubject: ACK_SUBJECT,
        defaultBody: "Hi — we've received your scholarship / payment-plan request for {{programName}}. "
            + "The Scholarship Review Team will review it and follow up. Your spot is held while they do.",
    },
    "scholarship.ackProgramHoldFailed": {
        allowedTokens: {},
        sampleCtx: {},
        defaultSubject: ACK_SUBJECT,
        defaultBody: "Your scholarship / payment-plan request has been recorded and the Scholarship Review Team notified. A seat-reservation step needs a board member to finish it — nothing more is required from you.",
    },

    // ── outreach ────────────────────────────────────────────────────────────
    "outreach.opening": {
        allowedTokens: OUTREACH_TOKENS,
        sampleCtx: OUTREACH_SAMPLE,
        defaultSubject: "Time to renew your Innovation Treehouse membership",
        defaultBody: "Hi {{name}},\n\nMembership for the new year is open. Renew before {{deadline}} here:\n\n{{actionLink}}\n\nQuestions? Reply to this email.",
    },
    "outreach.reminder": {
        allowedTokens: OUTREACH_TOKENS,
        sampleCtx: OUTREACH_SAMPLE,
        defaultSubject: "Reminder: renew by {{deadline}}",
        defaultBody: "Hi {{name}},\n\nMembership for the new year closes on {{deadline}}. If you haven't yet, renew here:\n\n{{actionLink}}\n\nQuestions? Reply to this email.",
    },
} satisfies Record<string, TemplateSpec>;

export type TemplateKey = keyof typeof REGISTRY;

/** The values a key's body and subject take: every allowed token, as a string. */
export type TemplateCtx<K extends TemplateKey> = Record<keyof (typeof REGISTRY)[K]["allowedTokens"], string>;
