# Check-in state machine

The intended behaviour of check-in, check-out and closing the building.

**Source:** the Claude Doc "CheckMeIn check-in state machine"
(<https://claude.ai/code/artifact/ff104db1-f70e-4c60-97b0-5d75e8cd1ed1>),
assembled from the owner's rulings and signed off by the owner on 2026-10-11
and 2026-10-12; copied here 2026-10-12 from revision 12. That doc also lists
where the code differed at `main@1f2b2c826`; those gaps are tracked as work,
not here. Updated for the Board ruling of 2026-10-27: nobody closes from the web, which
replaces the 2026-10-11 sign-off on a web close.

## Principles

- **Trust people.** A scan means what the person meant by it.
- **The kiosk is the eyes in the building.** The keyholder at the kiosk decides
  whether the building is being closed. The server records that decision; it
  does not re-judge it.
- **Never lose a scan.** Every badge read is saved before anything else
  happens, and is eventually applied.
- **Apply, then review.** A late, out-of-order or odd scan is still applied, and
  is also flagged for a human. Nothing is held back instead of applied.
- **The web never claims more than it knows.** It shows building state only
  while it can hear from the kiosk.

## A person: IN or OUT

```mermaid
stateDiagram-v2
    [*] --> OUT
    OUT --> IN: scan (IN)
    IN --> OUT: scan (OUT)
    IN --> OUT: building closed
    IN --> IN: scan IN again: recorded, flagged, no change
    OUT --> OUT: scan OUT again: recorded, flagged, no change
```

1. **A scan flips the person.** The kiosk shows the direction it is about to
   record, and that is what is recorded.
2. **Nothing blocks a check-in.** With no keyholder in, the person is still
   checked in; the visit is marked **no keyholder** unless a keyholder checks
   in within 10 minutes.
3. **A scan that doesn't fit** (IN while IN, OUT while OUT) is recorded and
   flagged; the person's state does not change.
4. **Repeat reads of the same badge within 2 seconds are one scan.** The kiosk
   filters them when the badge is read, before queueing or sending, so it works
   the same offline. The server only ignores exact duplicates (the same scan
   sent twice).
5. **Late scans** (queued offline) are applied in scan order, at scan time. A
   scan more than 10 minutes late, out of order, or with a suspect kiosk clock
   is applied **and** flagged.
6. **Scan times come from the server's clock,** as the kiosk last measured it,
   plus the time elapsed since. A queued scan with a close inside the time's
   uncertainty is applied at its time **and** flagged: which side of the close it
   belongs on can't be known. Board ruling 2026-10-27; owner ruling
   2026-10-31.

## The building: open is derived, close is an event

- No stored open/closed switch. **Open** means at least one keyholder is IN.
- **Close** is the only building-level event: "keyholder K closed the building
  at time t". Everyone still IN becomes OUT with departure time t. The close is
  recorded (who, when, from where) as its audit trail.
- People still IN at a close are treated as forgotten badge-outs, not as people
  inside.

## Closing the building

Only a keyholder closes the building, at the kiosk. A board member who needs to close it must be a keyholder.

```mermaid
flowchart TD
    A[Keyholder scans OUT at the kiosk] --> B{Does the kiosk show anyone else IN?}
    B -- No --> N[Kiosk warns: you are closing; the building should be empty] --> C[Close at the scan time]
    B -- Yes, keyholder or not --> D[Kiosk: scan again within 15 s to close]
    D -- Same badge again, after 2 s --> C
    D -- No second scan, or another badge --> E[Only this keyholder leaves; the other scan is processed normally]
```

1. **Kiosk, alone:** a keyholder's OUT when the kiosk shows nobody else IN
   closes the building on one scan, with the warning "You are closing the
   building. The building should be empty."
2. **Kiosk, others shown:** the kiosk lists who it thinks is in and asks for a
   second scan of the same badge within 15 seconds; that closes. No second
   scan, or any other badge scanning, means only the keyholder leaves (the
   other scan is processed normally). Applies whoever is shown, other
   keyholders included.
3. **Offline:** the same, using what the kiosk shows. The kiosk queues "close
   at t"; the server applies it whenever it arrives, with departures at t. A
   late close is not held for review.
4. **The server never second-guesses a close:** no freshness window, no
   server-issued token, and a comparison against its own records and clock only.
5. **The web cannot stop a kiosk close.** No web action (correcting a visit,
   changing roles) prevents or undoes a close confirmed at the kiosk, live or queued.
6. **Arrivals after a close** start a new visit. A close never departs a visit
   that began after its time t (allowing small clock skew).
7. **The nightly close** departs each visit still open at the first scheduled
   nightly close after its arrival (the `nightly` entry of `CRON_SCHEDULES`,
   set by infrastructure), or at the run's time if that is earlier. A missed or
   late run still stamps the close that should have ended the visit. With no
   schedule, it departs them at the run's time. Its close row records the run.
   Owner ruling 2026-12-13.

## The kiosk

- **Saves every scan first,** then sends it; removes it from the queue only once
  the server has it. A restart never loses a scan.
- **Never blank:** shows the server's roster plus its own queued scans, and keeps
  showing that view offline.
- **Keeps one server-time sample** for scan times, signing, its clock warning and
  clearing its own view at 23:00 when it has not heard from the server. The clear
  sends the server nothing; the server's 23:00 run stays the one close of record.
  Roster replies and scan acknowledgements name the latest nightly close whose run
  has ended.
  Owner ruling 2026-10-31.
- **Asks for the second scan itself.** The close confirmation happens at the
  kiosk, not the server.

## The web

- **Reads.** No check-in, check-out, force checkout or close. Corrections apply
  to closed visits; times are corrected on the visit edit screen. Board ruling
  2026-10-27.
- **Overlaps.** A website insert or edit that overlaps the person's open visit is
  refused; one that overlaps a closed visit applies and is flagged for review.
- **Roster marks.** A Present mark, made after the session starts and with a
  departure, links a kiosk visit covering the session or else creates a closed
  visit. It never opens or ends a visit.
- **Which close ended a visit.** The visit's own link to the close decides. The
  close log is never edited; a pull-back's log row names the close it replaced.
- **With a recent kiosk heartbeat and no scans waiting to send:** shows who is in, whether the building is
  open, and supervision state. No-keyholder visits are shown as such and never
  make the building look open.
- **With scans waiting:** says it is syncing N scans instead of showing occupancy,
  open/closed or supervision as fact. Board ruling 2026-10-27.
- **Without a recent heartbeat:** says it can't confirm building state ("kiosk last seen X
  ago") instead of showing occupancy, open/closed or supervision as fact.
