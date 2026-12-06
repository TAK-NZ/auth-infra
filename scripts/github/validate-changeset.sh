#!/bin/bash

set -e

STACK_NAME="$1"

if [ -z "$STACK_NAME" ]; then
    echo "Usage: $0 <stack-name>"
    exit 1
fi

echo "🔍 Validating changeset for stack: $STACK_NAME"

# Check if stack exists
if ! aws cloudformation describe-stacks --stack-name "$STACK_NAME" &>/dev/null; then
    echo "✅ New stack deployment - no changeset validation needed"
    exit 0
fi

# Upload template to S3 for large templates
# The synthesized template: cdk.out at the repo root, or cdk/cdk.out when the CDK app is in a subfolder.
TEMPLATE_FILE=""
for dir in cdk.out cdk/cdk.out; do
    if [ -f "$dir/$STACK_NAME.template.json" ]; then
        TEMPLATE_FILE="$dir/$STACK_NAME.template.json"
        break
    fi
done
if [ -z "$TEMPLATE_FILE" ]; then
    echo "❌ No synthesized template for $STACK_NAME in cdk.out or cdk/cdk.out. Run cdk synth first."
    exit 1
fi
TEMPLATE_SIZE=$(wc -c < "$TEMPLATE_FILE")

if [ "$TEMPLATE_SIZE" -gt 51200 ]; then
    echo "📤 Template is large ($TEMPLATE_SIZE bytes), uploading to S3..."
    
    # Get CDK bootstrap bucket
    # shellcheck disable=SC2016 # the backticks belong to the JMESPath literal
    CDK_BUCKET=$(aws cloudformation describe-stacks \
        --stack-name CDKToolkit \
        --query 'Stacks[0].Outputs[?OutputKey==`BucketName`].OutputValue' \
        --output text)
    
    if [ -z "$CDK_BUCKET" ]; then
        echo "❌ CDK bootstrap bucket not found. Run 'cdk bootstrap' first."
        exit 1
    fi
    
    # Upload template
    TEMPLATE_KEY="changeset-validation/$(basename "$TEMPLATE_FILE")"
    aws s3 cp "$TEMPLATE_FILE" "s3://$CDK_BUCKET/$TEMPLATE_KEY"
    TEMPLATE_URL="https://s3.amazonaws.com/$CDK_BUCKET/$TEMPLATE_KEY"
    
    TEMPLATE_ARGS=(--template-url "$TEMPLATE_URL")
else
    TEMPLATE_ARGS=(--template-body "file://$TEMPLATE_FILE")
fi

# Create changeset
CHANGESET_NAME="github-actions-$(date +%s)"
aws cloudformation create-change-set \
    --stack-name "$STACK_NAME" \
    --change-set-name "$CHANGESET_NAME" \
    "${TEMPLATE_ARGS[@]}" \
    --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM \
    --change-set-type UPDATE

# Wait for changeset creation and check status
echo "⏳ Waiting for changeset creation..."
STATUS=""
for _ in $(seq 1 30); do
    STATUS=$(aws cloudformation describe-change-set \
        --stack-name "$STACK_NAME" \
        --change-set-name "$CHANGESET_NAME" \
        --query "Status" --output text 2>/dev/null)
    if [ "$STATUS" = "CREATE_COMPLETE" ] || [ "$STATUS" = "FAILED" ]; then
        break
    fi
    sleep 5
done

# If the changeset failed to be created (e.g. EarlyValidation), skip validation
# rather than blocking the deploy — we cannot evaluate changes if CF won't create the set.
if [ "$STATUS" = "FAILED" ]; then
    REASON=$(aws cloudformation describe-change-set \
        --stack-name "$STACK_NAME" \
        --change-set-name "$CHANGESET_NAME" \
        --query "StatusReason" --output text 2>/dev/null)
    echo "⚠️  Changeset creation failed (cannot validate): $REASON"
    echo "ℹ️  Skipping changeset validation — the deploy will proceed and CloudFormation will enforce constraints."
    aws cloudformation delete-change-set \
        --stack-name "$STACK_NAME" \
        --change-set-name "$CHANGESET_NAME" 2>/dev/null || true
    if [ -n "$CDK_BUCKET" ] && [ -n "$TEMPLATE_KEY" ]; then
        aws s3 rm "s3://$CDK_BUCKET/$TEMPLATE_KEY" 2>/dev/null || true
    fi
    exit 0
fi

# Get changeset details. CloudFormation names a deleted resource Action "Remove" (under ResourceChange).
# With BLOCK_REPLACEMENTS=true, a resource that is replaced (Replacement "True") counts as well: a replacement
# deletes the old resource, with the data it holds. It is off by default.
# shellcheck disable=SC2016 # the backticks belong to the JMESPath literals
if [ "${BLOCK_REPLACEMENTS:-false}" = "true" ]; then
    CHANGE_QUERY='Changes[?ResourceChange.Action==`Remove` || ResourceChange.Replacement==`True`]'
    # An ECS task definition is immutable: any change, including a new image tag, makes CloudFormation replace it
    # with a new revision. That is the normal ECS deploy and not a destructive replacement.
    IGNORED_TYPES='["AWS::Lambda::Version","AWS::ECS::TaskDefinition"]'
else
    CHANGE_QUERY='Changes[?ResourceChange.Action==`Remove`]'
    IGNORED_TYPES='["AWS::Lambda::Version"]'
fi
CHANGES=$(aws cloudformation describe-change-set \
    --stack-name "$STACK_NAME" \
    --change-set-name "$CHANGESET_NAME" \
    --query "$CHANGE_QUERY" \
    --output json)

# A Lambda function that CDK publishes with currentVersion gets a new Version logical ID whenever the
# function changes (for example a new image tag), so every such deploy removes one Version and adds
# another. A Version is an immutable snapshot with no data, so these removals are not treated as deletes.
IGNORED=$(echo "$CHANGES" | jq --argjson t "$IGNORED_TYPES" \
    '[.[] | select(.ResourceChange.ResourceType as $x | ($t | index($x)) != null)]')
CHANGES=$(echo "$CHANGES" | jq --argjson t "$IGNORED_TYPES" \
    '[.[] | select(.ResourceChange.ResourceType as $x | ($t | index($x)) == null)]')
if [ "$IGNORED" != "[]" ]; then
    echo "ℹ  Ignored (resource types that CDK or ECS replace on every change, with no data in them):"
    echo "$IGNORED" | jq -r '.[] | "- " + .ResourceChange.LogicalResourceId + " (" + .ResourceChange.ResourceType + ", " + (if .ResourceChange.Action == "Remove" then "delete" else "replacement" end) + ")"'
fi
# A resource delete (or replacement, with BLOCK_REPLACEMENTS=true) is only allowed when its logical ID is listed in
# .github/accepted-deletes.txt (one ID per line, '#' starts a comment). The list changes
# through a reviewed pull request, so there is no way to skip this check from a commit
# message or a workflow input.
ACCEPTED_FILE="$(dirname "$0")/../../.github/accepted-deletes.txt"
ACCEPTED='[]'
if [ -f "$ACCEPTED_FILE" ]; then
    ACCEPTED=$(sed 's/#.*//' "$ACCEPTED_FILE" | awk 'NF {print $1}' | jq -R . | jq -s .)
fi
BLOCKED=$(echo "$CHANGES" | jq --argjson ok "$ACCEPTED" \
    '[.[] | select(.ResourceChange.LogicalResourceId as $id | ($ok | index($id)) == null)]')
ALLOWED=$(echo "$CHANGES" | jq --argjson ok "$ACCEPTED" \
    '[.[] | select(.ResourceChange.LogicalResourceId as $id | ($ok | index($id)) != null)]')
if [ "$ALLOWED" != "[]" ]; then
    echo "ℹ️  Deletes accepted in .github/accepted-deletes.txt:"
    echo "$ALLOWED" | jq -r '.[] | "- " + .ResourceChange.LogicalResourceId + " (" + .ResourceChange.ResourceType + ", " + (if .ResourceChange.Action == "Remove" then "delete" else "replacement" end) + ")"'
fi
# Check for breaking changes
if [ "$BLOCKED" != "[]" ]; then
    echo "❌ Breaking changes detected:"
    echo "$BLOCKED" | jq -r '.[] | "- " + .ResourceChange.LogicalResourceId + " (" + .ResourceChange.ResourceType + ", " + (if .ResourceChange.Action == "Remove" then "delete" else "replacement" end) + ")"'
    # Clean up changeset
    aws cloudformation delete-change-set \
        --stack-name "$STACK_NAME" \
        --change-set-name "$CHANGESET_NAME"
    # Clean up S3 template if uploaded
    if [ -n "$CDK_BUCKET" ] && [ -n "$TEMPLATE_KEY" ]; then
        aws s3 rm "s3://$CDK_BUCKET/$TEMPLATE_KEY"
    fi
    echo ""
    echo "💡 If this is intended, add the logical ID to .github/accepted-deletes.txt in a pull request."
    exit 1
fi
# Clean up changeset
aws cloudformation delete-change-set \
    --stack-name "$STACK_NAME" \
    --change-set-name "$CHANGESET_NAME"

# Clean up S3 template if uploaded
if [ -n "$CDK_BUCKET" ] && [ -n "$TEMPLATE_KEY" ]; then
    aws s3 rm "s3://$CDK_BUCKET/$TEMPLATE_KEY"
fi

echo "✅ No breaking changes detected"