# 🚀 TAK Authentication Infrastructure - Deployment Guide

## **Quick Start (Recommended)**

### **Prerequisites**
- AWS Account with configured credentials
- Base infrastructure stack (`TAK-<n>-BaseInfra`) deployed
- Public Route 53 hosted zone for your domain
- Node.js 18+ and npm installed

### **One-Command Deployment**
```bash
# Install dependencies
npm install

# Deploy development environment
npm run deploy:dev

# Deploy production environment  
npm run deploy:prod
```

**That's it!** 🎉 The enhanced npm scripts handle building, context configuration, and deployment.

---

## **📋 Environment Configurations**

| Environment | Stack Name | Domain | Features |
|-------------|------------|--------|----------|
| **dev-test** | `TAK-Dev-AuthInfra` | `account.dev.tak.nz` | Aurora provisioned `db.t4g.large`, minimal resource allocation |
| **prod** | `TAK-Prod-AuthInfra` | `account.tak.nz` | High availability, multi-AZ deployment |

---

## **🔧 Advanced Configuration**

### **Custom Stack Deployment**
```bash
# Deploy with custom stack name
npm run deploy:dev -- --context stackName=Demo
npm run deploy:prod -- --context stackName=Enterprise
```

### **Database Configuration Overrides**
```bash
# Custom database settings
npm run deploy:dev -- --context instanceClass=db.t4g.small
npm run deploy:prod -- --context instanceCount=1

# Redis configuration
npm run deploy:dev -- --context nodeType=cache.t3.small
```

### **Infrastructure Preview**
```bash
# Preview changes before deployment
npm run synth:dev     # Development environment
npm run synth:prod    # Production environment

# Show what would change
npm run cdk:diff:dev  # Development diff
npm run cdk:diff:prod # Production diff
```

---

## **⚙️ Configuration System Deep Dive**

### **Environment Configuration Structure**
All settings are stored in [`cdk.json`](../cdk.json) under the `context` section:

```json
{
  "context": {
    "dev-test": {
      "stackName": "Dev",
      "database": {
        "instanceClass": "db.t4g.large",
        "instanceCount": 1
      },
      "authentik": {
        "hostname": "account",
        "adminUserEmail": "admin@tak.nz"
      }
    }
  }
}
```

### **Runtime Configuration Overrides**
Override any configuration value using CDK's built-in `--context` flag:

```bash
# Custom admin email
npm run deploy:dev -- --context adminUserEmail=admin@company.com

# Database scaling
npm run deploy:dev -- --context instanceClass=db.t3.small

# Enable detailed logging
npm run deploy:dev -- --context enableDetailedLogging=true
```

---

## **🚀 First-Time Setup**

### **Prerequisites**
1. **AWS Account** with appropriate permissions
2. **Base Infrastructure** deployed (`TAK-<n>-BaseInfra`)
3. **Node.js 18+** and npm installed  
4. **AWS CLI** configured with credentials

### **Initial Setup Steps**
```bash
# 1. Clone and install
git clone <repository-url>
cd auth-infra
npm install

# 2. Set environment variables (if using AWS profiles)
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text --profile your-profile)
export CDK_DEFAULT_REGION=$(aws configure get region --profile your-profile)

# 3. Deploy authentication infrastructure
npm run deploy:dev -- --context stackName=YourStackName
```

---

## **🔄 Environment Transformation**

### **Switching Between Environment Types**

One of the powerful features of this CDK stack is the ability to transform deployed environments between different configuration profiles (dev-test ↔ prod) without recreating resources from scratch.

### **Initial Deployment with Custom Configuration**
You can deploy a stack with custom naming and domain configuration that doesn't follow the standard dev-test or prod patterns:

```bash
# Deploy a demo environment with dev-test configuration
npm run deploy:dev -- --context stackName=Demo --context r53ZoneName=demo.tak.nz
```

This creates a stack named `TAK-Demo-AuthInfra` with:
- **Aurora provisioned `db.t4g.large`** (single instance)
- **Single AZ deployment** (basic availability)
- **Development-grade settings** for logging and monitoring
- **Minimal Redis configuration**

### **Environment Upgrade (dev-test → prod)**
Later, you can upgrade the same stack to production-grade configuration:

```bash
# Transform to production configuration
npm run deploy:prod -- --context stackName=Demo --context r53ZoneName=demo.tak.nz
```

This **upgrades the existing** `TAK-Demo-AuthInfra` stack to:
- **Aurora with dedicated instances** (high performance)
- **Multi-AZ deployment** (high availability)
- **Production-grade monitoring** and logging
- **Enhanced Redis configuration** with clustering
- **Resource retention policies** (data protection)

### **Environment Downgrade (prod → dev-test)**
You can also downgrade to a lighter-weight configuration during development phases:

```bash
# Scale back to development configuration
npm run deploy:dev -- --context stackName=Demo --context r53ZoneName=demo.tak.nz
```

### **⚠️ Important Considerations**

1. **Database Changes**: When switching between Aurora Serverless v2 and dedicated instances, there may be brief connection interruptions during the transition.

2. **Removal Policies**: When downgrading from prod to dev-test, resources with `RETAIN` policies will switch to `DESTROY` policies, but existing resources retain their original policy until replaced.

3. **Resource Impact**: Upgrading to prod configuration will provision dedicated database instances, multi-AZ deployment, and enhanced monitoring.

4. **Incremental Updates**: CDK intelligently updates only the resources that need to change, minimizing disruption to running applications.

### **Best Practices**
- **Test transformations** in a non-critical environment first
- **Plan for brief downtime** during database configuration changes
- **Use consistent domain names** across transformations to avoid certificate recreation
- **Backup data** before major configuration changes

---

## **🔁 After Deploying a Change to the LDAP Flow**

The LDAP outpost reads the slug of its login flow once. After a deploy that renames the flow (the change to
`tak-ldap-authentication-flow`), force a new deployment of the LDAP service once `tak-ldap-setup.yaml` has been
applied, or new LDAP binds fail with a 404. See [BLUEPRINTS.md](BLUEPRINTS.md), "LDAP passwords".

## **🛠️ Troubleshooting**

### **Common Issues**

#### **Missing Base Infrastructure**
```
Error: Cannot import value TAK-Demo-BaseInfra-VPC-ID
```
**Solution:** Ensure base infrastructure stack is deployed first.

#### **Missing Admin Email**
```
Error: adminUserEmail is required
```
**Solution:** Set admin email in context or via override:
```bash
npm run deploy:dev -- --context adminUserEmail=admin@company.com
```

#### **Docker Build Issues**
```
Error: Docker build failed
```
**Solution:** Ensure Docker is running and Dockerfiles exist in docker/ directory.

#### **Authentik is unreachable from inside AWS (ap-southeast-6)**
```
connect ETIMEDOUT 3.103.x.x:443            (deploy Lambda)
Failed to fetch outpost configuration ... dial tcp [2406:da12:...]:443: connect: connection timed out   (LDAP outpost)
```
**Cause:** In ap-southeast-6 the answer that AWS's own resolver (the VPC resolver and Lambda) gives for an alias record to an Application Load Balancer stays at the addresses the load balancer had when the record was created. The load balancer replaces its nodes every few days; the public name servers and the load balancer's own DNS name follow, the alias answer inside AWS does not. When the last original node is gone, every client inside AWS that uses the Authentik name times out, while a browser outside AWS works. The LDAP service then restarts about every 10 minutes (its health check fails) and any deploy that runs a Lambda against Authentik fails. Seen on Dev (AKL) from 1 Dec, with the load balancer's original nodes from 21 Nov; Test (us-west-2) and Demo (ap-southeast-2) follow their load balancers.
**Check:** compare the answer inside AWS with the load balancer's own name, from a container in the VPC (ECS Exec): `getent ahostsv4 <authentik name>` against `getent ahostsv4 <load balancer DNS name>`. They must be the same two addresses.
**Fix:** the Authentik name is a CNAME to the load balancer's DNS name (`authentik.dnsRecord`, `cname` by default in ap-southeast-6), so the resolver looks up the load balancer itself. A stack that already has the A and AAAA alias records cannot switch in place: CloudFormation creates the CNAME before it removes the aliases, and a CNAME cannot exist next to them. Remove the two alias records of the Authentik name from the hosted zone first (Route 53 console or `change-resource-record-sets`; the name is unreachable until the deploy has created the CNAME, which the deploy does before it runs any Lambda), then deploy. If a CNAME was made by hand to stop the outage, remove it before the deploy for the same reason. Afterwards check that the names agree again.
#### **Cannot Update Export LdapBaseDn**
```
Cannot update export TAK-Demo-AuthInfra-LdapBaseDn as it is in use by TAK-Demo-TakInfra
```
**Cause:** This happens when a stack was deployed with a non-default `ldapBaseDn` context override (the `cdk.json` default is `dc=tak,dc=nz`) and a later deploy omits that override. The exported value then changes, and CloudFormation refuses to change an export that another stack imports. The rolled-back update leaves the stack in `UPDATE_ROLLBACK_COMPLETE`.

This was seen once on the `TAK-Demo-AuthInfra` stack in AWS account 453572736517 (us-west-2), which was deployed through `tak-deploy/deployAllLayers` and exports `dc=ldap,dc=tak`. Stacks that export the `cdk.json` default are not affected.

**Solution:** Compare the deployed export with what the deploy would produce, then pass the same overrides the stack was deployed with:
```bash
aws cloudformation list-exports --query "Exports[?contains(Name,'LdapBaseDn')].[Name,Value]" --output text
npm run cdk diff -- --context envType=dev-test --context stackName=Demo --context ldapBaseDn=<deployed value>
```
Confirm that no `LdapBaseDn` change appears before deploying. Also pass any other overrides the original deploy used. For example, `tak-deploy/deployAllLayers` sets `useS3AuthentikConfigFile=true`, and omitting it removes the S3 `authentik-config.env` from the Authentik containers.

Changing the base DN of a live stack needs a two-phase change in TakInfra (stop importing the export, deploy AuthInfra, then import again) and matching Authentik LDAP and TAK Server settings.

### **Debug Commands**
```bash
# Check what would be deployed
npm run synth:dev
npm run synth:prod

# See differences from current state
npm run cdk:diff:dev
npm run cdk:diff:prod

# View CloudFormation events
aws cloudformation describe-stack-events --stack-name TAK-Dev-AuthInfra
```

---

## **📊 Post-Deployment**

### **Verify Deployment**
```bash
# Check stack status
aws cloudformation describe-stacks --stack-name TAK-Dev-AuthInfra

# View outputs
aws cloudformation describe-stacks --stack-name TAK-Dev-AuthInfra \
  --query 'Stacks[0].Outputs'
```

### **Access Services**
- **Authentik Web Interface**: `https://account.{domain}`
- **LDAP Endpoint**: `ldap.{domain}:389` (LDAP) / `ldap.{domain}:636` (LDAPS)

### **Cleanup**
```bash
# Destroy development environment
npm run cdk:destroy -- --context env=dev-test

# Destroy production environment (use with caution!)
npm run cdk:destroy -- --context env=prod
```

---

---

## **🔗 Related Documentation**

- **[Main README](../README.md)** - Project overview and quick start
- **[Architecture Guide](ARCHITECTURE.md)** - Technical architecture details
- **[Configuration Guide](PARAMETERS.md)** - Complete configuration reference
- **[Quick Reference](QUICK_REFERENCE.md)** - Fast deployment commands
