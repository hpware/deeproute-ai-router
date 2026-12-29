#!/bin/sh
# Configure Linux source-based Policy Routing (PBR) for 5 Proxmox network interfaces
# so sockets bound to each interface's IP exit through that interface's own gateway.
#
# Usage (POSIX sh: Alpine, Debian, Ubuntu):
#   Edit the INTERFACES list below ("<iface> <local_ip> <gateway_ip> <table_id>")
#   and run as root: sh scripts/setup-multi-nic-pbr.sh
#   (when not root, it re-runs itself through sudo or doas)

set -eu

# One interface per line: "INTERFACE LOCAL_IP GATEWAY_IP TABLE_ID"
INTERFACES="
ens18 10.10.1.10 10.10.1.1 101
ens19 10.10.2.10 10.10.2.1 102
ens20 10.10.3.10 10.10.3.1 103
ens21 10.10.4.10 10.10.4.1 104
ens22 10.10.5.10 10.10.5.1 105
"

if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo sh "$0" "$@"
  elif command -v doas >/dev/null 2>&1; then
    exec doas sh "$0" "$@"
  fi
  echo "Error: run this script as root." >&2
  exit 1
fi

printf '%s\n' "$INTERFACES" | while read -r iface ip gw table; do
  [ -n "$iface" ] || continue
  echo "Configuring policy routing: $iface ($ip -> gw $gw, table $table)"
  ip route replace default via "$gw" dev "$iface" table "$table"
  # Remove duplicate rule if re-running, then add cleanly
  ip rule del from "${ip}/32" table "$table" 2>/dev/null || true
  ip rule add from "${ip}/32" table "$table" priority "$table"
  # Disable strict reverse-path filtering on multi-homed NICs so return traffic isn't dropped
  sysctl -w "net.ipv4.conf.${iface}.rp_filter=2" >/dev/null
done

sysctl -w net.ipv4.conf.all.rp_filter=2 >/dev/null
echo "Done! Verify with: ip rule show"
