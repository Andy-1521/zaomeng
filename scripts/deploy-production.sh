#!/usr/bin/env bash
set -Eeuo pipefail

LOCAL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE_HOST="${ZAOMENG_REMOTE_HOST:-ubuntu@43.129.173.9}"
SSH_KEY="${ZAOMENG_SSH_KEY:-$HOME/.ssh/id_ed25519_tencent_zaomeng}"
REMOTE_HOME="/home/ubuntu"
REMOTE_APP="${REMOTE_HOME}/zaomeng"
SERVICE_NAME="zaomeng-web"
PUBLIC_BASE_URL="https://zaomengai.icu"
SHA="$(cd "$LOCAL_ROOT" && git rev-parse --short HEAD)"
START_RECEPTION="${ZAOMENG_START_RECEPTION:-0}"
[[ "$START_RECEPTION" == 0 || "$START_RECEPTION" == 1 ]] || exit 1
STAMP="$(date +%Y%m%d%H%M%S)"
RELEASE_NAME="zaomeng-build-${STAMP}-${SHA}"
PREVIOUS_NAME="zaomeng-prev-${STAMP}-${SHA}"
REMOTE_RELEASE="${REMOTE_HOME}/${RELEASE_NAME}"
REMOTE_PREVIOUS="${REMOTE_HOME}/${PREVIOUS_NAME}"

ssh_cmd() {
  ssh -i "$SSH_KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new "$REMOTE_HOST" "$@"
}

remote_path_guard() {
  local path="$1"
  local pattern="$2"
  if [[ -z "$path" || "$path" != ${REMOTE_HOME}/${pattern} ]]; then
    echo "[deploy] refused unsafe remote path: ${path:-<empty>}" >&2
    exit 1
  fi
}

remote_path_guard "$REMOTE_RELEASE" "zaomeng-build-*"
remote_path_guard "$REMOTE_PREVIOUS" "zaomeng-prev-*"

cd "$LOCAL_ROOT"

echo "[deploy] local checks"
pnpm exec tsc --noEmit --pretty false --incremental false
git diff --check

echo "[deploy] production env preflight"
ssh_cmd "set -Eeuo pipefail
  test -f '${REMOTE_APP}/.env.local'
  if ! grep -q '^AUTH_COOKIE_SECRET=.' '${REMOTE_APP}/.env.local'; then
    echo '[deploy] missing AUTH_COOKIE_SECRET in production .env.local; generate a high-entropy value before deploying' >&2
    exit 1
  fi
  if grep -q '^ALLOW_LEGACY_UNSIGNED_USER_COOKIE=true' '${REMOTE_APP}/.env.local'; then
    echo '[deploy] refusing production deploy with ALLOW_LEGACY_UNSIGNED_USER_COOKIE=true' >&2
    exit 1
  fi"

# The running release may predate the guard. Run this candidate's read-only
# checks with the running app's environment before creating a release directory.
echo "[deploy] production idle preflight"
ssh_cmd "set -Eeuo pipefail
  cd '${REMOTE_APP}'
  node --input-type=module -" < "$LOCAL_ROOT/scripts/verification/release-idle.mjs"

echo "[deploy] create remote release: ${REMOTE_RELEASE}"
ssh_cmd "mkdir -p '$REMOTE_RELEASE'"

echo "[deploy] sync source"
rsync -az --delete \
  --exclude ".git/" \
  --exclude "/.cache/" \
  --exclude ".DS_Store" \
  --exclude "node_modules/" \
  --exclude ".next/" \
  --exclude ".vercel/" \
  --exclude ".env.local" \
  --exclude ".coze-logs/" \
  --exclude "public/uploads/" \
  --exclude "/public/assets/review-local-fixture/" \
  --exclude "public/plugin-capture/" \
  --exclude "public/ai-generate/" \
  --exclude "public/material-editor/" \
  --exclude "public/color-extraction/" \
  --exclude "public/avatars/" \
  -e "ssh -i $SSH_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
  ./ "${REMOTE_HOST}:${REMOTE_RELEASE}/"
printf '%s\n' "$SHA" | ssh_cmd "cat > '${REMOTE_RELEASE}/.deploy-sha'"

echo "[deploy] build remote release"
ssh_cmd "set -Eeuo pipefail
  test -f '${REMOTE_APP}/.env.local'
  if ! grep -q '^AUTH_COOKIE_SECRET=.' '${REMOTE_APP}/.env.local'; then
    echo '[deploy] missing AUTH_COOKIE_SECRET in production .env.local; generate a high-entropy value before deploying' >&2
    exit 1
  fi
  if grep -q '^ALLOW_LEGACY_UNSIGNED_USER_COOKIE=true' '${REMOTE_APP}/.env.local'; then
    echo '[deploy] refusing production deploy with ALLOW_LEGACY_UNSIGNED_USER_COOKIE=true' >&2
    exit 1
  fi
  cp '${REMOTE_APP}/.env.local' '${REMOTE_RELEASE}/.env.local'
  mkdir -p '${REMOTE_RELEASE}/.coze-logs'
  for dir in public/uploads public/plugin-capture public/ai-generate public/material-editor public/color-extraction public/avatars; do
    mkdir -p '${REMOTE_RELEASE}/'\$dir
    if [ -d '${REMOTE_APP}/'\$dir ]; then
      rsync -a '${REMOTE_APP}/'\$dir/ '${REMOTE_RELEASE}/'\$dir/
    fi
  done
  cd '${REMOTE_RELEASE}'
  pnpm install --frozen-lockfile
  pnpm exec tsc --noEmit --pretty false --incremental false
  pnpm build
  node scripts/verification/release-idle.mjs
  pnpm exec tsx scripts/verification/init-production-database.ts
  pnpm exec tsx scripts/verification/reuse-market-features.ts '${REMOTE_APP}'"

echo "[deploy] switch production"
ssh_cmd "set -Eeuo pipefail
  test -d '${REMOTE_RELEASE}'
  test -f '${REMOTE_RELEASE}/.env.local'
  cd '${REMOTE_RELEASE}'
  node scripts/verification/release-idle.mjs
  mkdir -p '${REMOTE_RELEASE}/.coze-logs'
  if [ -e '${REMOTE_PREVIOUS}' ]; then
    echo 'previous target already exists' >&2
    exit 1
  fi
  if [ '$START_RECEPTION' = 1 ]; then
    if grep -Eq '^[[:space:]]*(export[[:space:]]+)?DISPATCH_(RECEPTION|FIRST_REPAIR)_FROM[[:space:]]*=' .env.local; then
      echo 'reception cutoff already configured' >&2
      exit 1
    fi
    cutoff=\$(date -u -d '+1 second' +%FT%TZ)
    printf '\nDISPATCH_RECEPTION_FROM=%s\nDISPATCH_FIRST_REPAIR_FROM=%s\n' \"\$cutoff\" \"\$cutoff\" >> .env.local
    echo \"[deploy] new order reception from \$cutoff\"
  fi
  sudo systemctl stop '${SERVICE_NAME}'
  if ! node scripts/verification/release-idle.mjs; then
    sudo systemctl start '${SERVICE_NAME}'
    exit 1
  fi
  mv '${REMOTE_APP}' '${REMOTE_PREVIOUS}'
  mv '${REMOTE_RELEASE}' '${REMOTE_APP}'
  sudo systemctl start '${SERVICE_NAME}'
  ready=0
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS 'http://127.0.0.1:5000/manifest.webmanifest' >/dev/null && curl -fsSI 'http://127.0.0.1:5000/dispatch' >/dev/null; then ready=1; break; fi
    sleep 2
  done
  if [ \"\$ready\" != 1 ]; then
    sudo systemctl stop '${SERVICE_NAME}'
    mv '${REMOTE_APP}' '${REMOTE_RELEASE}'
    mv '${REMOTE_PREVIOUS}' '${REMOTE_APP}'
    sudo systemctl start '${SERVICE_NAME}'
    echo '[deploy] health check failed; previous release restored' >&2
    exit 1
  fi
  systemctl is-active '${SERVICE_NAME}'"

echo "[deploy] public smoke"
for attempt in 1 2 3 4 5 6; do
  if curl --connect-timeout 10 -fsSI "${PUBLIC_BASE_URL}/login" >/dev/null \
    && curl --connect-timeout 10 -fsS "${PUBLIC_BASE_URL}/manifest.webmanifest" >/dev/null; then
    break
  fi
  if [ "$attempt" = 6 ]; then
    echo "[deploy] public smoke failed after retries" >&2
    exit 1
  fi
  sleep 5
done

echo "[deploy] rollback release retained: ${REMOTE_PREVIOUS}"

echo "[deploy] production deploy completed: ${SHA}"
