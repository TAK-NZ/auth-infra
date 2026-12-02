/**
 * Route53 Authentik Construct - DNS record management for Authentik service only
 * 
 * This construct creates only the Authentik DNS records, allowing the FQDN to be
 * available for use by other constructs (like LDAP token retriever) before the
 * LDAP construct is created.
 */
import { Construct } from 'constructs';
import {
  Duration,
  aws_route53 as route53,
  aws_route53_targets as targets,
  aws_elasticloadbalancingv2 as elbv2
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { NetworkConfig } from '../construct-configs';

/**
 * Properties for the Route53 Authentik construct
 */
export interface Route53AuthentikProps {
  /**
   * Environment name (e.g. 'prod', 'dev', etc.)
   */
  environment: 'prod' | 'dev-test';

  /**
   * Environment configuration
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * Network configuration (DNS zones, hostname, load balancer)
   */
  network: NetworkConfig;

  /**
   * Authentik Application Load Balancer the records point to
   */
  authentikLoadBalancer: elbv2.ApplicationLoadBalancer;
  /**
   * `alias` (default): A and AAAA alias records. `cname`: one CNAME record to the DNS name of the load balancer.
   *
   * Use `cname` where Route 53 alias answers do not follow the load balancer: in ap-southeast-6 the answer that
   * AWS's own resolver (VPC resolver and Lambda) gives for an alias to an Application Load Balancer stays at the
   * addresses the load balancer had when the record was created, although the load balancer replaces its nodes
   * every few days. The public name servers stay correct, so clients outside AWS notice nothing, but the
   * Authentik clients inside AWS (the LDAP outpost, the deploy Lambdas) end up on addresses that no longer answer.
   * A CNAME makes the resolver look up the name of the load balancer itself, which is always current.
   * See `CNAME_REGIONS`.
   */
  recordType?: 'alias' | 'cname';
}
/**
 * Regions in which the Authentik name is a CNAME unless the setting says otherwise (see `recordType`).
 */
export const CNAME_REGIONS: readonly string[] = ['ap-southeast-6'];
/**
 * The record type for a stack in `region`: the setting if there is one, otherwise `cname` in `CNAME_REGIONS`.
 */
export function authentikRecordType(setting: string | undefined, region: string): 'alias' | 'cname' {
  if (setting === 'alias' || setting === 'cname') return setting;
  if (setting !== undefined && setting !== '') throw new Error(`authentik.dnsRecord must be 'alias' or 'cname', not '${setting}'`);
  return CNAME_REGIONS.includes(region) ? 'cname' : 'alias';
}

/**
 * CDK construct for Route53 DNS record management - Authentik only
 */
export class Route53Authentik extends Construct {
  /**
   * The hosted zone reference
   */
  public readonly hostedZone: route53.IHostedZone;

  /**
   * Authentik A record (alias records only)
   */
  public readonly authentikARecord?: route53.ARecord;

  /**
   * Authentik AAAA record (alias records only)
   */
  public readonly authentikAAAARecord?: route53.AaaaRecord;

  /**
   * Authentik CNAME record (`cname` records only)
   */
  public readonly authentikCnameRecord?: route53.CnameRecord;

  /**
   * The DNS records of the Authentik name, whichever type: what other constructs wait for
   */
  public readonly records: route53.RecordSet[];

  /**
   * Full DNS name for Authentik service
   */
  public readonly authentikFqdn: string;

  constructor(scope: Construct, id: string, props: Route53AuthentikProps) {
    super(scope, id);

    // Import the hosted zone from base infrastructure
    this.hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
      hostedZoneId: props.network.hostedZoneId,
      zoneName: props.network.hostedZoneName
    });

    // Calculate full domain name
    this.authentikFqdn = `${props.network.hostname}.${props.network.hostedZoneName}`;

    if (props.recordType === 'cname') {
      // One CNAME to the DNS name of the load balancer (it answers with IPv4 and IPv6 addresses)
      this.authentikCnameRecord = new route53.CnameRecord(this, 'AuthentikCnameRecord', {
        zone: this.hostedZone,
        recordName: props.network.hostname,
        domainName: props.authentikLoadBalancer.loadBalancerDnsName,
        ttl: Duration.seconds(60),
        comment: `Authentik CNAME record for ${props.environment} environment`
      });
      this.records = [this.authentikCnameRecord];
    } else {
      // Create A record alias for Authentik (IPv4)
      this.authentikARecord = new route53.ARecord(this, 'AuthentikARecord', {
        zone: this.hostedZone,
        recordName: props.network.hostname,
        target: route53.RecordTarget.fromAlias(
          new targets.LoadBalancerTarget(props.authentikLoadBalancer)
        ),
        comment: `Authentik IPv4 alias record for ${props.environment} environment`
      });
      // Create AAAA record alias for Authentik (IPv6)
      this.authentikAAAARecord = new route53.AaaaRecord(this, 'AuthentikAAAARecord', {
        zone: this.hostedZone,
        recordName: props.network.hostname,
        target: route53.RecordTarget.fromAlias(
          new targets.LoadBalancerTarget(props.authentikLoadBalancer)
        ),
        comment: `Authentik IPv6 alias record for ${props.environment} environment`
      });
      this.records = [this.authentikARecord, this.authentikAAAARecord];
    }
  }
  /**
   * Get the Authentik service URL
   */
  public getAuthentikUrl(): string {
    return `https://${this.authentikFqdn}`;
  }
}
