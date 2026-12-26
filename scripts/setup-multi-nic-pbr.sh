#!/usr/bin/env bash
# Configure Linux source-based Policy Routing (PBR) for 5 Proxmox network interfaces
# so sockets bound to each interface's IP exit through that interface's own gateway.
#
# Usage (run as root on your Proxmox VM/LXC):
#   Edit the INTERFACES array below ("<iface> <local_ip> <gateway_ip> <table_id>")
#   and run: sudo bash scripts/setup-multi-nic-pbr.sh

set -euo pipefail

# Format: "INTERFACE LOCAL_IP GATEWAY_IP TABLE_ID"
INTERFACES=(
  "ens18 10.10.1.10 10.10.1.1 101"
  "ens19 10.10.2.10 10.10.2.1 102"
  "ens20 10.10.3.10 10.10.3.1 103"
  "ens21 10.10.4.10 10.10.4.1 104"
  "ens22 10.10.5.10 10.10.5.1 105"
)

for entry in "${INTERFACES[@]}"; do
  read -r iface ip gw table <<< "$entry"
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
