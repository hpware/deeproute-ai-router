#!/usr/bin/env bash
# Turnkey installer for DeepRoute AI Router on Docker / Proxmox VE
#
# Usage:
#   ./scripts/install.sh            # Standard Docker Compose (bridge, port 8787)
#   ./scripts/install.sh host-nics  # 5 Proxmox IP exit interfaces + native WireGuard VPNs (network_mode: host)
#   ./scripts/install.sh vpn        # Bridge + Gluetun multi-VPN sidecars
#   ./scripts/install.sh local      # Bridge + Ollama local model sidecar
#   ./scripts/install.sh all        # Bridge + Gluetun VPNs + Ollama local models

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

# Load port for status output
PORT="$(grep -E '^DEEPROUTE_PORT=' .env | tail -n1 | cut -d= -f2- || true)"
PORT="${PORT:-8787}"

case "$MODE" in
  standard)
    echo "Starting DeepRoute (standard bridge mode) on port ${PORT}..."
    docker compose up -d --build
    ;;
  host-nics)
    echo "Starting DeepRoute (Proxmox 5-NIC host-network + native WireGuard mode) on port ${PORT}..."
    docker compose -f docker-compose.host-nics.yml up -d --build
    ;;
  vpn)
    echo "Starting DeepRoute + Gluetun multi-VPN sidecars on port ${PORT}..."
    docker compose --profile vpn up -d --build
    ;;
  local)
    echo "Starting DeepRoute + Ollama local models on port ${PORT}..."
    docker compose --profile local up -d --build
    ;;
  all)
    echo "Starting DeepRoute + Gluetun VPNs + Ollama local models on port ${PORT}..."
    docker compose --profile vpn --profile local up -d --build
    ;;
  *)
    echo "Unknown mode: $MODE"
    echo "Valid modes: standard | host-nics | vpn | local | all"
    exit 1
    ;;
esac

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
