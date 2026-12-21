#!/bin/bash
# List every superuser-group member who holds fewer than two enrolled authenticators, at least one of
# which must be a WebAuthn passkey -- the standard docs/BLUEPRINTS.md#mfa requires of an administrator.
#
# Why this matters (B-TTM-17, TAK-NZ/nzism-ca): an administrator account with zero enrolled authenticators
# lets the login flow's and the recovery flow's admin gates redirect straight into enrolment rather than
# deny (docs/BLUEPRINTS.md's "MFA" section documents this as intended, self-healing behaviour for a fresh
# account -- "an account that has fewer authenticators ... is sent to enrol before it gets a session").
# Combined with a scoped service-account token that can set a password or mint a recovery link for ANY
# account (closed for superusers by docker/authentik-server/patches/0001-..., see its README), the window
# this leaves open is real: whoever holds the password or link for an under-enrolled administrator can
# enrol their OWN device and take the account over. The fix for that window is procedural, not code: never
# add an account to a superuser group until it already holds a passkey as an ordinary account. This script
# checks that the rule actually held, for every CURRENT superuser-group member, not just new ones.
#
# Nothing in this script changes anything in Authentik. It only reads. Exits non-zero if an internal
# (human) account is flagged; a flagged service_account is expected and does not affect the exit code.
#
# Usage:
#   scripts/check-superuser-mfa.sh <environment-stack-name> [aws-region]
#   scripts/check-superuser-mfa.sh Demo us-west-2
# Reads AuthentikUrl and AuthentikAdminTokenArn from the stack TAK-<name>-AuthInfra, and the token from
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
ARN=$(export_value AuthentikAdminTokenArn)
if [ -z "$URL" ] || [ "$URL" = "None" ] || [ -z "$ARN" ] || [ "$ARN" = "None" ]; then
    echo "Error: ${STACK} does not export AuthentikUrl and AuthentikAdminTokenArn in ${REGION}."
    exit 1
fi
TOKEN=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$ARN" --query SecretString --output text)

echo "Superuser-group members of ${STACK} at ${URL}"
echo

GROUPS_JSON=$(curl -s -H "Authorization: Bearer ${TOKEN}" "${URL}/api/v3/core/groups/?is_superuser=true&page_size=100")
GROUP_PKS=$(echo "$GROUPS_JSON" | python3 -c 'import json,sys; print("\n".join(g["pk"] for g in json.load(sys.stdin)["results"]))')
if [ -z "$GROUP_PKS" ]; then
    echo "No superuser group exists. Nothing to check."
    exit 0
fi

# One line per DISTINCT user across every superuser group: pk, username, type. Dedup happens here, in one
# python3 process, so the shell loop below never has to track state across a pipeline subshell.
#
# groups_by_pk is the only filter UsersFilter (authentik/core/api/users.py) actually defines for "users in
# group X" -- it is a ModelMultipleChoiceFilter on field_name="groups". An unrecognised query parameter
# (e.g. the guessed "groups__group_uuid") is silently IGNORED by django-filter, not rejected, so a wrong
# name here returns every user on the instance unfiltered rather than erroring -- caught live on Test (PDX),
# 2026-12-21 (TAK-NZ/nzism-ca, B-TTM-17 amendment): the first version of this script used that wrong name and
# reported a long false-positive list. Confirm any future change to this query against a throwaway instance
# with a known non-member user present, not just against the real deployment.
MEMBERS=""
for GROUP_PK in $GROUP_PKS; do
    PAGE=$(curl -s -H "Authorization: Bearer ${TOKEN}" "${URL}/api/v3/core/users/?groups_by_pk=${GROUP_PK}&page_size=200")
    MEMBERS="${MEMBERS}
$(echo "$PAGE" | python3 -c 'import json,sys
for u in json.load(sys.stdin)["results"]:
    print(u["pk"], u["username"], u["type"], sep="\t")')"
done
MEMBERS=$(echo "$MEMBERS" | sort -u -t $'\t' -k1,1)

EXIT_CODE=0
while IFS=$'\t' read -r USER_PK USERNAME USER_TYPE; do
    [ -z "$USER_PK" ] && continue
    DEVICES_JSON=$(curl -s -H "Authorization: Bearer ${TOKEN}" "${URL}/api/v3/authenticators/admin/all/?user=${USER_PK}")
    COUNTS=$(echo "$DEVICES_JSON" | python3 -c '
import json, sys
devices = json.load(sys.stdin)
webauthn = sum(1 for d in devices if d.get("type") == "authentik_stages_authenticator_webauthn.WebAuthnDevice")
print(f"{webauthn}\t{len(devices)}")
')
    WEBAUTHN_COUNT=$(echo "$COUNTS" | cut -f1)
    TOTAL_COUNT=$(echo "$COUNTS" | cut -f2)
    if [ "$WEBAUTHN_COUNT" -lt 1 ] || [ "$TOTAL_COUNT" -lt 2 ]; then
        echo "FLAG  ${USERNAME} (pk=${USER_PK}, type=${USER_TYPE}): ${WEBAUTHN_COUNT} passkey(s), ${TOTAL_COUNT} authenticator(s) total -- below the two-authenticator, one-passkey rule"
        [ "$USER_TYPE" = "internal" ] && EXIT_CODE=1
    else
        echo "ok    ${USERNAME} (pk=${USER_PK}): ${WEBAUTHN_COUNT} passkey(s), ${TOTAL_COUNT} authenticator(s) total"
    fi
done <<< "$MEMBERS"

echo
if [ "$EXIT_CODE" -ne 0 ]; then
    echo "At least one human (internal) superuser account is below the rule. See the header comment above."
else
    echo "Every human superuser account meets the rule. A flagged service_account, if any, is expected."
fi
exit "$EXIT_CODE"
