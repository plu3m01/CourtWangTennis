#!/usr/bin/env bash
# One-time setup of the คอร์ทว่าง worker on your Cloudflare account (the free plan is enough).
#   cd worker && ./setup.sh https://YOUR-NAME.github.io you@example.com
set -euo pipefail
cd "$(dirname "$0")"

ORIGIN="${1:-}"
EMAIL="${2:-}"
[ -n "$ORIGIN" ] || read -rp "GitHub Pages origin (e.g. https://yourname.github.io): " ORIGIN
[ -n "$EMAIL" ] || read -rp "Contact email for push (VAPID subject): " EMAIL
case "$ORIGIN" in https://*) ;; *) echo "Origin must start with https://"; exit 1 ;; esac
ORIGIN="$(printf '%s' "$ORIGIN" | sed -E 's#^(https://[^/]+).*#\1#')"   # keep scheme + host only

[ -d node_modules ] || npm install --no-fund --no-audit
npx wrangler whoami 2>/dev/null | grep -qi "logged in" || npx wrangler login

if grep -q 'REPLACE_WITH_KV_ID' wrangler.toml; then
  echo "→ creating KV namespace"
  OUT="$(npx wrangler kv namespace create STATE 2>&1)" || { echo "$OUT"; exit 1; }
  KV_ID="$(printf '%s' "$OUT" | grep -oE '[0-9a-f]{32}' | head -1)"
  [ -n "$KV_ID" ] || { echo "$OUT"; echo "Could not read the KV id above. Paste it into wrangler.toml and run again."; exit 1; }
  sed -i.bak "s/REPLACE_WITH_KV_ID/$KV_ID/" wrangler.toml
fi
sed -i.bak "s#^ALLOWED_ORIGINS = .*#ALLOWED_ORIGINS = \"$ORIGIN\"#" wrangler.toml
sed -i.bak "s#^VAPID_SUBJECT = .*#VAPID_SUBJECT = \"mailto:$EMAIL\"#" wrangler.toml
rm -f wrangler.toml.bak

echo "→ deploying (first time, wrangler may ask you to pick a workers.dev subdomain)"
npx wrangler deploy

echo "→ storing secrets: VAPID keys + app token"
node ../scripts/gen-keys.mjs --secrets >/dev/null
npx wrangler secret bulk .secrets.json
rm -f .secrets.json

echo
read -rp "Paste the worker URL printed above (https://court-wang.….workers.dev): " URL
URL="${URL%/}"
CODE="$(node ../scripts/gen-keys.mjs --setup-code "$URL")"
cat <<EOF

✅ Worker ready: $URL
   check it:  $URL/api/health

1) In config.js set   WORKER_URL: '$URL'   then commit and push to GitHub.
2) On the iPhone, open the app from the Home Screen → ตั้งค่า → paste this setup code → ใช้รหัสนี้:

$CODE

3) Tap เปิดแจ้งเตือน, then ส่งแจ้งเตือนทดสอบ.

Keep worker/.keys.json private (it is git-ignored). Losing it means new keys and turning notifications on again.
EOF
