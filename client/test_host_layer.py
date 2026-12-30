"""Decisions of client/host/kioskctl, driven through fakes on PATH."""
import fcntl
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
KIOSKCTL = os.path.join(HERE, "host", "kioskctl")
INSTALL = os.path.join(HERE, "host", "install.sh")

A = "sha256:" + "a" * 64
B = "sha256:" + "b" * 64
C = "sha256:" + "c" * 64
D = "sha256:" + "d" * 64

FAKES = {
    "docker": r"""#!/usr/bin/env bash
echo "docker $*" >>"$FAKE/log"
case "$1" in
  buildx) [ "$2" = version ] && exit 0; tag=${4##*:}; cat "$FAKE/tags/$tag" 2>/dev/null || exit 1 ;;
  pull) [ ! -e "$FAKE/pull_fails" ] ;;
  exec)
    [ "$3" = touch ] && exit 0
    digest=$(sed -n 's/^KIOSK_DIGEST=//p' "$KIOSK_STATE_DIR/current.env")
    ! grep -qs "$digest" "$FAKE/bad"
    ;;
  images) cat "$FAKE/images" 2>/dev/null ;;
esac
""",
    "systemctl": r"""#!/usr/bin/env bash
echo "systemctl $* urgent=$(cat "$KIOSK_STATE_DIR/urgent" 2>/dev/null)" >>"$FAKE/log"
""",
    "date": 'cat "$FAKE/hour"\n',
    "sleep": "",
    "flock": 'echo "flock $*" >>"$FAKE/log"\n[ ! -e "$FAKE/lock_held" ]\n',
    "timedatectl": r"""#!/usr/bin/env bash
echo "timedatectl $*" >>"$FAKE/log"
case "$1" in
  set-ntp) [ ! -e "$FAKE/no_timesyncd" ] || { echo "Failed to set ntp: NTP not supported" >&2; exit 1; } ;;
  show) cat "$FAKE/ntp_synced" 2>/dev/null || echo yes ;;
esac
""",
}

# install.sh's own system calls: it runs as root on a Pi with a kiosk user.
INSTALL_FAKES = {
    "id": '[ $# -eq 1 ] && echo 0 || echo 1000\n',
    "getent": r"""case "$1" in
  group) echo "input:x:105:" ;;
  passwd) echo "kiosk:x:1000:1000::$FAKE/home:/bin/bash" ;;
esac
""",
    "install": 'echo "install $*" >>"$FAKE/log"\n',
    "chown": 'echo "chown $*" >>"$FAKE/log"\n',
}


# flock(1) over flock(2), so locks really contend. A wait of N seconds lasts
# N * FLOCK_SCALE, so the reboot's 30 minutes fit in a test.
REAL_FLOCK = r"""#!/usr/bin/env python3
import fcntl, os, sys, time
args = sys.argv[1:]
with open(os.path.join(os.environ["FAKE"], "log"), "a") as log:
    log.write("flock " + " ".join(args) + "\n")
fd = int(args[-1])
if args[0] == "-u":
    fcntl.flock(fd, fcntl.LOCK_UN)
    sys.exit(0)
deadline = time.monotonic() + (float(args[1]) * float(os.environ["FLOCK_SCALE"]) if args[0] == "-w" else 0)
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(0)
    except BlockingIOError:
        if time.monotonic() >= deadline:
            sys.exit(1)
        time.sleep(0.02)
"""


def write_fakes(directory, fakes):
    for name, body in fakes.items():
        path = os.path.join(directory, name)
        with open(path, "w") as f:
            f.write(body if body.startswith("#!") else "#!/usr/bin/env bash\n" + body)
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)


class HostLayerCase(unittest.TestCase):
    """Fakes on PATH and a scratch state directory."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fake = tmp.name
        self.state = os.path.join(self.fake, "state")
        os.mkdir(self.state)
        os.mkdir(os.path.join(self.fake, "tags"))
        self.bin = os.path.join(self.fake, "bin")
        os.mkdir(self.bin)
        write_fakes(self.bin, FAKES)
        self.conf = os.path.join(self.fake, "host.conf")
        self.write_conf()
        self.write(self.state, "current.env", f"KIOSK_DIGEST={A}\n")
        self.write(self.state, "urgent", D + "\n")
        self.set_hour("23")

    def write(self, directory, name, text):
        with open(os.path.join(directory, name), "w") as f:
            f.write(text)

    def write_conf(self, health="healthcheck --local", release_tag="kiosk-release"):
        self.write(self.fake, "host.conf", (
            "KIOSK_IMAGE=ghcr.io/example/kiosk\n"
            f"KIOSK_RELEASE_TAG={release_tag}\n"
            "KIOSK_URGENT_TAG=kiosk-urgent\n"
            f'KIOSK_HEALTH_CMD="{health}"\n'
            "KIOSK_HEALTH_TIMEOUT=9\n"
            "KIOSK_UID=1000\n"
        ))

    def drop_health_line(self):
        with open(self.conf) as f:
            kept = [line for line in f if not line.startswith("KIOSK_HEALTH_CMD=")]
        self.write(self.fake, "host.conf", "".join(kept))

    def set_hour(self, hour):
        self.write(self.fake, "hour", hour + "\n")

    def set_tag(self, tag, digest):
        self.write(os.path.join(self.fake, "tags"), tag, digest + "\n")

    def mark_bad(self, digest):
        self.write(self.fake, "bad", digest + "\n")

    def env(self, flock_scale=1.0):
        return dict(os.environ, FAKE=self.fake, KIOSK_CONF=self.conf, KIOSK_STATE_DIR=self.state,
                    PATH=self.bin + os.pathsep + os.environ["PATH"], FLOCK_SCALE=str(flock_scale))

    def run_ctl(self, *args):
        return subprocess.run([KIOSKCTL, *args], env=self.env(), capture_output=True, text=True).returncode

    def state_of(self, name):
        try:
            with open(os.path.join(self.state, name)) as f:
                return f.read().strip()
        except FileNotFoundError:
            return ""

    def current(self):
        return self.state_of("current.env").removeprefix("KIOSK_DIGEST=")

    def log(self):
        try:
            with open(os.path.join(self.fake, "log")) as f:
                return f.read().splitlines()
        except FileNotFoundError:
            return []

    def restarts(self):
        return [line for line in self.log() if line.startswith("systemctl restart")]


class KioskctlTest(HostLayerCase):
    def test_good_image_swaps_inside_window(self):
        self.set_tag("kiosk-release", B)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.current(), B)
        self.assertEqual(self.state_of("previous"), A)
        self.assertEqual(len(self.restarts()), 1)
        self.assertIn(f"docker pull ghcr.io/example/kiosk@{B}", self.log())
        self.assertIn("docker exec kiosk-client touch /data/.chromium-bounce", self.log())

    def test_same_digest_does_nothing(self):
        self.set_tag("kiosk-release", A)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.restarts(), [])

    def test_bad_image_rolls_back_and_is_not_retried(self):
        self.set_tag("kiosk-release", B)
        self.mark_bad(B)
        self.assertEqual(self.run_ctl("check-release"), 1)
        self.assertEqual(self.current(), A)
        self.assertEqual(self.state_of("failed"), B)
        self.assertEqual(len(self.restarts()), 2)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(len(self.restarts()), 2)

    def test_offline_moves_nothing(self):
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), A)
        self.assertEqual(self.restarts(), [])
        self.assertEqual(self.state_of("failed"), "")

    def test_failed_pull_moves_nothing(self):
        self.set_tag("kiosk-release", B)
        self.write(self.fake, "pull_fails", "")
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.current(), A)
        self.assertEqual(self.restarts(), [])

    def test_window_edges(self):
        self.set_tag("kiosk-release", B)
        for hour in ("22", "06", "14"):
            self.set_hour(hour)
            self.assertEqual(self.run_ctl("check-release"), 0)
            self.assertEqual(self.current(), A, hour)
        for hour, digest in (("05", B), ("00", C)):
            self.set_hour(hour)
            self.set_tag("kiosk-release", digest)
            self.assertEqual(self.run_ctl("check-release"), 0)
            self.assertEqual(self.current(), digest, hour)

    def test_force_applies_outside_window(self):
        self.set_hour("14")
        self.set_tag("kiosk-urgent", B)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), B)
        self.assertEqual(self.state_of("urgent"), B)

    def test_failed_force_rolls_back_once_and_newer_force_applies(self):
        self.set_hour("14")
        self.set_tag("kiosk-urgent", B)
        self.set_tag("kiosk-release", B)
        self.mark_bad(B)
        self.assertEqual(self.run_ctl("check-urgent"), 1)
        self.assertEqual(self.current(), A)
        self.assertEqual(len(self.restarts()), 2)
        self.assertIn(f"urgent={B}", self.restarts()[0])

        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.set_hour("23")
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(len(self.restarts()), 2)
        self.assertEqual(self.current(), A)

        self.set_tag("kiosk-urgent", C)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), C)

    def test_force_during_outage_applies_on_reconnect(self):
        self.set_tag("kiosk-urgent", B)
        self.write(self.fake, "pull_fails", "")
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.state_of("urgent"), D)
        self.assertEqual(self.current(), A)
        os.remove(os.path.join(self.fake, "pull_fails"))
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), B)

    def test_force_of_running_digest_records_without_restart(self):
        self.set_tag("kiosk-urgent", A)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.state_of("urgent"), A)
        self.assertEqual(self.restarts(), [])

    def test_first_urgent_check_records_without_moving(self):
        os.remove(os.path.join(self.state, "urgent"))
        self.set_hour("14")
        self.set_tag("kiosk-urgent", B)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.state_of("urgent"), B)
        self.assertEqual(self.current(), A)
        self.assertEqual(self.restarts(), [])
        self.assertNotIn(f"docker pull ghcr.io/example/kiosk@{B}", self.log())

        self.set_tag("kiosk-urgent", C)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), C)

    def test_empty_urgent_record_counts_as_none(self):
        self.write(self.state, "urgent", "")
        self.set_tag("kiosk-urgent", B)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.state_of("urgent"), B)
        self.assertEqual(self.current(), A)

    def test_unreadable_urgent_tag_with_no_record_changes_nothing(self):
        os.remove(os.path.join(self.state, "urgent"))
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertFalse(os.path.exists(os.path.join(self.state, "urgent")))
        self.assertEqual(self.current(), A)
        self.assertEqual(self.restarts(), [])

    def test_going_back_sticks_through_the_nightly_check(self):
        self.set_tag("kiosk-release", B)
        self.run_ctl("check-release")
        self.assertEqual(self.run_ctl("back"), 0)
        self.assertEqual(self.current(), A)
        self.assertEqual(self.state_of("previous"), B)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.current(), A)

    def test_deploy_rolls_back_a_bad_digest(self):
        self.mark_bad(B)
        self.assertEqual(self.run_ctl("deploy", B), 1)
        self.assertEqual(self.current(), A)

    def test_deploy_rejects_anything_but_a_digest(self):
        self.assertEqual(self.run_ctl("deploy", "latest"), 1)
        self.assertEqual(self.log(), [])

    def test_unset_health_command_moves_nothing(self):
        self.write_conf(health="")
        self.set_tag("kiosk-release", B)
        self.assertEqual(self.run_ctl("check-release"), 1)
        self.assertEqual(self.log(), [])

    def test_missing_health_line_moves_nothing_and_says_why(self):
        self.drop_health_line()
        self.set_tag("kiosk-release", B)
        result = subprocess.run([KIOSKCTL, "check-release"], env=self.env(), capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn(f"KIOSK_HEALTH_CMD is not set in {self.conf}", result.stderr)
        self.assertNotIn("unbound variable", result.stderr)
        self.assertEqual(self.log(), [])

    def test_status_with_missing_health_line_reports_failing(self):
        self.drop_health_line()
        result = subprocess.run([KIOSKCTL, "status"], env=self.env(), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("health:   FAILING", result.stdout)
        self.assertNotIn("unbound variable", result.stderr)

    def test_tag_name_comes_from_host_config(self):
        self.write_conf(release_tag="kiosk-canary")
        self.set_tag("kiosk-release", B)
        self.set_tag("kiosk-canary", C)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.current(), C)

    def test_prune_keeps_current_and_previous(self):
        self.write(self.fake, "images", "".join(
            f"ghcr.io/example/kiosk@{d}\n" for d in (A, B, C)))
        self.set_tag("kiosk-release", B)
        self.run_ctl("check-release")
        rmis = [line for line in self.log() if line.startswith("docker rmi")]
        self.assertEqual(rmis, [f"docker rmi ghcr.io/example/kiosk@{C}"])

    def reboot_steps(self):
        return [line.split(" urgent=")[0] for line in self.log()]

    def test_reboot_waits_for_the_update_lock_first(self):
        self.assertEqual(self.run_ctl("reboot"), 0)
        self.assertEqual(self.reboot_steps(), ["flock -w 60 8", "flock -w 1800 9", "systemctl reboot"])
        self.assertTrue(os.path.exists(os.path.join(self.state, "lock")))

    def test_reboot_still_happens_when_the_lock_stays_held(self):
        self.write(self.fake, "lock_held", "")
        self.assertEqual(self.run_ctl("reboot"), 0)
        self.assertEqual(self.reboot_steps(), ["flock -w 60 8", "flock -w 1800 9", "systemctl reboot"])

    def use_real_flock(self):
        path = os.path.join(self.bin, "flock")
        with open(path, "w") as f:
            f.write(REAL_FLOCK)

    def hold(self, name):
        """Takes a kioskctl lock file from outside, as another kioskctl run would."""
        f = open(os.path.join(self.state, name), "w")
        self.addCleanup(f.close)
        fcntl.flock(f, fcntl.LOCK_EX)
        return f

    def is_held(self, name):
        with open(os.path.join(self.state, name), "w") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(f, fcntl.LOCK_UN)
            return False

    def start_reboot(self, flock_scale):
        proc = subprocess.Popen([KIOSKCTL, "reboot"], env=self.env(flock_scale),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(proc.kill)
        return proc

    def wait_until(self, condition, seconds=5):
        deadline = time.monotonic() + seconds
        while not condition():
            self.assertLess(time.monotonic(), deadline, "timed out")
            time.sleep(0.02)

    def test_reboot_gives_up_on_a_lock_held_past_its_wait(self):
        self.use_real_flock()
        self.hold("lock")
        started = time.monotonic()
        proc = self.start_reboot(flock_scale=0.5 / 1800)
        _, err = proc.communicate(timeout=10)
        self.assertGreaterEqual(time.monotonic() - started, 0.5)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("lock still held after 30 minutes; rebooting anyway", err)
        self.assertEqual(self.reboot_steps(), ["flock -w 60 8", "flock -w 1800 9", "systemctl reboot"])

    def test_reboot_waits_for_a_held_lock_to_be_released(self):
        self.use_real_flock()
        held = self.hold("lock")
        proc = self.start_reboot(flock_scale=1.0)
        self.wait_until(lambda: "flock -w 1800 9" in self.reboot_steps())
        time.sleep(0.2)
        self.assertNotIn("systemctl reboot", self.reboot_steps())
        fcntl.flock(held, fcntl.LOCK_UN)
        _, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)
        self.assertNotIn("rebooting anyway", err)
        self.assertEqual(self.reboot_steps()[-1], "systemctl reboot")

    def test_a_waiting_reboot_holds_the_timers_off(self):
        self.use_real_flock()
        held = self.hold("lock")
        proc = self.start_reboot(flock_scale=1.0)
        self.wait_until(lambda: self.is_held("reboot-gate"))
        fcntl.flock(held, fcntl.LOCK_UN)
        proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)

    def test_reboot_says_when_it_waits_without_the_gate(self):
        self.use_real_flock()
        self.hold("reboot-gate")
        proc = self.start_reboot(flock_scale=0.1 / 60)
        _, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("reboot gate busy after 60s; waiting without it", err)
        self.assertEqual(self.reboot_steps()[-1], "systemctl reboot")

    def test_timer_checks_stand_aside_for_a_waiting_reboot(self):
        self.use_real_flock()
        self.hold("reboot-gate")
        self.set_tag("kiosk-release", B)
        self.set_tag("kiosk-urgent", C)
        self.assertEqual(self.run_ctl("check-release"), 0)
        self.assertEqual(self.run_ctl("check-urgent"), 0)
        self.assertEqual(self.current(), A)
        self.assertFalse(any(line.startswith("docker") for line in self.log()))

    def test_reboot_does_not_need_a_health_command(self):
        self.write_conf(health="")
        self.assertEqual(self.run_ctl("reboot"), 0)
        self.assertIn("systemctl reboot", self.reboot_steps())

    def test_reboot_unit_goes_through_kioskctl(self):
        with open(os.path.join(HERE, "host", "kiosk-reboot.service")) as f:
            self.assertIn("ExecStart=/usr/local/bin/kioskctl reboot\n", f.read())

    def test_state_stays_outside_the_containers_data_mount(self):
        with open(KIOSKCTL) as f:
            self.assertIn("STATE=${KIOSK_STATE_DIR:-/var/lib/kiosk-host}\n", f.read())
        with open(os.path.join(HERE, "host", "kiosk-client.service")) as f:
            unit = f.read()
        self.assertIn("EnvironmentFile=/var/lib/kiosk-host/current.env\n", unit)
        self.assertIn("-v /var/lib/kiosk:/data \\\n", unit)

    def test_unsynced_clock_warns_and_the_update_goes_ahead(self):
        self.write(self.fake, "ntp_synced", "no\n")
        self.set_tag("kiosk-release", B)
        result = subprocess.run([KIOSKCTL, "check-release"], env=self.env(), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn("clock is not synced by NTP", result.stderr)
        self.assertEqual(self.current(), B)

    def test_synced_clock_logs_nothing(self):
        self.set_tag("kiosk-release", A)
        result = subprocess.run([KIOSKCTL, "check-release"], env=self.env(), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn("timedatectl show -p NTPSynchronized --value", self.log())
        self.assertEqual(result.stdout + result.stderr, "")

    def test_example_health_command_runs_the_script_in_the_image(self):
        with open(os.path.join(HERE, "host", "host.conf.example")) as f:
            self.assertIn('KIOSK_HEALTH_CMD="python /app/healthcheck.py"\n', f.read())
        with open(os.path.join(HERE, "Dockerfile")) as f:
            copies = [line for line in f if line.startswith("COPY") and "healthcheck.py" in line]
        self.assertEqual(len(copies), 1)
        self.assertTrue(copies[0].rstrip().endswith(" /app/"))


class InstallTest(HostLayerCase):
    """install.sh against the same fakes, with config and state already in place."""

    def setUp(self):
        super().setUp()
        write_fakes(self.bin, INSTALL_FAKES)
        self.autostart = os.path.join(self.fake, "home", ".config", "openbox", "autostart")
        os.makedirs(os.path.dirname(self.autostart))

    def run_install(self):
        env = dict(self.env(), KIOSK_KEY=self.key)
        return subprocess.run([INSTALL, "kiosk"], env=env, capture_output=True, text=True)

    @property
    def key(self):
        return os.path.join(self.fake, "client.key")

    def test_install_makes_the_key_readable_only_by_the_container_user(self):
        self.write(self.fake, "client.key", "seed")
        os.chmod(self.key, 0o644)
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"chown 1000 {self.key}", self.log())
        self.assertEqual(stat.S_IMODE(os.stat(self.key).st_mode), 0o600)

    def test_install_without_a_key_prints_the_commands_to_run(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"run: chown 1000 {self.key} && chmod 600 {self.key}", result.stdout)
        self.assertFalse(any(self.key in line for line in self.log() if line.startswith("chown")))

    def test_service_gives_the_key_to_the_container_user_before_start(self):
        with open(os.path.join(HERE, "host", "kiosk-client.service")) as f:
            self.assertIn("ExecStartPre=/bin/chown ${KIOSK_UID} /etc/kiosk/client.key\n"
                          "ExecStartPre=/bin/chmod go-rwx /etc/kiosk/client.key\n", f.read())

    def test_install_turns_on_ntp_and_survives_a_rerun(self):
        for _ in range(2):
            result = self.run_install()
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log().count("timedatectl set-ntp true"), 2)
        with open(self.autostart) as f:
            self.assertEqual(f.read(), "/usr/local/bin/kiosk-browser &\n")

    def test_install_without_timesyncd_says_what_to_do_and_finishes(self):
        self.write(self.fake, "no_timesyncd", "")
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("install systemd-timesyncd, then run: timedatectl set-ntp true", result.stderr)
        self.assertIn("Installed.", result.stdout)

    def test_install_with_a_health_command_does_not_warn(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("KIOSK_HEALTH_CMD", result.stderr)

    def test_install_keeping_a_conf_without_a_health_command_warns_and_finishes(self):
        self.write_conf(health="")
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"KIOSK_HEALTH_CMD is not set in {self.conf}", result.stderr)
        self.assertIn("check-release, check-urgent, deploy and back refuse to run", result.stderr)
        self.assertIn('KIOSK_HEALTH_CMD="python /app/healthcheck.py"', result.stderr)
        self.assertIn("Installed.", result.stdout)

    def test_install_keeping_a_conf_that_lacks_the_health_line_warns(self):
        self.drop_health_line()
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"KIOSK_HEALTH_CMD is not set in {self.conf}", result.stderr)


class GenerateKeysTest(unittest.TestCase):
    def run_generate(self, cwd):
        return subprocess.run([sys.executable, os.path.join(HERE, "generate_keys.py")],
                              cwd=cwd, capture_output=True, text=True)

    def test_key_is_created_owner_only_and_never_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            key = os.path.join(tmp, "client.key")
            result = self.run_generate(tmp)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(stat.S_IMODE(os.stat(key).st_mode), 0o600)
            with open(key, "rb") as f:
                seed = f.read()
            self.assertEqual(len(seed), 32)
            result = self.run_generate(tmp)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("refusing to overwrite", result.stderr)
            with open(key, "rb") as f:
                self.assertEqual(f.read(), seed)


if __name__ == "__main__":
    unittest.main()
