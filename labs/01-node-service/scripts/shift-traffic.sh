#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMPOSE_FILE="${LAB_DIR}/compose.zero-downtime.yml"
NGINX_CONF="${LAB_DIR}/nginx/nginx.conf"

MODE="${1:-}"
DRAIN_OLD="${2:-}"

if [[ -z "${MODE}" ]]; then
  echo "Usage: $0 <blue|canary-10|canary-50|green|rollback> [--drain-old]"
  exit 1
fi

wait_for_ready() {
  local service="$1"
  echo "[B] Waiting for ${service} GET /health/ready == 200..."
  for attempt in $(seq 1 20); do
    if docker compose -f "${COMPOSE_FILE}" exec -T "${service}" \
      node -e "fetch('http://127.0.0.1:3000/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      echo "[B] ${service} is READY (attempt ${attempt})."
      return 0
    fi
    sleep 1
  done
  echo "[B] ERROR: ${service} failed readiness check."
  exit 1
}

write_upstream_block() {
  local upstream_lines="$1"
  cat > "${NGINX_CONF}" <<EOF
upstream pricing_backend {
${upstream_lines}
    keepalive 32;
}

server {
    listen 80;
    server_name _;

    location / {
        proxy_pass http://pricing_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;

        # Passive failover to healthy upstream if a worker crashes/drains mid-request.
        # Safe here because POST /quote is a stateless read calculation (unlike mutating POST /charge).
        proxy_next_upstream error timeout http_502 http_503 http_504 non_idempotent;
        proxy_next_upstream_tries 2;
        proxy_connect_timeout 2s;
        proxy_read_timeout 5s;
    }
}
EOF
}

reload_nginx() {
  echo "[A] Validating Nginx configuration and triggering graceful SIGHUP reload..."
  docker compose -f "${COMPOSE_FILE}" exec -T nginx nginx -t >/dev/null
  docker compose -f "${COMPOSE_FILE}" exec -T nginx nginx -s reload >/dev/null
  echo "[A] Nginx reloaded with zero dropped connections."
}

case "${MODE}" in
  blue|rollback)
    wait_for_ready "app-blue"
    write_upstream_block $'    # 100% Blue (Green in standby)\n    server app-blue:3000 weight=100 max_fails=2 fail_timeout=5s;\n    server app-green:3000 down;'
    reload_nginx
    if [[ "${DRAIN_OLD}" == "--drain-old" ]]; then
      echo "[C] Draining app-green via SIGTERM..."
      docker compose -f "${COMPOSE_FILE}" stop app-green
    fi
    ;;
  canary-10)
    wait_for_ready "app-blue"
    wait_for_ready "app-green"
    write_upstream_block $'    # Canary Release: 90% Blue / 10% Green\n    server app-blue:3000 weight=9 max_fails=2 fail_timeout=5s;\n    server app-green:3000 weight=1 max_fails=2 fail_timeout=5s;'
    reload_nginx
    ;;
  canary-50)
    wait_for_ready "app-blue"
    wait_for_ready "app-green"
    write_upstream_block $'    # Canary Expansion: 50% Blue / 50% Green\n    server app-blue:3000 weight=1 max_fails=2 fail_timeout=5s;\n    server app-green:3000 weight=1 max_fails=2 fail_timeout=5s;'
    reload_nginx
    ;;
  green)
    wait_for_ready "app-green"
    write_upstream_block $'    # 100% Green (Blue kept warm unless --drain-old)\n    server app-blue:3000 down;\n    server app-green:3000 weight=100 max_fails=2 fail_timeout=5s;'
    reload_nginx
    if [[ "${DRAIN_OLD}" == "--drain-old" ]]; then
      echo "[C] Draining app-blue via SIGTERM..."
      docker compose -f "${COMPOSE_FILE}" stop app-blue
    fi
    ;;
  *)
    echo "Unknown mode: ${MODE}"
    exit 1
    ;;
esac
