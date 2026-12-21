#!/bin/bash
# Live regression check for 0001-refuse-superuser-targets-for-non-superusers.patch.
#
# Builds the real Dockerfile.tak-nz (so a build-time patch failure is caught the same way the
# real image build would catch it), stands up a throwaway Authentik (Postgres + server + worker,
# no Redis needed), creates a scoped role mirroring TeamManager's actual blueprint permissions
# (authentik_core.view_user, add_user, reset_user_password, change_user), a throwaway superuser
# target and a throwaway ordinary target, then asserts:
#   - the scoped role is refused (403) on set_password, set_password_hash, recovery, and a
#     change_user PATCH against the superuser target
#   - the scoped role is unaffected (2xx) on the same four actions against the ordinary target
#   - a superuser caller (akadmin) is unaffected against the superuser target
# Everything is created and torn down inside this script. Nothing is written to a real TAK-NZ
# environment -- Docker only, on whatever host runs this.
#
# Usage: docker/authentik-server/patches/verify-0001.sh [authentik-version]
#   Defaults to the AUTHENTIK_VERSION pinned in Dockerfile.tak-nz.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
AUTHENTIK_VERSION="${1:-$(grep -m1 '^ARG AUTHENTIK_VERSION=' "$SCRIPT_DIR/../Dockerfile.tak-nz" | cut -d= -f2)}"
RUN_ID="ak-verify-$$"
NET="${RUN_ID}-net"
PG="${RUN_ID}-pg"
SERVER="${RUN_ID}-server"
WORKER="${RUN_ID}-worker"
IMAGE="${RUN_ID}-image:${AUTHENTIK_VERSION}"
HOST_PORT="19$((RANDOM % 900 + 100))"
PASS=0
FAIL=0

cleanup() {
  docker rm -f "$SERVER" "$WORKER" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker rmi "$IMAGE" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== Building $IMAGE from the real Dockerfile.tak-nz =="
docker build -f "$SCRIPT_DIR/../Dockerfile.tak-nz" --build-arg "AUTHENTIK_VERSION=$AUTHENTIK_VERSION" -t "$IMAGE" "$REPO_ROOT"

echo "== Standing up a throwaway Authentik =="
docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_PASSWORD=akpw -e POSTGRES_USER=authentik -e POSTGRES_DB=authentik \
  postgres:16-alpine >/dev/null
sleep 5

SECRET_KEY=$(openssl rand -hex 24)
BOOTSTRAP_PW=$(openssl rand -hex 12)
BOOTSTRAP_TOKEN=$(openssl rand -hex 24)
COMMON_ENV=(
  -e "AUTHENTIK_WEB__BASE_URL=http://localhost:$HOST_PORT"
  -e AUTHENTIK_ERROR_REPORTING__ENABLED=false
  -e "AUTHENTIK_SECRET_KEY=$SECRET_KEY"
  -e AUTHENTIK_POSTGRESQL__PASSWORD=akpw
  -e "AUTHENTIK_POSTGRESQL__HOST=$PG"
  -e AUTHENTIK_POSTGRESQL__USER=authentik
  -e AUTHENTIK_POSTGRESQL__NAME=authentik
  -e "AUTHENTIK_BOOTSTRAP_PASSWORD=$BOOTSTRAP_PW"
  -e "AUTHENTIK_BOOTSTRAP_TOKEN=$BOOTSTRAP_TOKEN"
  -e AUTHENTIK_DISABLE_UPDATE_CHECK=true
)
docker run -d --name "$SERVER" --network "$NET" -p "$HOST_PORT:9000" "${COMMON_ENV[@]}" "$IMAGE" server >/dev/null
docker run -d --name "$WORKER" --network "$NET" "${COMMON_ENV[@]}" "$IMAGE" worker >/dev/null

echo "== Waiting for the server to become healthy =="
for _ in $(seq 1 30); do
  STATUS=$(docker inspect "$SERVER" --format '{{.State.Health.Status}}' 2>/dev/null || echo "")
  [ "$STATUS" = "healthy" ] && break
  sleep 5
done
if [ "$STATUS" != "healthy" ]; then
  echo "server never became healthy" >&2
  docker logs "$SERVER" --tail 50 >&2
  exit 1
fi

AK="http://localhost:$HOST_PORT"
ADMIN_AUTH=(-H "Authorization: Bearer $BOOTSTRAP_TOKEN")

api() { # method path [data]
  local method="$1" path="$2" data="${3:-}" auth=("${@:4}")
  if [ -n "$data" ]; then
    curl -s -o /tmp/"$RUN_ID".json -w '%{http_code}' -X "$method" "${auth[@]}" -H 'Content-Type: application/json' "$AK$path" -d "$data"
  else
    curl -s -o /tmp/"$RUN_ID".json -w '%{http_code}' -X "$method" "${auth[@]}" "$AK$path"
  fi
}

echo "== Creating the scoped role (mirrors TeamManager's blueprint) =="
ROLE_PK=$(api POST /api/v3/rbac/roles/ '{"name":"'"$RUN_ID"'-role"}' "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['pk'])")
api POST "/api/v3/rbac/permissions/assigned_by_roles/$ROLE_PK/assign/" \
  '{"permissions":["authentik_core.view_user","authentik_core.add_user","authentik_core.reset_user_password","authentik_core.change_user"]}' \
  "${ADMIN_AUTH[@]}" >/dev/null

SVC_PK=$(api POST /api/v3/core/users/ '{"username":"'"$RUN_ID"'-svc","name":"verify svc","type":"service_account","roles":["'"$ROLE_PK"'"]}' "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['pk'])")
api POST /api/v3/core/tokens/ '{"identifier":"'"$RUN_ID"'-svc-token","user":'"$SVC_PK"',"intent":"api","expiring":false}' "${ADMIN_AUTH[@]}" >/dev/null
SVC_TOKEN=$(api GET "/api/v3/core/tokens/$RUN_ID-svc-token/view_key/" "" "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['key'])")
SVC_AUTH=(-H "Authorization: Bearer $SVC_TOKEN")

SU_PK=$(api POST /api/v3/core/users/ '{"username":"'"$RUN_ID"'-su","name":"verify su","type":"internal","is_active":true}' "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['pk'])")
SU_GROUP=$(api GET "/api/v3/core/groups/?is_superuser=true" "" "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['results'][0]['pk'])")
api POST "/api/v3/core/groups/$SU_GROUP/add_user/" '{"pk":'"$SU_PK"'}' "${ADMIN_AUTH[@]}" >/dev/null

NORMAL_PK=$(api POST /api/v3/core/users/ '{"username":"'"$RUN_ID"'-normal","name":"verify normal","type":"internal","is_active":true}' "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['pk'])")

FLOW_PK=$(api POST /api/v3/flows/instances/ '{"name":"'"$RUN_ID"'-flow","slug":"'"$RUN_ID"'-flow","title":"verify","designation":"recovery"}' "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['pk'])")
BRAND_PK=$(api GET /api/v3/core/brands/ "" "${ADMIN_AUTH[@]}" >/dev/null; python3 -c "import json; print(json.load(open('/tmp/$RUN_ID.json'))['results'][0]['brand_uuid'])")
api PATCH "/api/v3/core/brands/$BRAND_PK/" '{"flow_recovery":"'"$FLOW_PK"'"}' "${ADMIN_AUTH[@]}" >/dev/null

HASH=$(docker exec "$SERVER" sh -c 'cd / && python3 manage.py shell -c "from django.contrib.auth.hashers import make_password; print(make_password(\"Zz-verify-Hash-12345!\"))"' 2>&1 | tail -1)

check() { # description expected_status method path data auth...
  local desc="$1" expected="$2" method="$3" path="$4" data="$5"; shift 5
  local got
  got=$(api "$method" "$path" "$data" "$@")
  if [[ "$got" == "$expected" ]]; then
    echo "PASS: $desc ($got)"
    PASS=$((PASS + 1))
  else
    echo "FAIL: $desc -- expected $expected, got $got: $(cat /tmp/"$RUN_ID".json)"
    FAIL=$((FAIL + 1))
  fi
}

echo "== Assertions =="
check "scoped role: set_password refused against the superuser target" 403 POST "/api/v3/core/users/$SU_PK/set_password/" '{"password":"Zz-Attacker-12345!"}' "${SVC_AUTH[@]}"
check "scoped role: set_password unaffected against the ordinary target" 204 POST "/api/v3/core/users/$NORMAL_PK/set_password/" '{"password":"Zz-Legit-12345!"}' "${SVC_AUTH[@]}"
check "scoped role: set_password_hash refused against the superuser target" 403 POST "/api/v3/core/users/$SU_PK/set_password_hash/" '{"password":"'"$HASH"'"}' "${SVC_AUTH[@]}"
check "scoped role: set_password_hash unaffected against the ordinary target" 204 POST "/api/v3/core/users/$NORMAL_PK/set_password_hash/" '{"password":"'"$HASH"'"}' "${SVC_AUTH[@]}"
check "scoped role: recovery refused against the superuser target" 403 POST "/api/v3/core/users/$SU_PK/recovery/" '{}' "${SVC_AUTH[@]}"
check "scoped role: recovery unaffected against the ordinary target" 200 POST "/api/v3/core/users/$NORMAL_PK/recovery/" '{}' "${SVC_AUTH[@]}"
check "scoped role: change_user PATCH refused against the superuser target" 403 PATCH "/api/v3/core/users/$SU_PK/" '{"attributes":{"x":"y"}}' "${SVC_AUTH[@]}"
check "scoped role: change_user PATCH unaffected against the ordinary target" 200 PATCH "/api/v3/core/users/$NORMAL_PK/" '{"attributes":{"x":"y"}}' "${SVC_AUTH[@]}"
check "superuser caller: set_password unaffected against the superuser target" 204 POST "/api/v3/core/users/$SU_PK/set_password/" '{"password":"Zz-AdminReset-12345!"}' "${ADMIN_AUTH[@]}"
check "superuser caller: recovery unaffected against the superuser target" 200 POST "/api/v3/core/users/$SU_PK/recovery/" '{}' "${ADMIN_AUTH[@]}"

rm -f /tmp/"$RUN_ID".json
echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
