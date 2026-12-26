#!/usr/bin/env bash
# Turnkey installer for DeepRoute AI Router on Docker / Proxmox VE
# Pulls the pre-built image from GHCR when available, falling back to local build.
#
# Usage:
#   ./scripts/install.sh            # Standard Docker Compose (bridge, port 8787)
#   ./scripts/install.sh host-nics  # 5 Proxmox IP exit interfaces (network_mode: host; auto-detects /dev/net/tun)
#   ./scripts/install.sh vpn        # Bridge + Gluetun multi-VPN sidecars
#   ./scripts/install.sh local      # Bridge + Ollama local model sidecar
#   ./scripts/install.sh all        # Bridge + Gluetun VPNs + Ollama local models
#
# Set BUILD_LOCAL=1 to force a local Docker build instead of pulling from GHCR.

set -euo pipefail

MODE="${1:-standard}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed. Install Docker first:"
  echo "  curl -fsSL https://get.docker.com | sh"
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: 'docker compose' plugin is required."
  exit 1
fi

if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "Created .env from .env.example (edit .env anytime to customize port, admin token, or VPNs)."
fi

PORT="$(grep -E '^DEEPROUTE_PORT=' .env | tail -n1 | cut -d= -f2- || true)"
PORT="${PORT:-8787}"

COMPOSE_ARGS=()
case "$MODE" in
  standard)
    echo "Starting DeepRoute (standard bridge mode) on port ${PORT}..."
    COMPOSE_ARGS=(-f docker-compose.yml)
    ;;
  host-nics)
    if [[ -e /dev/net/tun ]]; then
      echo "Starting DeepRoute (Proxmox 5-NIC host-network + /dev/net/tun VPN mode) on port ${PORT}..."
      COMPOSE_ARGS=(-f docker-compose.host-nics.yml -f docker-compose.tun.yml)
    else
      echo "Starting DeepRoute (Proxmox 5-NIC host-network mode; /dev/net/tun not present, skipping TUN mount) on port ${PORT}..."
      echo "  Note: All 5 host NICs work immediately. To enable in-container WireGuard/OpenVPN on a Proxmox LXC,"
      echo "  add /dev/net/tun to /etc/pve/lxc/<CTID>.conf (see docs/PROXMOX_DOCKER.md) and re-run."
      COMPOSE_ARGS=(-f docker-compose.host-nics.yml)
    fi
    ;;
  vpn)
    echo "Starting DeepRoute + Gluetun multi-VPN sidecars on port ${PORT}..."
    COMPOSE_ARGS=(-f docker-compose.yml --profile vpn)
    ;;
  local)
    echo "Starting DeepRoute + Ollama local models on port ${PORT}..."
    COMPOSE_ARGS=(-f docker-compose.yml --profile local)
    ;;
  all)
    echo "Starting DeepRoute + Gluetun VPNs + Ollama local models on port ${PORT}..."
    COMPOSE_ARGS=(-f docker-compose.yml --profile vpn --profile local)
    ;;
  *)
    echo "Unknown mode: $MODE"
    echo "Valid modes: standard | host-nics | vpn | local | all"
    exit 1
    ;;
esac

if [[ "${BUILD_LOCAL:-0}" == "1" ]]; then
  docker compose "${COMPOSE_ARGS[@]}" up -d --build
else
  echo "Pulling latest image from GHCR (falls back to local build if private/unavailable)..."
  if docker compose "${COMPOSE_ARGS[@]}" pull; then
    docker compose "${COMPOSE_ARGS[@]}" up -d --no-build
  else
    echo "GHCR pull unavailable (if private, run: docker login ghcr.io). Starting with local build/image..."
    docker compose "${COMPOSE_ARGS[@]}" up -d
  fi
fi

echo "Waiting for DeepRoute health check..."
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo ""
    echo "DeepRoute is running!"
    echo "  Dashboard:    http://127.0.0.1:${PORT}"
    echo "  OpenAI Proxy: http://127.0.0.1:${PORT}/v1/chat/completions"
    echo "  Named Routes: http://127.0.0.1:${PORT}/r/<slug>/v1/chat/completions"
    exit 0
  fi
  sleep 1
done

echo "Container started; check logs with: docker logs -f deeproute"
