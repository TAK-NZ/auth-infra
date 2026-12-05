#!/bin/bash
# Check that the ai-infra scoped Authentik token holds the intended permissions and not the checked others.
#
# Nothing in this script changes anything in Authentik. Every write call carries an EMPTY body. Authentik
# decides the permission before it validates the body (authentik/rbac/decorators.py, permission_required), so
#   - a permission that is held answers 400 (the empty body is invalid),
#   - a permission that is missing answers 403.
# Actions on one object (set_password, add_user, change) need an object that exists: a made-up id answers 404
# whether or not the permission is held. The script uses the token's own service account and the first group.
# The two reads answer 200.
#
# Authentik lets any account create a token for itself (see the last block). Such a token has the same
# permissions as the account, nothing more.
#
# Not checked here: delete_user and delete_group. A delete cannot be made harmless. The exact permission list of
# the role is pinned by test/unit/blueprints.test.ts instead.
#
# The expected statuses come from reading the Authentik 2026.11.0 source. Run this once against a deployed
# instance after the blueprint has been applied; a status that differs means the source reading was wrong or the
# role is wrong. Look at it before trusting either.
#
# Usage:
#   scripts/verify-aiinfra-token.sh <environment-stack-name> [aws-region]
#   scripts/verify-aiinfra-token.sh Demo us-west-2
# Reads AuthentikUrl and AuthentikAiInfraTokenArn from the stack TAK-<name>-AuthInfra, and the token from
# Secrets Manager. Set AWS_PROFILE to choose the account. The token is never printed.
set -euo pipefail

NAME=${1:-}
REGION=${2:-${AWS_REGION:-${AWS_DEFAULT_REGION:-}}}
if [ -z "$NAME" ] || [ -z "$REGION" ]; then
    echo "Usage: $0 <environment-stack-name> [aws-region]   (for example: $0 Demo us-west-2)"
    exit 2
fi

STACK="TAK-${NAME}-AuthInfra"
export_value() {
    aws cloudformation list-exports --region "$REGION" \
        --query "Exports[?Name=='${STACK}-$1'].Value" --output text
}
URL=$(export_value AuthentikUrl)
ARN=$(export_value AuthentikAiInfraTokenArn)
if [ -z "$URL" ] || [ "$URL" = "None" ] || [ -z "$ARN" ] || [ "$ARN" = "None" ]; then
    echo "Error: ${STACK} does not export AuthentikUrl and AuthentikAiInfraTokenArn in ${REGION}."
    echo "Deploy AuthInfra with the AI Infra blueprint first."
    exit 1
fi
TOKEN=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$ARN" --query SecretString --output text)

# GET and print the first result's pk, or nothing
first_pk() {
    curl -s -H "Authorization: Bearer ${TOKEN}" "${URL}$1" \
        | python3 -c 'import json,sys; r=json.load(sys.stdin).get("results") or []; print(r[0]["pk"] if r else "")' 2>/dev/null || true
}
SVC_PK=$(first_pk "/api/v3/core/users/?username=tak-aiinfra-service")
GROUP_PK=$(first_pk "/api/v3/core/groups/?page_size=1")
if [ -z "$SVC_PK" ] || [ -z "$GROUP_PK" ]; then
    echo "Error: the token could not read its own service account (view_user) or a group (view_group)."
    echo "Check that Authentik applied the blueprint (it can take up to an hour, see docs/BLUEPRINTS.md)."
    exit 1
fi

FAILED=0
# check <expected status> <method> <path> [json body]
check() {
    local expected=$1 method=$2 path=$3 body=${4:-}
    local status
    if [ -n "$body" ]; then
        status=$(curl -s -o /dev/null -w '%{http_code}' -X "$method" "${URL}${path}" \
            -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json' --data "$body")
    else
        status=$(curl -s -o /dev/null -w '%{http_code}' -X "$method" "${URL}${path}" \
            -H "Authorization: Bearer ${TOKEN}")
    fi
    local result=PASS
    if [ "$status" != "$expected" ]; then result=FAIL; FAILED=1; fi
    printf '%-5s %-6s %-58s expected %s got %s\n' "$result" "$method" "$path" "$expected" "$status"
}

echo "Token of ${STACK} at ${URL}"
echo
echo "Granted (held permission: 200 for reads, 400 for an empty write body):"
check 200 GET  "/api/v3/core/users/?username=tak-aiinfra-service"                  # view_user
check 200 GET  "/api/v3/core/groups/?page_size=1"                                   # view_group
check 400 POST "/api/v3/core/users/" '{}'                                           # add_user
check 400 POST "/api/v3/core/users/${SVC_PK}/set_password/" '{}'                    # reset_user_password
check 400 POST "/api/v3/core/groups/${GROUP_PK}/add_user/" '{}'                     # add_user_to_group
echo
echo "Not granted (missing permission: 403):"
check 403 PATCH "/api/v3/core/users/${SVC_PK}/" '{}'                                # change_user
check 403 POST  "/api/v3/core/groups/${GROUP_PK}/remove_user/" '{}'                 # remove_user_from_group
check 403 POST  "/api/v3/core/groups/" '{}'                                         # add_group
check 403 PATCH "/api/v3/core/groups/${GROUP_PK}/" '{}'                             # change_group
check 403 POST  "/api/v3/core/users/service_account/" '{}'                          # add_token (and add_user)
check 403 POST  "/api/v3/rbac/roles/" '{}'                                          # roles
check 403 POST  "/api/v3/flows/instances/" '{}'                                     # flows
check 403 POST  "/api/v3/providers/oauth2/" '{}'                                    # providers

echo
echo "Open to every account by Authentik's design (not a permission of this role):"
# TokenViewSet sets rbac_allow_create_without_perm, and perform_create makes a token created by a
# non-superuser belong to the caller. The call answers 400 for an empty body, not 403.
check 400 POST  "/api/v3/core/tokens/" '{}'                                         # a token for itself

echo
if [ "$FAILED" -ne 0 ]; then
    echo "FAILED: at least one call answered differently than expected. Look at it before you rely on this token."
    exit 1
fi
echo "OK: the five intended permissions work and none of the checked others does."
