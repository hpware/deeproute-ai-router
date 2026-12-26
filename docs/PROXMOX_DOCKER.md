# Deploying DeepRoute on Proxmox VE via Docker

DeepRoute is packaged as a single production container (**Node 24 + built-in SQLite WAL + `wireguard-tools` / `iproute2` / `openvpn` + pre-built shadcn/ui dashboard**), designed to handle **50–250+ simultaneous concurrent requests** and **1B+ tokens**.

## Deployment Mode 1: 5 Host/VM IP Interfaces + Built-in VPN Profiles (Recommended)

When your Proxmox VM or LXC has **5 network interfaces** (`ens18`..`ens22`, VLANs, or WireGuard tunnels), each with its own IP exit, use `docker-compose.host-nics.yml` (`network_mode: host`) so DeepRoute directly sees and binds sockets to all 5 interfaces:

### 1. Configure Linux Source-Based Routing (PBR) on the Proxmox VM/LXC
On Linux, binding an outbound socket to a secondary NIC IP requires a per-interface routing table so replies and egress packets leave through that NIC's own gateway. Edit and run the included script:

```bash
chmod +x scripts/setup-multi-nic-pbr.sh
# Edit INTERFACES=("ens18 <ip> <gw> 101" ... "ens22 <ip> <gw> 105")
sudo bash scripts/setup-multi-nic-pbr.sh
```

### 2. Launch DeepRoute in Host-Interface Mode
```bash
docker compose -f docker-compose.host-nics.yml up -d --build
```

### 3. Auto-Sync All 5 Interfaces & Rotate Across Them
1. Open `http://<PROXMOX_NODE_IP>:8787` → **Egress / IPs & VPNs**.
2. Click **Sync Host Interfaces** (calls `POST /api/egress/sync-interfaces`) to register all 5 NICs as `bind-ip` Egress Profiles in one click.
3. Click **Probe All** (`POST /api/egress/probe-all`) to verify all 5 distinct external exit IPs and latencies.
4. On your Virtual API (e.g. `deepseek-pool`), add all 5 NICs to the **Egress Rotation Pool** — every request will automatically cycle across all 5 IP exits (skipping any interface marked offline), or pin individual accounts 1:1 to specific interfaces.

### 4. Add Built-in WireGuard / OpenVPN Profiles
In DeepRoute → **Egress / IPs & VPNs** (or `POST /api/vpn-profiles`):
- Paste any WireGuard `.conf` or OpenVPN `.ovpn` profile.
- DeepRoute strips unsafe script hooks, redacts private keys in previews, allocates an isolated Linux policy routing table (`51820`, `51821`, ...), and automatically creates a linked Egress Profile.
- For WireGuard profiles inside `docker-compose.host-nics.yml` (with `NET_ADMIN` + `/dev/net/tun`), click **Connect** to bring the tunnel up live without affecting the host's default route!

---

## Deployment Mode 2: Bridge Network + Gluetun VPN Sidecars (`docker-compose.yml`)

If you prefer isolated per-VPN containers instead of host NICs:

```bash
cp .env.example .env
# Fill in VPN_1_* and VPN_2_* (duplicate blocks for 5 VPN sidecars)
docker compose --profile vpn up -d --build
```

Then register `http://vpn-egress-1:8888`, `http://vpn-egress-2:8888`, etc. as HTTP Proxy profiles in **Egress / IPs & VPNs**.

---

## Proxmox LXC Note (if using LXC instead of a VM)
To use Docker + `/dev/net/tun` (for WireGuard / Gluetun) inside an LXC container, add these lines to `/etc/pve/lxc/<CTID>.conf` on the Proxmox host and reboot the CT:

```ini
features: keyctl=1,nesting=1
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

## Connecting Local Models (Ollama / vLLM / llama.cpp)
- Same Docker stack: `docker compose --profile local up -d` → add `http://ollama:11434/v1` (or `http://127.0.0.1:11434/v1` in host mode).
- Separate Proxmox GPU VM: add `http://<GPU_VM_IP>:11434/v1` (Ollama) or `http://<GPU_VM_IP>:8000/v1` (vLLM) in **Local Models** and click **Discover Models**.
