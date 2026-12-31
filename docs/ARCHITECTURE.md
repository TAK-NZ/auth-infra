# Architecture Documentation

## System Architecture

The TAK Authentication Infrastructure provides centralized authentication and authorization services with SSO via OIDC using Authentik, along with LDAP integration for the TAK server.

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   Internet      │────│  Application     │────│   Authentik     │
│   Users         │    │  Load Balancer   │    │   ECS Service   │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                                │                       │
                        ┌───────┴────────┐       ┌──────┴──────────┐
                        │                │       │                 │
┌─────────────────┐    ┌▼─────────────────▼┐      ▼                 ▼
│   TAK Server    │────│   Network        │ ┌──────────┐    ┌──────────────┐
│   (External)    │    │   Load Balancer  │ │   RDS    │    │     EFS      │
└─────────────────┘    │   (LDAP)         │ │ Aurora   │    │  Shared      │
                       └──────────────────┘ │PostgreSQL│    │  Storage     │
                                │           └──────────┘    └──────────────┘
                        ┌───────┴────────┐       │
                        │  LDAP Outpost  │       │
                        │  ECS Service   │       │
                        └────────────────┘       │
                                │                │
                                ▼                ▼
                        ┌────────────────────────────┐
                        │      ElastiCache Redis     │
                        │     Session Storage        │
                        └────────────────────────────┘
```

## Component Details

### Core Services

#### 1. Authentik Application Server
- **Technology**: Python/Django application running in ECS Fargate
- **Purpose**: Web-based authentication and identity management
- **Scaling**: Fixed task count based on environment configuration
- **Storage**: Persistent data in Aurora PostgreSQL, session data in Redis

#### 2. LDAP Outpost
- **Technology**: Go-based LDAP proxy running in ECS Fargate
- **Purpose**: Provides LDAP interface for TAK Server and other legacy applications
- **Protocol**: LDAP over TLS on port 636
- **Authentication**: Connects back to Authentik for user validation
- **Access**: Accessed directly by TAK Server via Network Load Balancer
- **Build**: `docker/authentik-ldap/Dockerfile` compiles the outpost from the official source at the release tag we run, with two patches (`patches/README.md`): a DN index in the cached searcher (goauthentik/authentik#27120, a lookup of one user no longer builds an entry for every user) and a parallel directory sync (`AUTHENTIK_LDAP__SYNC_CONCURRENCY`, 4). The runtime image is the unmodified official one. A patch that no longer applies fails the build.
- **Start-up**: in cached mode the outpost syncs the whole directory before it opens its listener (about 5 minutes at 10,000 users, estimated). The container health check is a bind as the TAK service account (`docker/authentik-ldap/bindprobe`). Until its first successful bind it accepts a refused connection (nothing is listening yet) for 15 minutes (`LDAP_PROBE_BOOT_GRACE`, counted from its first run), because ECS caps a container start period at 300 s. A refused credential or a failed bind is never tolerated, and after the first successful bind the probe is strict. The service ignores load balancer health for 30 minutes, and the network load balancer keeps traffic away from a task until it listens. With two or more tasks the service replaces them one at a time (maximum 150%), so that they do not all sync from Authentik at once.

#### 3. TAK Server Integration
- **Location**: External to this authentication infrastructure
- **Access Method**: Connects to LDAP Outpost via Network Load Balancer
- **Protocol**: LDAPS (LDAP over TLS) on port 636
- **Purpose**: Authenticates TAK users against the centralized identity store
- **Authentication**: Connects back to Authentik for user validation

### Data Layer

#### 1. Aurora PostgreSQL Database
- **Purpose**: Primary data store for Authentik configuration and user data
- **Configuration**: Multi-AZ cluster for high availability
- **Backup**: Automated backups with point-in-time recovery
- **Encryption**: Encrypted at rest using AWS KMS. In transit, the cluster parameter group sets `rds.force_ssl=1`, so a connection without TLS is refused
- **Certificate check**: the Authentik server and worker connect with `sslmode=verify-full` and `sslrootcert=/etc/rds/global-bundle.pem`. The server image downloads the RDS CA bundle (the root CAs of every AWS region) at build time from `truststore.pki.rds.amazonaws.com` and fails the build when the download is not a bundle. The cluster and reader endpoints are in the instance certificate, and read replicas copy the main connection options. A bundle that lacks the CA of the cluster, or an image without the file, shows as `PostgreSQL connection failed, retrying... certificate verify failed` and the task never becomes healthy. To roll back without a code change, deploy with `-c databaseTlsMode=require` (`database.tlsMode`). Rebuilding the image (a `buildRevision` bump) refreshes the bundle

#### 2. ElastiCache Redis
- **Purpose**: Session storage and caching
- **Configuration**: Single node (dev) or cluster mode (prod)
- **Persistence**: Configured for session persistence
- **Encryption**: In-transit and at-rest encryption

#### 3. EFS File System
- **Purpose**: Shared storage for Authentik uploaded files and custom templates
- **Mount Points**: `/data` (Authentik local file storage root, backed by the `/media` access
  point) and `/templates` (backed by the `/custom-templates` access point) in the Authentik
  server and worker containers
- **Layout**: Authentik creates `/data/media/<schema>/` for uploaded media. The mount must be
  at `/data` and not `/data/media`, because `/data/media` is a symlink to the legacy `/media`
  path in the upstream image and Authentik refuses to manage files unless the storage root is
  a real mount point
- **Backup**: AWS Backup service integration
- **Encryption**: Encrypted at rest, and in transit via TLS to the mount targets

### Network Architecture

#### 1. VPC Configuration
- **Subnets**: Public subnets for ALB, private subnets for services
- **Availability Zones**: Multi-AZ deployment for high availability
- **NAT Gateway**: Outbound internet access for private subnets

#### 2. Load Balancing
- **Application Load Balancer**: HTTPS termination and routing for Authentik web interface (accessed by Internet Users)
- **Network Load Balancer**: Layer 4 load balancing for LDAP traffic (accessed by TAK Server)
- **Traffic Separation**: Web UI and LDAP protocols use separate load balancers for optimal performance
- **Health Checks**: Custom health check endpoints for both services

#### 3. Security Groups
- **Principle of Least Privilege**: Minimal required access between components
- **Ingress Rules**: Specific port and protocol restrictions
- **Egress Rules**: Controlled outbound access

## Environment Configuration System

### 1. Environment Types

#### **dev-test** (Default)
- **Focus**: Development efficiency and resource-minimal deployment
- **Database**: Aurora provisioned `db.t4g.large` (single instance)
- **Redis**: Single node, basic encryption (KMS at-rest only)
- **ECS**: Minimal CPU/memory allocation (512/1024)
- **Container Insights**: Disabled
- **ECS Exec**: Enabled (debugging access)
- **S3 Config File**: Disabled (uses environment variables)
- **ECR**: 5 image retention, no vulnerability scanning
- **Resource Removal**: DESTROY policy (allows cleanup)

#### **prod**
- **Focus**: High availability, security, and production readiness
- **Database**: Aurora PostgreSQL (2 instances, multi-AZ)
- **Redis**: Multi-node cluster with full encryption (transit + at-rest)
- **ECS**: Higher resource allocation (1024/2048)
- **Container Insights**: Enabled (monitoring and observability)
- **ECS Exec**: Disabled (security)
- **S3 Config File**: Enabled (advanced configuration)
- **ECR**: 20 image retention, vulnerability scanning enabled
- **Resource Removal**: RETAIN policy (protects production resources)

### 2. Parameter Override System
- **Environment Variables**: Highest precedence override mechanism
- **CDK Context**: CLI-based parameter overrides
- **Environment Defaults**: Fallback configuration based on environment type
- **Hierarchical Resolution**: Context → Environment Variables → Environment Defaults

## Security Architecture

### 1. Network Security Groups

The infrastructure implements a layered security model with dedicated security groups for each component, following the principle of least privilege.

#### Internet-Facing Services

**ALB Security Group** (Application Load Balancer)
- **Port 80/TCP** from `0.0.0.0/0` (IPv4) and `::/0` (IPv6) - HTTP redirects to HTTPS
- **Port 443/TCP** from `0.0.0.0/0` (IPv4) and `::/0` (IPv6) - HTTPS web interface

**LDAPNLB Security Group** (Network Load Balancer)
- **Port 636/TCP** from VPC CIDR (IPv4/IPv6) - LDAPS access

#### Application Services

**AuthentikServer Security Group** (Server)
- **Port 9443/TCP** from ALB Security Group only - HTTPS application traffic from ALB

**AuthentikWorker Security Group** (Worker)
- **No inbound rules** - Worker processes background tasks, no incoming connections required

**AuthentikLdap Security Group** (LDAP Outpost)
- **Port 3389/TCP** from LDAPNLB Security Group - LDAP traffic forwarded from the LDAPS listener (TLS ends at the NLB)
- **Port 6636/TCP** from LDAPNLB Security Group - health check of the LDAPS target group

#### Data Layer Services

**AuroraDB Security Group** (Aurora PostgreSQL)
- **Port 5432/TCP** from AuthentikServer Security Group - Database access from Server
- **Port 5432/TCP** from AuthentikWorker Security Group - Database access from Worker

**Redis Security Group** (ElastiCache)
- **Port 6379/TCP** from AuthentikServer Security Group - Redis access from Server
- **Port 6379/TCP** from AuthentikWorker Security Group - Redis access from Worker

**EFS Security Group** (Elastic File System)
- **Port 2049/TCP** from AuthentikServer Security Group - NFS access from Server
- **Port 2049/TCP** from AuthentikWorker Security Group - NFS access from Worker

#### Security Design Principles

- **Network Segmentation**: Each service tier has dedicated security groups
- **Minimal Access**: Only required ports and protocols are allowed
- **Source Restriction**: Database, Redis, and EFS only accept traffic from application security groups
- **Dualstack Support**: Internet-facing services support both IPv4 and IPv6
- **No Broad Access**: VPC CIDR rules eliminated in favor of specific security group references

### 2. Encryption
- **In Transit**: TLS 1.2+ for all communications. The load balancer listeners (HTTPS and LDAPS) accept TLS 1.3 only
  (`ELBSecurityPolicy-TLS13-1-3-FIPS-PQ-2025-09`).
- **At Rest**: AWS KMS encryption for all data stores
- **Key Management**: Separate KMS keys per environment

### 3. Access Control
- **IAM Roles**: Service-specific roles with minimal permissions
- **Security Groups**: Network-level access control (detailed above)
- **Secrets Management**: AWS Secrets Manager for sensitive data

### 4. Monitoring and Logging
- **CloudWatch Logs**: Application and system logs
- **CloudWatch Metrics**: Performance and health metrics
- **AWS CloudTrail**: API access logging

## Deployment Architecture

### 1. Infrastructure as Code
- **AWS CDK**: TypeScript-based infrastructure definitions
- **Version Control**: Git-based infrastructure versioning
- **Automated Testing**: Unit tests for infrastructure code

### 2. Container Management
- **ECR**: Private container registry
- **ECS Fargate**: Serverless container orchestration
- **Task Management**: Fixed desired count per environment (dev: 1, prod: 2)

### 3. Environment Separation
- **Development**: Single AZ, minimal redundancy
- **Production**: Multi-AZ, full redundancy and backups

## Resource Optimization

### 1. Environment-Based Scaling
- **Development**: Minimal redundancy, single AZ where possible
- **Production**: Full redundancy and high availability
- **Staging**: Production-like configuration with reduced resource allocation

### 2. Resource Efficiency
- **NAT Gateway**: Single vs. redundant based on environment
- **VPC Endpoints**: Gateway endpoints preferred for efficiency
- **ECS Capacity**: FARGATE_SPOT integration where applicable
- **Storage**: Lifecycle policies and intelligent tiering

### 3. Monitoring and Alerts
- **Resource Tracking**: Resource tagging for allocation and ownership
- **Usage Monitoring**: CloudWatch metrics for resource utilization

## Disaster Recovery and High Availability

### 1. Multi-AZ Deployment
- **Database**: Aurora PostgreSQL cluster with writer and reader instances (production)
- **Redis**: Multi-node replication group with automatic failover (production)
- **Services**: ECS services deployed across multiple availability zones
- **Load Balancers**: ALB and NLB distribute traffic across AZs

### 2. Backup Configuration
- **Database**: Aurora automated backups (7 days dev, 30 days prod)
- **Database Snapshots**: Automatic snapshots with configurable retention
- **EFS Storage**: Persistent storage for Authentik media and certificates
- **Infrastructure**: All infrastructure defined as code in version control

### 3. Auto-Recovery Features
- **ECS Services**: Automatic container replacement on failure
- **Aurora**: Built-in failover to reader instance in production
- **Redis**: Automatic failover in multi-node configuration
- **Task Count**: Fixed ECS service task counts (dev: 1 task, prod: 2 tasks)

## Performance Considerations

### 1. Scaling Patterns
- **Fixed Capacity**: Predictable resource allocation with fixed task counts
- **Database Scaling**: Read replicas for read-heavy workloads
- **Caching**: Redis for session and application caching

### 2. Monitoring
- **Response Time**: Application response time monitoring
- **Resource Utilization**: CPU, memory, and network monitoring
- **Error Rates**: Application error tracking and alerting

### 3. Optimization
- **Container Resources**: Right-sized CPU and memory allocation
- **Database Performance**: Query optimization and indexing
- **Network**: Optimized security group rules and routing
