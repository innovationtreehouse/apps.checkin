# Kiosk host layer

What runs on the Raspberry Pi around the client container. It cannot update
itself, so each change here costs an SSH session. Plan: `docs/in-design/KIOSK_CONTAINER.md`.

| File | Job |
| --- | --- |
| `kiosk-client.service` | Runs the container at the recorded digest; always restarts |
| `kiosk-update.timer` | Hourly, 23:00 to 05:00: `kioskctl check-release` |
| `kiosk-urgent.timer` | Every five minutes: `kioskctl check-urgent`, registry only |
| `kiosk-reboot.timer` | 03:30: `kioskctl reboot`, which waits for a running swap to finish |
| `kiosk-browser` | Openbox autostart loop; relaunches Chromium on exit or on the restart marker |
| `kioskctl` | `status`, `deploy sha256:<digest>`, `back`, `reboot`, and the two timer checks |
| `install.sh` | Sets all of this up in place and starts nothing |
| `host.conf.example` | Becomes `/etc/kiosk/host.conf`: image, tag names, health command |

## Install

```bash
sudo client/host/install.sh <kiosk-user>
```

Needs Docker with the buildx plugin, and `flock`. The closing lines it prints say
what to set and what to start. It makes `/etc/kiosk/client.key` readable only by
the container's user (`KIOSK_UID`, mode 0600), and the service sets that owner and
strips any group or other access at each start.

A re-run keeps an existing `/etc/kiosk/host.conf`. If `KIOSK_HEALTH_CMD` is empty
or missing there, it finishes with a warning: until the line is set, `kioskctl`
refuses `check-release`, `check-urgent`, `deploy` and `back`, so the kiosk takes
no updates.

It turns on NTP; the nightly check logs a warning while the clock is not synced and updates anyway.

## How an image moves

A check compares the tag's digest with what is recorded. If it differs, the kiosk
pulls the image, restarts the service and runs `KIOSK_HEALTH_CMD` inside the
container until it passes or `KIOSK_HEALTH_TIMEOUT` ends. `kioskctl` adds the
`docker exec kiosk-client` itself, so the command is `python /app/healthcheck.py`
and does not start with docker. On failure the kiosk goes
back to the old digest and records the new one as failed, and the nightly check
skips a failed digest.

- A registry or pull failure moves nothing and is retried at the next check.
- A forced digest is recorded after the pull and before the swap, so it is applied
  once. Only a new digest on `kiosk-urgent` forces again.
- The first urgent check on a new or reinstalled Pi records the tag's digest and
  moves nothing, so an old force is not applied at any hour.
- `deploy` and `back` record the digest they leave as failed, so the nightly check
  does not return to it until the release tag moves on.

State lives in `/var/lib/kiosk-host`, which the container cannot reach.

## Forcing or withdrawing a release

Each prod release publishes the image to Amazon ECR Public, tests that exact image
on the flow and browser tiers, and only then moves `kiosk-release`, so kiosks
update overnight. A failed test leaves the tag where it was. To move them sooner, or to withdraw a bad release, run **Force
kiosk update** in GitHub Actions.

1. Enter a release tag (`v1.2.3`) or a digest from an earlier run's summary. To
   withdraw a release, enter the last good one.
2. Another person approves the run in the `kiosk-force` environment. A force
   skips the tests: it is for a door that is already wrong.
3. Kiosks apply it within five minutes, or when they reconnect. Badges during the
   restart are missed and a live close prompt is lost; the scan queue is safe.

The run summary records who started and who approved it, what was forced, and
where both tags were before.

- Each run publishes the image under a digest of its own, so forcing the same image
  twice swaps both times. Re-running a run does not force again, and a forced image
  that failed is retried only by a new run.
- The next release moves `kiosk-release` forward as usual. Re-running a withdrawn
  release's deploy publishes it again.

## Limits

A power cut between the swap and the health check leaves the new digest in place
with no rollback. A new force, or `kioskctl back` over SSH, recovers it.

A force published before a new Pi's first urgent check is recorded, not applied.
Forcing also moves `kiosk-release`, so it lands at the next nightly window.

The nightly reboot waits up to 30 minutes for the update lock, then reboots anyway
so a hung pull cannot stop reboots for good. While it waits, the timer checks
do not start, so they cannot take the lock ahead of it.

## Tests

`client/test_host_layer.py` runs `kioskctl` against a fake `docker` on PATH.
