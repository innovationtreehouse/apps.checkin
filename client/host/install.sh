#!/usr/bin/env bash
# Installs the kiosk host layer in place. Starts nothing: the old kiosk loop may
# still hold the scanner. Safe to re-run; existing config and state are kept.
# Usage: sudo ./install.sh <kiosk-user>
set -eu

KIOSK_USER=${1:?usage: install.sh <kiosk-user>}
HERE=$(cd "$(dirname "$0")" && pwd)
STATE=${KIOSK_STATE_DIR:-/var/lib/kiosk-host}
CONF=${KIOSK_CONF:-/etc/kiosk/host.conf}
KEY=${KIOSK_KEY:-/etc/kiosk/client.key}
UNITS="kiosk-client.service kiosk-update.service kiosk-update.timer kiosk-urgent.service kiosk-urgent.timer kiosk-reboot.service kiosk-reboot.timer"

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
docker buildx version >/dev/null || { echo "docker with the buildx plugin is required" >&2; exit 1; }
command -v flock >/dev/null || { echo "flock is required" >&2; exit 1; }
INPUT_GID=$(getent group input | cut -d: -f3)
[ -n "$INPUT_GID" ] || { echo "the input group is required" >&2; exit 1; }

# The Pi has no battery-backed clock, and the server refuses signed requests more than 60 s off.
timedatectl set-ntp true ||
  echo "could not turn on NTP; install systemd-timesyncd, then run: timedatectl set-ntp true" >&2

install -d -m 755 /etc/kiosk "$STATE"
install -d -m 750 -o "$KIOSK_USER" -g "$KIOSK_USER" /var/lib/kiosk

if [ ! -f "$CONF" ]; then
  install -m 644 "$HERE/host.conf.example" "$CONF"
  {
    echo "KIOSK_UID=$(id -u "$KIOSK_USER")"
    echo "KIOSK_INPUT_GID=$INPUT_GID"
  } >>"$CONF"
fi
# shellcheck source=client/host/host.conf.example
. "$CONF"

install -m 755 "$HERE/kioskctl" "$HERE/kiosk-browser" /usr/local/bin/
for unit in $UNITS; do
  install -m 644 "$HERE/$unit" /etc/systemd/system/
done
systemctl daemon-reload

if [ ! -f "$STATE/current.env" ]; then
  digest=$(docker buildx imagetools inspect "$KIOSK_IMAGE:$KIOSK_RELEASE_TAG" --format '{{.Manifest.Digest}}')
  docker pull "$KIOSK_IMAGE@$digest"
  echo "KIOSK_DIGEST=$digest" >"$STATE/current.env"
fi

# Only the container's user may read the signing key.
if [ -f "$KEY" ]; then
  chown "$KIOSK_UID" "$KEY"
  chmod 600 "$KEY"
fi

KIOSK_HOME=$(getent passwd "$KIOSK_USER" | cut -d: -f6)
AUTOSTART=$KIOSK_HOME/.config/openbox/autostart
install -d -o "$KIOSK_USER" -g "$KIOSK_USER" "$KIOSK_HOME/.config" "$KIOSK_HOME/.config/openbox"
touch "$AUTOSTART"
chown "$KIOSK_USER:$KIOSK_USER" "$AUTOSTART"
grep -qF kiosk-browser "$AUTOSTART" || echo "/usr/local/bin/kiosk-browser &" >>"$AUTOSTART"

echo "Installed. Before starting, put client.key and config.json in /etc/kiosk."
[ -f "$KEY" ] || echo "After placing client.key, run: chown $KIOSK_UID $KEY && chmod 600 $KEY"
echo "Stop the old kiosk loop and comment out its line in $AUTOSTART; going back during the soak restores it."
echo "Then: systemctl enable --now kiosk-client.service kiosk-update.timer kiosk-urgent.timer kiosk-reboot.timer"

# A kept host.conf may predate the health command; kioskctl refuses to move an image without it.
if [ -z "${KIOSK_HEALTH_CMD:-}" ]; then
  {
    echo "WARNING: KIOSK_HEALTH_CMD is not set in $CONF."
    echo "Until it is, kioskctl check-release, check-urgent, deploy and back refuse to run, so this kiosk takes no updates."
    echo "Add this line to $CONF (as in host.conf.example): KIOSK_HEALTH_CMD=\"python /app/healthcheck.py\""
  } >&2
fi
