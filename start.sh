#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# One command to run the telecaller: starts a Cloudflare tunnel to the
# SAME port the server uses, writes the tunnel URL into .env as PUBLIC_URL,
# then boots the server. This is the fix for "an application error has
# occurred" — that happens when PUBLIC_URL / the tunnel point at the wrong
# port. Here they can never drift apart.
#
# Usage:  ./start.sh          (defaults to port 3000)
#         PORT=3000 ./start.sh
# Stop:   Ctrl-C  (also shuts the tunnel down)
# ─────────────────────────────────────────────────────────────
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-3000}"

command -v cloudflared >/dev/null || { echo "❌ cloudflared not found. Install it first."; exit 1; }

# Clear anything already on this port / stray tunnels to it.
pkill -f "cloudflared tunnel --url http://localhost:${PORT}" 2>/dev/null || true
lsof -tiTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null | xargs -r kill 2>/dev/null || true
sleep 1

CF_LOG="$(mktemp)"
echo "🌐 starting cloudflared → http://localhost:${PORT} …"
cloudflared tunnel --url "http://localhost:${PORT}" >"${CF_LOG}" 2>&1 &
CF_PID=$!
trap 'kill ${CF_PID} 2>/dev/null || true' EXIT

URL=""
for _ in $(seq 1 30); do
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "${CF_LOG}" | head -1 || true)"
  [ -n "${URL}" ] && break
  sleep 1
done
if [ -z "${URL}" ]; then
  echo "❌ tunnel didn't come up:"; cat "${CF_LOG}"; exit 1
fi
echo "✅ tunnel: ${URL}"

# Write PUBLIC_URL into .env (create the key if missing).
if [ -f .env ] && grep -q '^PUBLIC_URL=' .env; then
  sed -i '' "s#^PUBLIC_URL=.*#PUBLIC_URL=${URL}#" .env
else
  echo "PUBLIC_URL=${URL}" >>.env
fi
echo "✅ wrote PUBLIC_URL to .env"

echo "🎙️  starting server on :${PORT} …"
PORT="${PORT}" node server/index.js
