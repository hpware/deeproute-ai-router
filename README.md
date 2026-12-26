# DeepRoute — High-Throughput AI Router

DeepRoute is a self-hosted, OpenAI-compatible AI router built for **DeepSeek** and multi-provider routing across **5+ IP exit interfaces / VPNs**, multiple accounts, custom alternating Virtual APIs, rate/token locks (`30 RPM`, `200k TPD`), data-privacy/training guardrails, off-peak UTC scheduling, **50–250+ simultaneous requests**, **1B+ token** telemetry, and **local models** (Ollama / LM Studio / vLLM / llama.cpp) — packaged for **Proxmox VE + Docker**.

## Quick Install (Docker / Proxmox)

```bash
git clone https://github.com/hpware/deeproute-ai-router.git
cd deeproute-ai-router

# 1. Create your .env (set DEEPROUTE_ADMIN_BIND to your private LAN/Tailscale IP and optional DEEPROUTE_PUBLIC_URL)
cp .env.example .env

# 2a. Standard Docker Compose (Public OpenAI Proxy on :8787, Private Dashboard on 127.0.0.1:8788)
./scripts/install.sh

# 2b. Proxmox node with 5 IP exit interfaces (auto-detects /dev/net/tun):
#     (Configure Linux policy routing first: sudo bash scripts/setup-multi-nic-pbr.sh)
./scripts/install.sh host-nics

# 2c. Bridge mode + Gluetun multi-VPN sidecars and/or Ollama local models:
./scripts/install.sh vpn
./scripts/install.sh local
```

Or run `docker compose` directly (pulls pre-built multi-arch `ghcr.io/hpware/deeproute-ai-router:latest`):

```bash
cp .env.example .env
docker compose pull && docker compose up -d
# or for 5 Proxmox host NICs:
docker compose -f docker-compose.host-nics.yml pull && docker compose -f docker-compose.host-nics.yml up -d
```

- **Public OpenAI endpoint (`:8787`)**: exposes **only** `/v1/*`, `/r/:slug/v1/*`, and `/health` (safe behind Cloudflare Tunnel / Nginx / Caddy). All `/api/*` and dashboard requests return `404`.
- **Private Admin Dashboard (`127.0.0.1:8788` by default)**: set `DEEPROUTE_ADMIN_BIND` in `.env` to your private LAN or Tailscale IP to access the **shadcn/ui** dashboard without exposing it publicly. Set `DEEPROUTE_PUBLIC_URL=https://ai.example.com` so copied code snippets show your public domain. See [docs/PROXMOX_DOCKER.md](./docs/PROXMOX_DOCKER.md) for Proxmox VM/LXC and 5-NIC policy routing setup.

## Key Capabilities

- **5-Interface IP Exit Routing & Built-in VPN Profiles**:
  - `Direct`, `Bind Local IP / Interface` (e.g. `ens18`..`ens22`, `wg0`), `HTTP/HTTPS Proxy` (Gluetun), and `SOCKS5 Proxy` (`socks5h://`).
  - One-click **Sync Host Interfaces** & **Probe All**, fail-closed pinned egress (prevents host-IP leaks if a pinned VPN is disabled), and per-attempt pool rotation.
  - Native **WireGuard `.conf` / OpenVPN `.ovpn` / Gluetun** VPN profile manager with key redaction, hook sanitization, isolated Linux PBR tables (`51820+`), and in-container `wg-quick` bring-up.
- **Native DeepSeek, Multi-Account & Privacy-Aware Routing**:
  - Presets for OpenRouter Free DeepSeek, NVIDIA NIM, Chutes.ai, DeepSeek Official, Groq, SambaNova, Cerebras, SiliconFlow, Together, and Local Engines with model alias mapping (`deepseek-r1`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-train`).
  - Tracks `storesData`, `trainsOnData`, and `zeroDataRetention` per provider; Virtual APIs support `no-training` and `zdr-only` privacy locks (plus per-request `-private` / `-no-train` model suffixes).
- **Virtual APIs ("Every Other Request")**:
  - Create OpenAI-compatible endpoints (`/r/:slug/v1/chat/completions` & `/v1/chat/completions`) with **Alternating** (every `N` requests), **Round-Robin**, **Weighted**, **Priority Failover**, **Least-Loaded**, and **Local-First** routing.
- **Locks, Off-Peak Hours & 1B+ Token Scale**:
  - Multi-layer RPM, RPD, TPM, TPD (`30 RPM`, `200k TPD`, etc.), concurrency caps, `max_tokens` clamp, circuit breakers, `Retry-After` cooldowns, and Global Kill Switch.
  - UTC **Off-Peak Scheduling** with midnight wrap-around (e.g. DeepSeek `16:30–00:30 UTC` `off-peak-only` or `prefer-off-peak` + off-peak limit multiplier).
  - Zero-buffering SSE proxy preserving DeepSeek `reasoning_content`, write-invalidated routing cache, and batched SQLite WAL 64-bit telemetry.
- **Local Models**:
  - Auto-discovery (`/api/tags`, `/v1/models`) for Ollama, LM Studio, vLLM, and llama.cpp, with GPU concurrency caps and automatic cloud-to-local spillover.

## Local Development

```bash
pnpm install
pnpm dev        # API on :8787, Vite shadcn/ui dashboard on :5173
pnpm test       # Run end-to-end test suite
pnpm bench      # Run 80-concurrency throughput/CPU/RAM benchmark
pnpm build      # Production build (server + web)
```
