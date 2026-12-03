/**
 * LDAP Construct - CDK implementation of the Authentik LDAP outpost
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_ecr as ecr,
  aws_ecr_assets as ecrAssets,
  aws_elasticloadbalancingv2 as elbv2,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
  aws_s3 as s3,
  aws_iam as iam,
  Duration,
  Fn,
  Token,
  RemovalPolicy
} from 'aws-cdk-lib';

import type { ContextEnvironmentConfig } from '../stack-config';
import { resolveCpuArchitecture, toRuntimePlatform, toAssetPlatform } from '../utils/cpu-architecture';
import type { 
  InfrastructureConfig, 
  StorageConfig, 
  DeploymentConfig, 
  NetworkConfig,
  AuthentikApplicationConfig
} from '../construct-configs';

/**
 * Properties for the LDAP construct
 */
export interface LdapProps {
  /**
   * Environment name (e.g. 'prod', 'dev', etc.)
   */
  environment: 'prod' | 'dev-test';

  /**
   * Environment configuration
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * Infrastructure configuration (VPC, security groups, ECS cluster, KMS)
   */
  infrastructure: InfrastructureConfig;

  /**
   * Storage configuration (S3 bucket)
   */
  storage: StorageConfig;

  /**
   * Deployment configuration (ECR repository, Git SHA, enable execute)
   */
  deployment: DeploymentConfig;

  /**
   * Network configuration (SSL certificate)
   */
  network: NetworkConfig;

  /**
   * Application configuration (Authentik host)
   */
  application: AuthentikApplicationConfig;

  /**
   * LDAP token secret from Authentik
   */
  ldapToken: secretsmanager.ISecret;

  /**
   * LDAP service account (JSON secret with `username` and `password`). The container
   * health check binds with it, the same way TAK Server does.
   */
  ldapServiceUser: secretsmanager.ISecret;

  /**
   * LDAP base DN the outpost serves (for example `dc=ldap,dc=tak`)
   */
  ldapBaseDn: string;

  /**
   * Security group for the Network Load Balancer
   */
  nlbSecurityGroup: ec2.SecurityGroup;

  /**
   * Optional container image URI for pre-built images
   */
  containerImageUri?: string;
}

// Start-up of the LDAP outpost in cached mode (see the comments on the health check and the service).
// The probe tolerates a refused connection for 15 minutes before its first successful bind; the
// service ignores load balancer health for 30 minutes, which must stay longer than that.
export const LDAP_BOOT_GRACE_MINUTES = 15;
export const LDAP_HEALTH_CHECK_GRACE_MINUTES = 30;
// How many pages of users and of groups the outpost fetches at a time when it syncs the directory
// (AUTHENTIK_LDAP__SYNC_CONCURRENCY, docker/authentik-ldap/patches). 1 is the upstream behaviour, one page
// after another. On a local Authentik with 10,000 users the sync took 162 s with 1, 77 s with 4 and 42 s with 8,
// while a web request made during the sync slowed from about 45 ms to about 90 to 125 ms at the median.
export const LDAP_SYNC_CONCURRENCY = 4;

/**
 * CDK construct for the LDAP outpost service
 */
export class Ldap extends Construct {
  /**
   * The network load balancer for the LDAP service
   */
  public readonly loadBalancer: elbv2.NetworkLoadBalancer;

  /**
   * The ECS task definition for the LDAP service
   */
  public readonly taskDefinition: ecs.TaskDefinition;

  /**
   * The ECS service for LDAP
   */
  public readonly ecsService: ecs.FargateService;

  /**
   * DNS name of the load balancer
   */
  public readonly dnsName: string;



  constructor(scope: Construct, id: string, props: LdapProps) {
    super(scope, id);

    // Derive environment-specific values from context (matches reference pattern)
    const isHighAvailability = props.environment === 'prod';
    const removalPolicy = props.contextConfig.general.removalPolicy === 'RETAIN' ? 
      RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const logRetention = isHighAvailability ? 
      logs.RetentionDays.ONE_MONTH : 
      logs.RetentionDays.ONE_WEEK;

    // Create the log group
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: id,
      retention: logRetention,
      removalPolicy: removalPolicy
    });

    // Use the provided NLB security group
    const nlbSecurityGroup = props.nlbSecurityGroup;

    // Create network load balancer
    this.loadBalancer = new elbv2.NetworkLoadBalancer(this, 'NLB', {
      loadBalancerName: `tak-${props.contextConfig.stackName.toLowerCase()}-ldap`,
      vpc: props.infrastructure.vpc,
      internetFacing: false,
      ipAddressType: elbv2.IpAddressType.DUAL_STACK,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS
      },
      securityGroups: [nlbSecurityGroup]
    });

    // Create listeners for LDAP and LDAPS
    const ldapListener = this.loadBalancer.addListener('LdapListener', {
      port: 389,
      protocol: elbv2.Protocol.TCP
    });

    const ldapsListener = this.loadBalancer.addListener('LdapsListener', {
      port: 636,
      protocol: elbv2.Protocol.TLS,
      certificates: [{ certificateArn: props.network.sslCertificateArn }],
      // TLS 1.2 (restricted suites) and 1.3 only, not the 2016-08 default that allows TLS 1.0 and 1.1. Hybrid
      // post-quantum key exchange (ML-KEM) applies to TLS 1.3 clients that offer it.
      sslPolicy: elbv2.SslPolicy.TLS13_12_RES_PQ
    });

    // Create task execution role
    const executionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy')
      ]
    });

    // Add permissions to access secrets
    props.ldapToken.grantRead(executionRole);
    props.ldapServiceUser.grantRead(executionRole);

    // Grant explicit KMS permissions for secrets decryption
    props.infrastructure.kmsKey.grantDecrypt(executionRole);

    // Create task role
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    // Add ECS Exec and logging permissions to task role
    taskRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel'
      ],
      resources: ['*']
    }));

    taskRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'logs:CreateLogStream',
        'logs:DescribeLogStreams',
        'logs:PutLogEvents',
        'logs:DescribeLogGroups'
      ],
      resources: ['*']
    }));

    // Create task definition
    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      family: 'TAK-Demo-AuthInfra-LDAPService',
      cpu: props.contextConfig.ecs.ldap.taskCpu,
      memoryLimitMiB: props.contextConfig.ecs.ldap.taskMemory,
      runtimePlatform: toRuntimePlatform(resolveCpuArchitecture(props.contextConfig.ecs.cpuArchitecture)),
      executionRole,
      taskRole
    });



    // Use container image with fallback strategy
    let containerImage: ecs.ContainerImage;
    
    if (props.containerImageUri) {
      // Use pre-built image from registry
      containerImage = ecs.ContainerImage.fromRegistry(props.containerImageUri);
    } else {
      // Fall back to building Docker image asset
      const dockerImageAsset = new ecrAssets.DockerImageAsset(this, 'LdapDockerAsset', {
        directory: './docker/authentik-ldap',
        platform: toAssetPlatform(resolveCpuArchitecture(props.contextConfig.ecs.cpuArchitecture)),
        buildArgs: {
          AUTHENTIK_VERSION: props.contextConfig.authentik.authentikVersion
        }
      });
      containerImage = ecs.ContainerImage.fromDockerImageAsset(dockerImageAsset);
    }

    // Create container definition
    const container = this.taskDefinition.addContainer('AuthentikLdap', {
      image: containerImage,
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'authentik-ldap',
        logGroup
      }),
      environment: {
        AUTHENTIK_HOST: props.application.authentikHost || '',
        AUTHENTIK_INSECURE: 'false',
        LDAP_PROBE_BASE_DN: props.ldapBaseDn,
        // How long the probe accepts a refused connection before its first successful bind
        LDAP_PROBE_BOOT_GRACE: `${LDAP_BOOT_GRACE_MINUTES}m`,
        // Read by the patched outpost (docker/authentik-ldap/patches/0002)
        AUTHENTIK_LDAP__SYNC_CONCURRENCY: String(LDAP_SYNC_CONCURRENCY)
      },
      secrets: {
        AUTHENTIK_TOKEN: ecs.Secret.fromSecretsManager(props.ldapToken),
        LDAP_PROBE_USERNAME: ecs.Secret.fromSecretsManager(props.ldapServiceUser, 'username'),
        LDAP_PROBE_PASSWORD: ecs.Secret.fromSecretsManager(props.ldapServiceUser, 'password')
      },
      // The outpost image is distroless, so the check is a static binary baked into it
      // (docker/authentik-ldap/bindprobe). It binds as the TAK service account through the
      // outpost's own listener. `/ldap healthcheck` would not do: it only proves the process
      // is up. The outpost caches every bind result in memory, failures included, so after an
      // Authentik outage it can keep refusing the service account, and TAK Server with it,
      // while the process looks healthy. Failing here makes ECS replace the task, which
      // clears that cache.
      healthCheck: {
        command: ['CMD', '/ldap-bind-probe'],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(15),
        // Five failures in a row (about 3 minutes) so a brief Authentik blip does not
        // restart the outpost.
        retries: 5,
        // Cached mode syncs the whole directory before the outpost listens, which takes
        // minutes for a large directory (about 5 minutes at 10,000 users). 300 s is the ECS
        // maximum start period, so the probe itself accepts a refused connection until its
        // first successful bind, for LDAP_BOOT_GRACE_MINUTES (docker/authentik-ldap/bindprobe).
        // After that first bind it is strict, as it is for a stale refusal.
        startPeriod: Duration.seconds(300)
      },
      essential: true
    });

    // Add port mappings
    container.addPortMappings(
      {
        containerPort: 3389,
        hostPort: 3389,
        protocol: ecs.Protocol.TCP
      },
      {
        containerPort: 6636,
        hostPort: 6636,
        protocol: ecs.Protocol.TCP
      }
    );

    // Create ECS service
    this.ecsService = new ecs.FargateService(this, 'Service', {
      cluster: props.infrastructure.ecsCluster,
      taskDefinition: this.taskDefinition,
      desiredCount: props.contextConfig.ecs.desiredCount,
      securityGroups: [props.infrastructure.ecsSecurityGroup],
      enableExecuteCommand: props.deployment.enableExecute,
      assignPublicIp: false,
      // Configure deployment to maintain availability
      minHealthyPercent: isHighAvailability ? 100 : 50,
      // With two or more tasks, replace them one at a time (150% leaves room for one extra
      // task): every new task syncs the whole directory from the Authentik server, and
      // starting all of them together doubles that load. With one task the limit stays at
      // 200%, because 150% of one task leaves no room for the replacement.
      maxHealthyPercent: props.contextConfig.ecs.desiredCount >= 2 ? 150 : 200,
      circuitBreaker: { rollback: true },
      // The LDAP provider runs in "cached" search/bind mode, which requires the
      // outpost to fully sync every user and group from Authentik into memory
      // before it starts listening on 3389/6636. With a large directory this can
      // take several minutes. Without a grace period, the NLB target health
      // checks fail immediately (nothing is listening yet), and ECS kills the
      // task before the cache finishes building, causing continuous churn. 30 minutes
      // is room for a directory several times the size of 10,000 users; the NLB keeps
      // traffic away from the task until it listens.
      healthCheckGracePeriod: Duration.minutes(LDAP_HEALTH_CHECK_GRACE_MINUTES)
    });

    // Create target groups for LDAP and LDAPS
    const ldapTargetGroup = new elbv2.NetworkTargetGroup(this, 'LdapTargetGroup', {
      targetGroupName: `tak-${props.contextConfig.stackName.toLowerCase()}-ldap`,
      vpc: props.infrastructure.vpc,
      targetType: elbv2.TargetType.IP,
      port: 3389,
      protocol: elbv2.Protocol.TCP,
      healthCheck: {
        port: '3389',
        protocol: elbv2.Protocol.TCP,
        interval: Duration.seconds(30)
      }
    });

    const ldapsTargetGroup = new elbv2.NetworkTargetGroup(this, 'LdapsTargetGroup', {
      targetGroupName: `tak-${props.contextConfig.stackName.toLowerCase()}-ldaps`,
      vpc: props.infrastructure.vpc,
      targetType: elbv2.TargetType.IP,
      port: 6636,
      protocol: elbv2.Protocol.TCP,
      healthCheck: {
        port: '6636',
        protocol: elbv2.Protocol.TCP,
        interval: Duration.seconds(30)
      }
    });

    // Register targets
    ldapTargetGroup.addTarget(this.ecsService);
    ldapsTargetGroup.addTarget(this.ecsService);

    // Add default actions to listeners
    ldapListener.addAction('LdapAction', {
      action: elbv2.NetworkListenerAction.forward([ldapTargetGroup])
    });

    ldapsListener.addAction('LdapsAction', {
      action: elbv2.NetworkListenerAction.forward([ldapsTargetGroup])
    });

    // Store the DNS name for output
    this.dnsName = this.loadBalancer.loadBalancerDnsName;
  }
}
