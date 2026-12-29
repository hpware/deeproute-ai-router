#!/bin/sh
# Turnkey POSIX installer for DeepRoute AI Router on Docker / Proxmox VE (Alpine, Debian, Ubuntu)
# Pulls the pre-built multi-arch image from GHCR when available, falling back to local build.
#
# Architecture (Dual-Port Isolation):
#   - Public OpenAI Proxy:   port ${DEEPROUTE_PUBLIC_PORT:-8787} (/v1/*, /r/:slug/v1/* ONLY)
#   - Private Admin UI/API:  ${DEEPROUTE_ADMIN_BIND:-127.0.0.1}:${DEEPROUTE_ADMIN_PORT:-8788}
#
# Usage:
#   ./scripts/install.sh            # Standard Docker Compose (bridge)
#   ./scripts/install.sh host-nics  # 5 Proxmox IP exit interfaces (network_mode: host; auto-detects /dev/net/tun)
#   ./scripts/install.sh vpn        # Bridge + Gluetun multi-VPN sidecars
#   ./scripts/install.sh local      # Bridge + Ollama local model sidecar
#   ./scripts/install.sh all        # Bridge + Gluetun VPNs + Ollama local models
#
# Set BUILD_LOCAL=1 to force a local Docker build instead of pulling from GHCR.

set -eu

MODE="${1:-standard}"
ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed."
  echo "  Alpine:        apk add docker docker-cli-compose && rc-update add docker default && rc-service docker start"
  echo "  Debian/Ubuntu: curl -fsSL https://get.docker.com | sh"
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: 'docker compose' plugin is required (Alpine: apk add docker-cli-compose)."
  exit 1
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example (edit .env to set DEEPROUTE_ADMIN_BIND, DEEPROUTE_PUBLIC_URL, etc.)."
fi

read_env() {
  key="$1"
  default="$2"
  val="$(grep -E "^${key}=" .env 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  if [ -n "$val" ]; then
    printf '%s\n' "$val"
  else
    printf '%s\n' "$default"
  fi
}

PUBLIC_PORT="$(read_env DEEPROUTE_PUBLIC_PORT 8787)"
ADMIN_PORT="$(read_env DEEPROUTE_ADMIN_PORT 8788)"
ADMIN_BIND="$(read_env DEEPROUTE_ADMIN_BIND 127.0.0.1)"

# Preserve existing data volume on upgrades from older installs where each compose
# file created a project-prefixed volume, while new installs share `deeproute_data`.
# The choice is saved to .env so later direct `docker compose` commands use it too.
if [ -z "${DEEPROUTE_DATA_VOLUME:-}" ] && [ -z "$(read_env DEEPROUTE_DATA_VOLUME '')" ]; then
  if ! docker volume inspect deeproute_data >/dev/null 2>&1; then
    bridge_volume=""
    nic_volume=""
    if docker volume inspect deeproute_deeproute_data >/dev/null 2>&1; then
      bridge_volume=deeproute_deeproute_data
    fi
    if docker volume inspect deeproute-multi-nic_deeproute_data >/dev/null 2>&1; then
      nic_volume=deeproute-multi-nic_deeproute_data
    fi

    if [ "$MODE" = "host-nics" ]; then
      volume="${nic_volume:-$bridge_volume}"
    else
      volume="${bridge_volume:-$nic_volume}"
    fi

    if [ -n "$bridge_volume" ] && [ -n "$nic_volume" ]; then
      echo "Warning: found two legacy data volumes: $bridge_volume and $nic_volume."
      echo "  Using $volume for mode '$MODE'. To use the other one, edit DEEPROUTE_DATA_VOLUME in .env."
    fi

    if [ -n "$volume" ]; then
      export DEEPROUTE_DATA_VOLUME="$volume"
      if [ -n "$(tail -c 1 .env)" ]; then
        echo >>.env
      fi
      printf 'DEEPROUTE_DATA_VOLUME=%s\n' "$volume" >>.env
      echo "Preserving existing data volume: $volume (saved to .env)"
    fi
  fi
fi

case "$MODE" in
  standard)
    echo "Starting DeepRoute (standard bridge mode)..."
    set -- -f docker-compose.yml
    ;;
  host-nics)
    if [ -e /dev/net/tun ]; then
      echo "Starting DeepRoute (Proxmox 5-NIC host-network + /dev/net/tun VPN mode)..."
      set -- -f docker-compose.host-nics.yml -f docker-compose.tun.yml
    else
      echo "Starting DeepRoute (Proxmox 5-NIC host-network mode; /dev/net/tun not present, skipping TUN mount)..."
      echo "  Note: All host NICs work immediately. To enable in-container WireGuard/OpenVPN on a Proxmox LXC,"
      echo "  add /dev/net/tun to /etc/pve/lxc/<CTID>.conf (see docs/PROXMOX_DOCKER.md) and re-run."
      set -- -f docker-compose.host-nics.yml
    fi
    ;;
  vpn)
    echo "Starting DeepRoute + Gluetun multi-VPN sidecars..."
    set -- -f docker-compose.yml --profile vpn
    ;;
  local)
    echo "Starting DeepRoute + Ollama local models..."
    set -- -f docker-compose.yml --profile local
    ;;
  all)
    echo "Starting DeepRoute + Gluetun VPNs + Ollama local models..."
    set -- -f docker-compose.yml --profile vpn --profile local
    ;;
  *)
    echo "Unknown mode: $MODE"
    echo "Valid modes: standard | host-nics | vpn | local | all"
    exit 1
    ;;
esac

if [ "${BUILD_LOCAL:-0}" = "1" ]; then
  docker compose "$@" up -d --build --force-recreate
else
  echo "Pulling latest image from GHCR (falls back to local build if private/unavailable)..."
  if docker compose "$@" pull; then
    docker compose "$@" up -d --no-build
  else
    echo "GHCR pull unavailable (if private, run: docker login ghcr.io). Rebuilding locally from git checkout..."
    docker compose "$@" up -d --build
  fi
fi

echo "Waiting for DeepRoute health check..."
ready=false
i=0
while [ "$i" -lt 30 ]; do
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 3 "http://127.0.0.1:${PUBLIC_PORT}/health" >/dev/null 2>&1; then
      ready=true
      break
    fi
  elif command -v wget >/dev/null 2>&1; then
    if wget -T 3 -t 1 -qO- "http://127.0.0.1:${PUBLIC_PORT}/health" >/dev/null 2>&1; then
      ready=true
      break
    fi
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$ready" != true ]; then
  echo "DeepRoute failed to become healthy after 30 checks. Recent container logs:" >&2
  docker compose "$@" logs --tail=50 >&2 || true
  exit 1
fi

echo ""
echo "DeepRoute is running (Split Public/Private Mode)!"
echo "  Public OpenAI Proxy:   http://0.0.0.0:${PUBLIC_PORT}/v1/chat/completions"
echo "  Public Named Routes:   http://0.0.0.0:${PUBLIC_PORT}/r/<slug>/v1/chat/completions"
echo "  Private Admin UI/API:  http://${ADMIN_BIND}:${ADMIN_PORT}"
