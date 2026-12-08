#!/bin/bash
# Bootstrap a Raspberry Pi (Bookworm armhf or armv7+) into the
# mockingbird-pi role: joins the Mockingbird WiFi and optionally advertises
# the mesh subnet ($MESH_SUBNET) as a Tailscale subnet route for remote access.
#
# Idempotent: safe to re-run.
#
# Requires the Pi to already be reachable over SSH as `pi@<host>` with
# password auth (the sudo password is read from $SECRETS_DIR/pi-creds.txt).
# The first SSH connection should have key auth set up via ssh-copy-id.
#
# Usage:  bash scripts/bootstrap-pi-subnet-router.sh <pi-host>
# Example: MESH_SUBNET=<mesh-subnet>/24 bash scripts/bootstrap-pi-subnet-router.sh raspberrypi.local

set -euo pipefail

PI=${1:-${PI_HOST:-raspberrypi.local}}
SCRATCH=${SECRETS_DIR:-$HOME/.config/mockingbird}
MESH_SUBNET=${MESH_SUBNET:?set MESH_SUBNET to the mesh AP subnet, e.g. <mesh-subnet>/24}

# --- pull credentials from the local scratch dir ---
[ -f "$SCRATCH/pi-creds.txt"     ] || { echo "missing $SCRATCH/pi-creds.txt" >&2; exit 1; }
[ -f "$SCRATCH/mockingbird-wifi.txt" ] || { echo "missing $SCRATCH/mockingbird-wifi.txt" >&2; exit 1; }

PI_PW=$(grep '^password:' "$SCRATCH/pi-creds.txt" | cut -d' ' -f2-)
SSID=$(grep ^SSID= "$SCRATCH/mockingbird-wifi.txt" | cut -d= -f2-)
PSK=$(grep  ^PSK=  "$SCRATCH/mockingbird-wifi.txt" | cut -d= -f2-)

echo "Bootstrapping $PI"
echo "  mockingbird SSID: $SSID"
echo

# --- remote: install Tailscale, configure WiFi, enable forwarding ---
ssh "pi@$PI" "echo '$PI_PW' | sudo -S bash -s" <<REMOTE
set -euo pipefail

echo '>>> [1/4] install Tailscale (idempotent)'
if ! command -v tailscale >/dev/null; then
    curl -fsSL https://tailscale.com/install.sh | sh
else
    echo '    tailscale already installed'
fi

echo '>>> [2/4] add Mockingbird WiFi connection if missing'
if ! nmcli -t -f NAME con show | grep -qx '$SSID'; then
    nmcli con add type wifi con-name '$SSID' ifname wlan0 ssid '$SSID'
    nmcli con modify '$SSID' wifi-sec.key-mgmt wpa-psk wifi-sec.psk '$PSK'
    nmcli con modify '$SSID' connection.autoconnect yes connection.autoconnect-priority 100
fi
echo '    nmcli connections:'
nmcli -t -f NAME,TYPE,AUTOCONNECT-PRIORITY con show

echo '>>> [3/4] enable IP forwarding (persistent)'
cat > /etc/sysctl.d/99-tailscale.conf <<SYSCTL
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
SYSCTL
sysctl -p /etc/sysctl.d/99-tailscale.conf

echo '>>> [4/4] start tailscale and apply route advertisement'
# Apply prefs idempotently — \`tailscale set\` only updates flags, doesn't reauth.
# If the daemon is not logged in yet, \`set\` is a no-op until \`tailscale up\`
# completes the device login.
if tailscale status >/dev/null 2>&1; then
    tailscale set --advertise-routes=$MESH_SUBNET --accept-routes --hostname=mockingbird-pi
    echo '    state:'
    tailscale status | head -3
else
    echo '    NOT YET LOGGED IN — run interactively:'
    echo '       sudo tailscale up --advertise-routes=$MESH_SUBNET --accept-routes --hostname=mockingbird-pi'
    echo '    then open the printed URL in a browser, log in, and approve.'
fi

echo
echo '>>> done. To switch the Pi onto Mockingbird right now:'
echo '       sudo nmcli con up $SSID'
echo '    (SSH will drop; reconnect at the Pi\\'s new IP in $MESH_SUBNET)'
REMOTE

echo
echo "After WiFi switch, find the Pi via mDNS or ARP scan:"
echo "  arp -an | grep b8:27:eb"
echo
echo "Don't forget: approve the $MESH_SUBNET subnet route in"
echo "  https://login.tailscale.com/admin/machines"
echo "(toggle on under 'Edit route settings' for mockingbird-pi)."
