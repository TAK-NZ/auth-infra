/**
 * ELB Construct - Application load balancer and networking for Authentik
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_elasticloadbalancingv2 as elbv2,
  aws_s3 as s3,
  Fn,
  Duration
} from 'aws-cdk-lib';
import { BASE_EXPORT_NAMES, createBaseImportValue } from '../cloudformation-imports';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig, NetworkConfig } from '../construct-configs';

/**
 * Properties for the ELB construct
 */
export interface ELBProps {
  /**
   * Environment type ('prod' | 'dev-test')
   */
  environment: 'prod' | 'dev-test';

  /**
   * Context-based environment configuration (direct from cdk.json)
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * Infrastructure configuration (VPC, security groups, etc.)
   */
  infrastructure: InfrastructureConfig;

  /**
   * Network configuration (SSL certs, hostnames, etc.)
   */
  network: NetworkConfig;
}

/**
 * CDK construct for the Application Load Balancer
 */
export class Elb extends Construct {
  /**
   * The application load balancer
   */
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer;

  /**
   * The HTTPS listener
   */
  public readonly httpsListener: elbv2.ApplicationListener;

  /**
   * DNS name of the load balancer
   */
  public readonly dnsName: string;

  constructor(scope: Construct, id: string, props: ELBProps) {
    super(scope, id);

    // Import S3 logs bucket from BaseInfra
    const logsBucket = s3.Bucket.fromBucketArn(
      this,
      'LogsBucket',
      Fn.importValue(createBaseImportValue(props.contextConfig.stackName, BASE_EXPORT_NAMES.S3_ELB_LOGS))
    );

    // Create load balancer with dualstack IP addressing
    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'ALB', {
      loadBalancerName: `tak-${props.contextConfig.stackName.toLowerCase()}-auth`,
      vpc: props.infrastructure.vpc,
      internetFacing: true,
      ipAddressType: elbv2.IpAddressType.DUAL_STACK
    });

    // Enable access logging to S3 bucket
    this.loadBalancer.setAttribute('idle_timeout.timeout_seconds', '4000');
    this.loadBalancer.setAttribute('access_logs.s3.enabled', 'true');
    this.loadBalancer.setAttribute('access_logs.s3.bucket', logsBucket.bucketName);
    this.loadBalancer.setAttribute('access_logs.s3.prefix', `TAK-${props.contextConfig.stackName}-AuthInfra`);
    this.loadBalancer.setAttribute('connection_logs.s3.enabled', 'true');
    this.loadBalancer.setAttribute('connection_logs.s3.bucket', logsBucket.bucketName);
    this.loadBalancer.setAttribute('connection_logs.s3.prefix', `TAK-${props.contextConfig.stackName}-AuthInfra`);

    // Create HTTP listener and redirect to HTTPS
    const httpListener = this.loadBalancer.addListener('HttpListener', {
      port: 80,
      open: true
    });
    httpListener.addAction('HttpRedirect', {
      action: elbv2.ListenerAction.redirect({
        port: '443',
        protocol: 'HTTPS'
      })
    });

    // Create HTTPS listener. TLS 1.2 (restricted suites) and 1.3 only, with hybrid post-quantum key exchange (ML-KEM)
    // for TLS 1.3 clients that offer it: without sslPolicy AWS applies ELBSecurityPolicy-2016-08, which still allows
    // TLS 1.0 and 1.1 and CBC suites.
    this.httpsListener = this.loadBalancer.addListener('HttpsListener', {
      port: 443,
      certificates: [{ certificateArn: props.network.sslCertificateArn }],
      sslPolicy: elbv2.SslPolicy.TLS13_12_RES_PQ,
      defaultAction: elbv2.ListenerAction.fixedResponse(503, {
        contentType: 'text/html',
        messageBody: '<h1>Service Temporarily Unavailable</h1><p>AuthInfra is starting up...</p>'
      })
    });

    // Response headers added by the load balancer to every response (it overwrites a value the target sets).
    // HSTS without includeSubDomains: other hosts under the zone belong to other stacks. No Content-Security-Policy
    // here: it would replace the stricter one that Authentik sets on user-uploaded files under /media.
    (this.httpsListener.node.defaultChild as elbv2.CfnListener).listenerAttributes = [
      { key: 'routing.http.response.strict_transport_security.header_value', value: 'max-age=31536000' },
      { key: 'routing.http.response.x_content_type_options.header_value', value: 'nosniff' }
    ];
    // Block DyePack scanner
    this.httpsListener.addAction('BlockScanner', {
      priority: 1,
      conditions: [
        elbv2.ListenerCondition.httpHeader('User-Agent', ['*DynamicScanningFramework*', '*AmazonAutoTester-DyePack*'])
      ],
      action: elbv2.ListenerAction.fixedResponse(403, {
        contentType: 'text/plain',
        messageBody: 'Forbidden'
      })
    });

    // Store the DNS name
    this.dnsName = this.loadBalancer.loadBalancerDnsName;
  }

  /**
   * Create a target group for Authentik services
   */
  public createTargetGroup(id: string, port: number, vpc: ec2.IVpc, healthCheckPath: string = '/-/health/live/'): elbv2.ApplicationTargetGroup {
    return new elbv2.ApplicationTargetGroup(this, id, {
      vpc: vpc,
      targetType: elbv2.TargetType.IP,
      port: port,
      protocol: elbv2.ApplicationProtocol.HTTP,
      healthCheck: {
        path: healthCheckPath,
        interval: Duration.seconds(30),
        healthyHttpCodes: '200-299'
      }
    });
  }

  /**
   * Add a target group to the HTTPS listener
   */
  public addTargetGroup(id: string, targetGroup: elbv2.ApplicationTargetGroup, priority?: number): void {
    this.httpsListener.addAction(id, {
      action: elbv2.ListenerAction.forward([targetGroup]),
      priority: priority
    });
  }
}
