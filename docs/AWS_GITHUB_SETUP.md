# AWS GitHub Actions Setup for AuthInfra

This guide covers setting up GitHub Actions for the AuthInfra repository, building on the base infrastructure already configured in BaseInfra.

## Prerequisites

**⚠️ Important:** Steps 1-2 from the [BaseInfra AWS GitHub Setup](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md) must be completed first:
- Route 53 DNS setup
- GitHub OIDC Identity Provider and IAM roles

## 3. GitHub Environment Setup for AuthInfra

### 3.1 Create Environments

In your AuthInfra GitHub repository, go to **Settings → Environments** and create:

1. **`production`** environment
   - **Protection rules:**
     - Required reviewers: Add team leads
     - Wait timer: 5 minutes
     - Deployment branches and tags: Select "Selected branches and tags"
       - Add rule: "v*" (for version tags like v1.0.0)

2. **`demo`** environment
   - **Protection rules:**
     - Deployment branches and tags: Select "Selected branches and tags"
       - Add rule: "main"

> **Note:** The organization variables and secrets configured in BaseInfra will be used for both environments.

## 4. Branch Protection Setup

**Configure branch protection for `main`** to ensure only tested code is deployed:

1. Go to **Settings → Branches → Add rule**
2. **Branch name pattern**: `main`
3. **Enable these protections:**
   - ☑️ Require a pull request before merging
   - ☑️ Require status checks to pass before merging
     - ☑️ Require branches to be up to date before merging
     - ☑️ Status checks: Select "Test CDK code" after first workflow run

## 5. Breaking Change Detection for AuthInfra

### 5.1 What is blocked

`scripts/github/validate-changeset.sh` creates a CloudFormation change set for the stack and stops the deploy if
the change set **deletes any resource** (change action `Remove`). It runs in Demo Deployment and in Production
Deployment, before `cdk deploy`. Resource replacements are not checked.

The change set is made from the template that the deploy step uses, with the same profile, stack name, context and
image tags. Removals of `AWS::Lambda::Version` are ignored: CDK names that resource after the function's properties,
so a new function image or code removes one Version and adds another. A Version is an immutable snapshot and
holds no data.

If CloudFormation cannot create the change set at all (for example an early validation error), the script
prints a warning and skips the check. CloudFormation then enforces its own constraints during the deploy.

### 5.2 Accepting a deliberate delete

A delete passes only when its CloudFormation logical ID is listed in `.github/accepted-deletes.txt`. The
failing step prints the logical IDs it blocked. Add them, with a comment, in the same pull request that
removes the resource, so a reviewer sees both. Keep the entry until the change has reached Production (the
next `v*` tag), because Demo and Production can see different deletes, then remove it in a later PR.

There is no override in the commit message or in a workflow input. For an emergency, deploy by hand with the
break-glass procedure instead of the pipeline.

## 6. GitHub Actions Workflows

### 6.1 Workflow Architecture

```mermaid
graph TD
    A[Push to main] --> B[CDK Tests]
    A --> C[Build Demo Images]
    B --> D[Validate Change Set]
    C --> D
    D --> E[Deploy Demo]
    G[Create v* tag] --> H[CDK Tests]
    G --> I[Build Prod Images]
    H --> J[Manual Approval]
    I --> J
    J --> K[Deploy Production]
```

### 6.2 Demo Deployment Workflow (`demo-deploy.yml`)

**Triggers:**
- Push to `main` branch
- Manual dispatch

**Jobs:**
1. **test**: Run CDK unit tests and linting
2. **build-images**: Build Docker images for demo environment
3. **deploy-demo**: Synthesize with the built image tags, validate the change set against the live Demo stack, deploy

**Flow:**
```
Push → [Tests + Build Images] → Validate change set → Deploy Demo
```

Demo stays on the `dev-test` profile for the whole run. It is not switched to the prod profile and back.
The prod profile is covered by the CDK unit tests, and by Production Deployment on a version tag.
To try the prod profile on a live stack, deploy it by hand to Test.

Every CDK command in this workflow uses the same flags, defined once as `CDK_CONTEXT` at the top of the file,
plus the image flags from the "Extract Image Tags" step.

### 6.3 Production Deployment Workflow (`production-deploy.yml`)

**Triggers:**
- Version tags (`v*`)
- Manual dispatch

**Jobs:**
1. **test**: Run CDK unit tests
2. **build-images**: Build Docker images for production (calls production-build.yml)
3. **deploy-production**: Deploy to production with built images (requires approval)

**Flow:**
```
Tag v* → [Tests + Build Images] → Deploy Production
```

### 6.4 Build Workflows

**Demo Build (`demo-build.yml`):**
- Called by Demo Deployment (every push to main); it has no push trigger of its own
- Uses organization variables for demo environment
- Uses `dev-test` context from cdk.json
- Pushes to demo ECR repository

**Production Build (`production-build.yml`):**
- Called by Production Deployment (version tags); it has no tag trigger of its own
- Uses organization variables for production environment
- Uses `prod` context from cdk.json
- Pushes to production ECR repository

### 6.5 Required Organization Secrets and Variables

The core organization secrets (`DEMO_AWS_ACCOUNT_ID`, `DEMO_AWS_ROLE_ARN`, `DEMO_AWS_REGION`,
`PROD_AWS_ACCOUNT_ID`, `PROD_AWS_ROLE_ARN`, `PROD_AWS_REGION`) and variables (`DEMO_STACK_NAME`,
`DEMO_TEST_DURATION`, `DEMO_R53_ZONE_NAME`) are configured once at the organization level in
[BaseInfra's setup guide](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#3-github-organization-setup-one-time-configuration)
and used by every layer, including this one.

**AuthInfra-Specific Variables:**

Add these variables to the organization variables in GitHub:

| Variable | Description | Example |
|----------|-------------|----------|
| `DEMO_AUTHENTIK_ADMIN_EMAIL` | Admin email for demo | `admin@demo.tak.nz` |
| `PROD_AUTHENTIK_ADMIN_EMAIL` | Admin email for production | `admin@tak.nz` |

**Workflow Configuration:**
- All workflows use organization secrets and variables
- Production build workflow uses `prod` context from cdk.json
- Demo workflow uses `dev-test` context from cdk.json

## 7. Composite Actions

Location: `.github/actions/setup-cdk/action.yml`. Same purpose and benefits as
[BaseInfra's composite action](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#8-composite-actions) -
consolidates checkout, Node.js setup, AWS credentials, and dependency installation into one step.

## 8. Verification

Test the AuthInfra setup:

1. **Demo Deployment:** Push to `main` branch → Should run the tests, build the images, validate the change set and deploy demo with the dev-test profile
2. **Production:** Create and push version tag (e.g., `v1.0.0`) → Should require approval → Deploy after approval

### 8.1 Deployment Flow

**Main Branch Push:**
```
Push to main → Tests + Build → Change set validation → Demo (dev-test profile)
```

**Version Tag Push:**
```
Tag v* → Tests + Build → Change set validation → Production (prod profile) [requires approval]
```

**Benefits:**
- Demo is stable: it is not switched between profiles, so each push rolls the services once
- Deletes are blocked in both environments unless a reviewed pull request accepts them
- Separation: Independent workflows for demo and production deployment

## 9. Troubleshooting

### 9.1 Common Workflow Issues

Generic workflow issues (missing secrets/variables, breaking-change validation, image build
failures, CDK synthesis errors, deployment timeouts, composite action errors) and their solutions
are covered in
[BaseInfra's troubleshooting table](https://github.com/TAK-NZ/base-infra/blob/main/docs/AWS_GITHUB_SETUP.md#10-troubleshooting) -
identical here.

### 9.2 AuthInfra Specific Issues

**Common AuthInfra Problems:**

- **Authentik Version Mismatch:** Ensure Authentik version in cdk.json matches available Docker image
- **Database Connection Issues:** Verify PostgreSQL cluster is accessible and credentials are correct
- **Redis Connection Issues:** Check Redis cluster connectivity and security groups
- **Load Balancer Issues:** Verify ALB target group health and certificate configuration
- **OIDC Configuration:** Check Authentik OIDC provider settings and client configurations
- **EFS Mount Issues:** Verify EFS mount points and access points are correctly configured
- **Secrets Manager Issues:** Check that secrets are properly created and accessible

**Troubleshooting Steps:**

1. Check Authentik version in cdk.json
2. Verify stack status in CloudFormation console
3. Review stack events for specific error messages
4. Confirm ECR images are built and tagged correctly
5. Test database connectivity through AWS console
6. Verify Redis cluster status and endpoint
7. Check ECS service logs for container startup issues

### 9.3 Breaking Change Detection

A failed "Validate Change Set" step lists the resources the deploy would delete. If the delete is intended, add the
logical IDs to `.github/accepted-deletes.txt` in a pull request (see §5.2), review the change and plan for downtime,
then monitor the deployment and verify functionality.

### 9.4 Dependencies on BaseInfra

**Required BaseInfra Resources:**
- VPC and networking (subnets, security groups)
- ECS cluster and service discovery
- KMS keys for encryption
- Route 53 hosted zones
- S3 buckets for CDK assets and backups
- ECR repositories

Ensure BaseInfra is deployed and stable before deploying AuthInfra changes.